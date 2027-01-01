import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {gzipSync} from 'node:zlib';
import {createRollingReader, parseRollingManifest, coversArrivals} from '../backend-build/rolling-data.js';

const sha256 = 'a'.repeat(64);
const start = Date.parse('2026-12-26T03:00:00+10:00');
const end = start + 36*3600000;
const fixture = {
  schemaVersion:1, windowStart:new Date(start).toISOString(), windowEnd:new Date(end).toISOString(),
  object:{key:`rolling/versions/${sha256}/data.sqlite.gz`, encoding:'gzip', bytes:123, sqliteBytes:456, sha256},
};

test('validates 36h and 42h rolling packages and excludes unsafe keys and file sizes', () => {
  assert.equal(parseRollingManifest(fixture).end, end);
  const end42 = start + 42*3600000;
  const manifest42 = parseRollingManifest({...fixture, windowEnd:new Date(end42).toISOString(), dataStart:new Date(start-20*60000).toISOString()});
  assert.equal(manifest42.end, end42);
  // 42-hour window covers the full 24h day including 23:00-03:00 plus a 2h buffer past 03:00.
  assert.equal(coversArrivals(manifest42, start + 23*3600000), true);
  assert.equal(coversArrivals(manifest42, start + 25*3600000), true);
  for (const patch of [{key:'current.json'}, {bytes:0}, {sqliteBytes:500*1024*1024}, {sha256:'b'.repeat(64)}]) {
    assert.throws(()=>parseRollingManifest({...fixture,object:{...fixture.object,...patch}}));
  }
  assert.throws(()=>parseRollingManifest({...fixture,windowEnd:fixture.windowStart}));
});

test('requires the lookback and the existing Arrivals horizon before selecting a rolling database', () => {
  const manifest = parseRollingManifest(fixture);
  assert.equal(coversArrivals(manifest,start+20*60000-1),false);
  assert.equal(coversArrivals(manifest,start+20*60000),true);
  assert.equal(coversArrivals(manifest,end-16*3600000-1),true);
  assert.equal(coversArrivals(manifest,end-16*3600000),false);
  assert.equal(coversArrivals(manifest,end),false);
  const buffered = parseRollingManifest({...fixture,dataStart:new Date(start-20*60000).toISOString()});
  assert.equal(coversArrivals(buffered,start),true);
});

test('coalesces fresh gzip loads and keeps a working database when a new object is corrupt', async () => {
  const dir=await mkdtemp(join(tmpdir(),'rolling-test-'));
  const path=join(dir,'fixture.sqlite');
  const db=new DatabaseSync(path);
  db.exec('CREATE TABLE stops(stop_id TEXT); INSERT INTO stops VALUES (\'test\')');
  db.close();
  const raw=await readFile(path), zipped=gzipSync(raw);
  const digest=createHash('sha256').update(raw).digest('hex');
  const object={...fixture.object, sha256:digest, key:`rolling/versions/${digest}/data.sqlite.gz`,
    bytes:zipped.length,sqliteBytes:raw.length};
  let current={...fixture,object}, now=start+3600000, downloads=0, payload=zipped;
  const client={async send(command){
    if (command.input.Key==='rolling/current.json') return {Body:{transformToString:async()=>JSON.stringify(current)}};
    downloads++;
    return {Body:Readable.from([payload]),ContentLength:payload.length};
  }};
  const reader=createRollingReader(client,'fixture',undefined,()=>now);
  try {
    const [first,second]=await Promise.all([reader.read(now),reader.read(now)]);
    assert.equal(first,second);
    assert.equal(first.prepare('SELECT count(*) AS n FROM stops').get().n,1);
    assert.equal(downloads,1);
    const nextStart=start+24*3600000;
    current={...fixture,windowStart:new Date(nextStart).toISOString(),
      windowEnd:new Date(nextStart+36*3600000).toISOString(),object};
    now=nextStart+3600000;
    assert.equal(await reader.read(now),first);
    assert.equal(downloads,1);
    payload=gzipSync(Buffer.alloc(raw.length+1,1));
    current={...current,object:{...object,key:fixture.object.key,sha256,bytes:payload.length}};
    now+=61000;
    assert.equal(await reader.read(now),first);
    assert.equal(downloads,2);
    assert.equal(await reader.read(nextStart+36*3600000),undefined);
  } finally {
    await reader.release();
    await rm(dir,{recursive:true,force:true});
  }
});

test('transient S3 manifest failure does not suppress retries for 60 seconds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rolling-retry-'));
  const path = join(dir, 'fixture.sqlite');
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE stops(stop_id TEXT); INSERT INTO stops VALUES ('retry-ok')");
  db.close();
  const raw = await readFile(path), zipped = gzipSync(raw);
  const digest = createHash('sha256').update(raw).digest('hex');
  const object = {
    ...fixture.object,
    sha256: digest,
    key: `rolling/versions/${digest}/data.sqlite.gz`,
    bytes: zipped.length,
    sqliteBytes: raw.length,
  };
  const current = { ...fixture, object };
  const now = start + 3600000;
  let manifestCalls = 0;
  const client = {
    async send(command) {
      if (command.input.Key === 'rolling/current.json') {
        manifestCalls++;
        if (manifestCalls === 1) throw new Error('transient S3 error');
        return { Body: { transformToString: async () => JSON.stringify(current) } };
      }
      return { Body: Readable.from([zipped]), ContentLength: zipped.length };
    },
  };
  const reader = createRollingReader(client, 'fixture', undefined, () => now);
  try {
    assert.equal(await reader.read(now), undefined);
    const loaded = await reader.read(now);
    assert.ok(loaded);
    assert.equal(loaded.prepare('SELECT count(*) AS n FROM stops').get().n, 1);
    assert.equal(manifestCalls, 2);
  } finally {
    await reader.release();
    await rm(dir, { recursive: true, force: true });
  }
});
