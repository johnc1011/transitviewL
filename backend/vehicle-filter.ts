import type { DatabaseSync } from 'node:sqlite';
import { CONFIG } from './config.js';

type Row = Record<string, any>;

export const OFF_ROUTE_FIRST_STOP_M = CONFIG.arrivals.offRouteFirstStopMeters;
export const OFF_ROUTE_NEAREST_STOP_M = CONFIG.arrivals.offRouteNearestStopMeters;
export const PRE_START_GRACE_SEC = CONFIG.arrivals.preStartGraceSeconds;
const UTC_OFFSET_SEC = CONFIG.city.utcOffsetSeconds;

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dlat = (lat2 - lat1) * rad;
  const dlon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dlat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dlon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function parseTimeSeconds(s: string | undefined): number {
  const p = s?.split(':').map(Number);
  return p?.length === 3 && p.every(Number.isFinite) ? p[0] * 3600 + p[1] * 60 + p[2] : NaN;
}

export function scheduledStartEpoch(firstArrSec: number, vehicleTs: number, startDate?: string): number {
  if (typeof startDate === 'string' && /^\d{8}$/.test(startDate)) {
    const y = Number(startDate.slice(0, 4));
    const m = Number(startDate.slice(4, 6));
    const d = Number(startDate.slice(6, 8));
    return Math.floor(Date.UTC(y, m - 1, d) / 1000) - UTC_OFFSET_SEC + firstArrSec;
  }
  const localMidnight = Math.floor((vehicleTs + UTC_OFFSET_SEC) / 86400) * 86400 - UTC_OFFSET_SEC;
  const offsetDays = Math.round((vehicleTs - localMidnight - firstArrSec) / 86400);
  return localMidnight + offsetDays * 86400 + firstArrSec;
}

/**
 * Level 3 SQLite-only off-route / not-yet-started / duplicate-ghost check using an already-loaded trip path.
 * Only ever flags vehicles at the trip's first stop_sequence so mid-trip active vehicles have 0% false positives.
 */
export function isOffRouteNotStartedFromPath(
  v: Row,
  path: Row[],
  dayBase: number,
  maxTripSeq: number,
): boolean {
  if (!path.length) return false;
  const currSeq = v.current_stop_sequence != null ? Number(v.current_stop_sequence) : NaN;
  const first = path[0];
  const firstSeq = Number(first.stop_sequence);
  if (!Number.isFinite(currSeq) || !Number.isFinite(firstSeq) || currSeq !== firstSeq) return false;

  // 1. Duplicate-trip ghost: another fresh vehicle on this trip has already progressed past Stop 1.
  if (maxTripSeq > currSeq) return true;

  const lat = Number(v.position?.latitude);
  const lon = Number(v.position?.longitude);
  const firstLat = Number(first.stop_lat);
  const firstLon = Number(first.stop_lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(firstLat) || !Number.isFinite(firstLon)) {
    return false;
  }
  if (haversineMeters(lat, lon, firstLat, firstLon) <= OFF_ROUTE_FIRST_STOP_M) return false;

  const firstArrSec =
    typeof first.arrival_seconds === 'number'
      ? first.arrival_seconds
      : parseTimeSeconds(first.arrival_time);
  const ts = Number(v.timestamp);
  if (!Number.isFinite(firstArrSec) || !Number.isFinite(ts)) return false;

  // 2. Pre-start & away from Stop 1 (parked at depot/layover or deadheading).
  const tStartSec = ts - (dayBase + firstArrSec);
  if (tStartSec < -PRE_START_GRACE_SEC) return true;

  // 3. Post-start stuck & far from ALL stops on trip (protects missed-Stop-1-geofence buses running along the route).
  for (const s of path) {
    const slat = Number(s.stop_lat);
    const slon = Number(s.stop_lon);
    if (
      Number.isFinite(slat) &&
      Number.isFinite(slon) &&
      haversineMeters(lat, lon, slat, slon) <= OFF_ROUTE_NEAREST_STOP_M
    ) {
      return false;
    }
  }
  return true;
}

