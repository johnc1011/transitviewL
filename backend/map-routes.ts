import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { MapRoute } from './map-vehicles.js';
import { CONFIG } from './config.js';

const MAX_MAP_ROUTES_BYTES = CONFIG.routes.maxMapRoutesBytes;
const MANIFEST_TTL_MS = CONFIG.timetable.manifestCacheTtlMs;
const STATIC_POINTER_KEY = CONFIG.storage.staticPointerKey;
const STATIC_DB_FILENAME = CONFIG.storage.staticDatabaseFilename;
const MAP_ROUTES_FILENAME = CONFIG.storage.mapRoutesFilename;
const STATIC_KEY_RE = new RegExp(
    `^${CONFIG.storage.staticVersionsPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-f0-9]+/${STATIC_DB_FILENAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
);
const defaultS3 = new S3Client({});

export function createMapRoutesReader(
    s3: { send(command: GetObjectCommand): Promise<any> },
    bucket: string | undefined,
    clock: () => number = Date.now,
) {
    let cached: { key: string; routes: ReadonlyMap<string, MapRoute>; checkedAt: number } | undefined;
    let pending: Promise<ReadonlyMap<string, MapRoute>> | undefined;

    async function refresh(): Promise<ReadonlyMap<string, MapRoute>> {
        try {
            if (!bucket) throw new Error('DATA_BUCKET is not configured');
            const manifest = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: STATIC_POINTER_KEY }));
            const { key } = JSON.parse(await manifest.Body!.transformToString());
            if (typeof key !== 'string' || !STATIC_KEY_RE.test(key)) {
                throw new Error('Invalid map route data version');
            }
            if (cached?.key === key) {
                cached.checkedAt = clock();
                return cached.routes;
            }
            const response = await s3.send(new GetObjectCommand({
                Bucket: bucket, Key: key.slice(0, -STATIC_DB_FILENAME.length) + MAP_ROUTES_FILENAME,
            }));
            if (Number(response.ContentLength) > MAX_MAP_ROUTES_BYTES) {
                response.Body?.destroy?.();
                throw new Error('Map route data is too large');
            }
            const text = await response.Body!.transformToString();
            if (Buffer.byteLength(text, 'utf8') > MAX_MAP_ROUTES_BYTES) {
                throw new Error('Map route data is too large');
            }
            const rows: [string, string, number][] = JSON.parse(text);
            const routes = new Map(rows.map(([id, route_short_name, route_type]) => [id, { route_short_name, route_type }]));
            cached = { key, routes, checkedAt: clock() };
            return routes;
        } catch (error) {
            if (cached) {
                console.warn('Map routes refresh failed; using cached routes', error);
                cached.checkedAt = clock();
                return cached.routes;
            }
            throw error;
        }
    }

    return function getMapRoutes(): Promise<ReadonlyMap<string, MapRoute>> {
        if (cached && clock() - cached.checkedAt < MANIFEST_TTL_MS) return Promise.resolve(cached.routes);
        pending ??= refresh().finally(() => { pending = undefined; });
        return pending;
    };
}

let defaultReader: (() => Promise<ReadonlyMap<string, MapRoute>>) | undefined;

export function getMapRoutes(): Promise<ReadonlyMap<string, MapRoute>> {
    defaultReader ??= createMapRoutesReader(defaultS3, process.env.DATA_BUCKET);
    return defaultReader();
}
