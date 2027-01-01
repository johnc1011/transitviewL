/**
 * Main Application Logic
 */

// --- Session & Env ---
function getSafeStorage(kind) {
    try {
        return window[kind] || null;
    } catch (_) {
        return null;
    }
}
function safeStorageGet(storage, key) {
    try { return storage ? storage.getItem(key) : null; } catch (_) { return null; }
}
function safeStorageSet(storage, key, value) {
    try {
        if (!storage) return false;
        storage.setItem(key, value);
        return true;
    } catch (_) {
        return false;
    }
}

const localStore = getSafeStorage('localStorage');
const sessionStore = getSafeStorage('sessionStorage');

let sessionId = safeStorageGet(localStore, 'translink_tracker_session_id');
if (!sessionId) {
    sessionId = typeof self.crypto?.randomUUID === 'function'
        ? self.crypto.randomUUID()
        : 'sess_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    safeStorageSet(localStore, 'translink_tracker_session_id', sessionId);
}

function createStartupTiming() {
    const toggle = document.getElementById('session-status');
    const panel = document.getElementById('startup-timing');
    const dismiss = document.getElementById('startup-timing-dismiss');

    function setTimingOpen(open) {
        panel.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        if (open) dismiss.focus();
        else toggle.focus();
    }

    toggle.addEventListener('click', event => {
        event.stopPropagation();
        setTimingOpen(panel.hidden);
    });
    dismiss.addEventListener('click', () => setTimingOpen(false));
    panel.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            setTimingOpen(false);
        }
    });

    const completeOutput = document.getElementById('startup-timing-complete');
    const completeLabel = completeOutput.previousElementSibling;
    const list = completeOutput.parentElement;
    const milestones = Array.from(list.querySelectorAll('dd'), output => ({
        output, label: output.previousElementSibling, time: Infinity
    })).filter(row => row.output !== completeOutput);
    const gpsMilestone = milestones.find(row => row.output.id === 'startup-timing-gps');
    const visibilityChecks = [];
    let pendingTasks = 0;
    let fresh = false;
    let startupCompleted = false;
    let renderVersion = 0;
    let framePending = false;

    function recordMilestone(id, time) {
        if (startupCompleted || !Number.isFinite(time) || time < 0) return;
        const row = milestones.find(milestone => milestone.output.id === id);
        if (!row || Number.isFinite(row.time)) return;
        row.time = time;
        row.output.textContent = String(Math.round(time));
        for (const { label, output } of [...milestones].sort((a, b) => a.time - b.time)) {
            list.insertBefore(label, completeLabel);
            list.insertBefore(output, completeLabel);
        }
    }

    function scheduleFinalize() {
        if (startupCompleted || framePending || !fresh || pendingTasks) return;
        framePending = true;
        const version = renderVersion;
        const nextFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout;
        // The second frame follows the paint containing the final startup changes.
        nextFrame(() => nextFrame(() => {
            framePending = false;
            if (version !== renderVersion || !fresh || pendingTasks) {
                scheduleFinalize();
                return;
            }
            for (const finish of visibilityChecks) finish();
            if (gpsMilestone && !Number.isFinite(gpsMilestone.time)) gpsMilestone.output.textContent = 'Not received';
            const total = Math.max(performance.now(), ...milestones.filter(row => Number.isFinite(row.time)).map(row => row.time));
            layoutObserver?.disconnect();
            startupCompleted = true;
            completeOutput.textContent = String(Math.round(total));
        }));
    }

    function rendered() {
        if (startupCompleted) return;
        renderVersion++;
        scheduleFinalize();
    }

    function begin() {
        if (startupCompleted) return () => {};
        pendingTasks++;
        rendered();
        return () => {
            pendingTasks--;
            rendered();
        };
    }

    // Document TTFB (Navigation Timing Level 2, fallback to legacy performance.timing).
    const navEntry = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
        ? performance.getEntriesByType('navigation')[0]
        : null;
    if (navEntry && Number.isFinite(navEntry.responseStart) && (navEntry.responseStart > 0 || navEntry.responseEnd > 0)) {
        recordMilestone('startup-timing-ttfb', navEntry.responseStart);
    } else if (typeof performance !== 'undefined' && performance.timing &&
        performance.timing.responseStart > 0 && performance.timing.navigationStart > 0) {
        recordMilestone('startup-timing-ttfb', performance.timing.responseStart - performance.timing.navigationStart);
    } else {
        const ttfbOutput = document.getElementById('startup-timing-ttfb');
        if (ttfbOutput) ttfbOutput.textContent = 'Unavailable';
    }

    // First Contentful Paint (FCP).
    const existingPaint = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
        ? performance.getEntriesByType('paint').find(entry => entry.name === 'first-contentful-paint')
        : null;
    if (existingPaint && Number.isFinite(existingPaint.startTime)) {
        recordMilestone('startup-timing-fcp', existingPaint.startTime);
    } else if (typeof PerformanceObserver === 'function') {
        try {
            const paintObserver = new PerformanceObserver(list => {
                const fcp = list.getEntries().find(entry => entry.name === 'first-contentful-paint');
                if (!fcp || !Number.isFinite(fcp.startTime)) return;
                recordMilestone('startup-timing-fcp', fcp.startTime);
                paintObserver.disconnect();
            });
            paintObserver.observe({ type: 'paint', buffered: true });
        } catch (_) {
            const fcpOutput = document.getElementById('startup-timing-fcp');
            if (fcpOutput) fcpOutput.textContent = 'Unavailable';
        }
    } else {
        const fcpOutput = document.getElementById('startup-timing-fcp');
        if (fcpOutput) fcpOutput.textContent = 'Unavailable';
    }

    // Observe the rendered elements so empty results and offscreen markers do
    // not count. Intersection timestamps are relative to page navigation.
    function firstVisible(id) {
        function recordVisible(entries) {
            const visible = entries.find(entry => entry.isIntersecting && entry.intersectionRatio > 0);
            if (!observer || !visible) return;
            recordMilestone(id, visible.time);
            observer.disconnect();
            observer = null;
        }
        let observer = new IntersectionObserver(recordVisible);
        visibilityChecks.push(() => {
            if (!observer) return;
            recordVisible(observer.takeRecords());
            if (!observer) return;
            observer.disconnect();
            observer = null;
            document.getElementById(id).textContent = 'Not shown';
        });
        return getElements => {
            if (!observer) return;
            recordVisible(observer.takeRecords());
            if (!observer) return;
            observer.disconnect();
            for (const element of getElements()) observer.observe(element);
        };
    }

    const layoutObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(rendered) : null;
    for (const id of ['map', 'bottom-panel-container']) {
        layoutObserver?.observe(document.getElementById(id));
    }

    return {
        scheduled: firstVisible('startup-timing-scheduled'),
        predicted: firstVisible('startup-timing-predicted'),
        vehicles: firstVisible('startup-timing-vehicles'),
        gps() { recordMilestone('startup-timing-gps', performance.now()); },
        begin,
        rendered,
        waitForFresh() { fresh = false; },
        markFresh() { fresh = true; scheduleFinalize(); }
    };
}

const startupTiming = createStartupTiming();

const APP_CONFIG = globalThis.TRANSIT_CONFIG || {};
const CITY_CONFIG = APP_CONFIG.city || {};
const MAP_CONFIG = APP_CONFIG.map || {};
const UI_CONFIG = APP_CONFIG.frontend?.ui || {};
const CITY_CENTER = {
    lat: CITY_CONFIG.center?.lat ?? -27.4698,
    lon: CITY_CONFIG.center?.lon ?? 153.0251,
};

function getApiUrl(endpoint) {
    return (window.TRANSIT_API_ORIGIN || APP_CONFIG.frontend?.localApiOrigin || 'http://127.0.0.1:5001') + endpoint;
}

function readSavedState() {
    const saved = safeStorageGet(localStore, 'translink_tracker_state');
    if (!saved) return null;
    try {
        return JSON.parse(saved);
    } catch (e) {
        console.error('Load state error', e);
        return null;
    }
}

const initialSavedState = readSavedState();
const initialViewCenter = (
    initialSavedState?.lastLocation &&
    Number.isFinite(Number(initialSavedState.lastLocation.lat)) &&
    Number.isFinite(Number(initialSavedState.lastLocation.lon))
)
    ? [Number(initialSavedState.lastLocation.lat), Number(initialSavedState.lastLocation.lon)]
    : [CITY_CENTER.lat, CITY_CENTER.lon];
const initialViewZoom = initialSavedState?.lastLocation ? (MAP_CONFIG.savedLocationZoom ?? 15) : (MAP_CONFIG.defaultZoom ?? 12);

const map = L.map('map', { zoomControl: false, boxZoom: false }).setView(initialViewCenter, initialViewZoom);
L.DomEvent.disableClickPropagation(document.getElementById('session-status'));
const hamburgerEl = document.getElementById('hamburger-menu');
if (hamburgerEl) L.DomEvent.disableClickPropagation(hamburgerEl);
L.control.zoom({ position: 'bottomright' }).addTo(map);
const recenterBtnEl = document.getElementById('recenter-btn');
if (recenterBtnEl) {
    const recenterControl = L.control({ position: 'bottomright' });
    recenterControl.onAdd = () => {
        const container = L.DomUtil.create('div', 'leaflet-control hud-recenter-control');
        container.appendChild(recenterBtnEl);
        L.DomEvent.disableClickPropagation(container);
        L.DomEvent.disableScrollPropagation(container);
        return container;
    };
    recenterControl.addTo(map);
}
const baseTiles = L.tileLayer(MAP_CONFIG.tileUrl || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: MAP_CONFIG.maxZoom ?? 19,
    attribution: MAP_CONFIG.tileAttribution || '&copy; OpenStreetMap'
});
let finishMapTiles;
baseTiles.on('loading', () => { finishMapTiles ??= startupTiming.begin(); });
baseTiles.on('load', () => { finishMapTiles?.(); finishMapTiles = null; });
baseTiles.addTo(map);

// --- State & Markers ---
let userMarker = null;
let userCircle = null;
const vehicleMarkers = Object.create(null);
const selectedStopMarkers = {};  // stop_id -> Leaflet circleMarker
const selectedStopData = {};     // stop_id -> {stop_id, stop_name, lat, lon, bearing}
const vehicleData = Object.create(null); // Store vehicle data for info box
let isResetting = false;
let lastGpsLatLng = null;
let sessionPaused = false;
let initialLocationSet = false;
let programmaticInitialView = false;
let gpsError = null;
let mapNoticeTimer = null;
let lastDetailFetchKey = null;
let locationWatchActive = false;

function showMapNotice(message) {
    if (typeof document === 'undefined' || !message) return;
    let el = document.getElementById('map-notice');
    if (!el) {
        el = document.createElement('div');
        el.id = 'map-notice';
        el.className = 'map-notice';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        (document.getElementById('map') || document.body).appendChild(el);
    }
    el.textContent = message;
    el.hidden = false;
    clearTimeout(mapNoticeTimer);
    mapNoticeTimer = setTimeout(() => { el.hidden = true; }, globalThis.TRANSIT_CONFIG?.frontend?.ui?.mapNoticeDurationMs ?? 3500);
}

