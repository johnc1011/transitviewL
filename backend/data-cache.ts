import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, unlink, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createRollingReader } from './rolling-data.js';
import { CONFIG } from './config.js';
const MAX_FULL_DB_BYTES = CONFIG.timetable.maxFullDbReadBytes;
const MANIFEST_TTL_MS = CONFIG.timetable.manifestCacheTtlMs;
const STATIC_POINTER_KEY = CONFIG.storage.staticPointerKey;
const STATIC_KEY_RE = new RegExp(
  `^${CONFIG.storage.staticVersionsPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-f0-9]+/${CONFIG.storage.staticDatabaseFilename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
);
const s3 = new S3Client({});
let current: { key: string; sha256: string; db: DatabaseSync; path: string } | undefined;
let checkedAt = 0;
let pending: Promise<DatabaseSync> | undefined;
type Timing = (stage: string, fields: Record<string, string | number>) => void;
async function releaseFullDb() {
  const old = current;
  current = undefined;
  checkedAt = 0;
  if (old) {
    if (old.db.isOpen) old.db.close();
    await unlink(old.path).catch(() => {});
  }
}
const rolling = createRollingReader(s3, process.env.DATA_BUCKET!, undefined, undefined, releaseFullDb);

export async function releaseAllTimetables() {
  await Promise.all([rolling.release(), releaseFullDb()]);
}

export async function getArrivalStaticData(nowMs: number, timing?: Timing) {
  const start = performance.now();
  const db = await rolling.read(nowMs, timing);
  if (db && db.isOpen) {
    timing?.('timetable_ready', { mode: 'rolling', durationMs: performance.now() - start });
    return db;
  }
  return getStaticData(timing);
}

async function getStaticData(timing?: Timing): Promise<DatabaseSync> {
  const start = performance.now();
  const cache = current && current.db.isOpen && Date.now() - checkedAt < MANIFEST_TTL_MS ? 'hit' : pending ? 'coalesced' : 'miss';
  try {
    if (cache === 'hit') return current!.db;
    pending ??= refresh(timing).finally(() => { pending = undefined; });
    return await pending;
  } finally {
    timing?.('timetable_ready', {cache, durationMs:performance.now()-start});
  }
}
async function refresh(timing?: Timing): Promise<DatabaseSync> {
  try {
    const bucket = process.env.DATA_BUCKET;
    if (!bucket) throw new Error('DATA_BUCKET is not configured');
    const result = await s3.send(new GetObjectCommand({Bucket:bucket, Key:STATIC_POINTER_KEY}));
    const manifest = JSON.parse(await result.Body!.transformToString());
    const fallback = current && {key:current.key, sha256:current.sha256};
    try { return await loadVersion(bucket, manifest, timing); }
    catch (error) {
      console.error('Current transit data unavailable', error);
      if (current && current.db.isOpen) { checkedAt = Date.now(); return current.db; }
      if (!fallback && !manifest.previous) throw error;
      return await loadVersion(bucket, fallback || manifest.previous, timing);
    }
  } catch (error) {
    console.error('Unable to refresh static transit data', error);
    if (current && current.db.isOpen) { checkedAt = Date.now(); return current.db; }
    throw error;
  }
}
async function loadVersion(bucket: string, manifest: {key:string; sha256:string}, timing?: Timing): Promise<DatabaseSync> {
    if (!STATIC_KEY_RE.test(manifest.key) || !/^[a-f0-9]{64}$/.test(manifest.sha256)) throw new Error('Invalid data manifest');
    if (current && current.db.isOpen && current.sha256 === manifest.sha256) {
      current.key = manifest.key; checkedAt = Date.now();
      timing?.('timetable_version', {cache:'hit'});
      return current.db;
    }
    const downloadStart = performance.now();
    const response = await s3.send(new GetObjectCommand({Bucket:bucket, Key:manifest.key}));
    const body = response.Body as Readable | undefined;
    if (!body || (response.ContentLength && response.ContentLength > MAX_FULL_DB_BYTES)) {
      body?.destroy();
      throw new Error('Transit data exceeds size limit');
    }
    const dir = tmpdir();
    let disk = await statfs(dir);
    if (response.ContentLength && disk.bavail * disk.bsize < response.ContentLength + 1048576) {
      await rolling.release();
      disk = await statfs(dir);
    }
    // Keep the currently open full DB intact if there isn't enough disk space for an atomic swap
    // rather than deleting the only working copy before the replacement download finishes.
    if (current && current.db.isOpen && response.ContentLength && disk.bavail * disk.bsize < response.ContentLength + 1048576) {
      body.destroy();
      console.warn('Insufficient disk space for atomic full-DB swap; keeping current database');
      checkedAt = Date.now();
      return current.db;
    }
    const target = join(dir, `transit-${manifest.sha256}-${randomUUID()}.sqlite`), temp = target + '.tmp';
    const hash = createHash('sha256');
    let length = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        length += chunk.length;
        if (length > MAX_FULL_DB_BYTES) return done(new Error('Transit data exceeds size limit'));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    let db: DatabaseSync | undefined;
    try {
      await pipeline(body, verify, createWriteStream(temp, { flags: 'wx' }));
      if (hash.digest('hex') !== manifest.sha256) throw new Error('Transit data checksum mismatch');
      await rename(temp, target);
      timing?.('timetable_download', {cache:'miss', durationMs:performance.now()-downloadStart, bytes:response.ContentLength ?? length});
      const openStart = performance.now();
      db = new DatabaseSync(target, {readOnly:true});
      db.prepare('SELECT count(*) FROM stops').get();
      timing?.('sqlite_open', {durationMs:performance.now()-openStart});
      const old = current; current = {key:manifest.key, sha256:manifest.sha256, db, path:target}; checkedAt = Date.now();
      if (old) { old.db.close(); if (old.path !== target) await unlink(old.path).catch(() => {}); }
      return db;
    } catch (error) {
      db?.close();
      await unlink(target).catch(() => {});
      throw error;
    } finally { await unlink(temp).catch(() => {}); }
}
