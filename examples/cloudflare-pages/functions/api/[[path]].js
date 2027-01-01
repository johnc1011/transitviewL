import { hasValidAccessCookie } from '../../lib/access.mjs';

const ALLOWED_ROUTES = new Set([
  'route-geometry',
  'stops',
  'vehicle-info',
  'vehicle-positions',
  'stop-info',
  'updates',
  'restore_session',
  'sync-stops',
  'select-nearest-stop',
]);

function normalizeBasePath(raw) {
  if (!raw || raw === '/') return '';
  return '/' + String(raw).replace(/^\/+|\/+$/g, '');
}

export async function onRequest({ request, env }) {
  const accessPassword = env?.BTV_ACCESS_PASSWORD;
  if (accessPassword && !(await hasValidAccessCookie(request, accessPassword))) {
    return new Response('{"status":"unauthorized"}', {
      status: 401,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const upstream = env?.TRANSITVIEW_API_ORIGIN;
  if (!upstream) {
    return new Response('{"status":"misconfigured"}', {
      status: 500,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const url = new URL(request.url);
  const apiPrefix = `${normalizeBasePath(env?.TRANSITVIEW_BASE_PATH)}/api/`;
  const path = url.pathname.startsWith(apiPrefix) ? url.pathname.slice(apiPrefix.length) : '';
  if (!ALLOWED_ROUTES.has(path)) return new Response('Not found', { status: 404 });
  if (!['GET', 'POST'].includes(request.method)) return new Response('Method not allowed', { status: 405 });

  const headers = new Headers();
  const contentType = request.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);
  if (env?.BTV_ORIGIN_SECRET) headers.set('x-transitview-origin-secret', env.BTV_ORIGIN_SECRET);
  const ifNoneMatch = path === 'route-geometry' ? request.headers.get('if-none-match') : null;
  if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch);

  try {
    const response = await fetch(`${upstream.replace(/\/+$/, '')}/${path}${url.search}`, {
      method: request.method,
      headers,
      ...(request.method === 'POST' ? { body: request.body } : {}),
      redirect: 'manual',
    });
    const outHeaders = {
      'Content-Type': response.headers.get('Content-Type') || 'application/json',
      'Cache-Control': (path === 'route-geometry' || path === 'stops') && (response.status === 200 || response.status === 304)
        ? (response.headers.get('Cache-Control') || 'public, max-age=3600')
        : 'no-store',
    };
    const etag = path === 'route-geometry' ? response.headers.get('ETag') : null;
    if (etag) outHeaders.ETag = etag;
    return new Response(response.status === 304 ? null : response.body, { status: response.status, headers: outHeaders });
  } catch {
    return new Response('{"status":"unavailable"}', {
      status: 502,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
}