let livePolling = null;
let selectionEpoch = 0;
let selectionResetEpoch = 0;
let selectionDirty = false;
let selectionSyncFailed = false;
let vehicleFocusRequest = 0;
let pendingVehicleFocus = null;
let startupPositionFeed = null;
let fullMapReceived = false;
let showAllMap = TransitMapView.read(localStore);
let mapMoving = false;
let mapSettleTimer;
let markerExpiryTimer = null;
let routeRequest = 0;
let detailRequest = 0;
let routeUnavailableId = null;

const mapToggle = document.getElementById('show-all-map-toggle');
mapToggle.checked = showAllMap;
let vehicleCountControl;

function updateVehicleCount() {
    if (!showAllMap || !vehicleCountControl) return;
    const bounds = map.getBounds();
    const useRect = typeof TransitMapView.boundsRect === 'function' && typeof TransitMapView.containsRect === 'function';
    const rect = useRect ? TransitMapView.boundsRect(bounds) : null;
    let count = 0;
    for (const id of Object.keys(vehicleMarkers)) {
        const v = vehicleData[id];
        if (!v) continue;
        if (useRect ? TransitMapView.containsRect(rect, v.lat, v.lon) : TransitMapView.contains(bounds, v.lat, v.lon)) {
            count++;
        }
    }
    vehicleCountControl._container.textContent = 'Vehicles: ' + count;
}

function removeVehicle(id, preserveSelection = false) {
    const isSelected = typeof getSelectedVehicleId === 'function' && getSelectedVehicleId() === id;
    if (vehicleMarkers[id]) {
        map.removeLayer(vehicleMarkers[id]);
        delete vehicleMarkers[id];
    }
    if (preserveSelection && isSelected) {
        if (typeof removeGlowOverlay === 'function') removeGlowOverlay();
        return;
    }
    delete vehicleData[id];
    if (typeof clearVehicleCsvData === 'function') clearVehicleCsvData(id);
    if (!preserveSelection && isSelected) {
        routeRequest++;
        detailRequest++;
        routeUnavailableId = null;
        if (typeof lastDetailFetchKey !== 'undefined') lastDetailFetchKey = null;
        routeLayer.clearLayers();
        if (typeof hideMobileVehicleInfoBox === 'function') hideMobileVehicleInfoBox();
    }
}

function pruneVehicles() {
    const now = Date.now() / 1000;
    const bounds = map.getBounds();
    const useRect = typeof TransitMapView.boundsRect === 'function' && typeof TransitMapView.containsRect === 'function';
    const rect = useRect ? TransitMapView.boundsRect(bounds) : null;
    for (const id of Object.keys(vehicleData)) {
        const v = vehicleData[id];
        if (v.position_expires_at && v.position_expires_at <= now) {
            removeVehicle(id);
        } else if (vehicleMarkers[id]) {
            const inside = useRect
                ? TransitMapView.containsRect(rect, v.lat, v.lon)
                : TransitMapView.contains(bounds, v.lat, v.lon);
            if (!inside) removeVehicle(id, true);
        }
    }
    updateVehicleCount();
}

function startMarkerExpiryTimer() {
    if (markerExpiryTimer || !showAllMap || sessionPaused) return;
    markerExpiryTimer = setInterval(pruneVehicles, globalThis.TRANSIT_CONFIG?.frontend?.ui?.markerPruneIntervalMs ?? 1000);
}

function stopMarkerExpiryTimer() {
    if (markerExpiryTimer) {
        clearInterval(markerExpiryTimer);
        markerExpiryTimer = null;
    }
}

function enableMapCounter() {
    if (vehicleCountControl) {
        startMarkerExpiryTimer();
        return;
    }
    vehicleCountControl = L.control({ position: 'topleft' });
    vehicleCountControl.onAdd = () => {
        const el = L.DomUtil.create('div', 'map-vehicle-count');
        el.id = 'map-vehicle-count';
        el.setAttribute('aria-live', 'polite');
        return el;
    };
    vehicleCountControl.addTo(map);
    updateVehicleCount();
    startMarkerExpiryTimer();
}

function disableMapCounter() {
    stopMarkerExpiryTimer();
    if (vehicleCountControl) {
        map.removeControl(vehicleCountControl);
        vehicleCountControl = null;
    }
}

window.onVehicleInfoBoxClose = function () {
    routeRequest++;
    detailRequest++;
    routeUnavailableId = null;
    lastDetailFetchKey = null;
    routeLayer.clearLayers();
    for (const id of Object.keys(vehicleData)) {
        if (!vehicleMarkers[id]) delete vehicleData[id];
    }
};

mapToggle.addEventListener('change', () => {
    cancelVehicleFocus();
    showAllMap = mapToggle.checked;
    TransitMapView.write(localStore, showAllMap);
    clearTimeout(mapSettleTimer);
    mapMoving = false;
    startupPositionFeed = null;
    Object.keys(vehicleData).forEach(id => removeVehicle(id));
    if (typeof getSelectedVehicleId === 'function' && getSelectedVehicleId()) {
        if (typeof hideMobileVehicleInfoBox === 'function') hideMobileVehicleInfoBox();
    }
    if (showAllMap) enableMapCounter();
    else disableMapCounter();
    livePolling?.invalidate();
});

map.on('movestart zoomstart', () => {
    if (!showAllMap || programmaticInitialView) return;
    mapMoving = true;
    clearTimeout(mapSettleTimer);
    livePolling?.invalidate(false);
});

map.on('moveend zoomend', () => {
    if (!showAllMap || programmaticInitialView) return;
    clearTimeout(mapSettleTimer);
    mapSettleTimer = setTimeout(() => {
        mapMoving = false;
        pruneVehicles();
        livePolling?.invalidate();
    }, 150);
});

if (showAllMap) enableMapCounter();

let finishMapMove;
map.on('movestart', () => {
    if (programmaticInitialView) return;
    finishMapMove ??= startupTiming.begin();
    if (showAllMap) startupTiming.waitForFresh();
});
map.on('moveend', () => { finishMapMove?.(); finishMapMove = null; });
map.on('resize', startupTiming.rendered);

let selectionTail = Promise.resolve();
let retrySyncTimer = null;
const savedLists = SavedStopLists.create(localStore);
const speechButton = document.getElementById('tts-toggle-btn');
const speechRow = document.getElementById('tts-toggle-row');
const speechSubtitle = document.getElementById('tts-toggle-subtitle');
const speechSupported = !!(window.speechSynthesis && window.SpeechSynthesisUtterance);
const announcer = ArrivalAnnouncer.create({
    speak: text => { try { window.speechSynthesis.speak(new window.SpeechSynthesisUtterance(text)); } catch (_) {} },
    cancel: () => { try { window.speechSynthesis?.cancel(); } catch (_) {} },
    schedule: (fn, ms) => setInterval(fn, ms),
    clear: id => clearInterval(id),
    relative: secondsToRelative
});
let speechEnabled = false;
if (!speechSupported) {
    speechButton.disabled = true;
    speechRow?.classList.add('is-disabled');
    if (speechSubtitle) speechSubtitle.textContent = 'Unavailable in this browser';
    speechButton.title = 'Spoken arrivals are unavailable in this browser';
}
speechButton.addEventListener('change', () => {
    speechEnabled = speechButton.checked;
    speechButton.setAttribute('aria-label', speechEnabled ? 'Disable spoken arrivals' : 'Enable spoken arrivals');
    if (speechEnabled) announcer.enable();
    else announcer.disable();
});

function invalidateSelection(preserveDisplayedArrivals = false) {
    cancelVehicleFocus();
    selectionEpoch++;
    window._lastArrivalsData = null;
    announcer.invalidate();
    if (!preserveDisplayedArrivals && typeof renderArrivalTable === 'function') {
        renderArrivalTable([], 'arrivals-container', 'arrivals-header', 'Loading arrivals…');
    }
    livePolling?.invalidate();
    updateSaveButton();
}

function queueSelection(work) {
    const result = selectionTail.then(work);
    selectionTail = result.catch(() => {});
    return result;
}

function recordSessionSynced() {
    const key = Object.keys(selectedStopData).sort().join(',');
    safeStorageSet(localStore, 'translink_last_session_sync', JSON.stringify({ key, at: Date.now() }));
}

function hasRecentSessionSync() {
    const raw = safeStorageGet(localStore, 'translink_last_session_sync');
    if (!raw) return false;
    try {
        const parsed = JSON.parse(raw);
        const key = Object.keys(selectedStopData).sort().join(',');
        return parsed.key === key && Number.isFinite(parsed.at) && (Date.now() - parsed.at) < 25 * 60 * 1000;
    } catch (_) {
        return false;
    }
}

async function syncSelectionNow() {
    const stops = Object.values(selectedStopData);
    const response = await fetch(getApiUrl('/sync-stops'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, stops })
    });
    if (!response.ok) throw new Error('Stop sync failed: ' + response.status);
    recordSessionSynced();
}

function requestSelectionSync() {
    selectionDirty = true;
    selectionSyncFailed = false;
    clearTimeout(retrySyncTimer);
    retrySyncTimer = null;
    return queueSelection(async () => {
        const epoch = selectionEpoch;
        try {
            await syncSelectionNow();
            if (epoch === selectionEpoch) {
                selectionDirty = false;
                selectionSyncFailed = false;
                document.getElementById('saved-lists-status').textContent = '';
                livePolling?.invalidate();
            }
        } catch (error) {
            selectionSyncFailed = true;
            document.getElementById('saved-lists-status').textContent = 'Could not sync stops. Your selection is saved; retrying…';
            showMapNotice('Could not sync stops. Retrying…');
            livePolling?.invalidate();
            if (!sessionPaused && !isResetting) {
                retrySyncTimer = setTimeout(requestSelectionSync, 5000);
            }
            throw error;
        }
    }).catch(error => console.error('[Sync]', error));
}

const BRISBANE_CENTER = {
    lat: globalThis.TRANSIT_CONFIG?.city?.center?.lat ?? -27.4698,
    lon: globalThis.TRANSIT_CONFIG?.city?.center?.lon ?? 153.0251,
};
const MAX_REGION_DISTANCE_KM = globalThis.TRANSIT_CONFIG?.city?.maxRegionDistanceKm ?? 150;

let isRegionWarningDismissed = safeStorageGet(sessionStore, 'translink_tracker_region_dismissed') === 'true';

const MAX_ROUTE_CACHE_ENTRIES = globalThis.TRANSIT_CONFIG?.map?.maxRouteCacheEntries ?? 32;
const routeCache = new Map();
function getCachedRoute(routeNum) {
    if (!routeCache.has(routeNum)) return undefined;
    const value = routeCache.get(routeNum);
    routeCache.delete(routeNum);
    routeCache.set(routeNum, value);
    return value;
}
function setCachedRoute(routeNum, value) {
    if (routeCache.has(routeNum)) routeCache.delete(routeNum);
    routeCache.set(routeNum, value);
    while (routeCache.size > MAX_ROUTE_CACHE_ENTRIES) {
        const oldest = routeCache.keys().next().value;
        if (oldest === undefined) break;
        routeCache.delete(oldest);
    }
}

