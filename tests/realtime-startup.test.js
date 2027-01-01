import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { requestRealtimeStartup } from '../backend-build/realtime-startup.js';

const digest = createHash('sha256').update('fixture').digest('hex');
const credentials = ['Bearer fixture', digest];
const now = Math.floor(Date.now()/1000);
const feed = (age = 0) => ({raw:{}, feedTimestamp:now-age, lastSuccessfulCheck:now});
const readFresh = async () => ({feeds:{positions:feed(), trips:feed()}});
const unexpected = async () => assert.fail('unexpected AWS access');

test('startup requires the edge secret before reading data or starting collection', async () => {
  assert.deepEqual(await requestRealtimeStartup(undefined, undefined, unexpected, unexpected),
    {code:404, status:'unavailable'});
  for (const invalid of [undefined, 'fixture', 'Bearer otherxx', 'Bearer x']) {
    assert.deepEqual(await requestRealtimeStartup(invalid, digest, unexpected, unexpected),
      {code:403, status:'forbidden'});
  }
});

test('startup with both feeds fresh skips the wake', async () => {
  assert.deepEqual(await requestRealtimeStartup(...credentials, readFresh, unexpected),
    {code:200, status:'fresh'});
});

test('startup asks AWS to collect when either feed is old or unavailable', async () => {
  for (const snapshot of [
    null,
    {feeds:{positions:feed(181), trips:feed()}},
    {feeds:{positions:feed(), trips:feed(181)}},
    {feeds:{positions:feed()}},
  ]) {
    let wakes = 0;
    const result = await requestRealtimeStartup(...credentials, async () => snapshot, async () => { wakes++; });
    assert.deepEqual(result, {code:200, status:'wake_requested'});
    assert.equal(wakes, 1);
  }
});

test('failed or slow freshness reads still give the collector a chance to run', async () => {
  const reads = [async () => { throw new Error('read failed'); }, () => new Promise(() => {})];
  for (const read of reads) {
    let wakes = 0;
    const result = await requestRealtimeStartup(...credentials, read, async () => { wakes++; });
    assert.deepEqual(result, {code:200, status:'wake_requested'});
    assert.equal(wakes, 1);
  }
});
