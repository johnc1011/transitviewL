/**
 * UI Handlers and Helper Functions
 */

// --- Drawer & Side Menu ---
const hamburger = document.getElementById('hamburger-menu');
const sideDrawer = document.getElementById('side-drawer');
const drawerOverlay = document.getElementById('drawer-overlay');
const closeDrawerBtn = document.getElementById('close-drawer-btn');

function collapseDrawerPanels() {
    const stopsListPanel = document.getElementById('stops-list-panel');
    const manageStopsBtn = document.getElementById('manage-stops-btn');
    if (stopsListPanel) stopsListPanel.style.display = 'none';
    if (manageStopsBtn) {
        manageStopsBtn.classList.remove('active');
        manageStopsBtn.setAttribute('aria-expanded', 'false');
    }
    const savedPanel = document.getElementById('saved-lists-panel');
    const savedButton = document.getElementById('saved-lists-btn');
    if (savedPanel) savedPanel.hidden = true;
    if (savedButton) {
        savedButton.classList.remove('active');
        savedButton.setAttribute('aria-expanded', 'false');
    }
}

function toggleDrawer(forceOpen) {
    if (!sideDrawer || !drawerOverlay) return;
    const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !sideDrawer.classList.contains('open');
    sideDrawer.classList.toggle('open', nextOpen);
    drawerOverlay.classList.toggle('open', nextOpen);
    sideDrawer.setAttribute('aria-hidden', String(!nextOpen));
    if (hamburger) hamburger.setAttribute('aria-expanded', String(nextOpen));
    if (!nextOpen) {
        collapseDrawerPanels();
    }
}

if (hamburger) hamburger.addEventListener('click', (event) => { event.stopPropagation(); toggleDrawer(); });
if (drawerOverlay) drawerOverlay.addEventListener('click', () => toggleDrawer(false));
if (closeDrawerBtn) closeDrawerBtn.addEventListener('click', () => toggleDrawer(false));
if (typeof document !== 'undefined') {
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && sideDrawer && sideDrawer.classList.contains('open')) {
            event.stopPropagation();
            toggleDrawer(false);
            hamburger?.focus();
        }
    });
}

function formatDataAge(timestamp) {
    if (!timestamp) return '';
    const now = Math.floor(Date.now() / 1000);
    const ageSeconds = now - timestamp;

    if (ageSeconds < 0) return '';

    let timeStr;
    if (ageSeconds < 60) {
        timeStr = `${ageSeconds}s`;
    } else {
        const minutes = Math.floor(ageSeconds / 60);
        const seconds = ageSeconds % 60;
        timeStr = `${minutes}m ${seconds}s`;
    }

    return `(Reported ${timeStr} ago)`;
}

// --- Mobile Vehicle Info Box ---
let mobileVehicleInfoBoxEl = null;
let selectedVehicleId = null;
let vehicleInfoAgeTimer = null;
let currentVehicleTimestamp = null;

// Bounded cache of last feed record per vehicle entity ID
const MAX_VEHICLE_CSV_CACHE = globalThis.TRANSIT_CONFIG?.frontend?.ui?.maxVehicleCsvCache ?? 50;
const _vehicleCsvData = new Map();

function clearVehicleCsvData(vehicleId) {
    _vehicleCsvData.delete(vehicleId);
}

function updateVehicleInfoBoxCsvData(vehicleId, csvData) {
    if (_vehicleCsvData.has(vehicleId)) _vehicleCsvData.delete(vehicleId);
    _vehicleCsvData.set(vehicleId, csvData);
    while (_vehicleCsvData.size > MAX_VEHICLE_CSV_CACHE) {
        const oldest = _vehicleCsvData.keys().next().value;
        if (oldest === undefined) break;
        _vehicleCsvData.delete(oldest);
    }
    if (vehicleId !== selectedVehicleId) return;
    const box = getMobileVehicleInfoBox();
    if (!box || !box.classList.contains('visible')) return;
    const csvEl = box.querySelector('.vehicle-csv-container');
    if (csvEl) csvEl.innerHTML = buildCsvSectionHtml(csvData);
}

