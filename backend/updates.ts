import { createHash } from 'node:crypto';

function stableReplacer(key: string, value: unknown): unknown {
  // position_expires_at shifts with feed.lastSuccessfulCheck on upstream 304 responses;
  // excluding it prevents no-op polls from invalidating the conditional response version.
  if (key === 'position_expires_at') return undefined;
  return value;
}

export function pollResponse(data: object, freshness: object, since: string | null, context?: object) {
  const payload = context === undefined ? data : { context, data };
  const version = createHash('sha256').update(JSON.stringify(payload, stableReplacer)).digest('hex');
  const changed = version !== since;
  return { status: 'ok', changed, version, freshness, ...(changed ? { data } : {}) };
}
