import type { DatabaseSync } from 'node:sqlite';
import { CONFIG } from './config.js';

const CACHE_TTL_SEC = CONFIG.arrivals.forecastHealthCacheSeconds;
const MIN_SAMPLE = CONFIG.arrivals.forecastHealthMinSample;

type Coverage = { total:number; matched:number };
const cache = new WeakMap<DatabaseSync,{time:number; key:string; state:string}>();

// Evaluate the network, independent of which routes a passenger selected.
export function coverage(db:DatabaseSync, ids:Iterable<string>):Coverage {
  const all = Array.from(new Set(ids));
  let matched=0;
  for(let i=0;i<all.length;i+=400) {
    const batch=all.slice(i,i+400);
    const row=db.prepare('SELECT count(*) AS n FROM trips WHERE trip_id IN ('+
      batch.map(()=>'?').join(',')+')').get(...batch)!;
    matched+=Number(row.n);
  }
  return {total:all.length,matched};
}

export function forecastHealth(db:DatabaseSync, now:number, positions:Map<string,unknown>,
  trips:Map<string,unknown>, freshPositions:boolean, freshTrips:boolean) {
  if(!freshTrips) return 'unavailable';
  const key=freshPositions?'both':'trips';
  const prev=cache.get(db);
  if(prev && prev.key===key && now>=prev.time && now-prev.time<CACHE_TTL_SEC) return prev.state;
  try {
    const updates=coverage(db,trips.keys());
    const vehicles=coverage(db,freshPositions?positions.keys():[]);
    const samples=[updates,vehicles].filter(s=>s.total>=MIN_SAMPLE);
    const mismatch=samples.some(s=>s.matched*2<s.total);
    const state=mismatch?'mismatch':updates.total>=MIN_SAMPLE?'healthy':'unknown';
    if(samples.length) console.info(mismatch?'TransitForecastMismatch':'TransitForecastMatched',
      JSON.stringify({updates,vehicles}));
    cache.set(db,{time:now,key,state});
    return state;
  } catch(error) {
    console.warn('Forecast health check failed',error);
    return 'unknown';
  }
}
