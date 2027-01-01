import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { createRouteGeometryReader, isValidRouteName } from '../backend-build/route-geometry.js';
import { createMapRoutesReader } from '../backend-build/map-routes.js';
import { buildMapVehicles } from '../backend-build/map-vehicles.js';

function makeBody(buf) {
    return {
        transformToString: async () => buf.toString('utf8'),
        transformToByteArray: async () => new Uint8Array(buf),
    };
}

test('validates route names strictly', () => {
    assert.equal(isValidRouteName('BRSH'), true);
    assert.equal(isValidRouteName('100'), true);
    assert.equal(isValidRouteName('N100'), true);
    assert.equal(isValidRouteName('../etc'), false);
    assert.equal(isValidRouteName('100/1'), false);
    assert.equal(isValidRouteName(''), false);
    assert.equal(isValidRouteName(null), false);
});

test('reads, checksum-verifies, caches, and handles missing routes', async () => {
    const geojson = Buffer.from(JSON.stringify({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: { type: 'route_line', route_num: 'BRSH', direction_id: 1 }, geometry: { type: 'LineString', coordinates: [[153.0, -27.4], [153.1, -27.3]] } }],
    }));
    const gz = gzipSync(geojson);
    const sha256 = createHash('sha256').update(gz).digest('hex');
    const key = `routes/blobs/BRSH/${sha256}.geojson.gz`;
    const manifest = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        routesVersion: 'v1',
        routes: { BRSH: { key, sha256, bytes: gz.byteLength } },
    }));

    const calls = [];
    const s3 = {
        async send(cmd) {
            calls.push(cmd.input.Key);
            if (cmd.input.Key === 'routes/current.json') {
                return { Body: makeBody(manifest), ContentLength: manifest.byteLength, ETag: '"m1"' };
            }
            if (cmd.input.Key === key) {
                return { Body: makeBody(gz), ContentLength: gz.byteLength };
            }
            const err = new Error('NoSuchKey');
            err.Code = 'NoSuchKey';
            throw err;
        },
    };

    const read = createRouteGeometryReader(s3, 'test-bucket');
    const first = await read('BRSH');
    assert.equal(first.sha256, sha256);
    assert.deepEqual(JSON.parse(first.body.toString('utf8')).features[0].properties.route_num, 'BRSH');

    const second = await read('BRSH');
    assert.equal(second.sha256, sha256);
    assert.deepEqual(calls, ['routes/current.json', key]);

    assert.equal(await read('NO_SUCH_ROUTE'), null);
    assert.equal(await read('../bad'), null);
});

test('rejects checksum mismatch and returns null when manifest is missing', async () => {
    const missingS3 = {
        async send() {
            const err = new Error('NoSuchKey');
            err.Code = 'NoSuchKey';
            throw err;
        },
    };
    const readMissing = createRouteGeometryReader(missingS3, 'test-bucket');
    assert.equal(await readMissing('100'), null);

    const gz = gzipSync(Buffer.from('{"type":"FeatureCollection","features":[]}'));
    const badSha = 'a'.repeat(64);
    const key = `routes/blobs/100/${badSha}.geojson.gz`;
    const manifest = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        routesVersion: 'v1',
        routes: { '100': { key, sha256: badSha, bytes: gz.byteLength } },
    }));
    const corruptS3 = {
        async send(cmd) {
            if (cmd.input.Key === 'routes/current.json') {
                return { Body: makeBody(manifest), ContentLength: manifest.byteLength };
            }
            return { Body: makeBody(gz), ContentLength: gz.byteLength };
        },
    };
    const readCorrupt = createRouteGeometryReader(corruptS3, 'test-bucket');
    await assert.rejects(() => readCorrupt('100'), /checksum mismatch/);
});

test('revalidates manifest conditionally with IfNoneMatch and handles 304 NotModified', async () => {
    const geojson = Buffer.from('{"type":"FeatureCollection","features":[]}');
    const gz = gzipSync(geojson);
    const sha256 = createHash('sha256').update(gz).digest('hex');
    const key = `routes/blobs/66/${sha256}.geojson.gz`;
    const manifest = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        routesVersion: 'v1',
        routes: { '66': { key, sha256, bytes: gz.byteLength } },
    }));

    let now = 1_000_000;
    const manifestRequests = [];
    const s3 = {
        async send(cmd) {
            if (cmd.input.Key === 'routes/current.json') {
                manifestRequests.push(cmd.input.IfNoneMatch);
                if (cmd.input.IfNoneMatch === '"etag-1"') {
                    const err = new Error('NotModified');
                    err.name = 'NotModified';
                    err.$metadata = { httpStatusCode: 304 };
                    throw err;
                }
                return { Body: makeBody(manifest), ContentLength: manifest.byteLength, ETag: '"etag-1"' };
            }
            return { Body: makeBody(gz), ContentLength: gz.byteLength };
        },
    };

    const read = createRouteGeometryReader(s3, 'test-bucket', () => now);
    const first = await read('66');
    assert.equal(first.sha256, sha256);
    assert.deepEqual(manifestRequests, [undefined]);

    // Advance past 60s TTL -> sends IfNoneMatch and handles 304
    now += 61_000;
    const second = await read('66');
    assert.equal(second.sha256, sha256);
    assert.deepEqual(manifestRequests, [undefined, '"etag-1"']);

    // Within renewed TTL -> no S3 manifest request
    now += 30_000;
    const third = await read('66');
    assert.equal(third.sha256, sha256);
    assert.deepEqual(manifestRequests, [undefined, '"etag-1"']);
});

