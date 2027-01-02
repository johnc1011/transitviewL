import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as api from '../backend-build/map-vehicles.js';
const now = 100000;
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(
    `CREATE TABLE routes(route_id TEXT,route_short_name TEXT,route_type INTEGER);
     CREATE TABLE trips(trip_id TEXT,route_id TEXT,trip_headsign TEXT,direction_id INTEGER,shape_id TEXT);
     INSERT INTO routes VALUES ('b','42',3),('t','T',2),('f','F',4);
     INSERT INTO trips VALUES ('tb','b','Town',0,NULL),('tt','t','City',1,NULL);`,
  );
  return db;
}
const bounds = { south: -28, west: 152, north: -27, east: 154 };
function entity(id, route = 'b', lat = -27.5, lon = 153, timestamp = now) {
  return {
    id,
    vehicle: {
      trip: { route_id: route },
      vehicle: { id: 'v' + id },
      position: { latitude: lat, longitude: lon },
      timestamp,
    },
  };
}
function snapshot(entities) {
  return {
    feeds: {
      positions: { raw: { entity: entities }, feedTimestamp: now, lastSuccessfulCheck: now },
      trips: {},
    },
  };
}

test('only deduplicated in-viewport vehicles trigger trip or route metadata reads', () => {
  for (const viewport of [bounds, { south: -28, north: -27, west: 170, east: -170 }]) {
    const db = fixture(),
      reads = [];
    const countedDb = {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          get(id) {
            reads.push(id);
            return statement.get(id);
          },
        };
      },
    };
    const insideLon = viewport.west === 170 ? 179 : 153;
    const tripVehicle = entity('trip', 'b', -27.5, insideLon);
    tripVehicle.vehicle.trip = { trip_id: 'tb' };
    const older = entity('older', 'b', -27.5, insideLon, now - 1);
    const newer = entity('newer', 'b', -20, insideLon);
    newer.vehicle.vehicle.id = older.vehicle.vehicle.id;
    const outside = Array.from({ length: 1000 }, (_, i) =>
      entity('outside' + i, 'b', -20, insideLon),
    );
    const entries = [
      tripVehicle,
      entity('edge', 'f', viewport.south, viewport.west),
      older,
      newer,
      ...outside,
    ];
    const result = api.buildMapVehicles(countedDb, snapshot(entries), [], viewport, now);
    assert.deepEqual(
      result.map((v) => v.id),
      ['trip', 'edge'],
    );
    assert.equal(reads.length, 2, 'only the two visible vehicles should query metadata');
    assert.deepEqual(reads.sort(), ['f', 'tb'], 'off-screen vehicles must not query metadata');
    db.close();
  }
});
test('validates optional viewport and rejects duplicates and invalid fields', () => {
  assert.equal(typeof api.parseMapRequest, 'function');
  assert.equal(api.parseMapRequest(new URLSearchParams()), null);
  assert.deepEqual(
    api.parseMapRequest(new URLSearchParams('showAll=1&south=-28&west=152&north=-27&east=154')),
    bounds,
  );
  for (const q of [
    'showAll=1',
    'showAll=1&south=-28&south=-29&west=152&north=-27&east=154',
    'showAll=0&south=-28&west=152&north=-27&east=154',
  ])
    assert.throws(() => api.parseMapRequest(new URLSearchParams(q)));
});
test('classifies, deduplicates before filtering, prioritizes and caps', () => {
  const db = fixture();
  const entries = [
    entity('old', 'b'),
    entity('new', 'b', -20),
    ...Array.from({ length: 105 }, (_, i) =>
      entity(String(i), i % 3 === 0 ? 't' : i % 3 === 1 ? 'b' : 'f', -27.5, 153 + i / 10000),
    ),
  ];
  entries[1].vehicle.vehicle.id = entries[0].vehicle.vehicle.id;
  entries[1].vehicle.timestamp = now + 1;
  const selected = [{ id: '104', vehicle_id_vp: 'v104', approaching_selected_stop: true }];
  const out = api.buildMapVehicles(db, snapshot(entries), selected, bounds, now);
  assert.equal(out.length, 100);
  assert.equal(out[0].id, '104');
  assert.equal(out[0].approaching_selected_stop, true);
  assert.ok(!out.some((x) => x.id === 'old'));
  assert.deepEqual(new Set(out.map((x) => x.mode)), new Set(['train', 'bus', 'ferry']));
  db.close();
});
test('stale feeds and invalid positions are excluded', () => {
  const db = fixture();
  const s = snapshot([
    entity('bad', 'b', NaN),
    entity('old', 'b', -27.5, 153, now - 201),
    entity('future', 'b', -27.5, 153, now + 61),
    entity('ok'),
  ]);
  assert.deepEqual(
    api.buildMapVehicles(db, s, [], bounds, now).map((x) => x.id),
    ['ok'],
  );
  s.feeds.positions.feedTimestamp = now - 181;
  assert.equal(api.buildMapVehicles(db, s, [], bounds, now).length, 0);
  db.close();
});

