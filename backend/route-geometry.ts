import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { CONFIG } from './config.js';

const gunzipAsync = promisify(gunzip);

type RouteGeometryEntry = { key: string; sha256: string; bytes: number };
type RouteGeometryResult = { sha256: string; body: Buffer };

type RouteManifest = {
    schemaVersion: number;
    routesVersion: string;
    routes: Record<string, RouteGeometryEntry>;
};

const MANIFEST_KEY = CONFIG.storage.routesPointerKey;
const MANIFEST_TTL_MS = CONFIG.routes.manifestCacheTtlMs;
const MAX_MANIFEST_BYTES = CONFIG.routes.maxManifestBytes;
const MAX_BLOB_BYTES = CONFIG.routes.maxBlobBytes;
const MAX_DECOMPRESSED_BLOB_BYTES = CONFIG.routes.maxDecompressedBlobBytes;
const MAX_CACHE_ENTRIES = CONFIG.routes.maxCacheEntries;
const MAX_CACHE_BYTES = CONFIG.routes.maxCacheBytes;
const ROUTE_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BLOB_KEY_RE = new RegExp(
    `^${CONFIG.storage.routesBlobPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[A-Za-z0-9_-]{1,32}/[a-f0-9]{64}\\.geojson\\.gz$`,
);
const SHA256_RE = /^[a-f0-9]{64}$/;

export function isValidRouteName(route: string | null | undefined): route is string {
    return typeof route === 'string' && ROUTE_NAME_RE.test(route);
}

export function createRouteGeometryReader(
    s3: { send: (cmd: GetObjectCommand) => Promise<any> },
    bucket: string,
    clock: () => number = Date.now,
) {
    let manifestCache: { etag?: string; manifest: RouteManifest; checkedAt: number } | undefined;
    let pendingManifest: Promise<RouteManifest | null> | undefined;
    const blobCache = new Map<string, Buffer>();
    let cachedBytes = 0;
    const pendingBlobs = new Map<string, Promise<RouteGeometryResult>>();

    async function refreshManifest(): Promise<RouteManifest | null> {
        try {
            const response = await s3.send(new GetObjectCommand({
                Bucket: bucket,
                Key: MANIFEST_KEY,
                IfNoneMatch: manifestCache?.etag,
            }));
            if (Number(response.ContentLength) > MAX_MANIFEST_BYTES) {
                response.Body?.destroy?.();
                throw new Error('Route geometry manifest exceeds size limit');
            }
            const parsed = JSON.parse(await response.Body!.transformToString()) as RouteManifest;
            if (parsed?.schemaVersion !== 1 || !parsed.routes || typeof parsed.routes !== 'object') {
                throw new Error('Invalid route geometry manifest');
            }
            manifestCache = { etag: response.ETag, manifest: parsed, checkedAt: clock() };
            return parsed;
        } catch (error: any) {
            const code = error?.Code || error?.name || error?.$metadata?.httpStatusCode;
            if (code === 'NotModified' || code === 304 || error?.$metadata?.httpStatusCode === 304) {
                if (manifestCache) {
                    manifestCache.checkedAt = clock();
                    return manifestCache.manifest;
                }
            }
            if (code === 'NoSuchKey' || code === 404 || code === 'NotFound') {
                manifestCache = undefined;
                return null;
            }
            if (manifestCache) {
                manifestCache.checkedAt = clock();
                return manifestCache.manifest;
            }
            throw error;
        }
    }

    async function getManifest(): Promise<RouteManifest | null> {
        if (manifestCache && clock() - manifestCache.checkedAt < MANIFEST_TTL_MS) {
            return manifestCache.manifest;
        }
        pendingManifest ??= refreshManifest().finally(() => { pendingManifest = undefined; });
        return pendingManifest;
    }

    function rememberBlob(sha256: string, body: Buffer) {
        const existing = blobCache.get(sha256);
        if (existing) {
            cachedBytes -= existing.byteLength;
            blobCache.delete(sha256);
        }
        if (body.byteLength > MAX_CACHE_BYTES) return;
        blobCache.set(sha256, body);
        cachedBytes += body.byteLength;
        while (blobCache.size > MAX_CACHE_ENTRIES || cachedBytes > MAX_CACHE_BYTES) {
            const oldest = blobCache.keys().next().value;
            if (oldest === undefined) break;
            const removed = blobCache.get(oldest);
            blobCache.delete(oldest);
            if (removed) cachedBytes -= removed.byteLength;
        }
    }

    async function loadBlob(entry: RouteGeometryEntry): Promise<RouteGeometryResult> {
        const cached = blobCache.get(entry.sha256);
        if (cached) {
            rememberBlob(entry.sha256, cached);
            return { sha256: entry.sha256, body: cached };
        }
        let inflight = pendingBlobs.get(entry.sha256);
        if (!inflight) {
            inflight = (async () => {
                const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: entry.key }));
                if (Number(response.ContentLength) > MAX_BLOB_BYTES) {
                    response.Body?.destroy?.();
                    throw new Error('Route geometry blob exceeds size limit');
                }
                const gzBytes = Buffer.from(await response.Body!.transformToByteArray());
                if (gzBytes.byteLength !== entry.bytes) {
                    throw new Error('Route geometry blob length mismatch');
                }
                const actual = createHash('sha256').update(gzBytes).digest('hex');
                if (actual !== entry.sha256) {
                    throw new Error('Route geometry blob checksum mismatch');
                }
                const body = await gunzipAsync(gzBytes, { maxOutputLength: MAX_DECOMPRESSED_BLOB_BYTES });
                rememberBlob(entry.sha256, body);
                return { sha256: entry.sha256, body };
            })().finally(() => { pendingBlobs.delete(entry.sha256); });
            pendingBlobs.set(entry.sha256, inflight);
        }
        return inflight;
    }

    return async function getRouteGeometry(route: string): Promise<RouteGeometryResult | null> {
        if (!isValidRouteName(route)) return null;
        const manifest = await getManifest();
        if (!manifest || !Object.hasOwn(manifest.routes, route)) return null;
        const entry = manifest.routes[route];
        if (!entry || !BLOB_KEY_RE.test(entry.key) || !SHA256_RE.test(entry.sha256) || !Number.isInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > MAX_BLOB_BYTES) {
            throw new Error('Invalid route geometry entry');
        }
        return loadBlob(entry);
    };
}

const defaultS3 = new S3Client({});
let defaultReader: ((route: string) => Promise<RouteGeometryResult | null>) | undefined;

export function getRouteGeometry(route: string): Promise<RouteGeometryResult | null> {
    const bucket = process.env.DATA_BUCKET;
    if (!bucket) throw new Error('DATA_BUCKET is not configured');
    defaultReader ??= createRouteGeometryReader(defaultS3, bucket);
    return defaultReader(route);
}