function buildLiveFeedSectionHtml(vData) {
    const STATUS_MAP = { 0: 'INCOMING_AT', 1: 'STOPPED_AT', 2: 'IN_TRANSIT_TO' };
    const OCC_MAP = {
        0: 'Empty', 1: 'Many seats available', 2: 'Few seats available',
        3: 'Standing room only', 4: 'Crushed standing room only',
        5: 'Full', 6: 'Not accepting passengers'
    };
    const CONG_MAP = {
        0: 'Unknown congestion', 1: 'Running smoothly', 2: 'Stop and go',
        3: 'Congestion', 4: 'Severe congestion'
    };

    const formatFixed = (val, digits, suffix = '') => {
        const n = Number(val);
        return Number.isFinite(n) ? n.toFixed(digits) + suffix : String(val);
    };

    // Full ordered field list - VP = VehiclePositions, TU = TripUpdates
    const lfFields = [
        ['vehicle_id_vp',              vData.vehicle_id_vp,              v => v],
        ['vehicle_label_vp',           vData.vehicle_label_vp,           v => v],
        ['trip_id_vp',                 vData.trip_id_vp,                 v => v],
        ['stop_id_vp',                 vData.stop_id_vp,                 v => v],
        ['stop_name_vp',               vData.stop_name_vp,               v => v],
        ['sched arr/dep',              (vData.sched_arr_vp || vData.sched_dep_vp) ? [vData.sched_arr_vp, vData.sched_dep_vp] : null, v => `${v[0] || '-'} / ${v[1] || '-'}`],
        ['current_stop_sequence_vp',   vData.current_stop_sequence_vp,   v => String(v)],
        ['current_status_vp',          vData.current_status_vp,          v => STATUS_MAP[v] ?? String(v)],
        ['timestamp_vp',               vData.timestamp_vp,               v => { const n = Number(v); if (!Number.isFinite(n)) return String(v); const d = new Date(n * 1000); return `${v} (${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')})`; }],
        ['latitude_vp / longitude_vp', (vData.latitude_vp != null && vData.longitude_vp != null) ? [vData.latitude_vp, vData.longitude_vp] : null, v => `${formatFixed(v[0], 5)}, ${formatFixed(v[1], 5)}`],
        ['bearing_vp',                 vData.bearing_vp,                 v => formatFixed(v, 1, '°')],
        ['speed_vp',                   vData.speed_vp,                   v => formatFixed(v, 1, ' m/s')],
        ['odometer_vp',                vData.odometer_vp,                v => formatFixed(v, 0, ' m')],
        ['occupancy_status_vp',        vData.occupancy_status_vp,        v => OCC_MAP[v] ?? String(v)],
        ['congestion_level_vp',        vData.congestion_level_vp,        v => CONG_MAP[v] ?? String(v)],
        ['arrival_delay_tu',           vData.arrival_delay_tu,           v => { const n = Number(v); if (!Number.isFinite(n)) return String(v); const d = Math.round(n); return d > 15 ? `+${d}s (late)` : d < -15 ? `${d}s (early)` : `${d}s (on time)`; }],
    ];

    const PRIORITY_LF = new Set(['stop_name_vp', 'sched arr/dep', 'arrival_delay_tu', 'current_status_vp']);

    const renderRow = (key, val, fmt, highlight) => {
        if (val === undefined || val === null) return '';
        const cls = highlight ? 'csv-row csv-row--highlight' : 'csv-row';
        return `<div class="${cls}"><span class="csv-label">${escapeHtml(key)}</span><span class="csv-value">${escapeHtml(fmt(val))}</span></div>`;
    };

    let html = '<div class="vehicle-section-header">Live Feed</div><div class="vehicle-live-section">';

    // Priority group first
    for (const [key, val, fmt] of lfFields) {
        if (PRIORITY_LF.has(key)) html += renderRow(key, val, fmt, true);
    }
    // Remaining fields
    for (const [key, val, fmt] of lfFields) {
        if (!PRIORITY_LF.has(key)) html += renderRow(key, val, fmt, false);
    }

    html += '</div>';
    return html;
}

function buildCsvSectionHtml(csvData) {
    if (!csvData) return '';

    let html = '<div class="vehicle-section-header">Current Feed Record</div><div class="vehicle-csv-section">';
    for (const [key, value] of Object.entries(csvData)) {
        if (key === 'record_source') continue;
        if (value === null || value === undefined || value === '') continue;
        html += `<div class="csv-row"><span class="csv-label">${escapeHtml(key)}</span><span class="csv-value">${escapeHtml(String(value))}</span></div>`;
    }

    html += '</div>';
    return html;
}

function isMobileView() {
    return window.innerWidth <= 768;
}

function getMobileVehicleInfoBox() {
    if (!mobileVehicleInfoBoxEl) {
        mobileVehicleInfoBoxEl = document.getElementById('mobile-vehicle-info-box');
        if (mobileVehicleInfoBoxEl) {
            const detailsBtn = mobileVehicleInfoBoxEl.querySelector('.vehicle-details-toggle');
            detailsBtn?.addEventListener('click', () => {
                const details = mobileVehicleInfoBoxEl.querySelector('.vehicle-advanced');
                if (!details) return;
                details.hidden = !details.hidden;
                detailsBtn.setAttribute('aria-expanded', String(!details.hidden));
                detailsBtn.setAttribute('aria-label', details.hidden ? 'Show more details' : 'Hide more details');
                if (!details.hidden && typeof onVehicleAdvancedOpen === 'function' && selectedVehicleId) {
                    onVehicleAdvancedOpen(selectedVehicleId);
                }
            });
            const closeBtn = mobileVehicleInfoBoxEl.querySelector('.mobile-vehicle-info-box-close');
            if (closeBtn) {
                closeBtn.addEventListener('click', () => {
                    hideMobileVehicleInfoBox();
                    clearSelectedStop && clearSelectedStop();
                });
            }
        }
    }
    return mobileVehicleInfoBoxEl;
}