const routePane = typeof map.createPane === 'function' ? map.createPane('routePane') : null;
if (routePane) routePane.style.zIndex = '390';

function getRouteStopStyle(zoom) {
    if (zoom <= 11) return { radius: 2.5, weight: 1.5 };
    if (zoom <= 12) return { radius: 3, weight: 1.5 };
    if (zoom <= 14) return { radius: 4, weight: 2 };
    return { radius: 5, weight: 2 };
}

const routeLayer = L.geoJSON(null, {
    pane: routePane ? 'routePane' : 'overlayPane',
    filter: (f) => f.properties?.type === 'route_line' || f.properties?.type === 'transit_stop',
    style: () => ({ color: '#007bff', weight: 5, opacity: 0.7, interactive: false }),
    pointToLayer: (feature, latlng) => {
        const stopName = String(feature.properties?.stop_name || '').trim();
        const { radius, weight } = getRouteStopStyle(typeof map.getZoom === 'function' ? map.getZoom() : 15);
        const marker = L.circleMarker(latlng, {
            pane: routePane ? 'routePane' : 'overlayPane',
            radius,
            weight,
            color: '#007bff',
            fillColor: '#ffffff',
            fillOpacity: 1,
            className: 'route-stop-marker',
        });
        if (stopName && typeof marker.bindTooltip === 'function') {
            const safeName = typeof escapeHtml === 'function' ? escapeHtml(stopName) : stopName;
            marker.bindTooltip(safeName, {
                direction: 'top',
                offset: [0, -6],
                className: 'route-stop-tooltip',
            });
        }
        marker.on('click', (e) => {
            L.DomEvent.stopPropagation(e);
            if (typeof routeLayer.eachLayer === 'function') {
                routeLayer.eachLayer((layer) => {
                    if (layer !== marker && typeof layer.closeTooltip === 'function') layer.closeTooltip();
                });
            }
            if (typeof marker.openTooltip === 'function') marker.openTooltip();
        });
        return marker;
    },
}).addTo(map);

function updateRouteStopSizes() {
    if (typeof routeLayer.eachLayer !== 'function') return;
    const { radius, weight } = getRouteStopStyle(typeof map.getZoom === 'function' ? map.getZoom() : 15);
    routeLayer.eachLayer((layer) => {
        if (layer.feature?.properties?.type === 'transit_stop' && typeof layer.setRadius === 'function') {
            layer.setRadius(radius);
            if (typeof layer.setStyle === 'function') layer.setStyle({ weight });
        }
    });
}
map.on('zoomend', updateRouteStopSizes);

// --- Functions ---
function findNextArrivalForStop(stopId, arrivalsData) {
    if (!arrivalsData) return null;
    if (arrivalsData.stop_arrivals && Object.hasOwn(arrivalsData.stop_arrivals, stopId)) return arrivalsData.stop_arrivals[stopId];
    const allArrivals = arrivalsData.next_five_arrivals || [];
    const now = new Date();
    const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    const matches = allArrivals.filter(a => a.stop_id === stopId && (a.predicted_epoch ? a.predicted_epoch >= Date.now()/1000 : (a.predicted_seconds_int || 0) >= nowSec));
    if (matches.length > 0) {
        matches.sort((a, b) => (a.predicted_seconds_int || 0) - (b.predicted_seconds_int || 0));
        const best = matches[0];
        return {
            route: best.route,
            time: best.predicted_arrival,
            scheduled: best.scheduled_arrival,
            destination: best.destination,
            destination_arrival: best.destination_arrival,
            destination_arrival_type: best.destination_arrival_type,
            is_active: best.is_active
        };
    }
    return null;
}

async function highlightRoute(routeNum, destination, directionId, request, vehicleId, shapeId) {
    routeLayer.clearLayers();
    const rNumStr = String(routeNum).replace('*', '').trim();
    const destStr = String(destination || "").trim();
    const shapeIdStr = shapeId != null ? String(shapeId).trim() : '';
    const hasDir = directionId !== null && directionId !== undefined && String(directionId).trim() !== '';
    const dirIdStr = hasDir ? String(directionId).trim() : '';

    if (!getCachedRoute(rNumStr)) {
        try {
            const res = await fetch(`${getApiUrl('/route-geometry')}?route=${encodeURIComponent(rNumStr)}`);
            if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
            setCachedRoute(rNumStr, await res.json());
        } catch (err) { console.error(`Error loading GeoJSON for ${rNumStr}:`, err); return false; }
    }

    if (request !== routeRequest || getSelectedVehicleId() !== vehicleId || (vehicleData[vehicleId] && vehicleData[vehicleId].route !== routeNum)) return false;
    const data = getCachedRoute(rNumStr);
    if (!Array.isArray(data?.features)) return false;
    const lines = data.features.filter(f => f.properties?.type === 'route_line' && String(f.properties.route_num).trim() === rNumStr);
    let activeLine = shapeIdStr ? lines.find(f => String(f.properties.shape_id || '').trim() === shapeIdStr) : null;
    if (!activeLine && hasDir && destStr) {
        activeLine = lines.find(f => String(f.properties.direction_id) === dirIdStr && String(f.properties.destination || '').trim() === destStr);
    }
    if (!activeLine && hasDir) {
        activeLine = lines.find(f => String(f.properties.direction_id) === dirIdStr && f.properties.is_default)
            || lines.find(f => String(f.properties.direction_id) === dirIdStr);
    }
    if (!activeLine && destStr) {
        activeLine = lines.find(f => String(f.properties.destination || '').trim() === destStr);
    }
    if (!activeLine && !hasDir) {
        activeLine = lines.find(f => f.properties.is_default) || lines[0];
    }
    if (!activeLine) return false;

    routeLayer.addData(activeLine);
    const activeDir = String(activeLine.properties?.direction_id ?? '').trim();
    const activeShapeId = String(activeLine.properties?.shape_id ?? '').trim();
    const hasPerShapeStops = data.features.some(f =>
        f.properties?.type === 'transit_stop' &&
        String(f.properties.route_num).trim() === rNumStr &&
        String(f.properties.direction_id ?? '').trim() === activeDir &&
        (Array.isArray(f.properties.shape_ids) || typeof f.properties.shape_id === 'string')
    );
    const stops = data.features.filter(f => {
        if (
            f.properties?.type !== 'transit_stop' ||
            String(f.properties.route_num).trim() !== rNumStr ||
            String(f.properties.direction_id ?? '').trim() !== activeDir ||
            !Array.isArray(f.geometry?.coordinates) ||
            f.geometry.coordinates.length < 2 ||
            typeof f.geometry.coordinates[0] !== 'number' ||
            !Number.isFinite(f.geometry.coordinates[0]) ||
            typeof f.geometry.coordinates[1] !== 'number' ||
            !Number.isFinite(f.geometry.coordinates[1])
        ) return false;
        if (hasPerShapeStops) {
            if (!activeShapeId) return activeLine.properties?.is_default !== false;
            if (Array.isArray(f.properties.shape_ids)) {
                return f.properties.shape_ids.some(id => String(id).trim() === activeShapeId);
            }
            if (typeof f.properties.shape_id === 'string') {
                return f.properties.shape_id.trim() === activeShapeId;
            }
            return false;
        }
        return activeLine.properties?.is_default !== false;
    });
    if (stops.length) {
        routeLayer.addData({ type: 'FeatureCollection', features: stops });
    }
    return true;
}

function saveStateToLocalStorage() {
    if (isResetting) return;
    const state = {
        lastLocation: userMarker ? { lat: userMarker.getLatLng().lat, lon: userMarker.getLatLng().lng }
                     : (lastGpsLatLng ? { lat: lastGpsLatLng.lat, lon: lastGpsLatLng.lng } : null),
        selectedStops: Object.values(selectedStopData)
    };
    safeStorageSet(localStore, 'translink_tracker_state', JSON.stringify(state));
}


function loadStateFromLocalStorage() {
    const state = initialSavedState || readSavedState();
    if (!state) return;
    try {
        if (state.lastLocation && Number.isFinite(Number(state.lastLocation.lat)) && Number.isFinite(Number(state.lastLocation.lon))) {
            lastGpsLatLng = L.latLng(Number(state.lastLocation.lat), Number(state.lastLocation.lon));
            document.getElementById('recenter-btn')?.classList.add('has-gps');
            const distFromCenter = getDistance(lastGpsLatLng.lat, lastGpsLatLng.lng, BRISBANE_CENTER.lat, BRISBANE_CENTER.lon);
            const warningEl = document.getElementById('region-warning');
            if (warningEl) {
                warningEl.style.display = (distFromCenter > MAX_REGION_DISTANCE_KM && !isRegionWarningDismissed) ? 'flex' : 'none';
            }
        }
        if (Array.isArray(state.selectedStops) && state.selectedStops.length > 0) {
            state.selectedStops.forEach(s => {
                if (s && typeof s.stop_id === 'string' && s.stop_id && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lon))) {
                    addSelectedStopMarker(s);
                }
            });
        }
    } catch (e) { console.error("Load state error", e); }
}

