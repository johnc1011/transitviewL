import { forecastHealth } from './forecast-health.js';
import { DatabaseSync } from 'node:sqlite';
import { snapshotStatus } from './realtime-status.js';
import { getSnapshotIndex } from './realtime-snapshot.js';
import { isOffRouteNotStartedFromPath } from './vehicle-filter.js';
import { CONFIG } from './config.js';

const UTC_OFFSET_SEC = CONFIG.city.utcOffsetSeconds;
const VEHICLE_MAX_AGE_SEC = CONFIG.realtime.vehicleMaxAgeSeconds;
const FUTURE_SKEW_SEC = CONFIG.realtime.futureClockSkewSeconds;
const LOOKBACK_SEC = CONFIG.timetable.rollingLookbackMinutes * 60;
const LOOKAHEAD_SEC = CONFIG.timetable.arrivalLookaheadHours * 3600;
const MAX_UPCOMING_ARRIVALS = CONFIG.arrivals.maxUpcomingArrivals;
const SCHED_DUPLICATE_WINDOW_SEC = CONFIG.arrivals.scheduledDuplicateWindowSeconds;
const PASSED_GRACE_SEC = CONFIG.arrivals.passedGraceSeconds;
const NEXT_STOP_GRACE_SEC = CONFIG.arrivals.nextStopGraceSeconds;

type Row = Record<string, any>;
type ServiceDay = { base: number; date: string; services: Set<string> };
const seconds = (s: string | undefined): number => {
  const p = s?.split(':').map(Number);
  return p?.length === 3 && p.every(Number.isFinite) ? p[0] * 3600 + p[1] * 60 + p[2] : NaN;
};
const arrivalSecondsSupport = new WeakMap<DatabaseSync, boolean>();
const serviceDaysCache = new WeakMap<DatabaseSync, { midnight: number; days: ServiceDay[] }>();

function hasArrivalSecondsColumn(db: DatabaseSync): boolean {
  const cached = arrivalSecondsSupport.get(db);
  if (cached !== undefined) return cached;
  const cols = db.prepare('PRAGMA table_info(stop_times)').all() as Row[];
  const supported = cols.some(col => col.name === 'arrival_seconds');
  arrivalSecondsSupport.set(db, supported);
  return supported;
}
const clock = (epoch: number) => new Date((epoch + UTC_OFFSET_SEC) * 1000).toISOString().slice(11, 19);
const dateKey = (epoch: number) => new Date((epoch + UTC_OFFSET_SEC) * 1000).toISOString().slice(0, 10).replaceAll('-', '');

function days(db: DatabaseSync, now: number): ServiceDay[] {
  const midnight = Math.floor((now + UTC_OFFSET_SEC) / 86400) * 86400 - UTC_OFFSET_SEC;
  const cached = serviceDaysCache.get(db);
  if (cached && cached.midnight === midnight) return cached.days;
  const result = [-1, 0, 1].map(offset => {
    const base = midnight + offset * 86400;
    const date = dateKey(base);
    const weekday = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date((base + UTC_OFFSET_SEC) * 1000).getUTCDay()];
    const services = new Set(
      (db.prepare(`SELECT service_id FROM calendar WHERE start_date<=? AND end_date>=? AND ${weekday}=1`).all(date, date) as Row[]).map(r => r.service_id),
    );
    for (const r of db.prepare('SELECT service_id,exception_type FROM calendar_dates WHERE date=?').all(date) as Row[]) {
      if (r.exception_type === 1) services.add(r.service_id);
      else if (r.exception_type === 2) services.delete(r.service_id);
    }
    return { base, date, services };
  });
  serviceDaysCache.set(db, { midnight, days: result });
  return result;
}

function belongs(trip: Row, day: { base: number; date: string }, path: Row[], now: number) {
  if (trip.start_date) return trip.start_date === day.date;
  // Undated descriptors belong to the nearest run, not every service day.
  const start = seconds(path[0]?.arrival_time);
  const end = seconds(path.at(-1)?.arrival_time);
  const middle = (start + end) / 2;
  const localMidnight = Math.floor((now + UTC_OFFSET_SEC) / 86400) * 86400 - UTC_OFFSET_SEC;
  const nearest = Math.round((now - localMidnight - middle) / 86400);
  return dateKey(localMidnight + nearest * 86400) === day.date;
}

