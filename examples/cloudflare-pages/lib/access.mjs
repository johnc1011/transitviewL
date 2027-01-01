export const ACCESS_COOKIE_NAME = 'btv_access';
const ACCESS_COOKIE_MAX_AGE_SECONDS = 31536000; // 1 year

function hexFromBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function timingSafeEqualStrings(a, b) {
  const enc = new TextEncoder();
  const aBytes = enc.encode(String(a));
  const bBytes = enc.encode(String(b));
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] || 0) ^ (bBytes[i] || 0);
  }
  return diff === 0;
}

export async function accessToken(password) {
  const data = new TextEncoder().encode(`transitview-access-v1:${password}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return hexFromBytes(new Uint8Array(digest));
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = val;
  }
  return cookies;
}

export async function hasValidAccessCookie(request, password) {
  if (!password) return true;
  const cookies = parseCookies(request.headers.get('cookie'));
  const supplied = cookies[ACCESS_COOKIE_NAME];
  if (!supplied) return false;
  const expected = await accessToken(password);
  return timingSafeEqualStrings(supplied, expected);
}

export async function verifyAccessPassword(submitted, expected) {
  if (!expected || typeof submitted !== 'string' || !submitted) return false;
  const [submittedToken, expectedToken] = await Promise.all([
    accessToken(submitted),
    accessToken(expected),
  ]);
  return timingSafeEqualStrings(submittedToken, expectedToken);
}

export function buildAccessCookie(token, cookiePath, isSecure) {
  const parts = [
    `${ACCESS_COOKIE_NAME}=${token}`,
    `Path=${cookiePath || '/'}`,
    `Max-Age=${ACCESS_COOKIE_MAX_AGE_SECONDS}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function renderPasswordGateHtml({ actionPath = '/', error = '' } = {}) {
  const safeAction = String(actionPath).replace(/["'<>]/g, '');
  const errorBlock = error
    ? `<p class="error" role="alert">${String(error).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</p>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#111827">
<title>TransitView Access</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: #0f172a;
    color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  main {
    width: 100%;
    max-width: 360px;
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 14px;
    padding: 28px 24px;
    box-shadow: 0 20px 45px rgba(0, 0, 0, 0.4);
  }
  h1 { margin: 0 0 8px; font-size: 1.35rem; font-weight: 700; }
  p { margin: 0 0 18px; color: #cbd5e1; font-size: 0.92rem; line-height: 1.45; }
  label { display: block; margin-bottom: 6px; font-size: 0.85rem; color: #e2e8f0; font-weight: 600; }
  input[type="password"] {
    width: 100%;
    padding: 11px 12px;
    border-radius: 8px;
    border: 1px solid #475569;
    background: #0f172a;
    color: #f8fafc;
    font-size: 1rem;
    margin-bottom: 14px;
  }
  input[type="password"]:focus { outline: 2px solid #38bdf8; border-color: #38bdf8; }
  button {
    width: 100%;
    padding: 11px 16px;
    border: 0;
    border-radius: 8px;
    background: #0284c7;
    color: #ffffff;
    font-size: 0.98rem;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover { background: #0369a1; }
  .error {
    margin: 0 0 14px;
    padding: 9px 12px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.16);
    border: 1px solid rgba(239, 68, 68, 0.45);
    color: #fecaca;
    font-size: 0.88rem;
  }
</style>
</head>
<body>
  <main>
    <h1>TransitView</h1>
    <p>Enter the access password once on this device to continue.</p>
    ${errorBlock}
    <form method="post" action="${safeAction}" autocomplete="off">
      <label for="btv-password">Access password</label>
      <input id="btv-password" name="password" type="password" required autofocus autocomplete="current-password">
      <button type="submit">Continue</button>
    </form>
  </main>
</body>
</html>`;
}

export function passwordGateHeaders() {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self), payment=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
  };
}
