import { DatabaseSync } from 'node:sqlite';
import { feedFreshness } from './realtime-status.js';
import { getSnapshotIndex } from './realtime-snapshot.js';
import { createMapOffRouteChecker } from './vehicle-filter.js';
import { CONFIG } from './config.js';

type Row = Record<string, any>;
export type MapViewport = { south: number; west: number; north: number; east: number };
type SelectedVehicleRow = Row;
type MapVehicleRow = Row & {
  id: string;
  lat: number;
  lon: number;
  timestamp: number;
  mode: 'bus' | 'train' | 'ferry';
  approaching_selected_stop: boolean;
  position_expires_at: number;
};
export type MapRoute = { route_short_name: string; route_type: number };
type RouteLookup = (trip: { trip_id?: string; route_id?: string }) => Row | undefined;
type OffRouteFilter = (v: Row, lat: number, lon: number, ts: number, maxTripSeq: number) => boolean;

const MAX_MAP_VEHICLES = CONFIG.map.maxVehicles;
const VEHICLE_MAX_AGE_SEC = CONFIG.realtime.vehicleMaxAgeSeconds;
const FUTURE_SKEW_SEC = CONFIG.realtime.futureClockSkewSeconds;
const STALE_AFTER_SEC = CONFIG.realtime.staleAfterSeconds;
const MODE_BY_TYPE: Record<number, 'train' | 'bus' | 'ferry'> = { 2: 'train', 3: 'bus', 4: 'ferry' };

export function parseMapRequest(params: URLSearchParams): MapViewport | null {
  const names = ['showAll', 'south', 'west', 'north', 'east'];
  if (names.every(n => !params.has(n))) return null;
  if (names.some(n => params.getAll(n).length !== 1) || params.get('showAll') !== '1') {
    throw new Error('Invalid viewport');
  }
  return parseViewportBounds(params);
}

export function parseOptionalViewport(params: URLSearchParams): MapViewport | null {
  const names = ['south', 'west', 'north', 'east'];
  if (names.every(n => !params.has(n))) return null;
  if (names.some(n => params.getAll(n).length !== 1)) {
    throw new Error('Invalid viewport');
  }
  return parseViewportBounds(params);
}

