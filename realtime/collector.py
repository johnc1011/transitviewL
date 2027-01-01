"""Snapshot transitions; AWS and HTTP boundaries live in runtime.py."""
from concurrent.futures import ThreadPoolExecutor
from realtime.config import CONFIG

FEEDS = ('positions', 'trips')
INACTIVITY = CONFIG['realtime']['inactivitySeconds']
STALE_AFTER = CONFIG['realtime']['staleAfterSeconds']
FUTURE_SKEW = CONFIG['realtime']['futureClockSkewSeconds']


class CollectionIdle(Exception):
    """Demand expired before issuing the next upstream request."""


def is_active(demand, now):
    return demand.get('lastActive', 0) > now - INACTIVITY


def feed_status(feed, now):
    timestamp = feed.get('feedTimestamp')
    status = 'unavailable' if 'raw' not in feed else 'stale'
    if timestamp and -FUTURE_SKEW <= now - timestamp <= STALE_AFTER and now - feed.get('lastSuccessfulCheck', 0) <= STALE_AFTER:
        status = 'fresh'
    return {k: v for k, v in {**feed, 'status': status,
            'ageSeconds': max(0, now - timestamp) if timestamp else None}.items() if k not in ('raw', 'rawHash')}


def collect(previous, now, fetch, observe=None):
    # Payloads are treated as read-only; copy only the maps this transition edits.
    snapshot = dict(previous or {'schemaVersion': 1, 'feeds': {}})
    snapshot['feeds'] = dict(snapshot['feeds'])
    if observe: observe('copied')
    snapshot['checkedAt'] = now

    def update_feed(name):
        old = snapshot['feeds'].get(name, {})
        current = dict(old, lastAttempt=now)
        current.pop('parsed', None)
        try:
            status, etag, raw, raw_hash = fetch(name, old.get('etag'))
            if status == 304:
                if 'raw' not in old: raise ValueError('304 without a previous snapshot')
            elif status == 200:
                timestamp = int(raw['header'].get('timestamp', 0)) or None
                if timestamp and timestamp > now + FUTURE_SKEW:
                    raise ValueError('Future feed timestamp')
                if timestamp and old.get('feedTimestamp') and timestamp < old['feedTimestamp']:
                    raise ValueError('Out-of-order feed timestamp')
                if raw_hash is not None and old.get('rawHash') is not None:
                    changed = raw_hash != old.get('rawHash')
                else:
                    changed = raw != old.get('raw')
                current.update(raw=raw, etag=etag, feedTimestamp=timestamp,
                               lastChanged=now if changed else old.get('lastChanged', now))
                if raw_hash is not None:
                    current['rawHash'] = raw_hash
            else: raise ValueError(f'Unexpected HTTP {status}')
            current.update(lastSuccessfulCheck=now, error=None)
        except CollectionIdle:
            raise
        except Exception as error:
            current['error'] = f'{type(error).__name__}: {error}'[:300]
        if observe: observe(name)
        return current

    with ThreadPoolExecutor(max_workers=len(FEEDS)) as pool:
        snapshot['feeds'].update(zip(FEEDS, pool.map(update_feed, FEEDS)))
    return snapshot
