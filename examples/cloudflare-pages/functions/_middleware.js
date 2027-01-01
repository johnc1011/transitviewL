import {
  accessToken,
  buildAccessCookie,
  hasValidAccessCookie,
  passwordGateHeaders,
  renderPasswordGateHtml,
  verifyAccessPassword,
} from '../lib/access.mjs';

const PUBLIC_ASSETS = new Set(['favicon.svg']);

function normalizeBasePath(raw) {
  if (!raw || raw === '/') return '';
  return '/' + String(raw).replace(/^\/+|\/+$/g, '');
}

function isDocumentPath(pathname, basePath) {
  const candidates = basePath
    ? [basePath, `${basePath}/`, `${basePath}/index.html`]
    : ['/', '/index.html'];
  return candidates.includes(pathname);
}

function isPublicAsset(pathname, basePath) {
  const prefix = basePath ? `${basePath}/` : '/';
  if (!pathname.startsWith(prefix)) return false;
  return PUBLIC_ASSETS.has(pathname.slice(prefix.length));
}

function isDocumentNavigation(request, basePath) {
  const { pathname } = new URL(request.url);
  if (request.method !== 'GET' || !isDocumentPath(pathname, basePath)) return false;
  const { headers } = request;
  if ([headers.get('Sec-Purpose'), headers.get('Purpose')].some(value => value?.includes('prefetch'))) return false;
  const mode = headers.get('Sec-Fetch-Mode');
  const destination = headers.get('Sec-Fetch-Dest');
  return (!mode || mode === 'navigate') &&
    (destination ? destination === 'document' : headers.get('Accept')?.includes('text/html'));
}

async function wakeCollector(upstream, secret) {
  const response = await fetch(`${upstream.replace(/\/+$/, '')}/startup`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}` },
    redirect: 'manual',
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`AWS startup returned HTTP ${response.status}`);
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const basePath = normalizeBasePath(env?.TRANSITVIEW_BASE_PATH);
  const appUrlPath = basePath ? `${basePath}/` : '/';
  const accessPassword = env?.BTV_ACCESS_PASSWORD;

  if (accessPassword && !isPublicAsset(url.pathname, basePath)) {
    const isApiRequest = url.pathname.startsWith(`${basePath}/api/`);
    const authorized = await hasValidAccessCookie(request, accessPassword);

    if (!authorized) {
      if (isApiRequest) {
        return new Response('{"status":"unauthorized"}', {
          status: 401,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      }

      if (request.method === 'POST' && isDocumentPath(url.pathname, basePath)) {
        const form = await request.formData().catch(() => null);
        const submitted = form ? String(form.get('password') || '') : '';
        if (await verifyAccessPassword(submitted, accessPassword)) {
          const token = await accessToken(accessPassword);
          const isSecure = url.protocol === 'https:';
          return new Response(null, {
            status: 303,
            headers: {
              Location: appUrlPath,
              'Set-Cookie': buildAccessCookie(token, basePath || '/', isSecure),
              'Cache-Control': 'no-store',
            },
          });
        }
        return new Response(
          renderPasswordGateHtml({ actionPath: appUrlPath, error: 'Incorrect password. Please try again.' }),
          { status: 401, headers: passwordGateHeaders() },
        );
      }

      return new Response(
        renderPasswordGateHtml({ actionPath: appUrlPath }),
        { status: 200, headers: passwordGateHeaders() },
      );
    }
  }

  const upstream = env?.TRANSITVIEW_API_ORIGIN;
  const secret = env?.BTV_STARTUP_SECRET;
  if (upstream && secret && isDocumentNavigation(request, basePath)) {
    context.waitUntil(wakeCollector(upstream, secret).catch(error => {
      console.warn('TransitView startup wake failed', error.message);
    }));
  }

  const result = await context.next();
  const response = new Response(result.body, result);
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self), payment=()');
  response.headers.set(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://tile.openstreetmap.org; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'none'",
  );
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  return response;
}