function showStopInfoBox(stopData) {
    const box = getMobileVehicleInfoBox();
    if (!box) return false;

    const detailsBtn = box.querySelector('.vehicle-details-toggle');
    if (detailsBtn) detailsBtn.hidden = true;

    // Update selected stop and apply glow
    if (typeof setSelectedStop === 'function') {
        setSelectedStop(stopData.stop_id, stopData.lat, stopData.lon);
    }

    // Update content
    const titleEl = box.querySelector('.mobile-vehicle-info-box-title');
    const metaEl = box.querySelector('.mobile-vehicle-info-box-meta');

    if (titleEl) {
        titleEl.textContent = stopData.stop_name || 'Stop Info';
    }

    if (metaEl) {
        let html = '';
        if (stopData.next_arrival) {
            const na = stopData.next_arrival;
            html += `<div class="info-line bold">Next arrival: Route ${escapeHtml(na.route)} @ ${escapeHtml(na.time)}</div>`;

            if (na.destination_arrival) {
                html += `<div class="info-line">Destination: ${escapeHtml(na.destination)} @ ${escapeHtml(na.destination_arrival)}</div>`;
            } else {
                html += `<div class="info-line">Destination: ${escapeHtml(na.destination)}</div>`;
            }
        } else {
            html += `<div class="info-line bold">No upcoming arrivals known</div>`;
        }

        if (stopData.routes && stopData.routes.length > 0) {
            html += `<div class="info-line stop-serving-routes" style="margin-top: 8px; font-size: 0.8em;">Serving routes: ${escapeHtml(stopData.routes.join(', '))}</div>`;
        }
        metaEl.innerHTML = html;
    }

    // Show the box with animation
    box.classList.add('visible');
    document.body.classList.add('info-box-open');
    return true;
}

function updateStopInfoBoxNextArrival(stopId, nextArrival) {
    if (selectedStopId !== stopId) return;
    const box = getMobileVehicleInfoBox();
    if (!box) return;

    const metaEl = box.querySelector('.mobile-vehicle-info-box-meta');
    if (metaEl) {
        // Preserve the "Serving routes" line if it exists.
        const routesLine = metaEl.querySelector('.stop-serving-routes');
        let html = '';
        if (nextArrival) {
            const na = nextArrival;
            html += `<div class="info-line bold">Next arrival: Route ${escapeHtml(na.route)} @ ${escapeHtml(na.time)}</div>`;

            if (na.destination_arrival) {
                html += `<div class="info-line">Destination: ${escapeHtml(na.destination)} @ ${escapeHtml(na.destination_arrival)}</div>`;
            } else {
                html += `<div class="info-line">Destination: ${escapeHtml(na.destination)}</div>`;
            }
        } else {
            html += `<div class="info-line bold">No upcoming arrivals known</div>`;
        }

        if (routesLine) {
            html += routesLine.outerHTML;
        }
        metaEl.innerHTML = html;
    }
}

function showMobileVehicleInfoBox(vehicleData, vehicleId) {
    const box = getMobileVehicleInfoBox();
    if (!box) return false;

    const isRefresh = selectedVehicleId === vehicleId && box.classList.contains('visible');
    // Preserve the advanced view during live refreshes of the same vehicle.
    const advancedOpen = selectedVehicleId === vehicleId && !!box.querySelector('.vehicle-advanced:not([hidden])');
    const detailsBtn = box.querySelector('.vehicle-details-toggle');
    if (detailsBtn) {
        detailsBtn.hidden = false;
        detailsBtn.setAttribute('aria-expanded', String(advancedOpen));
        detailsBtn.setAttribute('aria-label', advancedOpen ? 'Hide more details' : 'Show more details');
    }
    if (isRefresh) {
        updateGlowOverlayPosition();
    } else {
        setSelectedVehicle(vehicleId);
    }

    // Store timestamp for age updates
    currentVehicleTimestamp = vehicleData.timestamp || null;

    // Update content
    const titleEl = box.querySelector('.mobile-vehicle-info-box-title');
    const metaEl = box.querySelector('.mobile-vehicle-info-box-meta');

    // Function to update title with age
    const updateTitle = () => {
        if (titleEl) {
            const routeText = vehicleData.route ? `Route ${vehicleData.route}` : 'Route';
            const ageText = formatDataAge(currentVehicleTimestamp);
            titleEl.textContent = ageText ? `${routeText} ${ageText}` : routeText;
        }
    };

    // Initial title update
    updateTitle();

    // Clear existing timer and start new one if we have a timestamp
    if (vehicleInfoAgeTimer) {
        clearInterval(vehicleInfoAgeTimer);
        vehicleInfoAgeTimer = null;
    }

    if (currentVehicleTimestamp) {
        vehicleInfoAgeTimer = setInterval(updateTitle, 1000);
    }

    if (metaEl) {
        let html = '';
        if (vehicleData.destination) html += `<div class="info-line">To ${escapeHtml(vehicleData.destination)}</div>`;
        if (vehicleData.target_stop) {
            const time = vehicleData.predicted_arrival ? escapeHtml(vehicleData.predicted_arrival) : 'unavailable';
            const scheduled = vehicleData.prediction_type === 'scheduled' ? ' (scheduled)' : '';
            html += `<div class="info-line bold">ETA @ ${escapeHtml(vehicleData.target_stop)} is ${time}${scheduled}</div>`;
        }
        html += `<div id="vehicle-advanced" class="vehicle-advanced"${advancedOpen ? '' : ' hidden'}>`;
        if (vehicleData.next_stop_name && vehicleData.next_stop_name !== vehicleData.target_stop) {
            html += `<div class="info-line">Next stop: ${escapeHtml(vehicleData.next_stop_name)}${vehicleData.next_stop_arrival ? ` · ${escapeHtml(vehicleData.next_stop_arrival)}` : ''}</div>`;
        }
        if (vehicleData.destination_arrival) html += `<div class="info-line">Destination arrival: ${escapeHtml(vehicleData.destination_arrival)}${vehicleData.destination_arrival_type === 'scheduled' ? ' (scheduled)' : ''}</div>`;
        if (vehicleData.current_status_vp !== undefined) html += buildLiveFeedSectionHtml(vehicleData);
        html += '<div class="vehicle-csv-container">';
        const cachedCsv = _vehicleCsvData.get(vehicleId);
        if (cachedCsv) html += buildCsvSectionHtml(cachedCsv);
        html += '</div></div>';

        if (!isRefresh || metaEl._lastHtml !== html) {
            const prevScroll = isRefresh ? metaEl.scrollTop : 0;
            metaEl.innerHTML = html;
            metaEl._lastHtml = html;
            if (isRefresh && prevScroll > 0) metaEl.scrollTop = prevScroll;
        }
    }

    // Show the box with animation
    box.classList.add('visible');
    document.body.classList.add('info-box-open');
    return true;
}

