/* Serialized conditional polling, shared by the browser and focused tests. */
globalThis.TransitPolling = {
    create(options) {
        const pollCfg = globalThis.TRANSIT_CONFIG?.frontend?.polling || {};
        const intervalMs = options.intervalMs ?? pollCfg.intervalMs ?? 5000;
        const requestTimeoutMs = options.requestTimeoutMs ?? pollCfg.requestTimeoutMs ?? 25000;
        const fastInitialMs = options.fastStartupInitialMs ?? pollCfg.fastStartupInitialMs ?? 500;
        const fastInitialWindowMs = options.fastStartupInitialWindowMs ?? pollCfg.fastStartupInitialWindowMs ?? 10000;
        const fastSecondaryMs = options.fastStartupSecondaryMs ?? pollCfg.fastStartupSecondaryMs ?? 1000;
        const fastSecondaryWindowMs = options.fastStartupSecondaryWindowMs ?? pollCfg.fastStartupSecondaryWindowMs ?? 30000;
        const maxBackoffMs = options.maxBackoffMs ?? pollCfg.maxBackoffMs ?? 60000;
        const jitterMs = options.jitterMs ?? pollCfg.jitterMs ?? 1000;
        const schedule = options.schedule || setTimeout;
        const cancel = options.cancel || clearTimeout;
        const random = options.random || Math.random;
        const clock = options.clock || Date.now;
        let timer, busy = false, stopped = false, version = '', failures = 0, generation = 0;
        let restored = !options.restoreOnStart, restoring = false, activeController, requestTimeout, held = false;
        let startupAt, startupComplete = !options.fastStartup;
        async function restore(signal) {
            restoring = true;
            try {
                await options.restore(signal);
                signal.throwIfAborted();
                restored = true;
                options.onTiming?.('session-restored');
            } finally {
                restoring = false;
            }
        }
        async function tick() {
            if (busy || stopped || held) return;
            cancel(timer);
            busy = true;
            const run = generation;
            const started = clock();
            startupAt ??= started;
            const controller = new AbortController();
            activeController = controller;
            requestTimeout = setTimeout(() => controller.abort(), requestTimeoutMs);
            let next = intervalMs;
            try {
                if (!restored) {
                    await restore(controller.signal);
                    if (stopped || run !== generation) return;
                }
                if (options.beforePoll) {
                    const ready = await options.beforePoll();
                    if (stopped || run !== generation) return;
                    if (ready === false) { held = true; return; }
                }
                if (stopped || run !== generation) return;
                controller.signal.throwIfAborted();
                const key = options.selectionKey();
                const query = new URLSearchParams({ sessionId: options.sessionId });
                for (const [name, value] of Object.entries(options.requestParams?.() || {})) if (name !== 'sessionId' && name !== 'since') query.set(name, value);
                if (version) query.set('since', version);
                const response = await (options.fetch || fetch)(options.url + '?' + query, { signal: controller.signal, cache: 'no-store' });
                if (!response.ok) throw new Error('Update request failed: ' + response.status);
                const result = await response.json();
                if (stopped || run !== generation) return;
                controller.signal.throwIfAborted();
                if (result.sessionMissing) {
                    version = '';
                    await restore(controller.signal);
                    if (stopped || run !== generation) return;
                    next = 0;
                } else if (key !== options.selectionKey()) {
                    version = '';
                    next = 0;
                } else {
                    if (result.status !== 'ok' || !result.version) throw new Error('Invalid update response');
                    const feeds = result.freshness?.feeds;
                    const fresh = feeds?.positions?.status === 'fresh' && feeds?.trips?.status === 'fresh';
                    options.onTiming?.('first-response');
                    if (fresh) options.onTiming?.('fresh-snapshot');
                    if (result.changed) options.onData(result.data, result.freshness);
                    startupComplete ||= fresh;
                    if (!startupComplete) {
                        const startupElapsed = Math.max(clock(), started + fastInitialMs) - startupAt;
                        if (startupElapsed < fastInitialWindowMs) next = fastInitialMs;
                        else if (Math.max(clock(), started + fastSecondaryMs) - startupAt < fastSecondaryWindowMs) next = fastSecondaryMs;
                    }
                    version = result.version;
                    options.onStatus({ connected: true, freshness: result.freshness, interval:next });
                }
                failures = 0;
            } catch (error) {
                if (stopped || run !== generation) return;
                failures++;
                next = Math.min(maxBackoffMs, intervalMs * 2 ** Math.min(failures, 4)) + Math.floor(random() * jitterMs);
                if (!stopped && run === generation) options.onStatus({ connected: false, error });
            } finally {
                clearTimeout(requestTimeout);
                activeController = undefined;
                busy = false;
                if (!stopped && !held) { cancel(timer); timer = schedule(tick, run !== generation ? 0 : (next === intervalMs || next === fastSecondaryMs || next === fastInitialMs) ? Math.max(0, next - (clock() - started)) : next); }
            }
        }
        return {
            tick,
            invalidate(scheduleNow = true) {
                held = !scheduleNow; version = ''; generation++;
                // Keep a submitted restore ahead of queued stop changes.
                if (!restoring) { clearTimeout(requestTimeout); activeController?.abort(); }
                cancel(timer);
                if (!stopped && !busy && !held) timer = schedule(tick, 0);
            },
            start({ restartStartup = false } = {}) {
                if (restartStartup) { startupAt = undefined; startupComplete = !options.fastStartup; }
                stopped = false; held = false; cancel(timer);
                timer = schedule(tick, options.fastStartup && startupAt === undefined ? 0 : Math.floor(random() * jitterMs));
            },
            stop() { stopped = true; generation++; cancel(timer); clearTimeout(requestTimeout); activeController?.abort(); }
        };
    }
};

globalThis.TransitInactivity = {
    create(options) {
        const inactivityCfg = globalThis.TRANSIT_CONFIG?.frontend?.inactivity || {};
        const clock = options.clock || Date.now;
        const schedule = options.schedule || setTimeout;
        const cancel = options.cancel || clearTimeout;
        const idle = options.idlePromptMs ?? inactivityCfg.idlePromptMs ?? (15 * 60 * 1000);
        const grace = options.gracePauseMs ?? inactivityCfg.gracePauseMs ?? (2 * 60 * 1000);
        let lastActivity = clock(), state = 'active', timer;
        function check() {
            cancel(timer);
            if (state === 'paused') return;
            const elapsed = clock() - lastActivity;
            if (elapsed >= idle + grace) {
                state = 'paused'; options.onPause(); return;
            }
            if (elapsed >= idle && state === 'active') {
                state = 'prompt'; options.onPrompt();
            }
            timer = schedule(check, Math.max  (0, (state === 'prompt' ? idle + grace : idle) - elapsed));
        }
        return {
            start: check,
            check,
            activity() { check(); if (state === 'active') { lastActivity = clock(); check(); } },
            confirm() {
                const wasPaused = state === 'paused';
                state = 'active'; lastActivity = clock();
                if (wasPaused) options.onResume();
                check();
            },
            isPaused() { return state === 'paused'; }
        };
    }
};

