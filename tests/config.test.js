import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { CONFIG, loadConfig } from '../backend-build/config.js';

const rootConfig = JSON.parse(readFileSync(new URL('../transitview.config.json', import.meta.url), 'utf8'));

test('backend config loads canonical transitview.config.json and satisfies invariants', () => {
  assert.deepEqual(CONFIG, rootConfig);
  assert.deepEqual(loadConfig(), rootConfig);

  // Compression levels must be valid gzip levels (1-9).
  for (const [name, level] of Object.entries(CONFIG.compression)) {
    assert.ok(Number.isInteger(level) && level >= 1 && level <= 9, `Invalid gzip level ${name}=${level}`);
  }

  // Operational invariants.
  assert.ok(CONFIG.realtime.ownerLeaseSeconds > 120, 'ownerLeaseSeconds must exceed Collector Lambda timeout');
  assert.ok(CONFIG.timetable.rollingWindowHours > CONFIG.timetable.arrivalLookaheadHours);
  assert.ok(CONFIG.timetable.maxFullDbReadBytes >= CONFIG.timetable.maxFullDbBytes);
  assert.ok(CONFIG.city.center.lat >= -90 && CONFIG.city.center.lat <= 90);
  assert.ok(CONFIG.city.center.lon >= -180 && CONFIG.city.center.lon <= 180);
  assert.match(CONFIG.feeds.staticGtfsUrl, /^https:\/\//);
  assert.match(CONFIG.feeds.realtime.positionsUrl, /^https:\/\//);
  assert.match(CONFIG.feeds.realtime.tripsUrl, /^https:\/\//);
});

test('infrastructure.yaml parameter defaults stay aligned with transitview.config.json', () => {
  const template = readFileSync(new URL('../infrastructure.yaml', import.meta.url), 'utf8');
  const expectParamDefault = (param, expected) => {
    const re = new RegExp(`\\b${param}:[\\s\\S]*?Default:\\s*([^\\r\\n]+)`);
    const match = template.match(re);
    assert.ok(match, `Missing parameter ${param} in infrastructure.yaml`);
    const actual = match[1].trim().replace(/^['"]|['"]$/g, '');
    assert.equal(actual, String(expected), `Parameter ${param} default mismatch`);
  };

  expectParamDefault('Timezone', CONFIG.city.timezone);
  expectParamDefault('DailyRefreshScheduleExpression', CONFIG.deployment.dailyRefreshSchedule);
  expectParamDefault('CollectorScheduleExpression', CONFIG.deployment.collectorSchedule);
  expectParamDefault('LogRetentionDays', CONFIG.deployment.logRetentionDays);
  expectParamDefault('NoncurrentVersionExpirationDays', CONFIG.deployment.noncurrentVersionExpirationDays);
  expectParamDefault('SnapshotKey', CONFIG.storage.realtimeSnapshotKey);
  expectParamDefault('DemandKeyId', CONFIG.storage.demandKeyId);
  expectParamDefault('DemandInactivitySeconds', CONFIG.realtime.inactivitySeconds);
  expectParamDefault('MetricNamespace', CONFIG.deployment.metricNamespace);
  expectParamDefault('CollectorMetricNamespace', CONFIG.deployment.collectorMetricNamespace);
});

test('built frontend bundle embeds TRANSIT_CONFIG from transitview.config.json', () => {
  const bundle = readFileSync(new URL('../transitview.min.js', import.meta.url), 'utf8');
  assert.match(bundle, /TRANSIT_CONFIG/);
  assert.ok(bundle.includes(CONFIG.city.timezone));
  assert.ok(bundle.includes(CONFIG.map.tileUrl));
});

test('frontend polling and inactivity modules honor TRANSIT_CONFIG overrides', () => {
  const source = readFileSync(new URL('../live-poll.js', import.meta.url), 'utf8');
  const scheduled = [];
  const ctx = vm.createContext({
    AbortController,
    URLSearchParams,
    setTimeout: (fn, ms) => { scheduled.push(ms); return scheduled.length; },
    clearTimeout: () => {},
    TRANSIT_CONFIG: {
      frontend: {
        polling: { intervalMs: 9000, requestTimeoutMs: 12000, jitterMs: 0 },
        inactivity: { idlePromptMs: 60_000, gracePauseMs: 10_000 },
      },
    },
  });
  ctx.globalThis = ctx;
  vm.runInContext(source, ctx);

  let prompted = 0;
  let paused = 0;
  let now = 0;
  const inactivity = ctx.TransitInactivity.create({
    clock: () => now,
    schedule: (fn, ms) => { scheduled.push(ms); return 1; },
    cancel: () => {},
    onPrompt: () => { prompted++; },
    onPause: () => { paused++; },
    onResume: () => {},
  });
  inactivity.start();
  assert.equal(scheduled.at(-1), 60_000);
  now = 60_000;
  inactivity.check();
  assert.equal(prompted, 1);
  assert.equal(scheduled.at(-1), 10_000);
  now = 70_000;
  inactivity.check();
  assert.equal(paused, 1);
});