type StopUpdateIndex = {
  bySeq: Map<number, { idx: number; item: Row }>;
  byStopId: Map<string, { idx: number; item: Row }>;
};
type StopPrediction = { stop: Row; epoch: number; delay: number | null; skipped: boolean };

function buildUpdateIndex(update: Row | undefined): StopUpdateIndex | null {
  const list = update?.stop_time_update;
  if (!Array.isArray(list) || !list.length) return null;
  const bySeq = new Map<number, { idx: number; item: Row }>();
  const byStopId = new Map<string, { idx: number; item: Row }>();
  for (let idx = 0; idx < list.length; idx++) {
    const x = list[idx];
    if (x.stop_sequence != null) {
      const seq = Number(x.stop_sequence);
      if (!bySeq.has(seq)) bySeq.set(seq, { idx, item: x });
    } else if (x.stop_id != null) {
      if (!byStopId.has(x.stop_id)) byStopId.set(x.stop_id, { idx, item: x });
    }
  }
  return { bySeq, byStopId };
}

function findStopUpdate(index: StopUpdateIndex | null, stop: Row): Row | undefined {
  if (!index) return undefined;
  const seqMatch = index.bySeq.get(stop.stop_sequence);
  const idMatch = index.byStopId.get(stop.stop_id);
  if (seqMatch && idMatch) return seqMatch.idx <= idMatch.idx ? seqMatch.item : idMatch.item;
  return (seqMatch || idMatch)?.item;
}

function eventDelay(event: Row | undefined, schedule: string, base: number): number | null {
  if (event?.delay != null && Number.isFinite(Number(event.delay))) return Number(event.delay);
  if (event?.time != null && Number.isFinite(Number(event.time))) return Number(event.time) - base - seconds(schedule);
  return null;
}

function predictPath(path: Row[], update: Row | undefined, base: number, index: StopUpdateIndex | null): StopPrediction[] {
  let delay: number | null = Number.isFinite(update?.delay) ? update!.delay : null;
  const predictions: StopPrediction[] = new Array(path.length);
  for (let i = 0; i < path.length; i++) {
    const stop = path[i];
    let skipped = false;
    const u = findStopUpdate(index, stop);
    if (u) {
      if (u.schedule_relationship === 2) {
        delay = null; // NO_DATA
      } else if (u.schedule_relationship === 1) {
        skipped = true;
      } else {
        const arrival = eventDelay(u.arrival, stop.arrival_time, base);
        const departure = eventDelay(u.departure, stop.departure_time || stop.arrival_time, base);
        // Preserve the original arrival preference, using departure as a fallback.
        const value = arrival ?? departure;
        if (value !== null) delay = value;
      }
    }
    predictions[i] = { stop, epoch: base + seconds(stop.arrival_time) + (delay ?? 0), delay, skipped };
  }
  return predictions;
}

function targetPrediction(predictions: StopPrediction[], target: Row, update: Row | undefined, base: number) {
  let fallbackDelay: number | null = Number.isFinite(update?.delay) ? update!.delay : null;
  for (let i = 0; i < predictions.length; i++) {
    const entry = predictions[i];
    if (entry.stop.stop_sequence === target.stop_sequence) {
      return { epoch: entry.epoch, delay: entry.delay, skipped: entry.skipped };
    }
    if (entry.stop.stop_sequence > target.stop_sequence) break;
    fallbackDelay = entry.delay;
  }
  return { epoch: base + seconds(target.arrival_time) + (fallbackDelay ?? 0), delay: fallbackDelay, skipped: false };
}

function passed(v: Row | undefined, sequence: number, predicted: number, now: number) {
  if (v?.current_stop_sequence != null) {
    return Number(v.current_stop_sequence) > sequence || (Number(v.current_stop_sequence) === sequence && v.current_status === 1);
  }
  return predicted < now - PASSED_GRACE_SEC;
}

