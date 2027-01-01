import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { stopInfo } from '../backend-build/static-data.js';

test('returns active stop routes for Brisbane time', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE stops(stop_id TEXT, stop_name TEXT, stop_lat REAL, stop_lon REAL);
    CREATE TABLE routes(route_id TEXT, route_short_name TEXT);
    CREATE TABLE trips(route_id TEXT, service_id TEXT, trip_id TEXT, trip_headsign TEXT);
    CREATE TABLE stop_times(trip_id TEXT, stop_id TEXT, arrival_time TEXT, stop_sequence INTEGER);
    CREATE TABLE calendar(service_id TEXT, monday INTEGER,tuesday INTEGER,wednesday INTEGER,thursday INTEGER,friday INTEGER,saturday INTEGER,sunday INTEGER,start_date TEXT,end_date TEXT);
    CREATE TABLE calendar_dates(service_id TEXT,date TEXT,exception_type INTEGER);
    INSERT INTO stops VALUES ('001','Stop',-27.5,153);
    INSERT INTO routes VALUES ('r','42'); INSERT INTO trips VALUES ('r','s','t','Town');
    INSERT INTO stop_times VALUES ('t','001','10:30:00',1);
    INSERT INTO calendar VALUES ('s',1,1,1,1,1,1,1,'20260101','20261231');`);
  const info = stopInfo(db, '001', new Date('2026-10-28T00:00:00Z'));
  assert.deepEqual(info, { status: 'ok', stop_id: '001', stop_name: 'Stop', routes: ['42'] });
  assert.equal(stopInfo(db, 'missing', new Date()), null);
  db.close();
});