function hideMobileVehicleInfoBox() {
    const box = getMobileVehicleInfoBox();
    if (box) {
        box.classList.remove('visible');
        const metaEl = box.querySelector('.mobile-vehicle-info-box-meta');
        if (metaEl) metaEl._lastHtml = null;
    }
    document.body.classList.remove('info-box-open');

    // Clear age update timer
    if (vehicleInfoAgeTimer) {
        clearInterval(vehicleInfoAgeTimer);
        vehicleInfoAgeTimer = null;
    }
    currentVehicleTimestamp = null;

    clearSelectedVehicle();
    clearSelectedStop();
    if (typeof onVehicleInfoBoxClose === 'function') {
        onVehicleInfoBoxClose();
    }
}

function isMobileVehicleInfoBoxVisible() {
    const box = getMobileVehicleInfoBox();
    return box && box.classList.contains('visible');
}

function setSelectedVehicle(vehicleId) {
    // Clear previous selection
    clearSelectedVehicle();
    clearSelectedStop();

    selectedVehicleId = vehicleId;

    // Apply glow class to the selected vehicle marker
    if (vehicleId && typeof vehicleMarkers !== 'undefined' && vehicleMarkers[vehicleId]) {
        const marker = vehicleMarkers[vehicleId];
        const iconEl = marker.getElement();
        if (iconEl) {
            const vehicleLabel = iconEl.querySelector('.vehicle-label');
            if (vehicleLabel) {
                vehicleLabel.classList.add('selected-vehicle');
            }

            // Also add class to the Leaflet marker icon container itself
            iconEl.classList.add('selected-vehicle-marker');
        }

        // Create floating glow overlay on the map
        if (typeof map !== 'undefined') {
            const latlng = marker.getLatLng();
            createGlowOverlay(latlng, vehicleId);
        }
    }
}

let selectedStopId = null;

function setSelectedStop(stopId, lat, lon) {
    // Clear previous selection
    clearSelectedVehicle();
    clearSelectedStop();

    selectedStopId = stopId;

    // Create floating glow overlay on the map
    if (typeof map !== 'undefined' && lat && lon) {
        createGlowOverlay(L.latLng(lat, lon), stopId);
    }
}

function clearSelectedStop() {
    selectedStopId = null;
    removeGlowOverlay();
}

function getSelectedStopId() {
    return selectedStopId;
}

let glowOverlayMarker = null;

function createGlowOverlay(latlng, vehicleId) {
    removeGlowOverlay();

    const safeVehicleId = escapeHtmlAttr(vehicleId == null ? '' : String(vehicleId));
    const glowHtml = `<div class="vehicle-glow-overlay" data-vehicle-id="${safeVehicleId}"></div>`;
    const glowIcon = L.divIcon({
        className: 'vehicle-glow-marker',
        html: glowHtml,
        iconSize: [80, 80],
        iconAnchor: [40, 40]
    });

    glowOverlayMarker = L.marker(latlng, {
        icon: glowIcon,
        interactive: false,
        zIndexOffset: -100 // Below the actual vehicle marker
    }).addTo(map);
}

function removeGlowOverlay() {
    if (glowOverlayMarker && typeof map !== 'undefined') {
        map.removeLayer(glowOverlayMarker);
        glowOverlayMarker = null;
    }
}