function extended(predictions: StopPrediction[], v: Row | undefined, now: number) {
  const last = predictions.at(-1)!;
  const result: Row = {
    destination_arrival: clock(last.epoch),
    destination_arrival_type: last.delay === null ? 'scheduled' : 'predicted',
    next_stop_name: null,
    next_stop_arrival: null,
    next_stop_arrival_type: null,
  };
  if (v) {
    for (let i = 0; i < predictions.length; i++) {
      const p = predictions[i];
      if (!p.skipped && !passed(v, p.stop.stop_sequence, p.epoch, now) && p.epoch >= now - NEXT_STOP_GRACE_SEC) {
        result.next_stop_name = p.stop.stop_name;
        result.next_stop_arrival = clock(p.epoch);
        result.next_stop_arrival_type = p.delay === null ? 'scheduled' : 'predicted';
        break;
      }
    }
  }
  return result;
}

export function calculateArrivals(
  db: DatabaseSync,
  snapshot: any,
  session: Row,
  now = Math.floor(Date.now() / 1000),
  options?: { skipForecastHealth?: boolean },
) {
  const status = snapshotStatus(snapshot, now).feeds as Record<string, Row>;
  const freshPositions = status.positions.status === 'fresh';
  const freshTrips = status.trips.status === 'fresh';
  const indexed = getSnapshotIndex(snapshot);

  let vehicles: Map<string, Row[]>;
  let updates: Map<string, Row[]>;

  if (indexed) {
    updates = freshTrips ? indexed.tripsByTripId : new Map();
    if (freshPositions) {
      vehicles = new Map();
      // Lazily look up per-trip vehicles only for selected stops unless needed by forecastHealth.
    } else {
      vehicles = new Map();
    }
  } else {
    vehicles = new Map();
    updates = new Map();
    if (freshPositions) {
      for (const e of snapshot.feeds.positions.raw.entity || []) {
        const v = e.vehicle;
        if (!v?.trip?.trip_id || !Number.isFinite(v.position?.latitude) || !Number.isFinite(v.position?.longitude)) continue;
        const timestamp = Number(v.timestamp || snapshot.feeds.positions.feedTimestamp);
        if (now - timestamp > VEHICLE_MAX_AGE_SEC || timestamp > now + FUTURE_SKEW_SEC) continue;
        const list = vehicles.get(v.trip.trip_id) || [];
        list.push({ ...v, id: e.id || v.vehicle?.id, timestamp });
        vehicles.set(v.trip.trip_id, list);
      }
    }
    if (freshTrips) {
      for (const e of snapshot.feeds.trips.raw.entity || []) {
        const u = e.trip_update;
        if (!u?.trip?.trip_id) continue;
        const list = updates.get(u.trip.trip_id) || [];
        list.push(u);
        updates.set(u.trip.trip_id, list);
      }
    }
  }

  const getVehiclesForTrip = (tripId: string): Row[] => {
    if (!freshPositions) return [];
    if (!indexed) return vehicles.get(tripId) || [];
    const cached = vehicles.get(tripId);
    if (cached) return cached;
    const rawList = indexed.positionsByTrip.get(tripId);
    if (!rawList) return [];
    const valid: Row[] = [];
    for (const entry of rawList) {
      if (now - entry.tsArrivals > VEHICLE_MAX_AGE_SEC || entry.tsArrivals > now + FUTURE_SKEW_SEC) continue;
      valid.push({ ...entry.v, id: entry.id, timestamp: entry.tsArrivals });
    }
    vehicles.set(tripId, valid);
    return valid;
  };

  const selectedStops: Row[] = session.stops || [];
  const arrivals: Row[] = [];
  const map = new Map<string, Row>();
  const stopArrivals: Row = {};
  const localMidnight = Math.floor((now + UTC_OFFSET_SEC) / 86400) * 86400 - UTC_OFFSET_SEC;

  if (selectedStops.length > 0) {
    const serviceDays = days(db, now);
    const paths = new Map<string, Row[]>();
    const updateIndexes = new Map<Row, StopUpdateIndex | null>();
    const useArrivalIndex = hasArrivalSecondsColumn(db);
    const stopQuery = db.prepare(useArrivalIndex
      ? `SELECT st.*,t.route_id,t.service_id,t.trip_headsign,t.direction_id,t.shape_id,r.route_short_name,s.stop_name,s.bearing
         FROM stop_times st JOIN trips t ON t.trip_id=st.trip_id JOIN routes r ON r.route_id=t.route_id JOIN stops s ON s.stop_id=st.stop_id
         WHERE st.stop_id=? AND st.arrival_seconds>=? AND st.arrival_seconds<=?`
      : `SELECT st.*,t.route_id,t.service_id,t.trip_headsign,t.direction_id,t.shape_id,r.route_short_name,s.stop_name,s.bearing
         FROM stop_times st JOIN trips t ON t.trip_id=st.trip_id JOIN routes r ON r.route_id=t.route_id JOIN stops s ON s.stop_id=st.stop_id WHERE st.stop_id=?`);
    const pathQuery = db.prepare('SELECT st.*,s.stop_name,s.stop_lat,s.stop_lon FROM stop_times st JOIN stops s ON s.stop_id=st.stop_id WHERE trip_id=? ORDER BY stop_sequence');
    const lastStopQuery = db.prepare(useArrivalIndex
      ? 'SELECT arrival_time, arrival_seconds FROM stop_times WHERE trip_id=? ORDER BY stop_sequence DESC LIMIT 1'
      : 'SELECT arrival_time FROM stop_times WHERE trip_id=? ORDER BY stop_sequence DESC LIMIT 1');
    const lastStopCache = new Map<string, number>();

    for (const selected of selectedStops) {
      const sid = selected.stop_id;
      stopArrivals[sid] = null;
      const legacyRows = useArrivalIndex ? null : (stopQuery.all(sid) as Row[]);
      for (const day of serviceDays) {
        if (!day.services.size) continue;
        const minSec = now - LOOKBACK_SEC - day.base;
        const maxSec = now + LOOKAHEAD_SEC - day.base;
        if (useArrivalIndex && maxSec < 0) continue;
        const rows = useArrivalIndex ? (stopQuery.all(sid, minSec, maxSec) as Row[]) : legacyRows!;
        for (const row of rows) {
          if (!day.services.has(row.service_id)) continue;
          const arrivalSec = typeof row.arrival_seconds === 'number' ? row.arrival_seconds : seconds(row.arrival_time);
          const scheduled = day.base + arrivalSec;
          if (scheduled < now - LOOKBACK_SEC || scheduled > now + LOOKAHEAD_SEC) continue;

          const tripUpdates = updates.get(row.trip_id) || [];
          const tripVehicles = getVehiclesForTrip(row.trip_id);

          // Fast path: purely scheduled trip with no matching realtime vehicle or trip update.
          // Defer last-stop lookup until after sorting/slicing to avoid N+1 full-path queries over the lookahead window.
          const hasPossibleUpdate = tripUpdates.some(u => !u.trip.start_date || u.trip.start_date === day.date);
          const hasPossibleVehicle = tripVehicles.some(v => !v.trip.start_date || v.trip.start_date === day.date);
          if (!hasPossibleUpdate && !hasPossibleVehicle) {
            if (scheduled < now - PASSED_GRACE_SEC) continue;
            arrivals.push({
              id: `sched_${row.trip_id}_${day.date}`,
              trip_id: row.trip_id,
              route: `${row.route_short_name}*`,
              direction_id: row.direction_id,
              ...(row.shape_id ? { shape_id: row.shape_id } : {}),
              destination: row.trip_headsign || 'Unknown',
              target_stop: row.stop_name,
              stop_id: sid,
              scheduled_arrival: clock(scheduled),
              predicted_arrival: clock(scheduled),
              predicted_seconds_int: scheduled - localMidnight,
              predicted_epoch: scheduled,
              is_active: false,
              prediction_type: 'scheduled',
              bearing: row.bearing,
              destination_arrival: null,
              destination_arrival_type: 'scheduled',
              next_stop_name: null,
              next_stop_arrival: null,
              next_stop_arrival_type: null,
              _route: row.route_id,
              _dayBase: day.base,
            });
            continue;
          }

          let path = paths.get(row.trip_id);
          if (!path) {
            path = pathQuery.all(row.trip_id) as Row[];
            paths.set(row.trip_id, path);
          }
          if (!path.length) continue;

          const matching = tripUpdates.filter(u => belongs(u.trip, day, path!, now));
          if (matching.some(u => u.trip.schedule_relationship === 3 || u.trip.schedule_relationship === 7)) continue;
          const rawPositioned = tripVehicles.filter(v => belongs(v.trip, day, path!, now));
          let maxTripSeq = -Infinity;
          for (const v of rawPositioned) {
            const seq = v.current_stop_sequence != null ? Number(v.current_stop_sequence) : NaN;
            if (Number.isFinite(seq) && seq > maxTripSeq) maxTripSeq = seq;
          }
          const positioned = rawPositioned.filter(v => !isOffRouteNotStartedFromPath(v, path!, day.base, maxTripSeq));

          for (const v of positioned.length ? positioned : [undefined]) {
            const physical = v?.vehicle?.id;
            const update =
              matching.find(u => physical && u.vehicle?.id === physical) ||
              matching.find(u => !u.vehicle?.id) ||
              (!v && matching.length === 1 ? matching[0] : undefined);
            let updateIndex: StopUpdateIndex | null = null;
            if (update) {
              if (updateIndexes.has(update)) updateIndex = updateIndexes.get(update)!;
              else {
                updateIndex = buildUpdateIndex(update);
                updateIndexes.set(update, updateIndex);
              }
            }
            const predictions = predictPath(path, update, day.base, updateIndex);
            const p = targetPrediction(predictions, row, update, day.base);
            if (p.skipped) continue;
            const isPassed = passed(v, row.stop_sequence, p.epoch, now);
            if ((!v && isPassed) || (v && !isPassed && p.epoch < now - VEHICLE_MAX_AGE_SEC)) continue;
            const item: Row = {
              id: v?.id || `sched_${row.trip_id}_${day.date}`,
              trip_id: row.trip_id,
              route: v ? row.route_short_name : `${row.route_short_name}*`,
              direction_id: row.direction_id,
              ...(row.shape_id ? { shape_id: row.shape_id } : {}),
              destination: row.trip_headsign || 'Unknown',
              target_stop: row.stop_name,
              stop_id: sid,
              scheduled_arrival: clock(scheduled),
              predicted_arrival: clock(p.epoch),
              predicted_seconds_int: p.epoch - localMidnight,
              predicted_epoch: p.epoch,
              is_active: !!v,
              prediction_type: p.delay === null ? 'scheduled' : 'predicted',
              bearing: row.bearing,
              ...extended(predictions, v, now),
            };
            if (!isPassed) {
              arrivals.push({ ...item, _route: row.route_id });
            }
            if (v) {
              const existing = map.get(item.id);
              const current = path.find(s => s.stop_sequence === Number(v.current_stop_sequence));
              if (!existing || (!isPassed && existing._passed) || (isPassed === existing._passed && item.predicted_epoch < existing.predicted_epoch)) {
                map.set(item.id, {
                  ...item,
                  _passed: isPassed,
                  lat: v.position.latitude,
                  lon: v.position.longitude,
                  timestamp: v.timestamp,
                  vehicle_id_vp: physical,
                  vehicle_label_vp: v.vehicle?.label,
                  trip_id_vp: row.trip_id,
                  stop_id_vp: v.stop_id,
                  current_stop_sequence_vp: v.current_stop_sequence,
                  current_status_vp: v.current_status,
                  timestamp_vp: v.timestamp,
                  latitude_vp: v.position.latitude,
                  longitude_vp: v.position.longitude,
                  bearing_vp: v.position.bearing,
                  speed_vp: v.position.speed,
                  odometer_vp: v.position.odometer,
                  occupancy_status_vp: v.occupancy_status,
                  congestion_level_vp: v.congestion_level,
                  arrival_delay_tu: p.delay,
                  stop_name_vp: current?.stop_name,
                  sched_arr_vp: current?.arrival_time,
                  sched_dep_vp: current?.departure_time,
                });
              }
            }
          }
        }
      }
    }

    arrivals.sort((a, b) => a.predicted_epoch - b.predicted_epoch || String(a.id).localeCompare(String(b.id)));

    // Index active arrivals by (route, direction, stop) for O(1) scheduled-duplicate suppression.
    const activeByKey = new Map<string, number[]>();
    for (const a of arrivals) {
      if (!a.is_active) continue;
      const key = `${a._route}\0${a.direction_id}\0${a.stop_id}`;
      let list = activeByKey.get(key);
      if (!list) {
        list = [];
        activeByKey.set(key, list);
      }
      list.push(a.predicted_epoch);
    }

    const filtered = arrivals.filter(a => {
      if (a.is_active) return true;
      const key = `${a._route}\0${a.direction_id}\0${a.stop_id}`;
      const epochs = activeByKey.get(key);
      if (!epochs) return true;
      return !epochs.some(ep => Math.abs(ep - a.predicted_epoch) <= SCHED_DUPLICATE_WINDOW_SEC);
    });

    const populateDestination = (item: Row) => {
      if (item._dayBase === undefined) return;
      let lastSec = lastStopCache.get(item.trip_id);
      if (lastSec === undefined) {
        const lastRow = lastStopQuery.get(item.trip_id) as Row | undefined;
        lastSec = typeof lastRow?.arrival_seconds === 'number' ? lastRow.arrival_seconds : seconds(lastRow?.arrival_time);
        lastStopCache.set(item.trip_id, lastSec);
      }
      if (Number.isFinite(lastSec)) {
        item.destination_arrival = clock(item._dayBase + lastSec);
      }
    };

    for (const a of filtered) {
      if (a.predicted_epoch >= now && !stopArrivals[a.stop_id]) {
        populateDestination(a);
        const { _route, _dayBase, ...item } = a;
        stopArrivals[a.stop_id] = { ...item, time: a.predicted_arrival, scheduled: a.scheduled_arrival };
      }
    }

    const seen = new Set<string>();
    const next: Row[] = [];
    for (const a of filtered) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      populateDestination(a);
      const { _route, _dayBase, ...clean } = a;
      next.push(clean);
      if (next.length >= MAX_UPCOMING_ARRIVALS) break;
    }

    const healthPositions = indexed && freshPositions ? indexed.positionsByTrip : vehicles;
    const forecast_health = options?.skipForecastHealth
      ? 'unknown'
      : forecastHealth(db, now, healthPositions, updates, freshPositions, freshTrips);

    return {
      forecast_health,
      vehicle_positions: [...map.values()]
        .map(({ _passed, ...v }) => ({ ...v, approaching_selected_stop: !_passed }) as Row)
        .sort((a, b) => String(a.id).localeCompare(String(b.id))),
      next_five_arrivals: next,
      stop_arrivals: stopArrivals,
    };
  }

  const healthPositions = indexed && freshPositions ? indexed.positionsByTrip : vehicles;
  const forecast_health = options?.skipForecastHealth
    ? 'unknown'
    : forecastHealth(db, now, healthPositions, updates, freshPositions, freshTrips);
  return { forecast_health, vehicle_positions: [], next_five_arrivals: [], stop_arrivals: stopArrivals };
}

