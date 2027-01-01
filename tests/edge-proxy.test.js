import { test } from 'node:test';
import assert from 'node:assert/strict';

import { onRequest as proxy } from '../examples/cloudflare-pages/functions/api/[[path]].js';
import { onRequest as middleware } from '../examples/cloudflare-pages/functions/_middleware.js';
import { ACCESS_COOKIE_NAME, accessToken } from '../examples/cloudflare-pages/lib/access.mjs';

const UPSTREAM = 'https://example-web-fn.lambda-url.ap-northeast-1.on.aws';

test('edge proxy forwards only allowed API requests without browser origin', async t => {
  let captured;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    captured = { url, init };
    return new Response('{"status":"ok"}', { headers: { 'Content-Type': 'application/json' } });
  });
  const env = {
    TRANSITVIEW_API_ORIGIN: UPSTREAM,
    TRANSITVIEW_BASE_PATH: '/btv',
    BTV_ORIGIN_SECRET: 'edge-origin-secret',
  };
  const response = await proxy({
    request: new Request('https://example.com/btv/api/updates?sessionId=test', { headers: { origin: 'https://example.com' } }),
    env,
  });
  assert.equal(response.status, 200);
  assert.equal(captured.url, `${UPSTREAM}/updates?sessionId=test`);
  assert.equal(captured.init.headers.get('origin'), null);
  assert.equal(captured.init.headers.get('x-transitview-origin-secret'), 'edge-origin-secret');

  assert.equal((await proxy({
    request: new Request('https://example.com/btv/api/vehicle-positions'),
    env: { TRANSITVIEW_API_ORIGIN: UPSTREAM, TRANSITVIEW_BASE_PATH: '/btv' },
  })).status, 200);
  assert.equal(captured.init.headers.get('x-transitview-origin-secret'), null);
  assert.equal(captured.url, `${UPSTREAM}/vehicle-positions`);

  assert.equal((await proxy({ request: new Request('https://example.com/btv/api/unknown'), env })).status, 404);
  assert.equal((await proxy({ request: new Request('https://example.com/btv/api/config'), env })).status, 404);
  assert.equal((await proxy({ request: new Request('https://example.com/btv/api/location', { method: 'POST' }), env })).status, 404);
  assert.equal((await proxy({ request: new Request('https://example.com/btv/api/startup', { method: 'POST' }), env })).status, 404);
});

test('edge proxy forwards route-geometry caching headers and conditional requests', async t => {
  let captured;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    captured = { url, init };
    if (init.headers.get('if-none-match') === '"abc"') {
      return new Response(null, { status: 304, headers: { ETag: '"abc"', 'Cache-Control': 'public, max-age=3600' } });
    }
    return new Response('{"type":"FeatureCollection","features":[]}', {
      status: 200,
      headers: { 'Content-Type': 'application/geo+json; charset=utf-8', ETag: '"abc"', 'Cache-Control': 'public, max-age=3600' },
    });
  });
  const env = { TRANSITVIEW_API_ORIGIN: UPSTREAM, TRANSITVIEW_BASE_PATH: '/btv' };
  const ok = await proxy({ request: new Request('https://example.com/btv/api/route-geometry?route=100'), env });
  assert.equal(ok.status, 200);
  assert.equal(captured.url, `${UPSTREAM}/route-geometry?route=100`);
  assert.equal(ok.headers.get('etag'), '"abc"');
  assert.equal(ok.headers.get('cache-control'), 'public, max-age=3600');

  const notModified = await proxy({
    request: new Request('https://example.com/btv/api/route-geometry?route=100', { headers: { 'If-None-Match': '"abc"' } }),
    env,
  });
  assert.equal(notModified.status, 304);
  assert.equal(captured.init.headers.get('if-none-match'), '"abc"');
  assert.equal(notModified.headers.get('etag'), '"abc"');
});

test('edge middleware supplies required security headers', async () => {
  const response = await middleware({
    env: {},
    request: new Request('https://example.com/'),
    next: async () => new Response('ok'),
  });
  assert.match(response.headers.get('permissions-policy'), /geolocation=\(self\)/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /tile\.openstreetmap\.org/);
  assert.match(csp, /script-src 'self';/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
});

test('document navigation wakes AWS before serving HTML and does not wait for AWS', async t => {
  let finishFetch, background, htmlServed = false;
  const fetchResult = new Promise(resolve => { finishFetch = resolve; });
  const fetchSpy = t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(htmlServed, false);
    assert.equal(url, `${UPSTREAM}/startup`);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    assert.equal(init.redirect, 'manual');
    return fetchResult;
  });
  const response = await middleware({
    env: { TRANSITVIEW_API_ORIGIN: UPSTREAM, TRANSITVIEW_BASE_PATH: '/btv', BTV_STARTUP_SECRET: 'fixture' },
    request: new Request('https://example.com/btv/', { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } }),
    waitUntil: promise => { background = promise; },
    next: async () => { htmlServed = true; return new Response('page'); },
  });
  assert.equal(await response.text(), 'page');
  assert.equal(fetchSpy.mock.callCount(), 1);
  assert.ok(background instanceof Promise);
  finishFetch(new Response(null, { status: 200 }));
  await background;
});

