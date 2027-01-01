import { CONFIG } from './config.js';

export type Stop = {
  stop_id: string;
  lat: number;
  lon: number;
  stop_name?: string;
  bearing?: number | null;
};

export class StopValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StopValidationError';
  }
}

export function normalizeStops(value: unknown): Stop[] {
  if (!Array.isArray(value) || value.length > CONFIG.session.maxSelectedStops) throw new StopValidationError('Invalid stops');
  const seen = new Set<string>();
  const normalized: Stop[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') throw new StopValidationError('Invalid stop');
    const stop = raw as Record<string, unknown>;
    const lat = Number(stop.lat);
    const lon = Number(stop.lon);
    if (
      typeof stop.stop_id !== 'string' || !stop.stop_id || stop.stop_id.length > 64 ||
      !Number.isFinite(lat) || lat < -90 || lat > 90 ||
      !Number.isFinite(lon) || lon < -180 || lon > 180
    ) {
      throw new StopValidationError('Invalid stop');
    }
    if (seen.has(stop.stop_id)) continue;
    seen.add(stop.stop_id);
    const clean: Stop = { stop_id: stop.stop_id, lat, lon };
    if (typeof stop.stop_name === 'string' && stop.stop_name.length <= 256) clean.stop_name = stop.stop_name;
    if (stop.bearing === null || (typeof stop.bearing === 'number' && Number.isFinite(stop.bearing))) clean.bearing = stop.bearing;
    normalized.push(clean);
  }
  return normalized;
}

export type Mutation = { type: 'touch' } | { type: 'sync'; stops: Stop[] };
export function applyMutation(item: Record<string, any>, mutation: Mutation): Record<string, any> {
  const updated = { ...item };
  if (mutation.type === 'sync') {
    updated.stops = normalizeStops(mutation.stops);
  }
  return updated;
}
