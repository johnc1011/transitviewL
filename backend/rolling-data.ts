import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, statfs, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createGunzip } from 'node:zlib';
import { CONFIG } from './config.js';

const hour = 3600000;
const lookback = CONFIG.timetable.rollingLookbackMinutes * 60000;
const maxBytes = CONFIG.timetable.maxRollingDbBytes;
const lookaheadHours = CONFIG.timetable.arrivalLookaheadHours;
const rollingWindowHours = CONFIG.timetable.rollingWindowHours;
const manifestTtlMs = CONFIG.timetable.manifestCacheTtlMs;
const rollingVersionsPrefix = CONFIG.storage.rollingVersionsPrefix;
const rollingDbFilename = CONFIG.storage.rollingDatabaseFilename;
type Timing = (stage:string, fields:Record<string,string|number>)=>void;
type Blob = {key:string; sha256:string; bytes:number; sqliteBytes:number};
type Window = {start:number; end:number; dataStart:number; blob:Blob};

export function parseRollingManifest(value: any): Window {
  const blob=value?.object;
  const start=Date.parse(value?.windowStart), end=Date.parse(value?.windowEnd);
  const dataStart=value?.dataStart===undefined ? start : Date.parse(value.dataStart);
  const size=(bytes:unknown) => typeof bytes==='number' && Number.isSafeInteger(bytes) && bytes>0 && bytes<=maxBytes;
  const duration = end - start;
  if (value?.schemaVersion!==1 || (duration!==36*hour && duration!==rollingWindowHours*hour) || !(dataStart>=start-lookback && dataStart<=start) ||
      typeof blob?.sha256!=='string' || !/^[a-f0-9]{64}$/.test(blob.sha256) ||
      blob.key!==`${rollingVersionsPrefix}${blob.sha256}/${rollingDbFilename}` || blob.encoding!=='gzip' ||
      !size(blob.bytes) || !size(blob.sqliteBytes)) throw new Error('Invalid rolling timetable manifest');
  return {start,end,dataStart,blob};
}

export function coversArrivals(window: Window, now: number) {
  // The current Arrivals engine looks ahead `lookaheadHours` hours, even for a quiet stop.
  return now>=window.start && now-lookback>=window.dataStart && now+lookaheadHours*hour<window.end;
}

export function createRollingReader(client: Pick<S3Client,'send'>, bucket:string,
    pointer=CONFIG.storage.rollingPointerKey, clock=Date.now, onLowDisk?: () => Promise<void>) {
  let windows:Window[]=[];
  let checked=-Infinity;
  let active:{window:Window; db:DatabaseSync; path:string}|undefined;
  let pending:Promise<void>|undefined;
  const matches=(now:number)=>windows.find(window=>coversArrivals(window,now));

  async function load(window:Window, timing?:Timing) {
    const start=performance.now();
    const {blob}=window;
    const dir=tmpdir();
    let disk=await statfs(dir);
    if (disk.bavail*disk.bsize<blob.sqliteBytes+1048576 && onLowDisk) {
      await onLowDisk();
      disk=await statfs(dir);
    }
    if (disk.bavail*disk.bsize<blob.sqliteBytes+1048576) throw new Error('Insufficient disk space for rolling timetable');
    const result=await client.send(new GetObjectCommand({Bucket:bucket,Key:blob.key}));
    const body=result.Body as Readable;
    if (!body || result.ContentLength!==blob.bytes) {
      body?.destroy();
      throw new Error('Incorrect rolling timetable compressed length');
    }
    const target=join(dir,`transit-rolling-${randomUUID()}.sqlite`), temp=target+'.tmp';
    let db:DatabaseSync|undefined, length=0;
    const hash=createHash('sha256');
    const verify=new Transform({transform(chunk:Buffer,_encoding,done){
      length+=chunk.length;
      if (length>blob.sqliteBytes) return done(new Error('Rolling timetable exceeds declared length'));
      hash.update(chunk);
      done(null,chunk);
    }});
    try {
      await pipeline(body,createGunzip(),verify,createWriteStream(temp,{flags:'wx'}));
      if (length!==blob.sqliteBytes || hash.digest('hex')!==blob.sha256) throw new Error('Rolling timetable checksum mismatch');
      await rename(temp,target);
      timing?.('timetable_download',{mode:'rolling',cache:'miss',bytes:blob.bytes,durationMs:performance.now()-start});
      const open=performance.now();
      db=new DatabaseSync(target,{readOnly:true});
      db.prepare('SELECT count(*) FROM stops').get();
      timing?.('sqlite_open',{mode:'rolling',durationMs:performance.now()-open});
      const old=active;
      active={window,db,path:target};
      if (old) {
        old.db.close();
        await unlink(old.path).catch(()=>{});
      }
    } catch(error) {
      db?.close();
      await unlink(target).catch(()=>{});
      throw error;
    } finally {
      await unlink(temp).catch(()=>{});
    }
  }

  async function refresh(now:number,timing?:Timing) {
    if (clock()-checked>=manifestTtlMs) {
      const response=await client.send(new GetObjectCommand({Bucket:bucket,Key:pointer}));
      const manifest=JSON.parse(await response.Body!.transformToString());
      const next=[parseRollingManifest(manifest)];
      if (manifest.previous) next.push(parseRollingManifest(manifest.previous));
      windows=next;
      checked=clock();
    }
    const window=matches(now);
    if (window && active?.window.blob.sha256===window.blob.sha256) {
      // Ordinary weekdays can publish the same SQLite bytes for a new window.
      active.window=window;
      return;
    }
    if (window && active?.window.blob.sha256!==window.blob.sha256) {
      try {
        await load(window,timing);
      } catch(error) {
        windows=windows.filter(item=>item.blob.sha256!==window.blob.sha256);
        throw error;
      }
    }
  }

  return {
    async read(now:number,timing?:Timing) {
      const cache=pending ? 'coalesced' : clock()-checked>=manifestTtlMs ? 'miss' : 'hit';
      try {
        pending ??= refresh(now,timing).finally(()=>{pending=undefined;});
        await pending;
      } catch(error) {
        console.warn('Rolling timetable unavailable',error);
      }
      if (active?.db.isOpen && coversArrivals(active.window,now)) {
        timing?.('timetable_source',{mode:'rolling',cache});
        return active.db;
      }
      timing?.('timetable_fallback',{mode:'full',reason:matches(now)?'rolling_unavailable':'no_eligible_window'});
    },
    async release() {
      const old=active;
      active=undefined;
      if (old) {
        old.db.close();
        await unlink(old.path).catch(()=>{});
      }
    },
  };
}
