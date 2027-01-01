import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { nearestStop, stopsInViewport } from '../backend-build/static-data.js';

test('selects only a nearby stop at supported zoom levels', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE stops(stop_id TEXT, stop_name TEXT, stop_lat REAL, stop_lon REAL, bearing REAL); INSERT INTO stops VALUES (\'001\', \'Stop\', -27.5, 153.0, 90)');
  assert.equal(nearestStop(db, -27.5, 153, 14), null);
  assert.equal(nearestStop(db, -27.5, 153, 17).stop_id, '001');
  assert.equal(nearestStop(db, -27.501, 153, 17), null);
  db.close();
});

test('ignores place_* parent station rows even when closer than a real stop', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE stops(stop_id TEXT, stop_name TEXT, stop_lat REAL, stop_lon REAL, bearing REAL);
    INSERT INTO stops VALUES ('place_centra', 'Central station', -27.466, 153.026, NULL);
    INSERT INTO stops VALUES ('2001', 'Queen St at Albert St', -27.4661, 153.026, 150);
  `);
  assert.equal(nearestStop(db, -27.466, 153.026, 16).stop_id, '2001');
  db.close();
});

test('stopsInViewport returns non-place stop coordinates and names within bounds up to limit', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE stops(stop_id TEXT, stop_name TEXT, stop_lat REAL, stop_lon REAL, bearing REAL);
    INSERT INTO stops VALUES ('place_a', 'Parent', -27.470, 153.025, NULL);
    INSERT INTO stops VALUES ('2001', 'In Bounds 1', -27.4698, 153.0251, 150);
    INSERT INTO stops VALUES ('2002', 'In Bounds 2', -27.4699, 153.0252, 330);
    INSERT INTO stops VALUES ('9999', 'Out of Bounds', -27.6000, 153.0252, 0);
  `);
  const pts = stopsInViewport(db, { south: -27.475, west: 153.020, north: -27.465, east: 153.030 });
  assert.equal(pts.length, 2);
  assert.deepEqual(pts[0], [-27.4698, 153.0251, 'In Bounds 1']);
  assert.deepEqual(pts[1], [-27.4699, 153.0252, 'In Bounds 2']);
  assert.equal(stopsInViewport(db, { south: -27.475, west: 153.020, north: -27.465, east: 153.030 }, 1).length, 1);
  db.close();
});
