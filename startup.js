// Calculate BASE_PATH: extract parent directory from current path
// If at root (/) -> BASE_PATH = ''
// If at /btt/ -> BASE_PATH = '/btt'
// If at /btt_test/ -> BASE_PATH = '/btt_test'
var pathParts = window.location.pathname.split('/').filter(function(p) { return p; });
if (pathParts.length > 0 && pathParts[pathParts.length - 1].indexOf('.') !== -1) pathParts.pop();
var BASE_PATH = pathParts.length > 0 ? '/' + pathParts[0] : '';
try {
    var cfg = (typeof TRANSIT_CONFIG === 'object' && TRANSIT_CONFIG) ? TRANSIT_CONFIG : {};
    var localOrigin = (cfg.frontend && cfg.frontend.localApiOrigin) || 'http://127.0.0.1:5001';
    var startupSpan = (cfg.map && cfg.map.startupPositionsSpanDegrees) || 0.08;
    var startupTimeout = (cfg.map && cfg.map.startupPositionsTimeoutMs) || 8000;
    var host = window.location.hostname;
    var startupApiOrigin = window.TRANSIT_API_ORIGIN || (
        (host === 'localhost' || host === '127.0.0.1') ? localOrigin : BASE_PATH + '/api'
    );
    var storage = window.localStorage;
    if (storage && storage.getItem('translink_show_all_on_map') === 'true') {
        var positionsUrl = startupApiOrigin + '/vehicle-positions';
        try {
            var savedRaw = storage.getItem('translink_tracker_state');
            var savedLoc = savedRaw ? JSON.parse(savedRaw).lastLocation : null;
            var lat = savedLoc ? Number(savedLoc.lat) : NaN;
            var lon = savedLoc ? Number(savedLoc.lon) : NaN;
            if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
                var span = startupSpan;
                var south = Math.max(-90, lat - span);
                var north = Math.min(90, lat + span);
                var west = Math.max(-180, lon - span);
                var east = Math.min(180, lon + span);
                if (south < north && west < east) {
                    positionsUrl += '?south=' + south + '&west=' + west + '&north=' + north + '&east=' + east;
                }
            }
        } catch (_) { /* Fall back to unfiltered positions if saved state is unreadable. */ }
        window.transitStartupPositions = fetch(positionsUrl, {
            cache: 'no-store', signal: AbortSignal.timeout(startupTimeout)
        }).then(function(response) { return response.ok ? response.json() : null; }).catch(function() { return null; });
    }
} catch (_) { /* The regular updates request also supplies vehicle positions. */ }