test('selected marker wins a public ID collision and wrapped bounds work', () => {
  const db = fixture();
  const a = entity('collision', 'b', -27.5, 179),
    b = entity('other', 't', -27.5, -179);
  const rows = api.buildMapVehicles(
    db,
    snapshot([a, b]),
    [{ id: 'collision', vehicle_id_vp: 'vother', approaching_selected_stop: true }],
    { south: -28, north: -27, west: 170, east: -170 },
    now,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].approaching_selected_stop, true);
  assert.equal(rows[0].mode, 'train');
  db.close();
});
test('explicit nonfinite and zero timestamps do not become fresh', () => {
  const db = fixture();
  const s = snapshot([entity('zero', 'b', -27.5, 153, 0), entity('nan', 'b', -27.5, 153, NaN)]);
  assert.equal(api.buildMapVehicles(db, s, [], bounds, now).length, 0);
  db.close();
});
test('priority, age boundary, deduplication and order are deterministic', () => {
  const db = fixture();
  const v = Array.from({ length: 102 }, (_, i) =>
    entity(String(i).padStart(3, '0'), 'b', -27.5, 153 + i / 10000, now - 200),
  );
  const selected = v.map((x) => ({
    id: x.id,
    vehicle_id_vp: x.vehicle.vehicle.id,
    approaching_selected_stop: true,
    predicted_epoch: now,
  }));
  const a = api.buildMapVehicles(db, snapshot(v), selected, bounds, now);
  const b = api.buildMapVehicles(db, snapshot([...v].reverse()), selected, bounds, now);
  assert.equal(a.length, 100);
  assert.deepEqual(
    a.map((x) => x.id),
    b.map((x) => x.id),
  );
  assert.equal(a[0].timestamp, now - 200);
  assert.equal(a[0].position_expires_at, now);
  db.close();
});
test('selected physical records preserve the earliest approaching stop', () => {
  const db = fixture();
  const selected = [
    { id: 'passed', vehicle_id_vp: 'v1', approaching_selected_stop: false, predicted_epoch: 1 },
    { id: 'later', vehicle_id_vp: 'v1', approaching_selected_stop: true, predicted_epoch: 3 },
    { id: 'early', vehicle_id_vp: 'v1', approaching_selected_stop: true, predicted_epoch: 2 },
  ];
  const [v] = api.buildMapVehicles(db, snapshot([entity('1')]), selected, bounds, now);
  assert.equal(v.id, 'early');
  assert.equal(v.approaching_selected_stop, true);
  db.close();
});
test('route-only records, unclassified records and identities', () => {
  const db = fixture();
  const missing = entity('unknown', 'z');
  const noid = entity('', 'b');
  noid.vehicle.vehicle = {};
  const result = api.buildMapVehicles(
    db,
    snapshot([entity('valid', 'f'), missing, noid]),
    [],
    bounds,
    now,
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].mode, 'ferry');
  db.close();
});

test('startup positions use only fresh vehicle data and the route index', () => {
  const routes = new Map([
    ['b', { route_short_name: '42', route_type: 3 }],
    ['t', { route_short_name: 'T', route_type: 2 }],
  ]);
  const older = entity('older');
  const newer = entity('newer', 't', -26, 153, now + 1);
  newer.vehicle.vehicle.id = older.vehicle.vehicle.id;
  const sample = snapshot([older, newer, entity('bus'), entity('unmatched', 'z')]);
  const positions = api.buildStartupMapVehicles(sample, routes, now);
  assert.deepEqual(
    positions.map((v) => [v.id, v.route, v.mode]),
    [
      ['bus', '42', 'bus'],
      ['newer', 'T', 'train'],
    ],
  );
  assert.ok(
    positions.every((v) => !v.approaching_selected_stop && v.position_expires_at === now + 180),
  );
  const scoped = api.buildStartupMapVehicles(sample, routes, now, bounds);
  assert.deepEqual(
    scoped.map((v) => v.id),
    ['bus'],
  );
  sample.feeds.positions.lastSuccessfulCheck = now - 181;
  assert.deepEqual(api.buildStartupMapVehicles(sample, routes, now), []);
});

test('zoomed-out viewport stops querying SQLite after MAX_MAP_VEHICLES instead of scanning entire fleet', () => {
  const db = fixture();
  let reads = 0;
  const countedDb = {
    prepare(sql) {
      const st = db.prepare(sql);
      return {
        get(id) {
          reads++;
          return st.get(id);
        },
      };
    },
  };
  const entries = Array.from({ length: 400 }, (_, i) =>
    entity('v' + String(i).padStart(3, '0'), 'b', -27.5, 153 + i / 10000),
  );
  const result = api.buildMapVehicles(countedDb, snapshot(entries), [], bounds, now);
  assert.equal(result.length, 100);
  assert.equal(
    reads,
    100,
    'must stop querying SQLite once 100 nearest classified vehicles are collected',
  );
  db.close();
});

