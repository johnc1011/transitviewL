import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const appSource = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const htmlSource = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function extractCreateStartupTiming() {
    const start = appSource.indexOf('function createStartupTiming()');
    const end = appSource.indexOf('const startupTiming = createStartupTiming();');
    assert.ok(start >= 0 && end > start, 'createStartupTiming function not found in app.js');
    return appSource.slice(start, end);
}

function createFixture({ navEntries = [], paintEntries = [], legacyTiming = null, supportsPaintObserver = true, now = 0 } = {}) {
    const elements = new Map();
    let focusedElement;
    const ids = [
        'session-status',
        'startup-timing',
        'startup-timing-dismiss',
        'startup-timing-ttfb',
        'startup-timing-fcp',
        'startup-timing-scheduled',
        'startup-timing-predicted',
        'startup-timing-vehicles',
        'startup-timing-gps',
        'startup-timing-complete'
    ];
    for (const id of ids) {
        elements.set(id, {
            id,
            textContent: 'Waiting',
            hidden: id === 'startup-timing',
            attributes: id === 'session-status' ? { 'aria-expanded': 'false' } : {},
            listeners: {},
            addEventListener(type, fn) { this.listeners[type] = fn; },
            setAttribute(name, value) { this.attributes[name] = value; },
            focus() { focusedElement = this; }
        });
    }
    const rows = ids.slice(3).map(id => elements.get(id));
    const children = rows.flatMap(output => {
        output.previousElementSibling = { id: `${output.id}-label` };
        return [output.previousElementSibling, output];
    });
    elements.get('startup-timing-complete').parentElement = {
        querySelectorAll: () => rows,
        insertBefore(node, before) {
            children.splice(children.indexOf(node), 1);
            children.splice(children.indexOf(before), 0, node);
        }
    };

    const intersectionCallbacks = [];
    class MockIntersectionObserver {
        constructor(callback) {
            this.callback = callback;
            this.observed = [];
            this.disconnected = false;
            intersectionCallbacks.push(this);
        }
        observe(el) { this.observed.push(el); }
        disconnect() { this.observed = []; this.disconnected = true; }
        takeRecords() { return []; }
        trigger(entries) { this.callback(entries); }
    }

    let paintObserverCallback = null;
    let paintObserverDisconnected = false;
    class MockPerformanceObserver {
        constructor(callback) {
            this.callback = callback;
        }
        observe(opts) {
            if (!supportsPaintObserver) throw new Error('unsupported');
            if (opts.type === 'paint') paintObserverCallback = this.callback;
        }
        disconnect() { paintObserverDisconnected = true; }
    }

    const rafQueue = [];
    let currentNow = now;

    const context = vm.createContext({
        document: {
            getElementById: id => elements.get(id) || null
        },
        IntersectionObserver: MockIntersectionObserver,
        PerformanceObserver: supportsPaintObserver ? MockPerformanceObserver : undefined,
        performance: {
            now: () => currentNow,
            getEntriesByType: type => (type === 'navigation' ? navEntries : type === 'paint' ? paintEntries : []),
            timing: legacyTiming
        },
        requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length; },
        setTimeout: fn => { rafQueue.push(fn); return rafQueue.length; },
        Number,
        Math
    });

    vm.runInContext(extractCreateStartupTiming() + '\nglobalThis.__timing = createStartupTiming();', context);

    return {
        timing: context.__timing,
        status: elements.get('session-status'),
        panel: elements.get('startup-timing'),
        dismiss: elements.get('startup-timing-dismiss'),
        focused: () => focusedElement,
        text: id => elements.get(id).textContent,
        order: () => children.filter(node => rows.includes(node)).map(node => node.id.replace('startup-timing-', '')),
        observers: {
            scheduled: intersectionCallbacks[0],
            predicted: intersectionCallbacks[1],
            vehicles: intersectionCallbacks[2]
        },
        emitPaint(entries) {
            assert.ok(paintObserverCallback, 'Expected paint observer to be registered');
            paintObserverCallback({ getEntries: () => entries });
        },
        isPaintObserverDisconnected: () => paintObserverDisconnected,
        setNow(value) { currentNow = value; },
        flushFrame() { rafQueue.shift()?.(); },
        flushFrames() {
            while (rafQueue.length) {
                const fn = rafQueue.shift();
                fn();
            }
        }
    };
}