function getDistance(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function onLocationFound(e) {
    startupTiming.gps();
    gpsError = null;
    // Region check: Show warning if user is outside Brisbane (>150km)
    const distFromCenter = getDistance(e.latlng.lat, e.latlng.lng, BRISBANE_CENTER.lat, BRISBANE_CENTER.lon);
    const warningEl = document.getElementById('region-warning');
    if (warningEl) {
        warningEl.style.display = (distFromCenter > MAX_REGION_DISTANCE_KM && !isRegionWarningDismissed) ? 'flex' : 'none';
    }

    const radius = e.accuracy / 2;
    if (userMarker) {
        userMarker.setLatLng(e.latlng);
        userCircle.setLatLng(e.latlng).setRadius(radius);
    } else {
        userCircle = L.circle(e.latlng, { radius, color: '#4285F4', weight: 1, fillOpacity: 0.1, interactive: false }).addTo(map);
        userMarker = L.circleMarker(e.latlng, { className: 'user-location-dot', radius: 7, fillOpacity: 1, interactive: false }).addTo(map);
    }
    const prevSaved = onLocationFound._lastSaved;
    lastGpsLatLng = e.latlng;
    document.getElementById('recenter-btn')?.classList.add('has-gps');
    const movedEnough = prevSaved && (
        Math.abs(prevSaved.lat - e.latlng.lat) > 0.005 ||
        Math.abs(prevSaved.lng - e.latlng.lng) > 0.005
    );
    if (!prevSaved || movedEnough) {
        onLocationFound._lastSaved = { lat: e.latlng.lat, lng: e.latlng.lng };
        saveStateToLocalStorage('gps');
    }

    if (!initialLocationSet) {
        initialLocationSet = true;
        const currentCenter = typeof map.getCenter === 'function' ? map.getCenter() : null;
        const currentZoom = typeof map.getZoom === 'function' ? map.getZoom() : 0;
        const alreadyCentered = currentCenter && currentZoom >= 15 &&
            Math.abs(currentCenter.lat - e.latlng.lat) < 0.0005 &&
            Math.abs(currentCenter.lng - e.latlng.lng) < 0.0005;
        if (!alreadyCentered) {
            programmaticInitialView = true;
            try {
                map.setView(e.latlng, 15, { animate: false });
            } finally {
                programmaticInitialView = false;
            }
        }
    }
}
map.on('locationfound', onLocationFound);
map.on('locationerror', (e) => {
    gpsError = e?.message || 'Unable to access GPS location.';
    console.warn('[Location] GPS error:', gpsError);
});
map.on('dragstart', () => { initialLocationSet = true; });



let stopInfoRequest = 0;
async function handleStopClick(stopId, stopName, lat, lon, shouldRecenter = true) {
    const request = ++stopInfoRequest;
    if (shouldRecenter) {
        initialLocationSet = true;
        map.setView([lat, lon], 17);
    }

    // Close drawer
    const drawer = document.getElementById('side-drawer');
    if (typeof toggleDrawer === 'function' && drawer && drawer.classList.contains('open')) {
        toggleDrawer();
    }

    // Close arrivals panel
    if (typeof hideArrivalsPanel === 'function') hideArrivalsPanel();

    // Find the best next arrival from current local data if available
    let nextArrival = findNextArrivalForStop(stopId, window._lastArrivalsData);

    // Show loading or partial info immediately
    if (typeof showStopInfoBox === 'function') {
        showStopInfoBox({ stop_id: stopId, stop_name: stopName, lat, lon, next_arrival: nextArrival });
    }

    // Fetch full info from backend
    try {
        const url = `${getApiUrl('/stop-info')}?stopId=${encodeURIComponent(stopId)}&sessionId=${encodeURIComponent(sessionId)}`;
        const res = await fetch(url);
        const data = await res.json();
        if (request !== stopInfoRequest) return;
        if (typeof isMobileVehicleInfoBoxVisible === 'function' && !isMobileVehicleInfoBoxVisible()) return;
        if (typeof getSelectedStopId === 'function' && getSelectedStopId() !== stopId) return;
        if (data.status === 'ok' && typeof showStopInfoBox === 'function') {
            showStopInfoBox({ ...data, lat, lon });
        }
    } catch (err) {
        console.error("Error fetching stop info:", err);
    }
}

function addSelectedStopMarker(stop) {
    if (selectedStopMarkers[stop.stop_id]) return;
    const color = '#ef4444';
    const marker = L.circleMarker([stop.lat, stop.lon], {
        radius: 8,
        fillColor: color,
        fillOpacity: 0.9,
        color: '#fff',
        weight: 2,
        className: 'selected-stop-marker'
    }).addTo(map);
    marker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        removeSelectedStopMarker(stop.stop_id);
    });
    selectedStopMarkers[stop.stop_id] = marker;
    selectedStopData[stop.stop_id] = stop;
    const noStopsMsg = document.getElementById('no-stops-message');
    if (noStopsMsg) noStopsMsg.style.display = 'none';
    updateSelectedStopsBadge();
}

function updateSelectedStopsBadge() {
    const countEl = document.getElementById('selected-stops-count');
    if (!countEl) return;
    const count = Object.keys(selectedStopData).length;
    countEl.textContent = String(count);
    countEl.classList.toggle('has-items', count > 0);
}

function removeSelectedStopMarker(stopId) {
    const marker = selectedStopMarkers[stopId];
    if (!marker) return;
    map.removeLayer(marker); delete selectedStopMarkers[stopId]; delete selectedStopData[stopId];
    document.getElementById('no-stops-message').style.display = Object.keys(selectedStopMarkers).length ? 'none' : 'flex';
    invalidateSelection(); saveStateToLocalStorage('removeSelectedStopMarker'); renderStopsList(); requestSelectionSync();
}
let _clickTimer = null;
let _suppressNextMapClickUntil = 0;
function selectAt(e, exclusive) {
    if (map.getZoom() < 15) {
        if (typeof showMapNotice === 'function') showMapNotice('Zoom in closer to select a transit stop.');
        return;
    }
    const resetEpoch = typeof selectionResetEpoch === 'number' ? selectionResetEpoch : 0;
    queueSelection(async () => {
        if ((typeof isResetting !== 'undefined' && isResetting) ||
            (typeof selectionResetEpoch === 'number' && resetEpoch !== selectionResetEpoch)) {
            return;
        }
        try {
            const res = await fetch(getApiUrl('/select-nearest-stop'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, lat: e.latlng.lat, lon: e.latlng.lng, zoom: map.getZoom() })
            });
            if (!res.ok) throw new Error('Stop selection failed: ' + res.status);
            const data = await res.json();
            if ((typeof isResetting !== 'undefined' && isResetting) ||
                (typeof selectionResetEpoch === 'number' && resetEpoch !== selectionResetEpoch)) {
                return;
            }
            if (data.status !== 'ok') {
                return;
            }
            if (exclusive) {
                for (const id of Object.keys(selectedStopMarkers)) {
                    map.removeLayer(selectedStopMarkers[id]);
                    delete selectedStopMarkers[id];
                    delete selectedStopData[id];
                }
                addSelectedStopMarker(data);
            } else if (selectedStopMarkers[data.stop_id]) {
                map.removeLayer(selectedStopMarkers[data.stop_id]);
                delete selectedStopMarkers[data.stop_id];
                delete selectedStopData[data.stop_id];
            } else {
                addSelectedStopMarker(data);
            }
            const noStopsEl = document.getElementById('no-stops-message');
            if (noStopsEl) noStopsEl.style.display = Object.keys(selectedStopMarkers).length ? 'none' : 'flex';
            invalidateSelection();
            saveStateToLocalStorage('selectAt');
            renderStopsList();
            requestSelectionSync();
        } catch (error) {
            console.error('[StopSelect]', error);
            if (typeof showMapNotice === 'function') showMapNotice('Could not look up nearby stop. Try again.');
        }
    });
}
function handleMapClick(e) {
    if (Date.now() < _suppressNextMapClickUntil) return;
    if (typeof dismissMapOverlays === 'function' && dismissMapOverlays(e)) return;
    if (_clickTimer !== null) clearTimeout(_clickTimer);
    _clickTimer = setTimeout(() => { _clickTimer = null; selectAt(e, false); }, 180);
}
function handleMapDblClick(e) {
    if (_clickTimer !== null) { clearTimeout(_clickTimer); _clickTimer = null; }
    selectAt(e, true);
}

function initMapLongPress() {
    const LONG_PRESS_MS = 600;
    const MOVE_TOLERANCE_PX = 10;
    let _lpTimer = null;
    let _lpFired = false;
    let _lpStartX = 0;
    let _lpStartY = 0;

    const container = map.getContainer();
    const clearLongPress = () => {
        if (_lpTimer !== null) { clearTimeout(_lpTimer); _lpTimer = null; }
    };

    container.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) {
            clearLongPress();
            return;
        }
        const target = e.target;
        if (target && target !== container && target.closest &&
            target.closest('.leaflet-control, .leaflet-marker-icon, .leaflet-interactive, #hamburger-menu, #recenter-btn, #region-warning, #session-status')) {
            clearLongPress();
            return;
        }
        clearLongPress();
        _lpFired = false;
        _lpStartX = e.touches[0].clientX;
        _lpStartY = e.touches[0].clientY;
        const touch = e.touches[0];
        _lpTimer = setTimeout(() => {
            _lpTimer = null;
            _lpFired = true;
            _suppressNextMapClickUntil = Date.now() + 800;
            if (navigator.vibrate) navigator.vibrate(50);
            // Convert touch coords to Leaflet latlng
            const rect = container.getBoundingClientRect();
            const point = L.point(touch.clientX - rect.left, touch.clientY - rect.top);
            const latlng = map.containerPointToLatLng(point);
            handleMapDblClick({ latlng });
        }, LONG_PRESS_MS);
    }, { passive: true });

    container.addEventListener('touchmove', (e) => {
        if (_lpTimer === null) return;
        if (e.touches.length !== 1) { clearLongPress(); return; }
        const dx = e.touches[0].clientX - _lpStartX;
        const dy = e.touches[0].clientY - _lpStartY;
        if (Math.sqrt(dx * dx + dy * dy) > MOVE_TOLERANCE_PX) {
            clearLongPress();
        }
    }, { passive: true });

    const cancel = () => {
        clearLongPress();
        // Suppress the synthetic click that arrives after touchend for a completed long-press
        if (_lpFired) {
            _suppressNextMapClickUntil = Date.now() + 600;
            if (_clickTimer !== null) { clearTimeout(_clickTimer); _clickTimer = null; }
            _lpFired = false;
        }
    };
    container.addEventListener('touchend', cancel, { passive: true });
    container.addEventListener('touchcancel', cancel, { passive: true });
}





// --- Live arrivals & vehicle data ---
function updateForecastStatus(connected, freshness, data) {
    const label = document.getElementById('forecast-label');
    const mobileStatus = document.getElementById('mobile-forecast-status');
    const rows = data?.next_five_arrivals || [];
    const predicted = rows.some(row => row.prediction_type === 'predicted');
    const stale = freshness?.feeds?.trips?.status !== 'fresh' || data?.forecast_health === 'unavailable';
    const hasSelectedStops = typeof selectedStopData === 'undefined' || Object.keys(selectedStopData).length > 0;
    const hasArrivalsResponse = !!data && Array.isArray(data.next_five_arrivals);
    const title = !connected ? (hasArrivalsResponse ? 'Reconnecting' : 'Waiting for arrivals')
        : !hasSelectedStops ? 'No stops selected'
        : !rows.length ? (hasArrivalsResponse ? 'No upcoming arrivals' : 'Waiting for arrivals')
        : stale || !predicted ? 'Timetable' : 'Live forecasts';
    if (label) {
        if (label.textContent !== title) label.textContent = title;
        label.closest('.arrivals-panel-header')?.classList.toggle('has-forecasts', title === 'Live forecasts');
    }
    if (mobileStatus) {
        const badgeText = title === 'Live forecasts' ? 'Live'
            : title === 'Timetable' ? 'Timetable'
            : title === 'Reconnecting' ? 'Reconnecting'
            : '';
        mobileStatus.textContent = badgeText;
        mobileStatus.hidden = !badgeText;
        mobileStatus.className = 'mobile-forecast-status' + (
            title === 'Live forecasts' ? ' mobile-forecast-status--live'
            : title === 'Reconnecting' ? ' mobile-forecast-status--error'
            : title === 'Timetable' ? ' mobile-forecast-status--timetable'
            : ''
        );
    }
}

