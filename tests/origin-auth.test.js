import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAuthorizedOriginRequest, isAwsRuntime } from '../backend-build/origin-auth.js';

const secret = 'cloudflare-origin-shared-secret';
const digest = createHash('sha256').update(secret).digest('hex');

test('allows requests when origin secret enforcement is unset in local dev', () => {
  assert.equal(isAuthorizedOriginRequest(undefined, undefined, { requireSecret: false }), true);
  assert.equal(isAuthorizedOriginRequest(undefined, '', { requireSecret: false }), true);
});

test('fails closed in AWS runtimes when origin secret digest is missing or empty', () => {
  assert.equal(isAwsRuntime({ AWS_LAMBDA_HTTP_ENDPOINT: '127.0.0.1:8080' }), true);
  assert.equal(isAwsRuntime({ AWS_EXECUTION_ENV: 'AWS_Lambda_nodejs24.x' }), true);
  assert.equal(isAwsRuntime({}), false);
  assert.equal(isAuthorizedOriginRequest(undefined, undefined, { requireSecret: true }), false);
  assert.equal(isAuthorizedOriginRequest(secret, '', { requireSecret: true }), false);
  assert.equal(isAuthorizedOriginRequest(secret, digest, { requireSecret: true }), true);
});

test('enforces matching origin secret header when SHA-256 digest is configured', () => {
  assert.equal(isAuthorizedOriginRequest(secret, digest), true);
  assert.equal(isAuthorizedOriginRequest(secret, digest.toUpperCase()), true);
  assert.equal(isAuthorizedOriginRequest(undefined, digest), false);
  assert.equal(isAuthorizedOriginRequest('', digest), false);
  assert.equal(isAuthorizedOriginRequest('wrong-secret', digest), false);
  assert.equal(isAuthorizedOriginRequest([secret], digest), false);
});

test('fails closed when configured origin digest is malformed', () => {
  assert.equal(isAuthorizedOriginRequest(secret, 'not-a-valid-sha256'), false);
  assert.equal(isAuthorizedOriginRequest(undefined, '1234'), false);
});