export function vehicleInfo(db: DatabaseSync, snapshot: any, id: string, now = Math.floor(Date.now() / 1000)) {
  const indexed = getSnapshotIndex(snapshot);
  let e: Row | undefined;
  if (indexed) {
    e = indexed.positionsById.get(id);
  } else {
    const entries = snapshot?.feeds?.positions?.raw?.entity || [];
    e = entries.find((entry: Row) => entry.vehicle?.vehicle?.id === id || entry.id === id);
  }
  if (!e) return { status: 'ok', snapshot_data: null, vehicle: null };
  const v = e.vehicle;
  const current = db.prepare('SELECT st.*,s.stop_name FROM stop_times st JOIN stops s ON st.stop_id=s.stop_id WHERE st.trip_id=? AND st.stop_sequence=?')
    .get(v.trip?.trip_id || '', Number(v.current_stop_sequence ?? -1)) as Row | undefined;
  const freshness = snapshotStatus(snapshot, now).feeds as Record<string, Row>;
  return {
    status: 'ok',
    snapshot_data: {
      record_source: 'current_feed',
      vehicle_id: v.vehicle?.id,
      trip_id: v.trip?.trip_id,
      stop_name: current?.stop_name,
      stop_id: current?.stop_id || v.stop_id,
      stop_sequence: v.current_stop_sequence,
      current_status: ['INCOMING_AT', 'STOPPED_AT', 'IN_TRANSIT_TO'][v.current_status ?? 2],
      scheduled_arrival_time: current?.arrival_time,
      scheduled_departure_time: current?.departure_time,
      position_time: Number.isFinite(Number(v.timestamp)) && Number.isFinite(new Date(Number(v.timestamp) * 1000).getTime())
        ? new Date(Number(v.timestamp) * 1000).toISOString()
        : null,
      feed_status: freshness.positions.status,
    },
    vehicle: { ...v, entity_id: e.id, current_stop: current || null },
    freshness,
  };
}