function parseViewportBounds(params: URLSearchParams): MapViewport {
  const names = ['south', 'west', 'north', 'east'];
  const values = names.map(n => {
    const s = params.get(n)!;
    return s.trim() ? Number(s) : NaN;
  });
  const [south, west, north, east] = values;
  if (
    !values.every(Number.isFinite) ||
    south < -90 || north > 90 || south >= north ||
    west < -180 || west > 180 || east < -180 || east > 180 || west === east
  ) {
    throw new Error('Invalid viewport');
  }
  return { south, west, north, east };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildMapVehicles(
  db: DatabaseSync,
  snapshot: any,
  selectedVehicles: SelectedVehicleRow[],
  viewport: MapViewport,
  now: number,
): MapVehicleRow[] {
  if (feedFreshness(snapshot?.feeds?.positions, now) !== 'fresh') return [];
  const trip = db.prepare(
    'SELECT t.route_id,t.trip_headsign,t.direction_id,t.shape_id,r.route_short_name,r.route_type FROM trips t JOIN routes r ON r.route_id=t.route_id WHERE t.trip_id=?',
  );
  const route = db.prepare('SELECT route_short_name,route_type FROM routes WHERE route_id=?');
  const isHidden = createMapOffRouteChecker(db);
  return collectMapVehicles(
    snapshot,
    selectedVehicles,
    viewport,
    now,
    v => (v.trip_id ? trip.get(v.trip_id) : undefined) || (v.route_id ? route.get(v.route_id) : undefined),
    isHidden,
  );
}

export function buildStartupMapVehicles(
  snapshot: unknown,
  routes: ReadonlyMap<string, MapRoute>,
  now: number,
  viewport: MapViewport | null = null,
): MapVehicleRow[] {
  return collectMapVehicles(
    snapshot,
    [],
    viewport,
    now,
    trip => (trip.route_id ? routes.get(trip.route_id) : undefined),
    (v, _lat, _lon, _ts, maxTripSeq) => {
      const currSeq = v.current_stop_sequence != null ? Number(v.current_stop_sequence) : NaN;
      return Boolean(v.trip?.trip_id) && Number.isFinite(currSeq) && currSeq <= 1 && maxTripSeq > currSeq;
    },
  );
}

function collectMapVehicles(
  snapshot: any,
  selectedVehicles: SelectedVehicleRow[],
  viewport: MapViewport | null,
  now: number,
  lookup: RouteLookup,
  isHidden?: OffRouteFilter,
): MapVehicleRow[] {
  const feed = snapshot?.feeds?.positions;
  if (feedFreshness(feed, now) !== 'fresh') return [];

  const chosen = new Map<string, { v: Row; physical: string; entity: string; key: string; lat: number; lon: number; ts: number }>();
  const indexed = getSnapshotIndex(snapshot);

  if (indexed) {
    for (const entry of indexed.validPositions) {
      const ts = entry.tsMap;
      if (now - ts > VEHICLE_MAX_AGE_SEC || ts > now + FUTURE_SKEW_SEC) continue;
      const prev = chosen.get(entry.key);
      if (!prev || ts > prev.ts || (ts === prev.ts && cmp(entry.entityId, prev.entity) < 0)) {
        chosen.set(entry.key, {
          v: entry.v,
          physical: entry.physical,
          entity: entry.entityId,
          key: entry.key,
          lat: entry.lat,
          lon: entry.lon,
          ts,
        });
      }
    }
  } else {
    for (const e of feed.raw.entity || []) {
      const v = e.vehicle;
      const physical = String(v?.vehicle?.id || '');
      const entity = String(e.id || '');
      const key = physical || entity;
      const lat = v?.position?.latitude;
      const lon = v?.position?.longitude;
      const ts = Number(v?.timestamp ?? feed.feedTimestamp);
      if (
        !key ||
        !Number.isFinite(lat) || lat < -90 || lat > 90 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        !Number.isFinite(ts) || now - ts > VEHICLE_MAX_AGE_SEC || ts > now + FUTURE_SKEW_SEC
      ) continue;
      const prev = chosen.get(key);
      if (!prev || ts > prev.ts || (ts === prev.ts && cmp(entity, prev.entity) < 0)) {
        chosen.set(key, { v, physical, entity, key, lat, lon, ts });
      }
    }
  }

  // Track highest active stop_sequence per trip across all fresh vehicles for duplicate-trip ghost detection.
  const maxSeqByTrip = new Map<string, number>();
  for (const x of chosen.values()) {
    const tid = x.v.trip?.trip_id;
    const seq = x.v.current_stop_sequence != null ? Number(x.v.current_stop_sequence) : NaN;
    if (tid && Number.isFinite(seq)) {
      const prev = maxSeqByTrip.get(tid);
      if (prev === undefined || seq > prev) maxSeqByTrip.set(tid, seq);
    }
  }

  const selected = new Map<string, SelectedVehicleRow[]>();
  const reservedSelectedIds = new Set<string>();
  for (const s of selectedVehicles) {
    const k = String(s.vehicle_id_vp || s.id);
    const a = selected.get(k) || [];
    a.push(s);
    selected.set(k, a);
    if (s.id != null) reservedSelectedIds.add(String(s.id));
  }

  const centerLat = viewport ? (viewport.south + viewport.north) / 2 : 0;
  const width = viewport ? ((viewport.east - viewport.west + 360) % 360 || 360) : 0;
  const centerLon = viewport ? ((viewport.west + width / 2 + 540) % 360) - 180 : 0;
  const rad = Math.PI / 180;
  const cosCenterLat = viewport ? Math.cos(centerLat * rad) : 1;

  // Filter after deduplication, then compute priority and distance BEFORE doing SQLite metadata lookups
  // so zoomed-out viewports stop at MAX_MAP_VEHICLES instead of querying every vehicle in the region.
  const candidates: Array<{
    x: { v: Row; physical: string; entity: string; key: string; lat: number; lon: number; ts: number };
    rows: SelectedVehicleRow[];
    approaching: boolean;
    isSelected: boolean;
    distance: number;
  }> = [];

  for (const x of chosen.values()) {
    if (viewport) {
      if (x.lat < viewport.south || x.lat > viewport.north) continue;
      const inLon = viewport.west <= viewport.east
        ? x.lon >= viewport.west && x.lon <= viewport.east
        : x.lon >= viewport.west || x.lon <= viewport.east;
      if (!inLon) continue;
    }
    const rows = selected.get(x.key) || [];
    const approaching = rows.some(r => r.approaching_selected_stop);
    let distance = 0;
    if (viewport) {
      const dlat = (x.lat - centerLat) * rad;
      const dlon = (x.lon - centerLon) * rad;
      distance = 2 * Math.asin(Math.min(1, Math.sqrt(Math.sin(dlat / 2) ** 2 + cosCenterLat * Math.cos(x.lat * rad) * Math.sin(dlon / 2) ** 2)));
    }
    candidates.push({ x, rows, approaching, isSelected: rows.length > 0, distance });
  }

  candidates.sort((a, b) =>
    Number(b.approaching) - Number(a.approaching) ||
    a.distance - b.distance ||
    Number(b.isSelected) - Number(a.isSelected) ||
    cmp(a.x.key, b.x.key),
  );

  const result: MapVehicleRow[] = [];
  const ids = new Set<string>();
  const feedLimit = Math.min(Number(feed.feedTimestamp) + STALE_AFTER_SEC, Number(feed.lastSuccessfulCheck) + STALE_AFTER_SEC);

  for (const { x, rows, approaching, isSelected } of candidates) {
    if (viewport && result.length >= MAX_MAP_VEHICLES) break;
    let s: SelectedVehicleRow | undefined;
    if (rows.length > 0) {
      rows.sort((a, b) =>
        Number(b.approaching_selected_stop) - Number(a.approaching_selected_stop) ||
        (Number(a.predicted_epoch || Infinity) - Number(b.predicted_epoch || Infinity)) ||
        cmp(String(a.id), String(b.id)),
      );
      s = rows[0];
    }
    const id = String(s?.id || x.entity || x.physical);
    if (ids.has(id)) continue;
    if (!isSelected && reservedSelectedIds.has(id)) continue;

    const v = x.v;
    const tid = v.trip?.trip_id;
    const maxTripSeq = tid ? (maxSeqByTrip.get(tid) ?? -Infinity) : -Infinity;
    const rt = v.trip && lookup(v.trip);
    const mode = MODE_BY_TYPE[Number(rt?.route_type)];
    if (!mode) continue;
    if (isHidden && isHidden(v, x.lat, x.lon, x.ts, maxTripSeq)) continue;

    ids.add(id);
    const shapeId = s?.shape_id || rt?.shape_id;
    result.push({
      ...s,
      id,
      lat: x.lat,
      lon: x.lon,
      timestamp: x.ts,
      mode,
      approaching_selected_stop: approaching,
      position_expires_at: Math.min(x.ts + VEHICLE_MAX_AGE_SEC, feedLimit),
      route: s?.route || rt?.route_short_name,
      destination: s?.destination || rt?.trip_headsign,
      direction_id: s?.direction_id ?? rt?.direction_id ?? v.trip?.direction_id,
      ...(shapeId ? { shape_id: shapeId } : {}),
      vehicle_id_vp: x.physical || undefined,
      trip_id_vp: v.trip?.trip_id,
    });
  }

  return result;
}
