import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError, readJsonBody } from './http-body.js';
import { normalizeStops, StopValidationError } from './session.js';
import { updateSession, pollSession } from './store.js';
import { getArrivalStaticData, releaseAllTimetables } from './data-cache.js';
import { nearestStop, stopInfo, stopsInViewport } from './static-data.js';
import { snapshotIsFresh, snapshotStatus } from './realtime-status.js';
import { getRealtimeSnapshot, getRealtimeSnapshotForStartup, loadArrivalInputs } from './realtime-snapshot.js';
import { recordDemand } from './realtime-demand.js';
import { requestRealtimeStartup } from './realtime-startup.js';
import { calculateArrivals, vehicleInfo } from './arrivals.js';
import { parseMapRequest, parseOptionalViewport, buildMapVehicles, buildStartupMapVehicles } from './map-vehicles.js';
import { getMapRoutes } from './map-routes.js';
import { getRouteGeometry, isValidRouteName } from './route-geometry.js';
import { pollResponse } from './updates.js';
import { ORIGIN_SECRET_HEADER, isAuthorizedOriginRequest } from './origin-auth.js';
import { CONFIG } from './config.js';

const origins = (process.env.ALLOWED_ORIGINS || CONFIG.server.defaultAllowedOrigins.join(',')).split(',');