function updateGlowOverlayPosition() {
    if (glowOverlayMarker && selectedVehicleId && typeof vehicleMarkers !== 'undefined' && vehicleMarkers[selectedVehicleId]) {
        const marker = vehicleMarkers[selectedVehicleId];
        glowOverlayMarker.setLatLng(marker.getLatLng());
    }
}

function ensureGlowOverlay(latlng, vehicleId) {
    if (glowOverlayMarker) {
        glowOverlayMarker.setLatLng(latlng);
    } else if (typeof map !== 'undefined') {
        createGlowOverlay(latlng, vehicleId);
    }
}

function clearSelectedVehicle() {
    // Remove glow from all vehicle markers
    const selectedEls = document.querySelectorAll('.vehicle-label.selected-vehicle');
    selectedEls.forEach(el => el.classList.remove('selected-vehicle'));

    const selectedMarkers = document.querySelectorAll('.selected-vehicle-marker');
    selectedMarkers.forEach(el => el.classList.remove('selected-vehicle-marker'));

    // Remove glow overlay
    removeGlowOverlay();

    selectedVehicleId = null;
}

function getSelectedVehicleId() {
    return selectedVehicleId;
}

// --- Table Rendering Helpers ---
function arrivalDiffSeconds(predSecs, predEpoch, nowMs = Date.now()) {
    if (predEpoch != null && Number.isFinite(Number(predEpoch))) {
        return Number(predEpoch) - nowMs / 1000;
    }
    const utcOffsetSec = globalThis.TRANSIT_CONFIG?.city?.utcOffsetSeconds ?? 36000;
    const localSec = Math.floor((((nowMs / 1000) + utcOffsetSec) % 86400 + 86400) % 86400);
    let diff = predSecs - localSec;
    if (diff < -14400) diff += 86400;
    return diff;
}

function secondsToRelative(predSecs, predEpoch, nowMs = Date.now()) {
    const diff = arrivalDiffSeconds(predSecs, predEpoch, nowMs);
    const mins = Math.round(diff / 60);
    if (mins <= 0) return 'Due';
    if (mins === 1) return '1 min';
    if (mins >= 120) {
        const hrs = Math.floor(mins / 60);
        const rem = mins % 60;
        return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
    }
    return `${mins} min`;
}

function getTimePillClass(predSecs, predEpoch, nowMs = Date.now()) {
    const diff = arrivalDiffSeconds(predSecs, predEpoch, nowMs);
    const mins = Math.round(diff / 60);
    if (mins <= 2) return 'time-pill time-pill--urgent';
    if (mins <= 8) return 'time-pill time-pill--soon';
    return 'time-pill time-pill--later';
}

function refreshArrivalCountdowns(nowMs = Date.now()) {
    if (typeof document === 'undefined') return;
    if (typeof sessionPaused !== 'undefined' && sessionPaused) return;
    const rows = document.querySelectorAll('#arrivals-container .arrivals-table tbody tr');
    rows.forEach(row => {
        const pill = row.querySelector('.time-pill');
        if (!pill) return;
        const epochAttr = row.getAttribute('data-predicted-epoch');
        const secsAttr = row.getAttribute('data-predicted-seconds');
        const predEpoch = epochAttr !== null && epochAttr !== '' ? Number(epochAttr) : null;
        const predSecs = secsAttr !== null && secsAttr !== '' ? Number(secsAttr) : null;
        if ((predEpoch === null || Number.isNaN(predEpoch)) && (predSecs === null || Number.isNaN(predSecs))) return;
        pill.textContent = secondsToRelative(predSecs, predEpoch, nowMs);
        pill.className = getTimePillClass(predSecs, predEpoch, nowMs);
    });
}
if (typeof document !== 'undefined' && typeof setInterval === 'function') {
    setInterval(refreshArrivalCountdowns, globalThis.TRANSIT_CONFIG?.frontend?.ui?.countdownRefreshMs ?? 15000);
}

