import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as api from '../backend-build/arrivals.js';
const now = Date.parse('2026-10-28T00:00:00Z') / 1000; // Brisbane 10:00
function fixture(time = '10:05:00') {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE stops(stop_id TEXT,stop_name TEXT,stop_lat REAL,stop_lon REAL,bearing REAL);
 CREATE TABLE routes(route_id TEXT,route_short_name TEXT);
 CREATE TABLE trips(trip_id TEXT,route_id TEXT,service_id TEXT,trip_headsign TEXT,direction_id INTEGER,shape_id TEXT);
 CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT,stop_sequence INTEGER,arrival_time TEXT,departure_time TEXT);
 CREATE TABLE calendar(service_id TEXT,monday INTEGER,tuesday INTEGER,wednesday INTEGER,thursday INTEGER,friday INTEGER,saturday INTEGER,sunday INTEGER,start_date TEXT,end_date TEXT);
 CREATE TABLE calendar_dates(service_id TEXT,date TEXT,exception_type INTEGER);
 INSERT INTO stops VALUES ('a','First',-27.5,153,90),('b','Target',-27.51,153,90),('c','End',-27.52,153,90);
 INSERT INTO routes VALUES ('r','42');
     INSERT INTO trips VALUES ('t','r','s','Town',0,NULL);
 INSERT INTO stop_times VALUES ('t','a',1,'09:59:00','10:00:00'),('t','b',2,'${time}','${time}'),('t','c',3,'10:20:00','10:20:00');
 INSERT INTO calendar VALUES ('s',1,1,1,1,1,1,1,'20260101','20261231');`);
  const snapshot = {
    feeds: {
      positions: {
        raw: {
          entity: [
            {
              id: 'entity',
              vehicle: {
                trip: { trip_id: 't', start_date: '20261028' },
                vehicle: { id: '001' },
                position: { latitude: -27.5, longitude: 153 },
                current_stop_sequence: 1,
                current_status: 2,
                timestamp: String(now),
              },
            },
          ],
        },
        feedTimestamp: now,
        lastSuccessfulCheck: now,
      },
      trips: {
        raw: {
          entity: [
            {
              trip_update: {
                trip: { trip_id: 't', start_date: '20261028' },
                vehicle: { id: '001' },
                stop_time_update: [{ stop_sequence: 1, departure: { delay: 120 } }],
              },
            },
          ],
        },
        feedTimestamp: now,
        lastSuccessfulCheck: now,
      },
    },
  };
  return { db, snapshot };
}
test('arrival engine exists', () => assert.equal(typeof api.calculateArrivals, 'function'));
test('matches physical vehicle, propagates departure fallback and returns stop details', () => {
  const { db, snapshot } = fixture();
  const out = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now);
  const a = out.next_five_arrivals[0];
  assert.equal(a.predicted_arrival, '10:07:00');
  assert.equal(a.route, '42');
  assert.equal(out.vehicle_positions[0].vehicle_id_vp, '001');
  assert.equal(out.stop_arrivals.b.time, '10:07:00');
  assert.equal(a.destination_arrival, '10:22:00');
  db.close();
});
test('canceled and skipped stops are excluded, passed vehicles remain on map', () => {
  const { db, snapshot } = fixture();
  const tu = snapshot.feeds.trips.raw.entity[0].trip_update;
  tu.stop_time_update.push({ stop_sequence: 2, schedule_relationship: 1 });
  assert.equal(
    api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now).next_five_arrivals
      .length,
    0,
  );
  tu.stop_time_update = [];
  snapshot.feeds.positions.raw.entity[0].vehicle.current_stop_sequence = 3;
  const out = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now);
  assert.equal(out.next_five_arrivals.length, 0);
  assert.equal(out.vehicle_positions.length, 1);
  tu.trip.schedule_relationship = 3;
  assert.equal(
    api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now).vehicle_positions
      .length,
    0,
  );
  db.close();
});
test('missing predictions stay scheduled; zero is an explicit prediction; errors retain usable data', () => {
  const { db, snapshot } = fixture();
  snapshot.feeds.positions.raw.entity = [];
  const tu = snapshot.feeds.trips.raw.entity[0].trip_update;
  tu.stop_time_update = [{ stop_sequence: 2, arrival: {} }];
  let a = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now)
    .next_five_arrivals[0];
  assert.equal(a.prediction_type, 'scheduled');
  assert.equal(a.route, '42*');
  tu.stop_time_update[0].arrival.delay = 0;
  snapshot.feeds.trips.error = 'upstream failed';
  a = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now).next_five_arrivals[0];
  assert.equal(a.prediction_type, 'predicted');
  snapshot.feeds.trips.feedTimestamp = now - 181;
  a = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now).next_five_arrivals[0];
  assert.equal(a.prediction_type, 'scheduled');
  db.close();
});
test('service dates prevent applying today updates to tomorrow or yesterday overnight trips', () => {
  const { db, snapshot } = fixture('24:05:00');
  const midnight = Date.parse('2026-10-28T14:00:00Z') / 1000;
  snapshot.feeds.positions.raw.entity = [];
  snapshot.feeds.trips.feedTimestamp = midnight;
  snapshot.feeds.trips.lastSuccessfulCheck = midnight;
  let out = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, midnight);
  assert.equal(out.next_five_arrivals[0].predicted_arrival, '00:07:00');
  snapshot.feeds.trips.raw.entity[0].trip_update.trip.start_date = '20261029';
  out = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, midnight);
  assert.equal(out.next_five_arrivals[0].predicted_arrival, '00:05:00');
  db.close();
});
test('absolute departure events use departure schedule and NO_DATA resets propagation', () => {
  const { db, snapshot } = fixture();
  const tu = snapshot.feeds.trips.raw.entity[0].trip_update;
  tu.stop_time_update = [
    { stop_sequence: 1, departure: { time: String(now + 180) } },
    { stop_sequence: 2, schedule_relationship: 2 },
  ];
  const out = api.calculateArrivals(
    db,
    snapshot,
    { stops: [{ stop_id: 'a' }, { stop_id: 'b' }] },
    now,
  );
  assert.equal(out.stop_arrivals.a.prediction_type, 'predicted');
  assert.equal(out.stop_arrivals.b.prediction_type, 'scheduled');
  db.close();
});
test('propagation preserves the original arrival-delay preference when both events exist', () => {
  const { db, snapshot } = fixture();
  const u = snapshot.feeds.trips.raw.entity[0].trip_update;
  u.stop_time_update = [{ stop_sequence: 1, arrival: { delay: 60 }, departure: { delay: 120 } }];
  assert.equal(
    api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now).stop_arrivals.b.time,
    '10:06:00',
  );
  db.close();
});
test('stop cards apply the same nearby scheduled duplicate suppression as the table', () => {
  const { db, snapshot } = fixture('10:07:00');
  db.exec(
    "INSERT INTO trips VALUES ('other','r','s','Town',0,NULL); INSERT INTO stop_times VALUES ('other','b',2,'10:05:00','10:05:00')",
  );
  const out = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now);
  assert.equal(out.stop_arrivals.b.trip_id, 't');
  db.close();
});
test('repeated visits to the same stop match updates by sequence', () => {
  const { db, snapshot } = fixture();
  db.exec("INSERT INTO stop_times VALUES ('t','b',4,'10:30:00','10:30:00')");
  snapshot.feeds.trips.raw.entity[0].trip_update.stop_time_update = [
    { stop_id: 'b', stop_sequence: 2, arrival: { delay: 60 } },
    { stop_id: 'b', stop_sequence: 4, arrival: { delay: 240 } },
  ];
  assert.equal(
    api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now).stop_arrivals.b.time,
    '10:06:00',
  );
  db.close();
});
test('vehicle details expose current feed data without inventing historical stop records', () => {
  const { db, snapshot } = fixture();
  const info = api.vehicleInfo(db, snapshot, '001', now);
  assert.equal('csv_data' in info, false);
  assert.equal(info.snapshot_data.record_source, 'current_feed');
  assert.equal(info.snapshot_data.stop_name, 'First');
  assert.equal(info.snapshot_data.vehicle_id, '001');
  assert.equal(api.vehicleInfo(db, snapshot, 'unknown', now).snapshot_data, null);
  db.close();
});
test('route-only vehicle details tolerate missing trip and invalid timestamp', () => {
  const { db, snapshot } = fixture();
  snapshot.feeds.positions.raw.entity[0].vehicle.trip = undefined;
  snapshot.feeds.positions.raw.entity[0].vehicle.timestamp = 'invalid';
  const result = api.vehicleInfo(db, snapshot, '001', now);
  assert.equal(result.snapshot_data.trip_id, undefined);
  assert.equal(result.snapshot_data.position_time, null);
  db.close();
});
test('single-pass path prediction preserves first-match precedence between stop_id and stop_sequence updates', () => {
  const { db, snapshot } = fixture();
  snapshot.feeds.trips.raw.entity[0].trip_update.stop_time_update = [
    { stop_id: 'b', arrival: { delay: 300 } },
    { stop_sequence: 2, stop_id: 'b', arrival: { delay: 60 } },
  ];
  const out = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now);
  assert.equal(out.next_five_arrivals[0].predicted_arrival, '10:10:00');
  assert.equal(out.next_five_arrivals[0].destination_arrival, '10:25:00');
  assert.equal(out.next_five_arrivals[0].next_stop_name, 'Target');
  assert.equal(out.next_five_arrivals[0].next_stop_arrival, '10:10:00');
  db.close();
});
test('indexed arrival_seconds SQL filter handles overnight 24+ hour trips and excludes out-of-window trips', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
  CREATE TABLE stops(stop_id TEXT,stop_name TEXT,stop_lat REAL,stop_lon REAL,bearing REAL);
  CREATE TABLE routes(route_id TEXT,route_short_name TEXT);
  CREATE TABLE trips(trip_id TEXT,route_id TEXT,service_id TEXT,trip_headsign TEXT,direction_id INTEGER,shape_id TEXT);
  CREATE TABLE trip_keys(id INTEGER PRIMARY KEY,trip_id TEXT UNIQUE);
  CREATE TABLE times(id INTEGER PRIMARY KEY,trip_key INTEGER,arr,dep,stop_id TEXT,stop_sequence INTEGER,arrival_seconds INTEGER);
  CREATE TABLE calendar(service_id TEXT,monday INTEGER,tuesday INTEGER,wednesday INTEGER,thursday INTEGER,friday INTEGER,saturday INTEGER,sunday INTEGER,start_date TEXT,end_date TEXT);
  CREATE TABLE calendar_dates(service_id TEXT,date TEXT,exception_type INTEGER);
  CREATE INDEX times_stop_arrival ON times(stop_id,arrival_seconds);
  CREATE VIEW stop_times AS
    SELECT times.id AS rowid, trip_keys.trip_id,
      CASE typeof(arr) WHEN 'integer' THEN printf('%02d:%02d:%02d',arr/3600,arr/60%60,arr%60) ELSE arr END AS arrival_time,
      CASE typeof(dep) WHEN 'integer' THEN printf('%02d:%02d:%02d',dep/3600,dep/60%60,dep%60) ELSE dep END AS departure_time,
      stop_id, stop_sequence, arrival_seconds
    FROM times JOIN trip_keys ON trip_keys.id=times.trip_key;
  INSERT INTO stops VALUES ('b','Target',-27.51,153,90);
  INSERT INTO routes VALUES ('r','42');
  INSERT INTO trips VALUES ('t_overnight','r','s','Late',0,NULL),('t_early','r','s','Early',0,NULL),('t_far','r','s','Far',0,NULL);
  INSERT INTO trip_keys VALUES (1,'t_overnight'),(2,'t_early'),(3,'t_far');
  INSERT INTO times VALUES (1,1,86700,86700,'b',1,86700),(2,2,1800,1800,'b',1,1800),(3,3,72000,72000,'b',1,72000);
  INSERT INTO calendar VALUES ('s',1,1,1,1,1,1,1,'20260101','20261231');
 `);
  // Brisbane 00:00 on 2026-10-29 (14:00Z on 2026-10-28):
  // yesterday's 24:05:00 (86700) and today's 00:30:00 (1800) are in window; 20:00:00 (72000 > 16h) is out of window.
  const midnight = Date.parse('2026-10-28T14:00:00Z') / 1000;
  const snapshot = {
    feeds: {
      positions: { raw: { entity: [] }, feedTimestamp: midnight, lastSuccessfulCheck: midnight },
      trips: { raw: { entity: [] }, feedTimestamp: midnight, lastSuccessfulCheck: midnight },
    },
  };
  const out = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, midnight);
  assert.deepEqual(
    out.next_five_arrivals.map((a) => a.trip_id),
    ['t_overnight', 't_early'],
  );
  db.close();
});

