import { DatabaseSync } from 'node:sqlite';
import { CONFIG } from './config.js';

type StopRow = { stop_id: string; stop_name: string; stop_lat: number; stop_lon: number; bearing: number | null };
export function nearestStop(db: DatabaseSync, lat: number, lon: number, zoom: number) {
  if (zoom < CONFIG.map.minStopSelectZoom) return null;
  const threshold = zoom >= CONFIG.map.stopSnapCloseZoom ? CONFIG.map.stopSnapCloseMeters : CONFIG.map.stopSnapDefaultMeters;
  const radius = threshold / 111000;
  const lonRadius = radius / Math.max(0.01, Math.cos(lat * Math.PI / 180));
  const rows = db.prepare("SELECT stop_id, stop_name, stop_lat, stop_lon, bearing FROM stops WHERE stop_id NOT LIKE 'place_%' AND stop_lat BETWEEN ? AND ? AND stop_lon BETWEEN ? AND ?").all(lat - radius, lat + radius, lon - lonRadius, lon + lonRadius) as StopRow[];
  let best: StopRow | null = null, bestDistance = Infinity;
  for (const row of rows) {
    const rad = Math.PI / 180;
    const dlat = (row.stop_lat - lat) * rad, dlon = (row.stop_lon - lon) * rad;
    const a = Math.sin(dlat / 2) ** 2 + Math.cos(lat * rad) * Math.cos(row.stop_lat * rad) * Math.sin(dlon / 2) ** 2;
    const distance = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    if (distance <= threshold && distance < bestDistance) { best = row; bestDistance = distance; }
  }
  return best && { stop_id: best.stop_id, stop_name: best.stop_name, lat: best.stop_lat, lon: best.stop_lon, bearing: best.bearing };
}

export function stopsInViewport(
  db: DatabaseSync,
  viewport: { south: number; west: number; north: number; east: number },
  limit = CONFIG.map.maxViewportStops,
): [number, number, string][] {
  const { south, west, north, east } = viewport;
  const sql = west <= east
    ? "SELECT stop_lat, stop_lon, stop_name FROM stops WHERE stop_id NOT LIKE 'place_%' AND stop_lat BETWEEN ? AND ? AND stop_lon BETWEEN ? AND ? LIMIT ?"
    : "SELECT stop_lat, stop_lon, stop_name FROM stops WHERE stop_id NOT LIKE 'place_%' AND stop_lat BETWEEN ? AND ? AND (stop_lon >= ? OR stop_lon <= ?) LIMIT ?";
  const rows = db.prepare(sql).all(south, north, west, east, limit) as { stop_lat: number; stop_lon: number; stop_name: string | null }[];
  return rows.map(r => [r.stop_lat, r.stop_lon, r.stop_name ?? '']);
}

type RouteRow = { route_short_name: string; service_id: string };
export function stopInfo(db: DatabaseSync, stopId: string, now = new Date()) {
  const stop = db.prepare('SELECT stop_id, stop_name FROM stops WHERE stop_id=?').get(stopId) as { stop_id: string; stop_name: string } | undefined;
  if (!stop) return null;
  const rows = db.prepare('SELECT DISTINCT r.route_short_name, t.service_id FROM stop_times st JOIN trips t ON st.trip_id=t.trip_id JOIN routes r ON r.route_id=t.route_id WHERE st.stop_id=?').all(stopId) as RouteRow[];
  const shifted = new Date(now.getTime() + CONFIG.city.utcOffsetSeconds * 1000);
  const midnight = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const active = new Set<string>();
  for (const offset of [0, 1]) {
    const day = new Date(midnight + offset * 86400000), date = day.toISOString().slice(0, 10).replaceAll('-', '');
    const name = weekdays[day.getUTCDay()];
    const services = new Set((db.prepare(`SELECT service_id FROM calendar WHERE start_date <= ? AND end_date >= ? AND ${name}=1`).all(date, date) as { service_id: string }[]).map(r => r.service_id));
    for (const e of db.prepare('SELECT service_id, exception_type FROM calendar_dates WHERE date=?').all(date) as { service_id: string; exception_type: number }[]) {
      if (e.exception_type === 1) services.add(e.service_id); else if (e.exception_type === 2) services.delete(e.service_id);
    }
    for (const service of services) active.add(service);
  }
  const routes = new Set<string>();
  for (const row of rows) {
    if (active.has(row.service_id)) routes.add(row.route_short_name);
  }
  return { status: 'ok', ...stop, routes: [...routes].sort() };
}