// --- Table Rendering ---
function renderArrivalTable(arrivals, containerId, colorClass, emptyMessage = 'No arrivals available.') {
    const container = document.getElementById(containerId);
    if (!container) return;

    const sectionId = containerId.replace('-container', '-section');
    const section = document.getElementById(sectionId);

    container.innerHTML = '';
    if (containerId === 'arrivals-container') {
        document.getElementById('bottom-panel-container')?.classList.toggle('has-arrivals', !!arrivals?.length);
    }
    if (!arrivals || arrivals.length === 0) {
        const noStopsVisible = containerId === 'arrivals-container' &&
            document.getElementById('no-stops-message')?.style.display === 'flex';
        if (section) section.style.display = noStopsVisible ? 'none' : 'block';
        container.innerHTML = `<p>${escapeHtml(emptyMessage)}</p>`;
        return;
    }

    if (section) section.style.display = 'block';
    let tableHTML = `<table class="arrivals-table"><thead><tr><th class="${colorClass}">Route</th><th class="${colorClass}">Arrival</th><th class="${colorClass}">Stop</th></tr></thead><tbody>`;

    arrivals.forEach(a => {
        const stopRaw = a.target_stop || 'N/A';
        const stopDisplay = formatStopNameForCell(stopRaw);
        const route = a.route || 'N/A';
        const arrival = a.predicted_arrival || 'N/A';
        const isScheduledOnly = String(route).includes('*');
        const routeClean = isScheduledOnly ? String(route).replace('*', '').trim() : String(route).trim();
        const predSecs = a.predicted_seconds_int;
        const predEpoch = a.predicted_epoch;
        const hasTiming = (predEpoch != null && !isNaN(predEpoch)) || (predSecs != null && !isNaN(predSecs));
        const timeStr = hasTiming ? secondsToRelative(predSecs, predEpoch) : escapeHtml(arrival);
        const pillClass = hasTiming ? getTimePillClass(predSecs, predEpoch) : 'time-pill time-pill--later';
        const dest = escapeHtml(a.destination || '');
        const liveIcon = `<svg class="route-badge-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>`;
        const schedIcon = `<svg class="route-badge-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 7 12 12 15 14"/></svg>`;
        const routeCell = `<div class="arrival-route-cell"><span class="route-badge${isScheduledOnly ? ' route-badge--scheduled' : ''}">${isScheduledOnly ? schedIcon : liveIcon}${escapeHtml(routeClean)}</span>${dest ? `<span class="arrival-destination">${dest}</span>` : ''}</div>`;

        tableHTML += `<tr
            data-vehicle-id="${escapeHtmlAttr(a.id)}"
            data-predicted-seconds="${escapeHtmlAttr(predSecs != null ? predSecs : '')}"
            data-predicted-epoch="${escapeHtmlAttr(predEpoch != null ? predEpoch : '')}"
            data-prediction-type="${escapeHtmlAttr(a.prediction_type)}"
        ><td>${routeCell}</td><td><div class="arrival-time-cell"><span class="${pillClass}">${timeStr}</span><span class="arrival-time-exact">${escapeHtml(arrival)}</span></div></td><td>${stopDisplay}</td></tr>`;
    });

    tableHTML += `</tbody></table>`;
    container.innerHTML = tableHTML;
    wireArrivalRowInteractions(container);
}

function wireArrivalRowInteractions(container) {
    const rows = container.querySelectorAll('.arrivals-table tbody tr');
    rows.forEach(row => {
        row.addEventListener('click', () => {
            const vehicleId = row.getAttribute('data-vehicle-id');
            if (vehicleId && typeof focusOnVehicle === 'function') focusOnVehicle(vehicleId);
        });


    });
}

// --- Formatting Helpers ---
function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeHtmlAttr(str) {
    return escapeHtml(str).replace(/\n/g, '&#10;');
}

function formatStopNameForCell(stopName) {
    let name = String(stopName || '').trim();
    if (!name) return '<div class="stop-name"><span class="stop-prefix">N/A</span></div>';

    const replacements = {
        'near': 'nr', 'Estate': 'Est', 'Heights': 'Hts', 'Valley': 'Vly', 'Creek': 'Ck',
        'River': 'Riv', 'Beach': 'Bch', 'Island': 'Is', 'Market': 'Mkt', 'Plaza': 'Plz',
        'College': 'Coll', 'Apartment': 'Apt', 'Building': 'Bldg', 'Road': 'Rd', 'at': '@',
        'Centre': 'Ctr', 'Center': 'Ctr', 'platform': 'pfm', 'Interchange': 'InterX', 'Station': 'Stn',
        'Avenue': 'Ave', 'Drive': 'Dr', 'Street': 'St', 'Boulevard': 'Blvd', 'Highway': 'Hwy',
        'Place': 'Pl', 'Court': 'Ct', 'Crescent': 'Cres', 'Square': 'Sq', 'Lane': 'Ln',
        'Terrace': 'Tce', 'Parade': 'Pde', 'Close': 'Cl', 'Gardens': 'Gdns', 'Park': 'Pk',
        'Point': 'Pt', 'Bridge': 'Br', 'Junction': 'Jnc', 'Crossing': 'Xing', 'Hospital': 'Hosp',
        'University': 'Uni', 'Shopping': 'Shop', 'School': 'Sch', 'Library': 'Lib', 'Community': 'Comm',
        'Esplanade': 'Esp', 'Saint': 'St', 'Mount': 'Mt', 'North': 'N', 'South': 'S',
        'East': 'E', 'West': 'W', 'Way': 'Wy', 'Loop': 'Lp', 'Terminal': 'Term',
        'Central': 'Ctrl', 'Medical': 'Med', 'Industrial': 'Ind', 'Upper': 'Up', 'Lower': 'Low'
    };

    for (const [key, val] of Object.entries(replacements)) {
        name = name.replace(new RegExp('\\b' + key + '\\b', 'gi'), val);
    }

    name = name.replace(/\s+/g, ' ');
    const parts = name.split(' ').filter(Boolean);

    if (name.length <= 41 || parts.length <= 3) {
        return `<div class="stop-name"><span class="stop-prefix">${escapeHtml(name)}</span></div>`;
    }

    const suffix = parts.slice(-2).join(' ');
    // available = maxLen(41) - suffixLen - "... "(3) + extra(5)
    const available = Math.max(0, 41 - suffix.length - 3 + 5);
    const prefixFull = parts.slice(0, -2).join(' ');
    let prefix = prefixFull;
    if (prefixFull.length > available) prefix = prefixFull.slice(0, available).trimEnd();
    if (!prefix) prefix = parts[0] || '';

    return `<div class="stop-name"><span class="stop-prefix">${escapeHtml(prefix)}</span><span class="stop-ellipsis">...</span><span class="stop-suffix">${escapeHtml(suffix)}</span></div>`;
}

