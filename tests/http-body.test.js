import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError, MAX_BODY_BYTES, readJsonBody } from '../backend-build/http-body.js';
import { normalizeStops, StopValidationError } from '../backend-build/session.js';

async function* chunksOf(items) {
  for (const item of items) yield item;
}

test('readJsonBody decodes split multi-byte UTF-8 sequences cleanly', async () => {
  const payload = Buffer.from(JSON.stringify({ sessionId: 's1', name: 'Café 🚌 Brisbane' }), 'utf8');
  const emojiIdx = payload.indexOf(Buffer.from('🚌', 'utf8'));
  assert.ok(emojiIdx > 0);
  // Split right inside the 4-byte UTF-8 sequence for the bus emoji
  const part1 = payload.subarray(0, emojiIdx + 2);
  const part2 = payload.subarray(emojiIdx + 2);
  const parsed = await readJsonBody(chunksOf([part1, part2]));
  assert.deepEqual(parsed, { sessionId: 's1', name: 'Café 🚌 Brisbane' });
});

test('readJsonBody rejects oversized payloads with HTTP 413', async () => {
  const big = Buffer.alloc(MAX_BODY_BYTES + 1, 0x61);
  await assert.rejects(
    () => readJsonBody(chunksOf([big])),
    err => err instanceof HttpError && err.status === 413,
  );
});

test('readJsonBody rejects malformed JSON and non-object JSON with HTTP 400', async () => {
  for (const bad of ['{broken', '', 'null', '[]', '"hello"', '123', 'true']) {
    await assert.rejects(
      () => readJsonBody(chunksOf([Buffer.from(bad, 'utf8')])),
      err => err instanceof HttpError && err.status === 400,
    );
  }
});

test('normalizeStops throws StopValidationError for invalid inputs', () => {
  assert.throws(() => normalizeStops(null), err => err instanceof StopValidationError);
  assert.throws(() => normalizeStops([{ stop_id: '', lat: -27, lon: 153 }]), err => err instanceof StopValidationError);
});