test('API, script, and speculative requests do not start collection', async t => {
  const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected wake'));
  const origin = 'https://example.com';
  const env = { TRANSITVIEW_API_ORIGIN: UPSTREAM, TRANSITVIEW_BASE_PATH: '/btv', BTV_STARTUP_SECRET: 'fixture' };
  for (const request of [
    new Request(origin + '/btv/app.js', { headers: { Accept: '*/*' } }),
    new Request(origin + '/btv/api/vehicle-positions', { headers: { Accept: 'application/json' } }),
    new Request(origin + '/btv/', { headers: { Accept: 'text/html', 'Sec-Purpose': 'prefetch' } }),
    new Request(origin + '/btv/', { method: 'HEAD', headers: { Accept: 'text/html' } }),
  ]) {
    await middleware({
      env,
      request,
      waitUntil: () => assert.fail('unexpected background work'),
      next: async () => new Response('ok'),
    });
  }
  assert.equal(fetchSpy.mock.callCount(), 0);
});

test('a rejected wake leaves the HTML response available', async t => {
  let background;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const warn = t.mock.method(console, 'warn', () => {});
  const response = await middleware({
    env: { TRANSITVIEW_API_ORIGIN: UPSTREAM, TRANSITVIEW_BASE_PATH: '/btv', BTV_STARTUP_SECRET: 'fixture' },
    request: new Request('https://example.com/btv/', { headers: { Accept: 'text/html' } }),
    waitUntil: promise => { background = promise; },
    next: async () => new Response('page'),
  });
  assert.equal(await response.text(), 'page');
  await background;
  assert.equal(warn.mock.callCount(), 1);
});

test('optional first-time password gate blocks unauthenticated users and unlocks via 1-year cookie', async t => {
  const fetchSpy = t.mock.method(globalThis, 'fetch', async () => new Response('{"status":"ok"}', { headers: { 'Content-Type': 'application/json' } }));
  const env = {
    TRANSITVIEW_API_ORIGIN: UPSTREAM,
    TRANSITVIEW_BASE_PATH: '/btv',
    BTV_STARTUP_SECRET: 'fixture',
    BTV_ORIGIN_SECRET: 'origin-fixture',
    BTV_ACCESS_PASSWORD: 'test-passphrase',
  };

  // 1. First visit without cookie serves password form and does not wake AWS
  const gateResp = await middleware({
    env,
    request: new Request('https://example.com/btv/', { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } }),
    waitUntil: () => assert.fail('must not wake AWS before password unlock'),
    next: async () => assert.fail('must not serve app HTML before password unlock'),
  });
  assert.equal(gateResp.status, 200);
  const gateHtml = await gateResp.text();
  assert.match(gateHtml, /name="password"/);
  assert.match(gateResp.headers.get('content-security-policy'), /form-action 'self'/);
  assert.equal(gateResp.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(gateResp.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(gateResp.headers.get('x-frame-options'), 'DENY');
  assert.equal(fetchSpy.mock.callCount(), 0);

  // 2. API requests without cookie are rejected with 401 without calling AWS
  const apiBlocked = await proxy({
    request: new Request('https://example.com/btv/api/updates?sessionId=s1'),
    env,
  });
  assert.equal(apiBlocked.status, 401);
  assert.equal(fetchSpy.mock.callCount(), 0);

  // 3. Submitting wrong password returns 401 with error message
  const wrongForm = new URLSearchParams({ password: 'wrong' });
  const badPost = await middleware({
    env,
    request: new Request('https://example.com/btv/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: wrongForm.toString(),
    }),
    waitUntil: () => assert.fail('must not wake AWS on bad password'),
    next: async () => assert.fail('must not serve app HTML on bad password'),
  });
  assert.equal(badPost.status, 401);
  assert.match(await badPost.text(), /Incorrect password/);

  // 4. Submitting correct password sets 1-year HttpOnly Secure cookie and redirects to app
  const rightForm = new URLSearchParams({ password: 'test-passphrase' });
  const okPost = await middleware({
    env,
    request: new Request('https://example.com/btv/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: rightForm.toString(),
    }),
    waitUntil: () => {},
    next: async () => assert.fail('POST unlock redirects instead of calling next'),
  });
  assert.equal(okPost.status, 303);
  assert.equal(okPost.headers.get('location'), '/btv/');
  const setCookie = okPost.headers.get('set-cookie');
  const expectedToken = await accessToken('test-passphrase');
  assert.match(setCookie, new RegExp(`^${ACCESS_COOKIE_NAME}=${expectedToken};`));
  assert.match(setCookie, /Max-Age=31536000/);
  assert.match(setCookie, /Path=\/btv/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);

  // 5. Subsequent visit with cookie serves app and wakes AWS
  let background;
  const unlockedGet = await middleware({
    env,
    request: new Request('https://example.com/btv/', {
      headers: {
        Cookie: `${ACCESS_COOKIE_NAME}=${expectedToken}`,
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      },
    }),
    waitUntil: p => { background = p; },
    next: async () => new Response('unlocked-app'),
  });
  assert.equal(await unlockedGet.text(), 'unlocked-app');
  await background;
  assert.equal(fetchSpy.mock.callCount(), 1);

  // 6. API request with valid cookie succeeds
  const unlockedApi = await proxy({
    request: new Request('https://example.com/btv/api/updates?sessionId=s1', {
      headers: { Cookie: `${ACCESS_COOKIE_NAME}=${expectedToken}` },
    }),
    env,
  });
  assert.equal(unlockedApi.status, 200);
  assert.equal(fetchSpy.mock.callCount(), 2);
});