test('index.html defines all expected startup timing rows without First API or Fresh snapshot', () => {
    assert.match(htmlSource, />Startup timing \(ms\)<\/h2>/);
    for (const id of [
        'startup-timing-ttfb',
        'startup-timing-fcp',
        'startup-timing-scheduled',
        'startup-timing-predicted',
        'startup-timing-vehicles',
        'startup-timing-gps',
        'startup-timing-complete'
    ]) {
        assert.match(htmlSource, new RegExp(`id="${id}"`), `Missing ${id} in index.html`);
    }
    assert.doesNotMatch(htmlSource, /First API|Fresh snapshot/i);
});

test('the status button opens and dismisses the latest page load timing', () => {
    assert.match(htmlSource, /<section id="startup-timing"[^>]*\bhidden>/);
    assert.match(htmlSource, /<button id="session-status" type="button"[^>]*aria-controls="startup-timing" aria-expanded="false"/);
    assert.doesNotMatch(htmlSource, /dev-mode-toggle/);
    const f = createFixture({ navEntries: [{ responseStart: 85 }] });
    const event = { stopPropagation() {} };

    assert.equal(f.panel.hidden, true);
    f.setNow(250);
    f.timing.markFresh();
    f.flushFrames();
    assert.equal(f.panel.hidden, true);
    f.status.listeners.click(event);
    assert.equal(f.panel.hidden, false);
    assert.equal(f.status.attributes['aria-expanded'], 'true');
    assert.equal(f.text('startup-timing-ttfb'), '85');
    assert.equal(f.text('startup-timing-complete'), '250');
    assert.equal(f.focused(), f.dismiss);

    f.panel.listeners.keydown({ ...event, key: 'Escape' });
    assert.equal(f.panel.hidden, true);
    assert.equal(f.status.attributes['aria-expanded'], 'false');
    assert.equal(f.focused(), f.status);

    f.status.listeners.click(event);
    f.dismiss.listeners.click();
    assert.equal(f.panel.hidden, true);
    assert.equal(f.focused(), f.status);
});

test('startup timing lists milestones chronologically and measures completion after the final paint', () => {
    const f = createFixture({
        navEntries: [{ responseStart: 84.6, responseEnd: 110.2 }],
        paintEntries: []
    });

    assert.equal(f.text('startup-timing-ttfb'), '85');
    assert.equal(f.text('startup-timing-fcp'), 'Waiting');
    assert.equal(f.text('startup-timing-complete'), 'Waiting');

    f.emitPaint([{ name: 'first-paint', startTime: 190 }, { name: 'first-contentful-paint', startTime: 214.4 }]);
    assert.equal(f.text('startup-timing-fcp'), '214');
    assert.equal(f.isPaintObserverDisconnected(), true);
    assert.equal(f.text('startup-timing-complete'), 'Waiting');

    f.timing.vehicles(() => [{}]);
    f.observers.vehicles.trigger([{ isIntersecting: true, intersectionRatio: 1, time: 1050.8 }]);

    // The first scheduled arrival is visible before the fresh response.
    f.timing.scheduled(() => [{}]);
    f.observers.scheduled.trigger([{ isIntersecting: true, intersectionRatio: 1, time: 1380.2 }]);
    assert.equal(f.text('startup-timing-scheduled'), '1380');
    assert.equal(f.text('startup-timing-complete'), 'Waiting');

    // The fresh response renders predicted arrivals.
    f.timing.predicted(() => [{}]);
    f.setNow(4800);
    f.timing.markFresh();

    f.observers.predicted.trigger([{ isIntersecting: true, intersectionRatio: 1, time: 4812.3 }]);
    f.setNow(4825);
    f.timing.gps();
    f.setNow(4830);
    f.timing.gps();
    f.setNow(4840);
    f.flushFrames();

    assert.equal(f.text('startup-timing-predicted'), '4812');
    assert.equal(f.text('startup-timing-vehicles'), '1051');
    assert.equal(f.text('startup-timing-gps'), '4825');
    assert.equal(f.text('startup-timing-complete'), '4840');
    assert.deepEqual(f.order(), ['ttfb', 'fcp', 'vehicles', 'scheduled', 'predicted', 'gps', 'complete']);
});