function processVehicleData(data, freshness) {
    window._lastArrivalsData = data;
    if (freshness?.feeds?.trips?.status === 'fresh') announcer.data(data); else announcer.invalidate();
    if (typeof renderArrivalTable === 'function') {
        renderArrivalTable(data.next_five_arrivals, 'arrivals-container', 'arrivals-header', 'No upcoming arrivals in the next 16 hours.');
        startupTiming.scheduled(() => document.querySelectorAll('#arrivals-container tr[data-prediction-type="scheduled"]'));
        startupTiming.predicted(() => document.querySelectorAll('#arrivals-container tr[data-prediction-type="predicted"]'));
    }
    const positions = freshness?.feeds?.positions;
    const startupStillFresh = startupPositionFeed &&
        Math.min(startupPositionFeed.feedTimestamp, startupPositionFeed.lastSuccessfulCheck) + 180 >= Date.now()/1000;
    const fullPositionsCurrent = positions?.status === 'fresh' &&
        positions.feedTimestamp >= startupPositionFeed?.feedTimestamp;
    if (!showAllMap || !startupStillFresh || fullPositionsCurrent) {
        startupPositionFeed = null;
        if (showAllMap && positions?.status === 'fresh') fullMapReceived = true;
        renderVehiclePositions(data.vehicle_positions || []);
    }

    if (typeof isMobileVehicleInfoBoxVisible === 'function' && isMobileVehicleInfoBoxVisible()) {
        const selectedStopId = typeof getSelectedStopId === 'function' ? getSelectedStopId() : null;
        if (selectedStopId && typeof updateStopInfoBoxNextArrival === 'function') {
            updateStopInfoBoxNextArrival(selectedStopId, findNextArrivalForStop(selectedStopId, data));
        }
    }
    completeVehicleFocus();
}

async function showStartupPositions() {
    const result = await window.transitStartupPositions;
    const now = Date.now()/1000;
    if (!showAllMap || fullMapReceived || isResetting || sessionPaused ||
        result?.freshness?.status !== 'fresh' || !Array.isArray(result.positions)) return;
    const vehicles = TransitMapView.startupPositions(map, result.positions, now);
    if (!vehicles.length) return;
    startupPositionFeed = result.freshness;
    renderVehiclePositions(vehicles);
    if (Object.keys(vehicleMarkers).length) markStartup('live-markers');
}

function renderVehiclePositions(vehicles) {
    const ids = new Set();
    const bounds = showAllMap ? map.getBounds() : null;
    const useRect = showAllMap && typeof TransitMapView.boundsRect === 'function' && typeof TransitMapView.containsRect === 'function';
    const rect = useRect ? TransitMapView.boundsRect(bounds) : null;
    const nowSec = Date.now() / 1000;

    vehicles.forEach(v => {
        if (showAllMap) {
            if (v.position_expires_at <= nowSec) return;
            const inside = useRect
                ? TransitMapView.containsRect(rect, v.lat, v.lon)
                : TransitMapView.contains(bounds, v.lat, v.lon);
            if (!inside) return;
        }
        ids.add(v.id);

        // Store vehicle data for mobile info box
        vehicleData[v.id] = v;

        const className = getMarkerClassName(v);
        const iconHtml = getVehicleIconHtml(v);
        let iconSize = [44, 34]; // Default normal size
        let zIndex = 0;

        if (v.predicted_arrival) {
            iconSize = [52, 32]; // Match CSS .predicted-*-vehicle-label size
            zIndex = 1000;
        }

        const applySelectedVehicleStyle = (id) => {
            if (typeof getSelectedVehicleId === 'function' && getSelectedVehicleId() === id) {
                setTimeout(() => {
                    const marker = vehicleMarkers[id];
                    const iconEl = marker?.getElement();
                    if (iconEl) {
                        const vehicleLabel = iconEl.querySelector('.vehicle-label');
                        if (vehicleLabel) vehicleLabel.classList.add('selected-vehicle');
                        iconEl.classList.add('selected-vehicle-marker');
                    }
                    if (marker && typeof ensureGlowOverlay === 'function') {
                        ensureGlowOverlay(marker.getLatLng(), id);
                    } else if (typeof updateGlowOverlayPosition === 'function') {
                        updateGlowOverlayPosition();
                    }
                }, 0);
            }
        };

        const iconKey = className + '\0' + iconHtml + '\0' + iconSize.join(',');

        if (vehicleMarkers[v.id]) {
            const existing = vehicleMarkers[v.id];
            existing.setLatLng([v.lat, v.lon]);
            if (existing._zIndexOffset !== zIndex) {
                existing.setZIndexOffset(zIndex);
                existing._zIndexOffset = zIndex;
            }
            if (existing._iconKey !== iconKey) {
                existing.setIcon(L.divIcon({ className, html: iconHtml, iconSize }));
                existing._iconKey = iconKey;
                applySelectedVehicleStyle(v.id);
            } else if (typeof getSelectedVehicleId === 'function' && getSelectedVehicleId() === v.id && typeof updateGlowOverlayPosition === 'function') {
                updateGlowOverlayPosition();
            }
        } else {
            const m = L.marker([v.lat, v.lon], {
                title: `${v.mode || 'vehicle'} route ${v.route || ''}`,
                icon: L.divIcon({ className, html: iconHtml, iconSize }),
                zIndexOffset: zIndex
            }).addTo(map);
            m._iconKey = iconKey;
            m._zIndexOffset = zIndex;

            // Click handler - always show info card (matches mobile behavior)
            m.on('click', () => {
                cancelVehicleFocus();
                const vData = vehicleData[v.id];
                if (!vData) return;
                const request = ++routeRequest;
                routeUnavailableId = null;
                detailRequest++;
                lastDetailFetchKey = null;
                if (typeof showMobileVehicleInfoBox === 'function') showMobileVehicleInfoBox(vData, v.id);
                highlightRoute(vData.route, vData.destination, vData.direction_id, request, v.id, vData.shape_id).then(found => {
                    if (!found && request === routeRequest && vehicleData[v.id] && typeof getSelectedVehicleId === 'function' && getSelectedVehicleId() === v.id) {
                        routeUnavailableId = v.id;
                        const meta = document.querySelector('.mobile-vehicle-info-box-meta');
                        if (meta) {
                            const note = document.createElement('div');
                            note.className = 'info-line';
                            note.textContent = 'Route map unavailable';
                            meta.prepend(note);
                        }
                    }
                });

                // Only fetch current feed details when the advanced panel is expanded.
                if (isVehicleAdvancedOpen()) fetchVehicleDetails(v.id, request);

                // Close arrivals panel
                if (typeof hideArrivalsPanel === 'function') hideArrivalsPanel();
            });

            vehicleMarkers[v.id] = m;
            applySelectedVehicleStyle(v.id);
        }
    });
    // Clean up removed vehicles
    Object.keys(vehicleMarkers).forEach(i => {
        if (!ids.has(i)) {
            removeVehicle(i);
        }
    });

    if (showAllMap) updateVehicleCount();
    startupTiming.vehicles(() => Object.values(vehicleMarkers).map(marker => marker.getElement()).filter(Boolean));

    // Update mobile info box content if visible
    if (typeof isMobileVehicleInfoBoxVisible === 'function' && isMobileVehicleInfoBoxVisible()) {
        const selVehId = typeof getSelectedVehicleId === 'function' ? getSelectedVehicleId() : null;
        if (selVehId && vehicleData[selVehId] && typeof showMobileVehicleInfoBox === 'function') {
            showMobileVehicleInfoBox(vehicleData[selVehId], selVehId);
            if (routeUnavailableId === selVehId) {
                const meta = document.querySelector('.mobile-vehicle-info-box-meta');
                if (meta && !meta.querySelector('.route-unavailable-note')) {
                    const note = document.createElement('div');
                    note.className = 'info-line route-unavailable-note';
                    note.textContent = 'Route map unavailable';
                    meta.prepend(note);
                }
            }
        }

        // Only re-fetch current feed details when the advanced details section is open and vehicle data changed.
        if (selVehId && vehicleData[selVehId] && isVehicleAdvancedOpen()) {
            const vd = vehicleData[selVehId];
            const detailKey = `${selVehId}:${vd.timestamp ?? ''}:${vd.current_stop_sequence_vp ?? ''}:${vd.current_status_vp ?? ''}`;
            if (detailKey !== lastDetailFetchKey) {
                fetchVehicleDetails(selVehId, routeRequest);
            }
        }
    }
}

function isVehicleAdvancedOpen() {
    if (typeof document === 'undefined') return false;
    const panel = document.querySelector('#mobile-vehicle-info-box .vehicle-advanced');
    return Boolean(panel && !panel.hidden);
}

function fetchVehicleDetails(vehicleId, expectedRouteRequest = routeRequest) {
    const vd = vehicleData[vehicleId];
    if (!vd) return;
    const physId = vd.vehicle_id_vp || vehicleId;
    const detailKey = `${vehicleId}:${vd.timestamp ?? ''}:${vd.current_stop_sequence_vp ?? ''}:${vd.current_status_vp ?? ''}`;
    lastDetailFetchKey = detailKey;
    const details = ++detailRequest;
    fetch(getApiUrl('/vehicle-info') + `?vehicleId=${encodeURIComponent(physId)}`)
        .then(r => {
            if (!r.ok) throw new Error('Vehicle info failed: ' + r.status);
            return r.json();
        })
        .then(d => {
            if (details === detailRequest && expectedRouteRequest === routeRequest && vehicleData[vehicleId] && getSelectedVehicleId() === vehicleId && d.status === 'ok' && typeof updateVehicleInfoBoxCsvData === 'function') {
                updateVehicleInfoBoxCsvData(vehicleId, d.snapshot_data);
            }
        })
        .catch(err => {
            if (lastDetailFetchKey === detailKey) lastDetailFetchKey = null;
            console.error('[VehicleInfo] Snapshot fetch error:', err);
        });
}

function onVehicleAdvancedOpen(vehicleId) {
    if (vehicleId) fetchVehicleDetails(vehicleId, routeRequest);
}

function markStartup(stage) {
    const name = 'transit-startup:' + stage;
    if (!performance.getEntriesByName(name, 'mark').length) performance.mark(name);
}

function startLocationWatch() {
    if (locationWatchActive) return;
    locationWatchActive = true;
    map.locate({ watch: true, enableHighAccuracy: true, setView: false });
}

function stopLocationWatch() {
    if (!locationWatchActive) return;
    locationWatchActive = false;
    if (typeof map.stopLocate === 'function') map.stopLocate();
}

