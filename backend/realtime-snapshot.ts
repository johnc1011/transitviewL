import {S3Client,GetObjectCommand,HeadObjectCommand} from '@aws-sdk/client-s3';
import {promisify} from 'node:util';
import {gunzip} from 'node:zlib';
import {snapshotIsFresh} from './realtime-status.js';
import {CONFIG} from './config.js';
const gunzipAsync = promisify(gunzip);
const SNAPSHOT_KEY = CONFIG.storage.realtimeSnapshotKey;
const MAX_SNAPSHOT_BYTES = CONFIG.realtime.maxSnapshotBytes;
const FRESH_CACHE_MS = CONFIG.realtime.snapshotCacheFreshMs;
const STALE_CACHE_MS = CONFIG.realtime.snapshotCacheStaleMs;
const STALE_AFTER_SEC = CONFIG.realtime.staleAfterSeconds;
type Sender={send(command:any):Promise<any>};
type Timing = (stage: string, fields?: Record<string, string | number>) => void;
type Row = Record<string, any>;

export type IndexedPositionEntry = {
  v: Row;
  id: string;
  physical: string;
  entityId: string;
  key: string;
  lat: number;
  lon: number;
  tsArrivals: number;
  tsMap: number;
  tripId: string | undefined;
};

export type SnapshotIndex = {
  positionsByTrip: Map<string, IndexedPositionEntry[]>;
  positionsById: Map<string, Row>;
  validPositions: IndexedPositionEntry[];
  tripsByTripId: Map<string, Row[]>;
};

const snapshotIndexCache = new WeakMap<object, SnapshotIndex>();

function buildSnapshotIndex(snapshot: any): SnapshotIndex {
  const positionsByTrip = new Map<string, IndexedPositionEntry[]>();
  const positionsById = new Map<string, Row>();
  const validPositions: IndexedPositionEntry[] = [];
  const tripsByTripId = new Map<string, Row[]>();

  const posFeed = snapshot?.feeds?.positions;
  const posEntities: Row[] = posFeed?.raw?.entity || [];
  const posFeedTs = posFeed?.feedTimestamp;
  for (const e of posEntities) {
    const v = e?.vehicle;
    if (!v) continue;
    const physical = String(v.vehicle?.id || '');
    const entityId = String(e.id || '');
    if (physical && !positionsById.has(physical)) positionsById.set(physical, e);
    if (entityId && !positionsById.has(entityId)) positionsById.set(entityId, e);
    const lat = v.position?.latitude;
    const lon = v.position?.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const key = physical || entityId;
    const tsArrivals = Number(v.timestamp || posFeedTs);
    const tsMap = Number(v.timestamp ?? posFeedTs);
    const tripId = v.trip?.trip_id;
    const entry: IndexedPositionEntry = {
      v,
      id: entityId || physical,
      physical,
      entityId,
      key,
      lat,
      lon,
      tsArrivals,
      tsMap,
      tripId,
    };
    if (tripId) {
      let list = positionsByTrip.get(tripId);
      if (!list) {
        list = [];
        positionsByTrip.set(tripId, list);
      }
      list.push(entry);
    }
    if (key && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && Number.isFinite(tsMap)) {
      validPositions.push(entry);
    }
  }

  const tripEntities: Row[] = snapshot?.feeds?.trips?.raw?.entity || [];
  for (const e of tripEntities) {
    const u = e?.trip_update;
    const tripId = u?.trip?.trip_id;
    if (!tripId) continue;
    let list = tripsByTripId.get(tripId);
    if (!list) {
      list = [];
      tripsByTripId.set(tripId, list);
    }
    list.push(u);
  }

  return { positionsByTrip, positionsById, validPositions, tripsByTripId };
}

export function getSnapshotIndex(snapshot: any): SnapshotIndex | undefined {
  return snapshot && typeof snapshot === 'object' ? snapshotIndexCache.get(snapshot) : undefined;
}