test('Level 3 filter hides pre-start off-route, post-start stuck, and duplicate-trip ghosts while keeping valid buses', () => {
  const db = new DatabaseSync(':memory:');
  // Brisbane 16:48:00 on 2026-10-28 = 2026-10-28T06:48:00Z
  const brisNow = Date.parse('2026-10-28T06:48:00Z') / 1000;
  db.exec(`
  CREATE TABLE routes(route_id TEXT,route_short_name TEXT,route_type INTEGER);
  CREATE TABLE trips(trip_id TEXT,route_id TEXT,trip_headsign TEXT,direction_id INTEGER,shape_id TEXT);
  CREATE TABLE stops(stop_id TEXT,stop_name TEXT,stop_lat REAL,stop_lon REAL);
  CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT,stop_sequence INTEGER,arrival_time TEXT);
  INSERT INTO routes VALUES ('r1','130',3);
  INSERT INTO trips VALUES
   ('t_pre_far','r1','City',0,NULL),
   ('t_pre_near','r1','City',0,NULL),
   ('t_stuck','r1','City',0,NULL),
   ('t_geofence','r1','City',0,NULL),
   ('t_dup','r1','City',0,NULL),
   ('t_double_active','r1','City',0,NULL),
   ('t_overnight','r1','City',0,NULL);
  INSERT INTO stops VALUES
   ('s1','Start',-27.5000,153.0000),
   ('s2','Mid',-27.5200,153.0000),
   ('s3','End',-27.5400,153.0000);
  INSERT INTO stop_times VALUES
   ('t_pre_far','s1',1,'17:10:00'),('t_pre_far','s2',2,'17:20:00'),
   ('t_pre_near','s1',1,'17:10:00'),('t_pre_near','s2',2,'17:20:00'),
   ('t_stuck','s1',1,'16:10:00'),('t_stuck','s2',2,'16:20:00'),
   ('t_geofence','s1',1,'16:35:00'),('t_geofence','s2',2,'16:45:00'),('t_geofence','s3',3,'16:55:00'),
   ('t_dup','s1',1,'16:30:00'),('t_dup','s2',2,'16:45:00'),
   ('t_double_active','s1',1,'16:20:00'),('t_double_active','s2',2,'16:35:00'),('t_double_active','s3',3,'16:50:00'),
   ('t_overnight','s1',1,'24:30:00'),('t_overnight','s2',2,'24:45:00');
 `);
  const vp = (id, tripId, lat, lon, seq, ts = brisNow) => ({
    id,
    vehicle: {
      trip: { trip_id: tripId, route_id: 'r1' },
      vehicle: { id: 'v_' + id },
      position: { latitude: lat, longitude: lon },
      current_stop_sequence: seq,
      current_status: 2,
      timestamp: ts,
    },
  });
  const entries = [
    vp('pre_far', 't_pre_far', -27.46, 153.0, 1), // ~4.4 km from s1, 22m before start -> HIDE
    vp('pre_near', 't_pre_near', -27.5003, 153.0, 1), // ~33m from s1, 22m before start -> KEEP
    vp('stuck_ghost', 't_stuck', -27.45, 153.05, 1), // ~7.4 km off all stops, +38m after start -> HIDE
    vp('missed_geofence', 't_geofence', -27.5204, 153.0, 1), // ~2.2 km from s1, +13m after start, 44m from s2 -> KEEP!
    vp('dup_ghost', 't_dup', -27.5001, 153.0, 1), // seq=1 while dup_active is at seq=2 -> HIDE
    vp('dup_active', 't_dup', -27.52, 153.0, 2), // active peer -> KEEP
    vp('double_a', 't_double_active', -27.52, 153.0, 2), // both >1 (like Route 196) -> KEEP
    vp('double_b', 't_double_active', -27.539, 153.0, 3), // both >1 -> KEEP
  ];
  const snap = {
    feeds: {
      positions: { raw: { entity: entries }, feedTimestamp: brisNow, lastSuccessfulCheck: brisNow },
      trips: {},
    },
  };
  const shown = api
    .buildMapVehicles(db, snap, [], bounds, brisNow)
    .map((v) => v.id)
    .sort();
  assert.deepEqual(shown, ['double_a', 'double_b', 'dup_active', 'missed_geofence', 'pre_near']);

  // Startup map vehicles (no SQLite) still suppress duplicate-trip ghosts
  const routes = new Map([['r1', { route_short_name: '130', route_type: 3 }]]);
  const startupIds = api.buildStartupMapVehicles(snap, routes, brisNow, bounds).map((v) => v.id);
  assert.ok(!startupIds.includes('dup_ghost'), 'startup view must suppress duplicate-trip ghost');
  assert.ok(startupIds.includes('dup_active'));

  // Overnight 24:30:00 trip checked at 00:15 next morning (15 min before start, >300m away) -> HIDE
  const overnightNow = Date.parse('2026-10-28T14:15:00Z') / 1000; // Brisbane 00:15 on Oct 29
  const overnightSnap = {
    feeds: {
      positions: {
        raw: { entity: [vp('night_pre', 't_overnight', -27.46, 153.0, 1, overnightNow)] },
        feedTimestamp: overnightNow,
        lastSuccessfulCheck: overnightNow,
      },
      trips: {},
    },
  };
  assert.deepEqual(api.buildMapVehicles(db, overnightSnap, [], bounds, overnightNow), []);
  db.close();
});
