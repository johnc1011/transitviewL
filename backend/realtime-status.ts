import { CONFIG } from './config.js';

const FUTURE_SKEW = CONFIG.realtime.futureClockSkewSeconds;
const STALE_AFTER = CONFIG.realtime.staleAfterSeconds;

export function feedFreshness(feed: any, now: number) {
  if (feed?.raw === undefined) return 'unavailable';
  const timestamp = Number(feed.feedTimestamp || 0);
  const age = now - timestamp;
  return timestamp && age >= -FUTURE_SKEW && age <= STALE_AFTER && now - Number(feed.lastSuccessfulCheck || 0) <= STALE_AFTER ? 'fresh' : 'stale';
}
export function snapshotIsFresh(snapshot: any, now: number) {
  return feedFreshness(snapshot?.feeds?.positions, now) === 'fresh' &&
    feedFreshness(snapshot?.feeds?.trips, now) === 'fresh';
}
export function snapshotStatus(snapshot: any, now: number) {
  const feeds: Record<string, object> = {};
  for (const name of ['positions','trips']) {
    const {raw, ...metadata} = snapshot?.feeds?.[name] || {};
    const timestamp = Number(metadata.feedTimestamp || 0);
    const age = timestamp ? now - timestamp : null;
    feeds[name] = {...metadata, ageSeconds:age === null ? null : Math.max(0,age),
      status:feedFreshness(snapshot?.feeds?.[name], now)};
  }
  return {schemaVersion:1, checkedAt:snapshot?.checkedAt || null, feeds};
}