type FirstStopRow = {
  stop_sequence: number;
  arrival_time: string;
  stop_lat: number;
  stop_lon: number;
};

/**
 * Lazy Level 3 checker for map-vehicles.ts.
 * Skips ~70% of vehicles (currSeq > 1) with zero DB reads, caches Stop 1 per trip_id,
 * and degrades gracefully on minimal test DBs without stop_times/stops tables.
 */
export function createMapOffRouteChecker(db: DatabaseSync) {
  let firstStopStmt: ReturnType<DatabaseSync['prepare']> | null | undefined;
  let tripStopsStmt: ReturnType<DatabaseSync['prepare']> | null | undefined;
  const firstStopCache = new Map<string, FirstStopRow | null>();

  function getFirstStop(tripId: string): FirstStopRow | null {
    if (firstStopCache.has(tripId)) return firstStopCache.get(tripId)!;
    if (firstStopStmt === undefined) {
      try {
        firstStopStmt = db.prepare(
          'SELECT st.stop_sequence,st.arrival_time,s.stop_lat,s.stop_lon FROM stop_times st JOIN stops s ON s.stop_id=st.stop_id WHERE st.trip_id=? ORDER BY st.stop_sequence ASC LIMIT 1',
        );
      } catch {
        firstStopStmt = null;
      }
    }
    if (!firstStopStmt) return null;
    const row = (firstStopStmt.get(tripId) as FirstStopRow | undefined) ?? null;
    firstStopCache.set(tripId, row);
    return row;
  }

  function hasStopWithin(tripId: string, lat: number, lon: number, thresholdM: number): boolean {
    if (tripStopsStmt === undefined) {
      try {
        tripStopsStmt = db.prepare(
          'SELECT s.stop_lat,s.stop_lon FROM stop_times st JOIN stops s ON s.stop_id=st.stop_id WHERE st.trip_id=?',
        );
      } catch {
        tripStopsStmt = null;
      }
    }
    if (!tripStopsStmt) return true; // fail open (never hide if stops unavailable)
    const rows = tripStopsStmt.all(tripId) as Array<{ stop_lat: number; stop_lon: number }>;
    if (!rows.length) return true;
    for (const s of rows) {
      const slat = Number(s.stop_lat);
      const slon = Number(s.stop_lon);
      if (Number.isFinite(slat) && Number.isFinite(slon) && haversineMeters(lat, lon, slat, slon) <= thresholdM) {
        return true;
      }
    }
    return false;
  }

  return function isHiddenMapVehicle(
    v: Row,
    lat: number,
    lon: number,
    ts: number,
    maxTripSeq: number,
  ): boolean {
    const tripId = v.trip?.trip_id;
    const currSeq = v.current_stop_sequence != null ? Number(v.current_stop_sequence) : NaN;
    if (!tripId || !Number.isFinite(currSeq) || currSeq > 1) return false;

    // 1. Duplicate-trip ghost (zero SQLite reads).
    if (maxTripSeq > currSeq) return true;

    const first = getFirstStop(tripId);
    if (!first || Number(first.stop_sequence) !== currSeq) return false;
    const firstLat = Number(first.stop_lat);
    const firstLon = Number(first.stop_lon);
    if (!Number.isFinite(firstLat) || !Number.isFinite(firstLon)) return false;

    if (haversineMeters(lat, lon, firstLat, firstLon) <= OFF_ROUTE_FIRST_STOP_M) return false;

    const firstArrSec = parseTimeSeconds(first.arrival_time);
    if (!Number.isFinite(firstArrSec)) return false;

    // 2. Pre-start & >300m from Stop 1.
    const tStartSec = ts - scheduledStartEpoch(firstArrSec, ts, v.trip?.start_date);
    if (tStartSec < -PRE_START_GRACE_SEC) return true;

    // 3. Post-start stuck & >400m from all stops on the trip.
    return !hasStopWithin(tripId, lat, lon, OFF_ROUTE_NEAREST_STOP_M);
  };
}