function getMarkerClassName(vehicle) {
    let className = 'vehicle-label ' + (vehicle.mode && !vehicle.approaching_selected_stop ? 'map-mode-' + vehicle.mode : 'red-vehicle-label');
    if (vehicle.mode === 'bus' || vehicle.mode === 'ferry' || vehicle.mode === 'train') {
        className += ' vehicle-symbol';
    }
    if (vehicle.predicted_arrival && (!vehicle.mode || vehicle.approaching_selected_stop)) {
        className += ' predicted-vehicle-label';
    }
    return className;
}

function getVehicleIconHtml(vehicle) {
    let html = `<div class="vehicle-route-label">${escapeHtml(vehicle.route || "")}</div>`;
    // Keep labels above the coloured vehicle silhouette.
    if (vehicle.mode === 'bus') {
        html = `<svg class="vehicle-symbol-svg vehicle-symbol-bus" viewBox="0 0 52 40" aria-hidden="true" focusable="false"><path d="M5 5h35q4 0 6 5l4 9v10H2V9q0-4 3-4z" fill="currentColor" stroke="white" stroke-width="1.5" stroke-linejoin="round"/><path d="M7 7h7v3H7zm11 0h7v3h-7zm11 0h7v3h-7zm11 0h2l3 6h-5z" fill="white"/><circle cx="12" cy="31" r="4" fill="currentColor" stroke="white" stroke-width="1.5"/><circle cx="40" cy="31" r="4" fill="currentColor" stroke="white" stroke-width="1.5"/></svg>` + html;
    } else if (vehicle.mode === 'ferry') {
        html = `<svg class="vehicle-symbol-svg vehicle-symbol-ferry" viewBox="0 0 52 40" aria-hidden="true" focusable="false"><path d="M19 2h14v5h9v5H10V7h9zM2 14l24-5 24 5-7 18H9z" fill="currentColor" stroke="white" stroke-width="1.5" stroke-linejoin="round"/><path d="M3 36q6-4 12 0t12 0 12 0 10 0" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>` + html;
    } else if (vehicle.mode === 'train') {
        html = `<svg class="vehicle-symbol-svg vehicle-symbol-train" viewBox="0 0 52 40" aria-hidden="true" focusable="false"><path d="M11 2h30q6 0 6 7v20q0 4-5 4H10q-5 0-5-4V9q0-7 6-7z" fill="currentColor" stroke="white" stroke-width="1.5" stroke-linejoin="round"/><path d="M15 33l-5 6m27-6 5 6M12 37h28" fill="none" stroke="currentColor" stroke-width="3"/><path d="M13 6h10v5H13zm16 0h10v5H29z" fill="white"/><circle cx="12" cy="28" r="2" fill="white"/><circle cx="40" cy="28" r="2" fill="white"/></svg>` + html;
    }
    if (vehicle.predicted_arrival) {
        html += `<div class="vehicle-arrival-label">${escapeHtml(vehicle.predicted_arrival)}</div>`;
    }
    return html;
}

// --- Bottom Panel Drag Logic ---
const bottomPanel = document.getElementById('bottom-panel-container');
const panelHeader = document.getElementById('panel-header');