function startSSE() {
    if (livePolling) return;
    const status = document.getElementById('session-status');
    const statusMessage = document.getElementById('session-status-message');
    const overlay = document.getElementById('inactivity-overlay');
    const title = document.getElementById('inactivity-title');
    const message = document.getElementById('inactivity-message');
    const button = document.getElementById('inactivity-continue');
    let audioContext;
    function prepareSound() {
        try {
            const Audio = window.AudioContext || window.webkitAudioContext;
            if (Audio && !audioContext) audioContext = new Audio();
            if (audioContext?.state === 'suspended') audioContext.resume().catch(() => {});
        } catch (_) { /* Audio is optional. */ }
    }
    function alertUser() {
        try { navigator.vibrate?.([150, 100, 150]); } catch (_) { /* Optional. */ }
        try {
            if (audioContext?.state !== 'running') return;
            const oscillator = audioContext.createOscillator();
            const gain = audioContext.createGain();
            oscillator.frequency.value = 660;
            gain.gain.setValueAtTime(0.08, audioContext.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.2);
            oscillator.connect(gain); gain.connect(audioContext.destination);
            oscillator.start(); oscillator.stop(audioContext.currentTime + 0.2);
        } catch (_) { /* Audio is optional. */ }
    }
    function setConnectionStatus(msg, connected = false) {
        status.title = 'Startup timing. ' + msg;
        if (statusMessage.textContent !== msg) statusMessage.textContent = msg;
        status.classList.toggle('connected', connected);
    }
    const polling = livePolling = TransitPolling.create({
        url: getApiUrl('/updates'),
        sessionId,
        fastStartup: true,
        restoreOnStart: !hasRecentSessionSync(),
        selectionKey: () => Object.keys(selectedStopData).sort().join(','),
        requestParams: () => showAllMap ? TransitMapView.params(map.getBounds()) : {},
        beforePoll: async () => {
            await selectionTail;
            if (selectionSyncFailed) throw new Error('Stop sync failed');
            if (mapMoving || selectionDirty) return false;
        },
        restore: async (signal) => queueSelection(async () => {
            signal.throwIfAborted();
            markStartup('session-requested');
            const response = await fetch(getApiUrl('/restore_session'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, stops: Object.values(selectedStopData) }),
                signal
            });
            if (!response.ok) throw new Error('Session restore failed');
            recordSessionSynced();
        }),
        onTiming: markStartup,
        onData: (data, freshness) => {
            processVehicleData(data, freshness);
            startupTiming.rendered();
            const feeds = freshness?.feeds;
            if (feeds?.positions?.status === 'fresh' && Object.keys(vehicleMarkers).length) markStartup('live-markers');
            if (Object.keys(selectedStopData).length) {
                if (feeds?.positions?.status === 'fresh' && feeds?.trips?.status === 'fresh') markStartup('full-arrivals');
                if (data.next_five_arrivals?.some(row => row.prediction_type === 'scheduled')) markStartup('scheduled-arrivals');
            }
        },
        onStatus: ({ connected, freshness, interval }) => {
            updateForecastStatus(connected, freshness, window._lastArrivalsData);
            if (!connected) {
                announcer.invalidate();
                setConnectionStatus('Connection interrupted. Reconnecting… Displayed data may be out of date.');
                return;
            }
            if (freshness?.feeds?.trips?.status !== 'fresh') announcer.invalidate();
            else if (!announcer.isValid() && window._lastArrivalsData && !selectionDirty && !sessionPaused) announcer.data(window._lastArrivalsData);
            const feeds = Object.values(freshness?.feeds || {});
            if (feeds.length && feeds.every(f => f.status === 'fresh')) {
                setConnectionStatus(feeds.some(f => f.error)
                    ? 'Connected. Checking every 5 seconds; a feed check failed, using the last recent update.'
                    : 'Connected. Checking for updates every 5 seconds.', true);
                startupTiming.markFresh();
            } else {
                setConnectionStatus((interval === 500 || interval === 1000)
                    ? 'Connected. Checking for live data.'
                    : 'Connected. Checking every 5 seconds; live data is stale or unavailable.', true);
            }
        }
    });
    const inactivity = TransitInactivity.create({
        onPrompt: () => {
            title.textContent = 'Are you still using TransitView?';
            message.textContent = 'Live updates will pause in two minutes unless you continue.';
            button.textContent = 'Keep session active';
            overlay.hidden = false;
            button.focus();
            alertUser();
        },
        onPause: () => {
            cancelVehicleFocus();
            sessionPaused = true;
            clearTimeout(retrySyncTimer);
            retrySyncTimer = null;
            stopMarkerExpiryTimer();
            stopLocationWatch();
            polling.stop();
            announcer.pause();
            setConnectionStatus('Session paused. Displayed data may be out of date.');
            title.textContent = 'Session paused';
            message.textContent = 'Live updates have stopped. Your selected stops are saved on this device.';
            button.textContent = 'Resume';
            overlay.hidden = false;
            button.focus();
        },
        onResume: () => {
            sessionPaused = false;
            setConnectionStatus('Connecting to live transit data…');
            startLocationWatch();
            startMarkerExpiryTimer();
            if (selectionSyncFailed) requestSelectionSync();
            polling.invalidate();
            polling.start({ restartStartup: true });
        }
    });
    button.addEventListener('click', () => { inactivity.confirm(); overlay.hidden = true; });
    for (const event of ['pointerdown', 'keydown', 'wheel']) {
        window.addEventListener(event, () => { prepareSound(); inactivity.activity(); }, { passive: true });
    }
    inactivity.start();
    polling.start();
    window.addEventListener('online', () => {
        inactivity.check();
        if (!inactivity.isPaused() && !document.hidden) polling.tick();
    });
    window.addEventListener('pagehide', () => {
        clearTimeout(retrySyncTimer);
        retrySyncTimer = null;
        stopMarkerExpiryTimer();
        stopLocationWatch();
        announcer.pause();
        polling.stop();
    });
    window.addEventListener('pageshow', event => {
        if (event.persisted) {
            inactivity.check();
            if (!inactivity.isPaused() && !document.hidden) {
                startLocationWatch();
                startMarkerExpiryTimer();
                if (selectionSyncFailed) requestSelectionSync();
                polling.invalidate();
                polling.start();
            }
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            clearTimeout(retrySyncTimer);
            retrySyncTimer = null;
            stopMarkerExpiryTimer();
            stopLocationWatch();
            announcer.pause();
            polling.stop();
        } else {
            inactivity.check();
            if (!inactivity.isPaused()) {
                startLocationWatch();
                startMarkerExpiryTimer();
                if (selectionSyncFailed) requestSelectionSync();
                polling.invalidate();
                polling.start();
            }
        }
    });
}
function cancelVehicleFocus() {
    vehicleFocusRequest++;
    pendingVehicleFocus = null;
}
function completeVehicleFocus() {
    const pending = pendingVehicleFocus;
    if (!pending) return;
    if (pending.epoch !== selectionEpoch || sessionPaused || Date.now() > pending.expiresAt) {
        cancelVehicleFocus();
        return;
    }
    const marker = vehicleMarkers[pending.id];
    if (marker) {
        pendingVehicleFocus = null;
        marker.fire('click');
    }
}
async function focusOnVehicle(id) {
    if (String(id).startsWith('sched_')) {
        if (typeof showMapNotice === 'function') showMapNotice('Scheduled trip: live GPS tracking is not available yet.');
        return;
    }
    if (typeof hideArrivalsPanel === 'function') hideArrivalsPanel();
    cancelVehicleFocus();
    const m = vehicleMarkers[id];
    if (m) {
        if (typeof initialLocationSet !== 'undefined') initialLocationSet = true;
        map.setView(m.getLatLng(), map.getZoom(), {animate:false});
        m.fire('click');
        return;
    }
    const request = vehicleFocusRequest, epoch = selectionEpoch, expiresAt = Date.now() + 15000;
    try {
        const response = await fetch(getApiUrl('/vehicle-info') + '?vehicleId=' + encodeURIComponent(id), {cache:'no-store'});
        if (!response.ok) throw new Error('Vehicle lookup failed: ' + response.status);
        const data = await response.json();
        if (request !== vehicleFocusRequest || epoch !== selectionEpoch || sessionPaused || Date.now() > expiresAt) return;
        const v = data.vehicle, lat = v?.position?.latitude, lon = v?.position?.longitude;
        const timestamp = Number(v?.timestamp ?? data.freshness?.positions?.feedTimestamp), now = Date.now()/1000;
        if (data.status !== 'ok' || data.freshness?.positions?.status !== 'fresh' ||
            !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180 ||
            !Number.isFinite(timestamp) || now-timestamp > 200 || timestamp > now+60) {
            if (typeof showMapNotice === 'function') showMapNotice('Live vehicle position is currently unavailable.');
            return;
        }
        pendingVehicleFocus = {id, epoch, expiresAt};
        if (typeof initialLocationSet !== 'undefined') initialLocationSet = true;
        map.setView([lat,lon], map.getZoom(), {animate:false});
        livePolling?.invalidate();
    } catch (error) { console.warn('[VehicleFocus]', error); }
}




const savedPanel = document.getElementById('saved-lists-panel');
const savedButton = document.getElementById('saved-lists-btn');
const savedName = document.getElementById('saved-list-name');
const savedSave = document.getElementById('saved-list-save');
const savedContent = document.getElementById('saved-lists-content');
function updateSavedListsBadge(count) {
    const countEl = document.getElementById('saved-lists-count');
    if (!countEl) return;
    const n = typeof count === 'number' ? count : savedLists.all().length;
    countEl.textContent = String(n);
    countEl.classList.toggle('has-items', n > 0);
}
function updateSaveButton() {
    const button = document.getElementById('saved-list-save');
    const name = document.getElementById('saved-list-name');
    const hasStops = Object.keys(selectedStopData).length > 0;
    if (name) {
        name.placeholder = hasStops ? 'Name current stops (e.g. Work)' : 'Select stops on map first';
    }
    if (button && name) button.disabled = !name.value.trim() || !hasStops;
}
function renderSavedLists() {
    savedContent.replaceChildren();
    const lists = savedLists.all();
    updateSavedListsBadge(lists.length);
    if (!lists.length) {
        const p = document.createElement('p');
        p.className = 'no-stops';
        p.textContent = 'No saved lists yet.';
        savedContent.append(p);
        return;
    }
    for (const list of lists) {
        const row = document.createElement('div'); row.className = 'saved-list-row';
        const load = document.createElement('button'); load.type = 'button'; load.className = 'saved-list-load';
        const nameSpan = document.createElement('span'); nameSpan.className = 'saved-list-load-name'; nameSpan.textContent = list.name;
        const metaSpan = document.createElement('span'); metaSpan.className = 'saved-list-load-meta';
        metaSpan.textContent = `${list.stops.length} ${list.stops.length === 1 ? 'stop' : 'stops'}`;
        load.append(nameSpan, metaSpan);
        load.addEventListener('click', () => loadSavedList(list.name));
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'saved-list-delete';
        remove.setAttribute('aria-label', `Delete ${list.name}`);
        remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>';
        remove.addEventListener('click', () => {
            if (!savedLists.delete(list.name)) document.getElementById('saved-lists-status').textContent = 'Unable to delete the list from this device.';
            else { document.getElementById('saved-lists-status').textContent = 'List deleted.'; renderSavedLists(); }
        });
        row.append(load, remove); savedContent.append(row);
    }
}
function loadSavedList(name) {
    const list = savedLists.get(name); if (!list) return;
    selectionResetEpoch++;
    for (const id of Object.keys(selectedStopMarkers)) { map.removeLayer(selectedStopMarkers[id]); delete selectedStopMarkers[id]; delete selectedStopData[id]; }
    list.stops.forEach(addSelectedStopMarker);
    document.getElementById('no-stops-message').style.display = list.stops.length ? 'none' : 'flex';
    invalidateSelection(); saveStateToLocalStorage('loadSavedList'); renderStopsList();
    initialLocationSet = true;
    if (list.stops.length === 1) map.setView([list.stops[0].lat, list.stops[0].lon], 16);
    else map.fitBounds(L.latLngBounds(list.stops.map(s => [s.lat, s.lon])), {padding:[60,60],maxZoom:16});
    document.getElementById('saved-lists-status').textContent = 'Syncing selected stops…';
    if (typeof toggleDrawer === 'function') toggleDrawer(false);
    showMapNotice(`Loaded "${list.name}"`);
    requestSelectionSync();
}
function submitSavedList() {
    const name = savedName.value.trim();
    if (!name || !Object.keys(selectedStopData).length) return;
    if (savedLists.save(name, Object.values(selectedStopData))) {
        savedName.value = '';
        updateSaveButton();
        renderSavedLists();
        document.getElementById('saved-lists-status').textContent = 'List saved on this device.';
    } else {
        document.getElementById('saved-lists-status').textContent = 'Unable to save the list on this device.';
    }
}
savedButton.addEventListener('click', () => {
    const expanding = savedPanel.hidden;
    savedPanel.hidden = !expanding;
    savedButton.classList.toggle('active', expanding);
    savedButton.setAttribute('aria-expanded', String(expanding));
    if (expanding) {
        if (stopsListPanel) stopsListPanel.style.display = 'none';
        if (manageStopsBtn) {
            manageStopsBtn.classList.remove('active');
            manageStopsBtn.setAttribute('aria-expanded', 'false');
        }
        renderSavedLists();
        updateSaveButton();
    }
});
savedName.addEventListener('input', updateSaveButton);
savedName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        submitSavedList();
    }
});
savedSave.addEventListener('click', submitSavedList);