test('rejects route geometry blobs whose decompressed output exceeds maxOutputLength', async () => {
    const huge = Buffer.alloc(9 * 1024 * 1024, 0x20);
    const gz = gzipSync(huge);
    const sha256 = createHash('sha256').update(gz).digest('hex');
    const key = `routes/blobs/BOMB/${sha256}.geojson.gz`;
    const manifest = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        routesVersion: 'v1',
        routes: { BOMB: { key, sha256, bytes: gz.byteLength } },
    }));
    const s3 = {
        async send(cmd) {
            if (cmd.input.Key === 'routes/current.json') {
                return { Body: makeBody(manifest), ContentLength: manifest.byteLength, ETag: '"b1"' };
            }
            return { Body: makeBody(gz), ContentLength: gz.byteLength };
        },
    };
    const read = createRouteGeometryReader(s3, 'test-bucket');
    await assert.rejects(() => read('BOMB'), /Cannot create a Buffer larger than|maxOutputLength|ERR_BUFFER_TOO_LARGE/i);
});

test('buildMapVehicles includes shape_id when trips table has shape_id', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE routes(route_id TEXT, route_short_name TEXT, route_type INTEGER);
        CREATE TABLE trips(trip_id TEXT, route_id TEXT, trip_headsign TEXT, direction_id INTEGER, shape_id TEXT);
        INSERT INTO routes VALUES ('599-4', '599', 3);
        INSERT INTO trips VALUES ('t599', '599-4', 'Garden City interchange', 0, '5990055');
    `);
    const snapshot = {
        feeds: {
            positions: {
                feedTimestamp: 1000,
                lastSuccessfulCheck: 1000,
                raw: {
                    entity: [{
                        id: 'e1',
                        vehicle: {
                            vehicle: { id: 'v1' },
                            trip: { trip_id: 't599', route_id: '599-4' },
                            position: { latitude: -27.5, longitude: 153.05 },
                            timestamp: 1000,
                        },
                    }],
                },
            },
        },
    };
    const rows = buildMapVehicles(db, snapshot, [], { south: -27.6, west: 152.9, north: -27.3, east: 153.2 }, 1000);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].route, '599');
    assert.equal(rows[0].shape_id, '5990055');
    assert.equal(rows[0].destination, 'Garden City interchange');
});

test('map routes reader falls back to cached routes on transient S3 error and destroys oversized body', async () => {
    let now = 1_000_000;
    let mode = 'ok';
    let destroyed = 0;
    const manifest1 = Buffer.from(JSON.stringify({ key: 'versions/abcdef01/data.sqlite' }));
    const manifest2 = Buffer.from(JSON.stringify({ key: 'versions/abcdef02/data.sqlite' }));
    const routesJson = Buffer.from(JSON.stringify([['r1', '66', 3]]));
    const s3 = {
        async send(cmd) {
            if (cmd.input.Key === 'current.json') {
                if (mode === 'fail') throw new Error('S3 down');
                return { Body: makeBody(mode === 'oversize' ? manifest2 : manifest1) };
            }
            if (mode === 'oversize') {
                return { Body: { ...makeBody(routesJson), destroy() { destroyed++; } }, ContentLength: 2 * 1024 * 1024 };
            }
            return { Body: makeBody(routesJson), ContentLength: routesJson.byteLength };
        },
    };
    const read = createMapRoutesReader(s3, 'bucket', () => now);
    const first = await read();
    assert.deepEqual(first.get('r1'), { route_short_name: '66', route_type: 3 });

    now += 61_000;
    mode = 'fail';
    const fallback = await read();
    assert.equal(fallback, first);

    now += 61_000;
    mode = 'oversize';
    const fallbackAfterOversize = await read();
    assert.equal(fallbackAfterOversize, first);
    assert.equal(destroyed, 1);
});