export function createSnapshotReader(client:Sender,bucket:string,clock=Date.now) {
  let snapshot:any=null, etag:string|undefined, checked=-Infinity;
  let pending:Promise<any>|undefined;
  async function refresh() {
    try {
      const r=await client.send(new GetObjectCommand({Bucket:bucket,Key:SNAPSHOT_KEY,IfNoneMatch:etag}));
      if(Number(r.ContentLength)>MAX_SNAPSHOT_BYTES) {
        r.Body?.destroy?.();
        throw new Error('Snapshot too large');
      }
      const bytes=await r.Body.transformToByteArray();
      if(bytes.length>MAX_SNAPSHOT_BYTES) throw new Error('Snapshot too large');
      const expanded=await gunzipAsync(bytes,{maxOutputLength:MAX_SNAPSHOT_BYTES});
      const next=JSON.parse(expanded.toString('utf8'));
      if(next.schemaVersion!==1 || !next.feeds) throw new Error('Unsupported snapshot');
      snapshotIndexCache.set(next, buildSnapshotIndex(next));
      snapshot=next; etag=r.ETag;
    } catch(error:any) {
      if(error.name==='NoSuchKey') {snapshot=null; etag=undefined;}
      else if(error.name!=='NotModified' && error.$metadata?.httpStatusCode!==304) throw error;
    }
    checked=clock();
    return snapshot;
  }
  async function read({after, timing}: {after?:number; timing?:Timing} = {}):Promise<any> {
    const started=performance.now();
    const now=clock();
    const ttl=snapshotIsFresh(snapshot,Math.floor(now/1000)) ? FRESH_CACHE_MS : STALE_CACHE_MS;
    let cache='hit', freshness='error';
    try {
      if(pending || now-checked>=ttl || (after!==undefined && checked<after)) {
        cache=pending ? 'coalesced' : etag ? 'revalidate' : 'miss';
        pending ??= refresh().finally(()=>{pending=undefined;});
        await pending;
      }
      freshness=snapshotIsFresh(snapshot,Math.floor(clock()/1000)) ? 'fresh' : snapshot ? 'stale' : 'missing';
      return snapshot;
    } finally {
      timing?.('snapshot_read',{durationMs:performance.now()-started,cache,freshness});
    }
  }
  // Fast startup check: avoid downloading/parsing a stale snapshot when HeadObject proves it is >180s old.
  read.forStartup = async function forStartup({timing}: {timing?:Timing} = {}):Promise<any> {
    const now=clock();
    const ttl=snapshotIsFresh(snapshot,Math.floor(now/1000)) ? FRESH_CACHE_MS : STALE_CACHE_MS;
    if (!pending && now-checked<ttl) {
      timing?.('snapshot_read',{durationMs:0,cache:'hit',freshness:snapshotIsFresh(snapshot,Math.floor(now/1000))?'fresh':snapshot?'stale':'missing'});
      return snapshot;
    }
    const headStart=performance.now();
    try {
      const head=await client.send(new HeadObjectCommand({Bucket:bucket,Key:SNAPSHOT_KEY}));
      const lastMod=head?.LastModified instanceof Date ? head.LastModified.getTime() : NaN;
      if (Number.isFinite(lastMod) && Math.floor(now/1000) - Math.floor(lastMod/1000) > STALE_AFTER_SEC) {
        timing?.('snapshot_head',{durationMs:performance.now()-headStart,freshness:'stale'});
        return null;
      }
      timing?.('snapshot_head',{durationMs:performance.now()-headStart,freshness:'recent'});
    } catch(error:any) {
      if (error.name==='NotFound' || error.name==='NoSuchKey' || error.$metadata?.httpStatusCode===404) {
        timing?.('snapshot_head',{durationMs:performance.now()-headStart,freshness:'missing'});
        return null;
      }
      throw error;
    }
    return read({timing});
  };
  return read;
}

export async function loadArrivalInputs<T>(
  loadTimetable:()=>Promise<T>, read:ReturnType<typeof createSnapshotReader>,
  timing?:Timing, clock=Date.now,
) {
  let timetableReadyAt:number|undefined, snapshotFirst=false;
  const [db, initial]=await Promise.all([
    loadTimetable().then(db=>{timetableReadyAt=clock();return db;}),
    read({timing}).then(snapshot=>{snapshotFirst=timetableReadyAt===undefined;return snapshot;}),
  ]);
  const snapshot=snapshotFirst && !snapshotIsFresh(initial,Math.floor(clock()/1000))
    ? await read({after:timetableReadyAt!+1,timing})
    : initial;
  return {db,snapshot};
}
const s3=new S3Client({});
export const getRealtimeSnapshot=createSnapshotReader(s3,process.env.REALTIME_BUCKET!);
export const getRealtimeSnapshotForStartup=getRealtimeSnapshot.forStartup;