async function ensureOpenDb(prepared: DatabaseSync, reload: () => Promise<DatabaseSync>): Promise<DatabaseSync> {
  if (prepared.isOpen) return prepared;
  const fresh = await reload();
  if (!fresh.isOpen) throw new Error('Timetable database unavailable');
  return fresh;
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  const stripWeak = (tag: string) => tag.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return raw.split(',').some(part => {
    const token = part.trim();
    return token === '*' || stripWeak(token) === target;
  });
}
const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && !origins.includes(origin)) { res.writeHead(403).end(); return; }
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  const requestAt = performance.now();
  const startedAt = Date.now();
  let timingEvent = 'updates_timing';
  const stages: Record<string, string | number>[] = [];
  const timing = (stage: string, fields?: Record<string, string | number>) => {
    stages.push({ stage, elapsedMs: Math.round(performance.now() - requestAt), ...fields });
  };
  const reply = (status: number, body: object) => {
    const before = performance.now();
    const encoded = JSON.stringify(body);
    if (stages.length) {
      timing('response_encoding', { durationMs: performance.now() - before });
      console.log(JSON.stringify({ event: timingEvent, startedAt, status, stages }));
    }
    res.writeHead(status); res.end(encoded);
  };
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (!(req.method === 'POST' && url.pathname === '/startup') &&
        !isAuthorizedOriginRequest(req.headers[ORIGIN_SECRET_HEADER], process.env.BTV_ORIGIN_SECRET_SHA256)) {
      reply(403, { status: 'forbidden' }); return;
    }
    if (req.method === 'POST' && url.pathname === '/startup') {
      timingEvent = 'realtime_startup_timing';
      const { code, status } = await requestRealtimeStartup(
        req.headers.authorization, process.env.BTV_STARTUP_SECRET_SHA256,
        () => getRealtimeSnapshotForStartup({ timing }), () => recordDemand(true),
      );
      if (code === 200) {
        timing('startup_decision', { result: status });
        // Pre-warm the rolling timetable before replying so Lambda does not freeze mid-download.
        await getArrivalStaticData(Date.now(), timing).catch(() => {});
      }
      reply(code, { status }); return;
    }
    if (req.method === 'GET' && url.pathname === '/vehicle-positions') {
      timingEvent = 'map_positions_timing';
      let viewport;
      try { viewport = parseOptionalViewport(url.searchParams); } catch { reply(400, { status: 'error', message: 'Invalid viewport' }); return; }
      const [snapshot, routes] = await Promise.all([
        getRealtimeSnapshot({ timing }),
        getMapRoutes().then(result => { timing('map_routes_ready'); return result; }),
      ]);
      const now = Math.floor(Date.now() / 1000);
      const positions = buildStartupMapVehicles(snapshot, routes, now, viewport);
      timing('map_positions_ready', { count: positions.length });
      reply(200, { positions, freshness: snapshotStatus(snapshot, now).feeds.positions }); return;
    }
    if (req.method === 'GET' && url.pathname === '/route-geometry') {
      const route = url.searchParams.get('route')?.trim();
      if (!isValidRouteName(route)) { reply(400, { status: 'error' }); return; }
      const result = await getRouteGeometry(route);
      if (!result) { reply(404, { status: 'not_found' }); return; }
      const etag = `"${result.sha256}"`;
      res.setHeader('Content-Type', 'application/geo+json; charset=utf-8');
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', `public, max-age=${CONFIG.server.routeGeometryCacheSeconds}`);
      if (etagMatches(req.headers['if-none-match'], etag)) { res.writeHead(304).end(); return; }
      res.writeHead(200); res.end(result.body); return;
    }
    if (req.method === 'GET' && url.pathname === '/stops') {
      let viewport;
      try { viewport = parseOptionalViewport(url.searchParams); } catch { reply(400, { status: 'error', message: 'Invalid viewport' }); return; }
      if (!viewport) { reply(400, { status: 'error', message: 'Missing viewport' }); return; }
      const loadTimetable = () => getArrivalStaticData(startedAt);
      const prepared = await loadTimetable();
      const db = await ensureOpenDb(prepared, loadTimetable);
      res.setHeader('Cache-Control', `public, max-age=${CONFIG.server.stopsCacheSeconds}`);
      reply(200, { stops: stopsInViewport(db, viewport) }); return;
    }
    if (req.method === 'GET' && url.pathname === '/vehicle-info') {
      const vehicleId = url.searchParams.get('vehicleId');
      if (!vehicleId || vehicleId.length > 256) { reply(400, { status: 'error' }); return; }
      const loadTimetable = () => getArrivalStaticData(startedAt);
      const { snapshot, db: prepared } = await loadArrivalInputs(loadTimetable, getRealtimeSnapshot);
      const db = await ensureOpenDb(prepared, loadTimetable);
      reply(200, vehicleInfo(db, snapshot, vehicleId)); return;
    }
    let id: unknown; let parsed: any = {};
    if (req.method === 'POST') {
      parsed = await readJsonBody(req);
      id = parsed.sessionId;
    } else if (req.method === 'GET' && ['/stop-info', '/updates'].includes(url.pathname)) {
      id = url.searchParams.get('sessionId');
    } else {
      reply(404, { status: 'unavailable' }); return;
    }
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) { reply(400, { status: 'error' }); return; }
    if (req.method === 'GET' && url.pathname === '/updates') {
      let viewport; try { viewport = parseMapRequest(url.searchParams); } catch { reply(400, { status: 'error', message: 'Invalid viewport' }); return; }
      const sessionStart = performance.now();
      const loadTimetable = () => getArrivalStaticData(startedAt, timing);
      const [session, inputs] = await Promise.all([
        pollSession(id).then(result => {
          timing('session_read', { durationMs: performance.now() - sessionStart, result: result ? 'found' : 'missing' });
          return result;
        }),
        loadArrivalInputs(loadTimetable, getRealtimeSnapshot, timing),
      ]);
      if (!session) { reply(200, { status: 'ok', sessionMissing: true }); return; }
      const { snapshot } = inputs;
      const db = await ensureOpenDb(inputs.db, loadTimetable);
      if (res.destroyed) return;
      const now = Math.floor(startedAt / 1000);
      const calculationStart = performance.now();
      const data = calculateArrivals(db, snapshot, session, now);
      timing('arrivals', { durationMs: performance.now() - calculationStart, freshness: snapshotIsFresh(snapshot, now) ? 'fresh' : 'stale' });
      if (viewport) data.vehicle_positions = buildMapVehicles(db, snapshot, data.vehicle_positions, viewport, now);
      const responseStart = performance.now();
      const response = pollResponse(data, snapshotStatus(snapshot, now), url.searchParams.get('since'), viewport ? { showAll: true, viewport, stops: session.stops } : undefined);
      timing('response_build', { durationMs: performance.now() - responseStart });
      reply(200, response); return;
    }
    if (req.method === 'GET' && url.pathname === '/stop-info') {
      const stopId = url.searchParams.get('stopId');
      if (typeof stopId !== 'string' || !stopId) { reply(400, { status: 'error', message: 'Missing stopId' }); return; }
      const loadTimetable = () => getArrivalStaticData(startedAt);
      const { snapshot, db: prepared } = await loadArrivalInputs(loadTimetable, getRealtimeSnapshot);
      const db = await ensureOpenDb(prepared, loadTimetable);
      const info = stopInfo(db, stopId);
      if (!info) { reply(404, { status: 'error', message: 'Stop not found' }); return; }
      const live = calculateArrivals(db, snapshot, { stops: [{ stop_id: stopId }] }, undefined, { skipForecastHealth: true });
      reply(200, { ...info, next_arrival: live.stop_arrivals[stopId], freshness: snapshotStatus(snapshot, Math.floor(Date.now() / 1000)) }); return;
    }
    if (req.method === 'POST' && ['/restore_session', '/sync-stops'].includes(url.pathname)) {
      const stops = normalizeStops(parsed.stops);
      await updateSession(id, stops);
      reply(200, { status: 'ok' }); return;
    }
    if (req.method === 'POST' && url.pathname === '/select-nearest-stop') {
      const lat = Number(parsed.lat), lon = Number(parsed.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) { reply(400, { status: 'error' }); return; }
      const zoom = Number(parsed.zoom ?? CONFIG.map.savedLocationZoom);
      if (!Number.isFinite(zoom)) { reply(400, { status: 'error' }); return; }
      const loadTimetable = () => getArrivalStaticData(startedAt);
      const prepared = await loadTimetable();
      const db = await ensureOpenDb(prepared, loadTimetable);
      const stop = nearestStop(db, lat, lon, zoom);
      if (!stop) { reply(200, { status: 'none' }); return; }
      reply(200, { status: 'ok', ...stop }); return;
    }
    reply(404, { status: 'unavailable' });
  } catch (error) {
    if (error instanceof HttpError) { reply(error.status, error.payload); return; }
    if (error instanceof StopValidationError) { reply(400, { status: 'error' }); return; }
    console.error('Request failed', error);
    reply(500, { status: 'error' });
  }
});
server.requestTimeout = CONFIG.server.requestTimeoutMs;
server.headersTimeout = CONFIG.server.headersTimeoutMs;
server.keepAliveTimeout = CONFIG.server.keepAliveTimeoutMs;

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => {
    void releaseAllTimetables().finally(() => process.exit(0));
  });
  setTimeout(() => { void releaseAllTimetables().finally(() => process.exit(0)); }, 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
if (endpoint) { const [host, port] = endpoint.split(':'); server.listen(Number(port), host); }
else server.listen(Number(process.env.PORT || CONFIG.server.localPort), CONFIG.server.localHost);