if (bottomPanel) {
    let panelStartY = 0;
    let panelStartHeight = 0;
    let hasMoved = false;
    let touchStartTime = 0;
    let lastTouchTime = 0;
    const MOVE_THRESHOLD = 10; // Pixels of movement to distinguish tap from drag
    const TAP_DURATION = 300; // Max ms for a tap

    function syncPanelControl() {
        const open = bottomPanel.classList.contains('half') || bottomPanel.classList.contains('expanded');
        panelHeader?.setAttribute('aria-expanded', String(open));
        panelHeader?.setAttribute('aria-label', open ? 'Collapse arrivals' : 'Expand arrivals');
    }

    function togglePanel() {
        const isOpen = bottomPanel.classList.contains('half') || bottomPanel.classList.contains('expanded');
        bottomPanel.classList.remove('half', 'expanded');
        if (!isOpen) {
            bottomPanel.classList.remove('arrivals-dismissed');
            bottomPanel.classList.add('expanded');
            hideMobileVehicleInfoBox();
        } else {
            bottomPanel.style.height = '';
            bottomPanel.scrollTop = 0;
        }
        syncPanelControl();
    }

    // Expose a way to hide the panel externally (e.g., from map clicks)
    window.hideArrivalsPanel = function () {
        if (bottomPanel.classList.contains('expanded') || bottomPanel.classList.contains('half')) {
            bottomPanel.classList.remove('expanded');
            bottomPanel.classList.remove('half');
            bottomPanel.style.height = '';
            bottomPanel.scrollTop = 0;
        }
    };

    // Handle touch/mouse on the entire panel header
    if (panelHeader) {
        panelHeader.addEventListener('touchstart', (e) => {
            if (!e.touches || e.touches.length !== 1) return;
            lastTouchTime = Date.now();
            touchStartTime = Date.now();
            hasMoved = false;
            panelStartY = e.touches[0].clientY;
            panelStartHeight = bottomPanel.offsetHeight;
        }, { passive: true });

        panelHeader.addEventListener('touchmove', (e) => {
            if (!e.touches || e.touches.length !== 1) return;
            const clientY = e.touches[0].clientY;
            const deltaY = panelStartY - clientY;

            // Only start visual dragging if movement exceeds threshold
            if (Math.abs(deltaY) > MOVE_THRESHOLD) {
                if (!hasMoved) {
                    // First time crossing threshold - disable transition
                    bottomPanel.style.transition = 'none';
                    hasMoved = true;
                    bottomPanel.classList.add('dragging-panel');
                }
                const minHeight = 40;
                const maxHeight = window.innerHeight * 0.85;
                let newHeight = Math.max(minHeight, Math.min(maxHeight, panelStartHeight + deltaY));
                bottomPanel.style.height = newHeight + 'px';
                e.preventDefault(); // Only prevent default during actual drag
            }
        }, { passive: false });

        panelHeader.addEventListener('touchend', (e) => {
            if (hasMoved) {
                bottomPanel.classList.remove('dragging-panel');
                // Clear inline transition override so CSS transitions apply cleanly.
                bottomPanel.style.transition = '';
                const h = bottomPanel.offsetHeight;
                const hiddenThreshold = window.innerHeight * 0.125;
                const previewThreshold = window.innerHeight * 0.30;
                const vh62 = window.innerHeight * 0.62;
                if (h < hiddenThreshold) {
                    bottomPanel.classList.remove('expanded');
                    bottomPanel.classList.remove('half');
                    bottomPanel.classList.add('arrivals-dismissed');
                    bottomPanel.style.height = '';
                    bottomPanel.scrollTop = 0;
                } else if (h < previewThreshold && bottomPanel.classList.contains('has-arrivals')) {
                    bottomPanel.classList.remove('arrivals-dismissed', 'expanded', 'half');
                    bottomPanel.style.height = '';
                    bottomPanel.scrollTop = 0;
                } else if (h < vh62) {
                    bottomPanel.classList.remove('arrivals-dismissed');
                    bottomPanel.classList.remove('expanded');
                    bottomPanel.classList.add('half');
                    bottomPanel.style.height = '';
                    hideMobileVehicleInfoBox();
                } else {
                    bottomPanel.classList.remove('arrivals-dismissed');
                    bottomPanel.classList.remove('half');
                    bottomPanel.classList.add('expanded');
                    bottomPanel.style.height = '';
                    hideMobileVehicleInfoBox();
                }
            } else {
                // Any non-drag tap toggles the panel regardless of hold duration.
                togglePanel();
            }
            hasMoved = false;
            touchStartTime = 0;
        }, { passive: true });

        panelHeader.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePanel(); }
        });

        // Also support mouse clicks for desktop testing
        panelHeader.addEventListener('click', (e) => {
            // On touch devices, 'touchstart/touchend' already handled toggling.
            // A 'click' event follows shortly after (~300ms). We check lastTouchTime 
            // to avoid double-toggling on mobile while allowing genuine mouse clicks.
            if (isMobileView() && (Date.now() - lastTouchTime > 500)) {
                togglePanel();
            }
        });
    }

    new MutationObserver(syncPanelControl).observe(bottomPanel, { attributes: true, attributeFilter: ['class'] });
}

// --- Optional Site Contact Config (loaded from git-ignored site-config.json) ---
let siteConfigPromise = null;

function applySiteConfig(config, doc = typeof document !== 'undefined' ? document : null) {
    if (!doc) return false;
    const container = doc.getElementById('about-contact');
    const link = doc.getElementById('about-contact-link');
    if (!container || !link) return false;
    const email = typeof config?.contactEmail === 'string' ? config.contactEmail.trim() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        container.hidden = true;
        link.removeAttribute('href');
        link.textContent = '';
        return false;
    }
    link.href = `mailto:${email}`;
    link.textContent = email;
    container.hidden = false;
    return true;
}

function loadSiteConfig() {
    if (siteConfigPromise) return siteConfigPromise;
    const base = typeof BASE_PATH === 'string' ? BASE_PATH : '';
    siteConfigPromise = fetch(`${base}/site-config.json`, { cache: 'no-cache' })
        .then(res => (res.ok ? res.json() : null))
        .then(cfg => applySiteConfig(cfg))
        .catch(() => applySiteConfig(null));
    return siteConfigPromise;
}