function initStopHoverCursor() {
    const canHover = Boolean(window.matchMedia?.('(hover: hover) and (pointer: fine)').matches);
    const HIT_RADIUS_SQ = 12 * 12;
    const container = map.getContainer();
    const stopDotsPane = typeof map.createPane === 'function' ? map.createPane('stopDotsPane') : null;
    if (stopDotsPane) {
        stopDotsPane.style.zIndex = '380';
        stopDotsPane.style.pointerEvents = 'none';
    }
    const stopDotsRenderer = (typeof L !== 'undefined' && typeof L.canvas === 'function')
        ? L.canvas({ pane: stopDotsPane ? 'stopDotsPane' : 'overlayPane', padding: 0.5 })
        : null;
    const stopDotsLayer = (typeof L !== 'undefined' && typeof L.layerGroup === 'function')
        ? L.layerGroup().addTo(map)
        : null;
    const hoverTooltip = (canHover && typeof L !== 'undefined' && typeof L.tooltip === 'function')
        ? L.tooltip({
            direction: 'top',
            offset: [0, -10],
            className: 'route-stop-tooltip',
            interactive: false,
        })
        : null;
    let cachedBox = null;
    let cachedStops = [];
    let screenPoints = [];
    let dotsRendered = false;
    let hoveredIndex = -1;
    let overStop = false;
    let dragging = false;
    let fetchSeq = 0;
    let settleTimer = null;

    function getActiveStopDotStyle(zoom) {
        if (zoom <= 15) return { radius: 4.75, weight: 1.75 };
        if (zoom <= 16) return { radius: 5.5, weight: 2 };
        if (zoom <= 17) return { radius: 6, weight: 2 };
        return { radius: 6.5, weight: 2 };
    }

    function clearStopDots() {
        dotsRendered = false;
        if (stopDotsLayer && typeof stopDotsLayer.clearLayers === 'function') {
            stopDotsLayer.clearLayers();
        }
    }

    function renderStopDots() {
        if (!stopDotsLayer || typeof L === 'undefined' || typeof L.circleMarker !== 'function') return;
        clearStopDots();
        const zoom = map.getZoom();
        if (zoom < 15 || !cachedStops.length) return;
        const { radius, weight } = getActiveStopDotStyle(zoom);
        const pane = stopDotsPane ? 'stopDotsPane' : 'overlayPane';
        for (let i = 0; i < cachedStops.length; i++) {
            const stop = cachedStops[i];
            const opts = {
                pane,
                radius,
                weight,
                color: '#0f172a',
                opacity: 0.95,
                fillColor: '#10b981',
                fillOpacity: 0.95,
                interactive: false,
            };
            if (stopDotsRenderer) opts.renderer = stopDotsRenderer;
            L.circleMarker([stop[0], stop[1]], opts).addTo(stopDotsLayer);
        }
        dotsRendered = true;
    }

    function updateStopDotSizes() {
        const zoom = map.getZoom();
        if (zoom < 15) {
            clearStopDots();
            return;
        }
        if (!dotsRendered) {
            if (cachedStops.length) renderStopDots();
            return;
        }
        if (!stopDotsLayer || typeof stopDotsLayer.eachLayer !== 'function') return;
        const { radius, weight } = getActiveStopDotStyle(zoom);
        stopDotsLayer.eachLayer((layer) => {
            if (typeof layer.setRadius === 'function') layer.setRadius(radius);
            if (typeof layer.setStyle === 'function') layer.setStyle({ weight });
        });
    }

    function setHoveredStop(nextIndex) {
        if (!canHover) return;
        const nextOver = nextIndex >= 0;
        if (nextOver !== overStop) {
            overStop = nextOver;
            container.classList.toggle('over-stop', nextOver);
        }
        if (nextIndex === hoveredIndex) return;
        hoveredIndex = nextIndex;
        if (!hoverTooltip) return;
        if (!nextOver) {
            if (typeof hoverTooltip.close === 'function') hoverTooltip.close();
            return;
        }
        const stop = cachedStops[nextIndex];
        const stopName = typeof stop?.[2] === 'string' ? stop[2].trim() : '';
        if (!stopName) {
            if (typeof hoverTooltip.close === 'function') hoverTooltip.close();
            return;
        }
        const safeName = typeof escapeHtml === 'function' ? escapeHtml(stopName) : stopName;
        hoverTooltip.setLatLng([stop[0], stop[1]]).setContent(safeName);
        if (typeof hoverTooltip.openOn === 'function') {
            hoverTooltip.openOn(map);
        } else if (typeof map.openTooltip === 'function') {
            map.openTooltip(hoverTooltip);
        }
    }

    function projectStops() {
        if (!canHover) return;
        if (map.getZoom() < 15 || !cachedStops.length) {
            screenPoints = [];
            setHoveredStop(-1);
            return;
        }
        const pts = new Array(cachedStops.length * 2);
        for (let i = 0; i < cachedStops.length; i++) {
            const p = map.latLngToContainerPoint([cachedStops[i][0], cachedStops[i][1]]);
            pts[i * 2] = p.x;
            pts[i * 2 + 1] = p.y;
        }
        screenPoints = pts;
    }

    function boxContains(outer, inner) {
        if (!outer || outer.west > outer.east || inner.west > inner.east) return false;
        return outer.south <= inner.south && outer.north >= inner.north
            && outer.west <= inner.west && outer.east >= inner.east;
    }

    async function refreshStops() {
        if (map.getZoom() < (globalThis.TRANSIT_CONFIG?.map?.minStopSelectZoom ?? 15)) {
            screenPoints = [];
            setHoveredStop(-1);
            clearStopDots();
            return;
        }
        const rect = TransitMapView.boundsRect(map.getBounds());
        if (boxContains(cachedBox, rect)) {
            projectStops();
            updateStopDotSizes();
            return;
        }
        const dLat = (rect.north - rect.south) * 0.25;
        const dLon = rect.west <= rect.east ? (rect.east - rect.west) * 0.25 : 0;
        const padded = {
            south: Number(Math.max(-90, rect.south - dLat).toFixed(4)),
            north: Number(Math.min(90, rect.north + dLat).toFixed(4)),
            west: Number(Math.max(-180, rect.west - dLon).toFixed(4)),
            east: Number(Math.min(180, rect.east + dLon).toFixed(4)),
        };
        const seq = ++fetchSeq;
        try {
            const qs = new URLSearchParams({
                south: String(padded.south),
                west: String(padded.west),
                north: String(padded.north),
                east: String(padded.east),
                v: '3',
            });
            const res = await fetch(`${getApiUrl('/stops')}?${qs}`);
            if (!res.ok) return;
            const data = await res.json();
            if (seq !== fetchSeq || !Array.isArray(data?.stops)) return;
            setHoveredStop(-1);
            cachedBox = padded;
            cachedStops = data.stops;
            projectStops();
            renderStopDots();
        } catch (_) {}
    }

    map.on('movestart zoomstart', () => {
        dragging = true;
        setHoveredStop(-1);
        clearTimeout(settleTimer);
    });
    map.on('moveend', () => {
        dragging = false;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(refreshStops, globalThis.TRANSIT_CONFIG?.frontend?.ui?.stopsRefreshDebounceMs ?? 150);
    });
    map.on('zoomend', () => {
        dragging = false;
        updateStopDotSizes();
        clearTimeout(settleTimer);
        settleTimer = setTimeout(refreshStops, globalThis.TRANSIT_CONFIG?.frontend?.ui?.stopsRefreshDebounceMs ?? 150);
    });
    map.on('resize', projectStops);
    if (canHover) {
        map.on('mouseout', () => setHoveredStop(-1));
        map.on('mousemove', (e) => {
            if (dragging || !screenPoints.length) {
                setHoveredStop(-1);
                return;
            }
            const target = e.originalEvent?.target;
            if (target?.closest?.('.route-stop-marker, .leaflet-marker-icon, .leaflet-popup, .leaflet-control')) {
                setHoveredStop(-1);
                return;
            }
            const x = e.containerPoint.x;
            const y = e.containerPoint.y;
            let bestIndex = -1;
            let bestDistSq = Infinity;
            for (let i = 0; i < screenPoints.length; i += 2) {
                const dx = screenPoints[i] - x;
                const dy = screenPoints[i + 1] - y;
                const distSq = dx * dx + dy * dy;
                if (distSq <= HIT_RADIUS_SQ && distSq < bestDistSq) {
                    bestDistSq = distSq;
                    bestIndex = i >> 1;
                }
            }
            setHoveredStop(bestIndex);
        });
    }

    settleTimer = setTimeout(refreshStops, globalThis.TRANSIT_CONFIG?.frontend?.ui?.stopsInitialRefreshDelayMs ?? 600);
}

// --- Init ---
async function init() {
    const regionTextEl = document.getElementById('region-warning-text');
    const cityCfg = globalThis.TRANSIT_CONFIG?.city;
    if (regionTextEl && cityCfg?.name && cityCfg?.regionLabel) {
        regionTextEl.textContent = `${cityCfg.name} Transit Tracker is intended for ${cityCfg.regionLabel}.`;
    }
    const savedListInput = document.getElementById('saved-list-name');
    const maxListLen = globalThis.TRANSIT_CONFIG?.frontend?.ui?.maxSavedListNameLength;
    if (savedListInput && maxListLen) {
        savedListInput.maxLength = maxListLen;
    }
    loadStateFromLocalStorage();
    updateSelectedStopsBadge();
    updateSavedListsBadge();
    startSSE();
    if (window.transitStartupPositions) void showStartupPositions().finally(startupTiming.begin());

    const noStopsMsg = document.getElementById('no-stops-message');
    if (noStopsMsg) noStopsMsg.style.display = (Object.keys(selectedStopMarkers).length === 0) ? 'flex' : 'none';

    // Region warning dismiss button
    const regionDismissBtn = document.getElementById('dismiss-region-warning');
    if (regionDismissBtn) {
        regionDismissBtn.addEventListener('click', () => {
            isRegionWarningDismissed = true;
            safeStorageSet(sessionStore, 'translink_tracker_region_dismissed', 'true');
            const warningEl = document.getElementById('region-warning');
            if (warningEl) warningEl.style.display = 'none';
        });
    }

    const finishGps = startupTiming.begin();
    // A permission prompt can remain open while the map is already usable.
    const gpsDeadline = setTimeout(endInitialLocation, globalThis.TRANSIT_CONFIG?.frontend?.ui?.gpsInitialTimeoutMs ?? 10000);
    function endInitialLocation() {
        clearTimeout(gpsDeadline);
        map.off('locationfound locationerror', endInitialLocation);
        finishGps();
    }
    map.on('locationfound locationerror', endInitialLocation);
    startLocationWatch();
    map.doubleClickZoom.disable();
    map.on('click', handleMapClick);
    map.on('dblclick', handleMapDblClick);
    initMapLongPress();
    initStopHoverCursor();
}