test('purely scheduled trips skip full-path N+1 queries and only look up destination for top winners', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
  CREATE TABLE stops(stop_id TEXT,stop_name TEXT,stop_lat REAL,stop_lon REAL,bearing REAL);
  CREATE TABLE routes(route_id TEXT,route_short_name TEXT);
  CREATE TABLE trips(trip_id TEXT,route_id TEXT,service_id TEXT,trip_headsign TEXT,direction_id INTEGER,shape_id TEXT);
  CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT,stop_sequence INTEGER,arrival_time TEXT,departure_time TEXT,arrival_seconds INTEGER);
  CREATE TABLE calendar(service_id TEXT,monday INTEGER,tuesday INTEGER,wednesday INTEGER,thursday INTEGER,friday INTEGER,saturday INTEGER,sunday INTEGER,start_date TEXT,end_date TEXT);
  CREATE TABLE calendar_dates(service_id TEXT,date TEXT,exception_type INTEGER);
  INSERT INTO stops VALUES ('b','Target',-27.51,153,90),('end','Terminus',-27.55,153,90);
  INSERT INTO routes VALUES ('r','42');
  INSERT INTO calendar VALUES ('s',1,1,1,1,1,1,1,'20260101','20261231');
 `);
  for (let i = 0; i < 60; i++) {
    const sec = 36300 + i * 300;
    const endSec = sec + 1200;
    const fmt = (s) =>
      `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:00`;
    db.prepare('INSERT INTO trips VALUES (?,?,?,?,0,NULL)').run(`t${i}`, 'r', 's', 'City');
    db.prepare('INSERT INTO stop_times VALUES (?,?,?,?,?,?)').run(
      `t${i}`,
      'b',
      1,
      fmt(sec),
      fmt(sec),
      sec,
    );
    db.prepare('INSERT INTO stop_times VALUES (?,?,?,?,?,?)').run(
      `t${i}`,
      'end',
      2,
      fmt(endSec),
      fmt(endSec),
      endSec,
    );
  }
  let pathQueries = 0,
    lastStopQueries = 0;
  const proxyDb = {
    prepare(sql) {
      const st = db.prepare(sql);
      if (sql.includes('ORDER BY stop_sequence DESC LIMIT 1')) {
        return {
          get(...args) {
            lastStopQueries++;
            return st.get(...args);
          },
        };
      }
      if (sql.includes('WHERE trip_id=? ORDER BY stop_sequence')) {
        return {
          all(...args) {
            pathQueries++;
            return st.all(...args);
          },
        };
      }
      return st;
    },
  };
  const snapshot = {
    feeds: {
      positions: { raw: { entity: [] }, feedTimestamp: now, lastSuccessfulCheck: now },
      trips: { raw: { entity: [] }, feedTimestamp: now, lastSuccessfulCheck: now },
    },
  };
  const out = api.calculateArrivals(proxyDb, snapshot, { stops: [{ stop_id: 'b' }] }, now, {
    skipForecastHealth: true,
  });
  assert.equal(out.next_five_arrivals.length, 10);
  assert.equal(pathQueries, 0, 'purely scheduled trips must not run full-path N+1 queries');
  assert.equal(
    lastStopQueries,
    10,
    'only the 10 winning scheduled trips should fetch destination arrival',
  );
  assert.equal(out.next_five_arrivals[0].destination_arrival, '10:25:00');
  db.close();
});

test('Level 3 filter suppresses duplicate-trip ghost in arrivals and hides pre-start depot vehicle from map while preserving its arrival', () => {
  // 1) Duplicate-trip ghost (seq=1) suppressed in both arrivals and vehicle_positions when active peer (seq=2) exists
  const { db, snapshot } = fixture();
  snapshot.feeds.positions.raw.entity = [
    {
      id: 'ghost',
      vehicle: {
        trip: { trip_id: 't', start_date: '20261028' },
        vehicle: { id: 'v_ghost' },
        position: { latitude: -27.45, longitude: 153.05 },
        current_stop_sequence: 1,
        current_status: 2,
        timestamp: String(now),
      },
    },
    {
      id: 'active',
      vehicle: {
        trip: { trip_id: 't', start_date: '20261028' },
        vehicle: { id: 'v_active' },
        position: { latitude: -27.51, longitude: 153.0 },
        current_stop_sequence: 2,
        current_status: 2,
        timestamp: String(now),
      },
    },
  ];
  snapshot.feeds.trips.raw.entity = [
    {
      trip_update: {
        trip: { trip_id: 't', start_date: '20261028' },
        vehicle: { id: 'v_ghost' },
        stop_time_update: [{ stop_sequence: 1, departure: { delay: 1800 } }],
      },
    },
    {
      trip_update: {
        trip: { trip_id: 't', start_date: '20261028' },
        vehicle: { id: 'v_active' },
        stop_time_update: [{ stop_sequence: 2, arrival: { delay: 60 } }],
      },
    },
  ];
  const dupOut = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now);
  assert.equal(dupOut.next_five_arrivals.length, 1);
  assert.equal(dupOut.next_five_arrivals[0].id, 'active');
  assert.equal(dupOut.next_five_arrivals[0].predicted_arrival, '10:06:00');
  assert.deepEqual(
    dupOut.vehicle_positions.map((v) => v.id),
    ['active'],
  );

  // 2) Pre-start vehicle sitting at depot 5km away (>2m before start): hidden from vehicle_positions, arrival kept with prediction
  const preNow = now - 600; // 09:50 Brisbane (9 min before 09:59 start)
  snapshot.feeds.positions.feedTimestamp = preNow;
  snapshot.feeds.positions.lastSuccessfulCheck = preNow;
  snapshot.feeds.trips.feedTimestamp = preNow;
  snapshot.feeds.trips.lastSuccessfulCheck = preNow;
  snapshot.feeds.positions.raw.entity = [
    {
      id: 'depot_bus',
      vehicle: {
        trip: { trip_id: 't', start_date: '20261028' },
        vehicle: { id: 'v_depot' },
        position: { latitude: -27.45, longitude: 153.0 },
        current_stop_sequence: 1,
        current_status: 2,
        timestamp: String(preNow),
      },
    },
  ];
  snapshot.feeds.trips.raw.entity = [
    {
      trip_update: {
        trip: { trip_id: 't', start_date: '20261028' },
        vehicle: { id: 'v_depot' },
        stop_time_update: [{ stop_sequence: 2, arrival: { delay: 60 } }],
      },
    },
  ];
  const preOut = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, preNow);
  assert.equal(
    preOut.vehicle_positions.length,
    0,
    'pre-start depot vehicle must be hidden from map',
  );
  assert.equal(preOut.next_five_arrivals.length, 1, 'pre-start arrival must be preserved');
  assert.equal(preOut.next_five_arrivals[0].id, 'sched_t_20261028');
  assert.equal(preOut.next_five_arrivals[0].predicted_arrival, '10:06:00');
  assert.equal(preOut.next_five_arrivals[0].prediction_type, 'predicted');

  // 3) Missed-Stop-1-geofence bus actually running on-route after start (seq=1, near stop b) is KEPT on map and in arrivals
  snapshot.feeds.positions.feedTimestamp = now;
  snapshot.feeds.positions.lastSuccessfulCheck = now;
  snapshot.feeds.trips.feedTimestamp = now;
  snapshot.feeds.trips.lastSuccessfulCheck = now;
  snapshot.feeds.positions.raw.entity = [
    {
      id: 'geofence_bus',
      vehicle: {
        trip: { trip_id: 't', start_date: '20261028' },
        vehicle: { id: 'v_geo' },
        position: { latitude: -27.5105, longitude: 153.0 },
        current_stop_sequence: 1,
        current_status: 2,
        timestamp: String(now),
      },
    },
  ];
  const geoOut = api.calculateArrivals(db, snapshot, { stops: [{ stop_id: 'b' }] }, now);
  assert.deepEqual(
    geoOut.vehicle_positions.map((v) => v.id),
    ['geofence_bus'],
  );
  assert.equal(geoOut.next_five_arrivals[0].id, 'geofence_bus');
  db.close();
});
