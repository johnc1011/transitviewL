import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyMutation } from '../backend-build/session.js';
import { mutateSession, pollSession } from '../backend-build/store.js';

test('syncing and touching stops preserves unrelated session state', () => {
  const initial = { sessionId: 'a', stops: [{ stop_id: 'a', lat: 1, lon: 2 }] };
  const synced = applyMutation(initial, { type: 'sync', stops: [{ stop_id: 'b', lat: 3, lon: 4 }] });
  assert.deepEqual(synced.stops.map(s => s.stop_id), ['b']);
  assert.equal(synced.sessionId, 'a');
  const touched = applyMutation(synced, { type: 'touch' });
  assert.deepEqual(touched.stops.map(s => s.stop_id), ['b']);
});

test('touching an expired session returns null without wiping saved stops', async () => {
  let puts = 0;
  let clock = 1799;
  const item = {
    sessionId: 'sess-1',
    stops: [{ stop_id: '600001', lat: -27.47, lon: 153.02 }],
    lastActive: 1700,
    expiresAt: 1800,
    version: 3,
  };
  const client = {
    async send(cmd) {
      if (cmd.constructor.name === 'GetCommand') {
        const current = { ...item };
        // Simulate expiry ticking past expiresAt between pollSession and mutateSession.
        clock = 1800;
        return { Item: current };
      }
      puts++;
      return {};
    },
  };
  const result = await pollSession('sess-1', {
    client,
    table: 'Sessions',
    now: () => clock,
    signalDemand: async () => {},
  });
  assert.equal(result, null);
  assert.equal(puts, 0);
});

test('background demand failure on session touch does not fail the read', async () => {
  let saved = null;
  const item = {
    sessionId: 'sess-2',
    stops: [{ stop_id: '600001', lat: -27.47, lon: 153.02 }],
    lastActive: 1000,
    expiresAt: 2800,
    version: 2,
  };
  const client = {
    async send(cmd) {
      if (cmd.constructor.name === 'GetCommand') return { Item: { ...item } };
      saved = cmd.input.Item;
      return {};
    },
  };
  const result = await mutateSession('sess-2', { type: 'touch' }, {
    client,
    table: 'Sessions',
    now: () => 1100,
    signalDemand: async () => { throw new Error('transient invoke failure'); },
  });
  assert.equal(result.sessionId, 'sess-2');
  assert.deepEqual(result.stops, item.stops);
  assert.equal(saved.version, 3);
});
