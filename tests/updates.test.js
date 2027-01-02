import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import * as api from '../backend-build/updates.js';
import * as reader from '../backend-build/realtime-snapshot.js';
test('content version ignores check timestamps and volatile position_expires_at but changes on relevant data', () => {
  assert.equal(typeof api.pollResponse, 'function');
  const data = {
    vehicle_positions: [{ id: 'v1', lat: -27.47, lon: 153.02, position_expires_at: 1000 }],
    next_five_arrivals: [],
    stop_arrivals: {},
  };
  const a = api.pollResponse(data, { checkedAt: 1 }, null);
  const b = api.pollResponse(
    {
      ...data,
      vehicle_positions: [{ id: 'v1', lat: -27.47, lon: 153.02, position_expires_at: 1010 }],
    },
    { checkedAt: 2 },
    a.version,
  );
  assert.equal(b.changed, false);
  assert.equal(b.data, undefined);
  assert.equal(b.freshness.checkedAt, 2);
  assert.equal(
    api.pollResponse({ ...data, vehicle_positions: [{ id: 'new' }] }, {}, a.version).changed,
    true,
  );
});
test('viewport context changes the conditional version even for empty data', () => {
  const data = { vehicle_positions: [] };
  const a = api.pollResponse(data, {}, null, { viewport: { west: 1 } });
  assert.equal(api.pollResponse(data, {}, a.version, { viewport: { west: 1 } }).changed, false);
  assert.equal(api.pollResponse(data, {}, a.version, { viewport: { west: 2 } }).changed, true);
});

function snapshot(timestamp) {
  const feed = { raw: {}, feedTimestamp: timestamp, lastSuccessfulCheck: timestamp };
  return { schemaVersion: 1, checkedAt: timestamp, feeds: { positions: feed, trips: feed } };
}
const object = (value, ETag) => ({
  ETag,
  Body: { transformToByteArray: async () => gzipSync(JSON.stringify(value)) },
});

test('fresh snapshots are cached five seconds and revalidated conditionally', async () => {
  let now = 1_000_000;
  const calls = [];
  const read = reader.createSnapshotReader(
    {
      send: async (command) => {
        calls.push(command.input.IfNoneMatch);
        if (calls.length > 1)
          throw Object.assign(new Error('unchanged'), { $metadata: { httpStatusCode: 304 } });
        return object(snapshot(1000), '"fresh"');
      },
    },
    'bucket',
    () => now,
  );
  const first = await read();
  now += 1000;
  assert.equal(await read(), first);
  assert.deepEqual(calls, [undefined]);
  now += 4000;
  assert.equal(await read(), first);
  assert.deepEqual(calls, [undefined, '"fresh"']);
});

test('arrival input loading revalidates a stale snapshot after timetable preparation', async () => {
  let now = 1_000_000,
    finish,
    snapshotDone;
  const calls = [];
  const firstRead = new Promise((resolve) => {
    snapshotDone = resolve;
  });
  const read = reader.createSnapshotReader(
    {
      send: async (command) => {
        calls.push(command.input.IfNoneMatch);
        return calls.length === 1
          ? object(snapshot(700), '"old"')
          : object(snapshot(1000), '"new"');
      },
    },
    'bucket',
    () => now,
  );
  const result = reader.loadArrivalInputs(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    read,
    (stage) => {
      if (stage === 'snapshot_read') snapshotDone();
    },
    () => now,
  );
  await firstRead;
  assert.deepEqual(calls, [undefined]);
  now += 250;
  finish('timetable');
  assert.deepEqual(await result, { db: 'timetable', snapshot: snapshot(1000) });
  assert.deepEqual(calls, [undefined, '"old"']);
});

test('stale readers coalesce in flight and retry on the one-second cadence', async () => {
  let now = 1_000_000,
    count = 0;
  const read = reader.createSnapshotReader(
    {
      send: async () => {
        count++;
        return object(snapshot(700), '"old"');
      },
    },
    'bucket',
    () => now,
  );
  await Promise.all([read(), read()]);
  now += 999;
  await read();
  assert.equal(count, 1);
  now += 1;
  await read();
  assert.equal(count, 2);
});

test('snapshot reader returns null for a missing snapshot and exposes other storage errors', async () => {
  const missing = reader.createSnapshotReader(
    {
      send: async () => {
        throw Object.assign(new Error(), { name: 'NoSuchKey' });
      },
    },
    'bucket',
  );
  assert.equal(await missing(), null);
  const failed = reader.createSnapshotReader(
    {
      send: async () => {
        throw new Error('storage unavailable');
      },
    },
    'bucket',
  );
  await assert.rejects(failed(), /storage unavailable/);
});

test('startup snapshot check skips S3 download when HeadObject shows a stale or missing snapshot', async () => {
  let now = 1_000_000;
  const cmds = [];
  const read = reader.createSnapshotReader(
    {
      send: async (command) => {
        cmds.push(command.constructor.name);
        if (command.constructor.name === 'HeadObjectCommand')
          return { LastModified: new Date(now - 200_000) };
        return object(snapshot(1000), '"fresh"');
      },
    },
    'bucket',
    () => now,
  );
  assert.equal(await read.forStartup(), null);
  assert.deepEqual(cmds, ['HeadObjectCommand']);

  // Recent LastModified falls back to GetObject to verify feed timestamps.
  const cmds2 = [];
  const read2 = reader.createSnapshotReader(
    {
      send: async (command) => {
        cmds2.push(command.constructor.name);
        if (command.constructor.name === 'HeadObjectCommand')
          return { LastModified: new Date(now - 10_000) };
        return object(snapshot(1000), '"fresh"');
      },
    },
    'bucket',
    () => now,
  );
  assert.deepEqual(await read2.forStartup(), snapshot(1000));
  assert.deepEqual(cmds2, ['HeadObjectCommand', 'GetObjectCommand']);
});
