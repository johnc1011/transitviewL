(function () {
    if (window.TRANSIT_API_ORIGIN) return;
    var host = window.location.hostname;
    if (host === 'localhost' || host === '127.0.0.1') {
        window.TRANSIT_API_ORIGIN = 'http://127.0.0.1:5001';
        return;
    }
    var base = typeof BASE_PATH === 'string' ? BASE_PATH : '';
    window.TRANSIT_API_ORIGIN = base + '/api';
})();