test('completion waits for pending GPS and another fresh render after the map changes', () => {
    const f = createFixture({ now: 2100 });
    const finishGps = f.timing.begin();
    f.timing.markFresh();
    f.flushFrames();
    assert.equal(f.text('startup-timing-complete'), 'Waiting');

    f.setNow(3620);
    f.timing.waitForFresh();
    const finishMap = f.timing.begin();
    finishGps();
    finishMap();
    f.flushFrames();
    assert.equal(f.text('startup-timing-complete'), 'Waiting');

    f.timing.markFresh();
    f.flushFrame();
    f.timing.rendered();
    f.flushFrame();
    assert.equal(f.text('startup-timing-complete'), 'Waiting');
    f.setNow(3710);
    f.flushFrames();
    assert.equal(f.text('startup-timing-complete'), '3710');
});

test('Startup complete locks after fresh render even if an offscreen vehicle enters view much later', () => {
    const f = createFixture({
        navEntries: [{ responseStart: 62.1, responseEnd: 90 }],
        paintEntries: [{ name: 'first-contentful-paint', startTime: 180.4 }]
    });

    assert.equal(f.text('startup-timing-ttfb'), '62');
    assert.equal(f.text('startup-timing-fcp'), '180');

    f.timing.predicted(() => [{}]);
    f.timing.vehicles(() => [{}]);
    f.setNow(1195);
    f.timing.markFresh();

    // Only predicted is visible during startup; vehicles are offscreen.
    f.observers.predicted.trigger([{ isIntersecting: true, intersectionRatio: 1, time: 1210.2 }]);
    f.setNow(1230);
    f.flushFrames();
    assert.equal(f.text('startup-timing-complete'), '1230');

    // Two minutes later user pans map and a vehicle becomes visible.
    f.observers.vehicles.trigger([{ isIntersecting: true, intersectionRatio: 1, time: 120500 }]);
    assert.equal(f.text('startup-timing-vehicles'), 'Not shown');
    assert.equal(f.text('startup-timing-complete'), '1230');
});

test('Startup complete resolves on fresh empty state when no stops or vehicles render', () => {
    const f = createFixture({
        navEntries: [{ responseStart: 50, responseEnd: 70 }],
        paintEntries: [{ name: 'first-contentful-paint', startTime: 160 }],
        now: 940.7
    });

    f.timing.markFresh();
    f.flushFrames();

    assert.equal(f.text('startup-timing-scheduled'), 'Not shown');
    assert.equal(f.text('startup-timing-predicted'), 'Not shown');
    assert.equal(f.text('startup-timing-vehicles'), 'Not shown');
    f.setNow(1500);
    f.timing.gps();
    assert.equal(f.text('startup-timing-gps'), 'Not received');
    assert.equal(f.text('startup-timing-complete'), '941');
});

test('falls back cleanly when navigation and paint timing APIs are unavailable', () => {
    const f = createFixture({
        navEntries: [],
        paintEntries: [],
        legacyTiming: { navigationStart: 1000, responseStart: 1125 },
        supportsPaintObserver: false
    });

    assert.equal(f.text('startup-timing-ttfb'), '125');
    assert.equal(f.text('startup-timing-fcp'), 'Unavailable');
});