init();

// Safe event listener helper
function safeAddListener(id, event, handler) {
    const el = document.getElementById(id);
    if (el) {
        el.addEventListener(event, handler);
    } else {
        console.warn(`[Init] Could not find element with id: ${id}`);
    }
}

// Event Listeners
safeAddListener('recenter-btn', 'click', (e) => {
    if (e) e.stopPropagation();
    const ll = userMarker?.getLatLng() || lastGpsLatLng;
    if (ll) {
        map.setView(ll, 15);
    } else {
        initialLocationSet = false;
        locationWatchActive = false;
        startLocationWatch();
        showMapNotice(gpsError ? 'Location unavailable. Check GPS permissions and try again.' : 'Waiting for GPS fix…');
    }
    const drawer = document.getElementById('side-drawer');
    if (drawer && drawer.classList.contains('open') && typeof toggleDrawer === 'function') toggleDrawer(false);
});

safeAddListener('about-btn', 'click', () => {
    const modal = document.getElementById('about-modal');
    if (modal) {
        if (typeof loadSiteConfig === 'function') loadSiteConfig();
        modal.classList.add('visible');
        if (typeof toggleDrawer === 'function') {
            const drawer = document.getElementById('side-drawer');
            if (drawer && drawer.classList.contains('open')) toggleDrawer();
        }
    }
});

safeAddListener('close-about-btn', 'click', () => {
    const modal = document.getElementById('about-modal');
    if (modal) modal.classList.remove('visible');
});

safeAddListener('about-modal', 'click', (e) => {
    if (e.target.id === 'about-modal') {
        e.target.classList.remove('visible');
    }
});

if (typeof document !== 'undefined') {
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        for (const id of ['about-modal', 'reset-confirm-modal']) {
            const modal = document.getElementById(id);
            if (modal && modal.classList.contains('visible')) {
                modal.classList.remove('visible');
                return;
            }
        }
    });
}

const completeResetBtn = document.getElementById('complete-reset-btn');

if (completeResetBtn) {
    completeResetBtn.addEventListener('click', async (e) => {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }

        const resetModal = document.getElementById('reset-confirm-modal');
        if (resetModal) {
            resetModal.classList.add('visible');
            const drawer = document.getElementById('side-drawer');
            if (drawer && drawer.classList.contains('open') && typeof toggleDrawer === 'function') {
                toggleDrawer();
            }
        }
    });
}

// Separate function for the actual reset execution
async function performCompleteReset() {
    isResetting = true;

    // 2. Immediate UI Feedback
    livePolling?.stop();
    try {
        for (const id of Object.keys(selectedStopMarkers)) {
            if (map.hasLayer(selectedStopMarkers[id])) map.removeLayer(selectedStopMarkers[id]);
            delete selectedStopMarkers[id];
            delete selectedStopData[id];
        }
        if (typeof routeLayer !== 'undefined' && routeLayer.clearLayers) routeLayer.clearLayers();

        Object.values(vehicleMarkers).forEach(m => {
            if (map.hasLayer(m)) map.removeLayer(m);
        });
    } catch (e) { console.warn('[Reset] UI cleanup error:', e); }

    // 3. Backend Sync
    if (typeof sessionId !== 'undefined' && sessionId) {
        try {
            const syncUrl = getApiUrl('/sync-stops');
            await fetch(syncUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, stops: [] }),
                keepalive: true
            });
        } catch (e) {
            console.warn('[Reset] Backend sync failed:', e);
        }
    }

    // 4. Storage Wipe (only TransitView keys, never sibling apps on the same origin)
    const clearPrefixedStorage = (storage, knownKeys) => {
        if (!storage) return;
        for (const key of knownKeys) {
            try { storage.removeItem?.(key); } catch (_) {}
        }
        try {
            if (typeof storage.length === 'number' && typeof storage.key === 'function') {
                const extra = [];
                for (let i = 0; i < storage.length; i++) {
                    const k = storage.key(i);
                    if (typeof k === 'string' && k.startsWith('translink_')) extra.push(k);
                }
                for (const k of extra) storage.removeItem?.(k);
            }
        } catch (_) {}
    };
    const safeLocal = typeof localStore !== 'undefined' ? localStore : (() => { try { return localStorage; } catch (_) { return null; } })();
    const safeSession = typeof sessionStore !== 'undefined' ? sessionStore : (() => { try { return sessionStorage; } catch (_) { return null; } })();
    clearPrefixedStorage(safeLocal, [
        'translink_tracker_session_id',
        'translink_tracker_state',
        'translink_show_all_on_map',
        'translink_saved_stop_lists',
        'translink_last_session_sync'
    ]);
    clearPrefixedStorage(safeSession, ['translink_tracker_region_dismissed']);

    // 5. Hard Reload
    const cleanUrl = window.location.origin + window.location.pathname + '?reset=' + Date.now();
    window.location.replace(cleanUrl);
}

// Modal button listeners
safeAddListener('confirm-reset-btn', 'click', performCompleteReset);

['cancel-reset-btn', 'cancel-reset-x-btn', 'reset-confirm-modal'].forEach(id => {
    safeAddListener(id, 'click', (e) => {
        if (id === 'reset-confirm-modal' && e.target.id !== 'reset-confirm-modal') return;
        const modal = document.getElementById('reset-confirm-modal');
        if (modal) {
            modal.classList.remove('visible');
        }
    });
});


function renderStopsList() {
    const allStops = Object.values(selectedStopData);
    const countEl = document.getElementById('selected-stops-count');
    if (countEl) {
        countEl.textContent = String(allStops.length);
        countEl.classList.toggle('has-items', allStops.length > 0);
    }
    const c = document.getElementById('stops-list-content');
    if (!c) return;
    let html = '';
    allStops.forEach(s => {
        const latNum = Number(s.lat);
        const lonNum = Number(s.lon);
        const safeLat = Number.isFinite(latNum) ? escapeHtmlAttr(String(latNum)) : '';
        const safeLon = Number.isFinite(lonNum) ? escapeHtmlAttr(String(lonNum)) : '';
        html += `<div class="stop-item" style="cursor: pointer;"
            data-stop-id="${escapeHtmlAttr(s.stop_id)}"
            data-stop-name="${escapeHtmlAttr(s.stop_name)}"
            data-lat="${safeLat}" data-lon="${safeLon}">
            <span class="stop-name" title="${escapeHtmlAttr(s.stop_name)}">${escapeHtml(s.stop_name)}</span>
            <button class="remove-stop-btn" type="button" data-id="${escapeHtmlAttr(s.stop_id)}" aria-label="Remove ${escapeHtmlAttr(s.stop_name)}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                    <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
                </svg>
            </button>
        </div>`;
    });
    c.innerHTML = html || '<p class="no-stops">No stops selected yet. Zoom in and tap near a stop on the map.</p>';

    // Add click listener for row (highlight on map)
    c.querySelectorAll('.stop-item').forEach(item => {
        item.addEventListener('click', async (e) => {
            const lat = parseFloat(item.dataset.lat);
            const lon = parseFloat(item.dataset.lon);
            const stopId = item.dataset.stopId;
            const stopName = item.dataset.stopName;

            if (isNaN(lat) || isNaN(lon)) return;
            handleStopClick(stopId, stopName, lat, lon, true);
        });
    });

    c.querySelectorAll('.remove-stop-btn').forEach(b => b.addEventListener('click', (e) => {
        e.stopPropagation();
        const sid = b.dataset.id;

        // If this stop is currently glowing, clear the glow and info card
        if (typeof getSelectedStopId === 'function' && getSelectedStopId() === sid) {
            if (typeof hideMobileVehicleInfoBox === 'function') hideMobileVehicleInfoBox();
        }

        const item = b.closest('.stop-item');
        item.style.opacity = '0'; item.style.transform = 'scale(0.9)';
        setTimeout(() => {
            item.remove();
            removeSelectedStopMarker(sid);
        }, 200);
    }));
}
const manageStopsBtn = document.getElementById('manage-stops-btn');
const stopsListPanel = document.getElementById('stops-list-panel');

if (manageStopsBtn && stopsListPanel) {
    manageStopsBtn.addEventListener('click', async () => {
        const isExpanding = stopsListPanel.style.display === 'none';
        if (isExpanding) {
            stopsListPanel.style.display = 'block';
            manageStopsBtn.classList.add('active');
            manageStopsBtn.setAttribute('aria-expanded', 'true');
            if (savedPanel) savedPanel.hidden = true;
            if (savedButton) {
                savedButton.classList.remove('active');
                savedButton.setAttribute('aria-expanded', 'false');
            }
            renderStopsList();
        } else {
            stopsListPanel.style.display = 'none';
            manageStopsBtn.classList.remove('active');
            manageStopsBtn.setAttribute('aria-expanded', 'false');
            saveStateToLocalStorage('manageStopsClose');
        }
    });
}

function dismissMapOverlays(e) {
    let dismissed = false;
    if (stopsListPanel && stopsListPanel.style.display === 'block') {
        stopsListPanel.style.display = 'none';
        manageStopsBtn.classList.remove('active');
        manageStopsBtn.setAttribute('aria-expanded', 'false');
        saveStateToLocalStorage('mapClick');
        dismissed = true;
    }
    if (savedPanel && !savedPanel.hidden) {
        savedPanel.hidden = true;
        savedButton?.classList.remove('active');
        savedButton?.setAttribute('aria-expanded', 'false');
        dismissed = true;
    }
    const target = e?.originalEvent?.target;
    const isMapBg = !target || target.id === 'map' || target.classList?.contains('leaflet-container');
    if (isMapBg) {
        if (routeLayer.getLayers().length > 0) {
            routeLayer.clearLayers();
            dismissed = true;
        }
        const drawer = document.getElementById('side-drawer');
        if (drawer && drawer.classList.contains('open') && typeof toggleDrawer === 'function') {
            toggleDrawer();
            dismissed = true;
        }
        if (typeof isMobileVehicleInfoBoxVisible === 'function' && isMobileVehicleInfoBoxVisible()) {
            if (typeof hideMobileVehicleInfoBox === 'function') hideMobileVehicleInfoBox();
            dismissed = true;
        }
        const bottomPanel = document.getElementById('bottom-panel-container');
        if (bottomPanel && (bottomPanel.classList.contains('expanded') || bottomPanel.classList.contains('half'))) {
            if (typeof hideArrivalsPanel === 'function') hideArrivalsPanel();
            dismissed = true;
        }
    }
    return dismissed;
}

