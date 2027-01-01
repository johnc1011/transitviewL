import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStops } from '../backend-build/session.js';
test('deduplicates selected stop IDs and retains the first stop', () => {
  assert.deepEqual(normalizeStops([{stop_id:'A',lat:-27,lon:153},{stop_id:'A',lat:-28,lon:154},{stop_id:'B',lat:-27,lon:153}]).map(s => s.stop_id), ['A','B']);
});
test('rejects malformed stops and out-of-range coordinates', () => {
  assert.throws(() => normalizeStops([{stop_id:'A',lat:'invalid',lon:153}]));
  assert.throws(() => normalizeStops([{stop_id:'A',lat:95,lon:153}]));
  assert.throws(() => normalizeStops([{stop_id:'A',lat:-27,lon:181}]));
  assert.throws(() => normalizeStops([{stop_id:'x'.repeat(65),lat:-27,lon:153}]));
});
test('strips arbitrary unknown fields from stop objects', () => {
  const [stop] = normalizeStops([{
    stop_id: '600001',
    stop_name: 'Central',
    lat: '-27.465',
    lon: '153.026',
    bearing: 45,
    direction_id: 1,
    padding: 'x'.repeat(5000),
    nested: { junk: true },
  }]);
  assert.deepEqual(stop, {
    stop_id: '600001',
    stop_name: 'Central',
    lat: -27.465,
    lon: 153.026,
    bearing: 45,
  });
});
