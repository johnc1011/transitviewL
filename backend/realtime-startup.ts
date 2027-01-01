import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { snapshotIsFresh } from './realtime-status.js';
import { CONFIG } from './config.js';

export async function requestRealtimeStartup(
    authorization: string | undefined,
    secretDigest: string | undefined,
    readSnapshot: () => Promise<unknown>,
    wakeCollector: () => Promise<void>,
) {
    if (!secretDigest || !/^[a-f0-9]{64}$/i.test(secretDigest)) return { code: 404, status: 'unavailable' };
    if (!authorization?.startsWith('Bearer ')) return { code: 403, status: 'forbidden' };
    const supplied = createHash('sha256').update(authorization.slice('Bearer '.length)).digest();
    if (!timingSafeEqual(supplied, Buffer.from(secretDigest, 'hex'))) {
        return { code: 403, status: 'forbidden' };
    }

    // Let demand through if a slow storage read cannot establish freshness promptly.
    const deadline = new AbortController();
    const snapshot = await Promise.race([
        readSnapshot().catch(() => undefined),
        delay(CONFIG.realtime.startupReadBudgetMs, undefined, { signal: deadline.signal }),
    ]).finally(() => deadline.abort());
    if (snapshotIsFresh(snapshot, Math.floor(Date.now() / 1000))) {
        return { code: 200, status: 'fresh' };
    }

    await wakeCollector();
    return { code: 200, status: 'wake_requested' };
}
