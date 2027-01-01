"""Tests verifying Python modules stay aligned with canonical transitview.config.json."""
import json
from pathlib import Path

from realtime.config import CONFIG as REALTIME_CONFIG
from realtime import collector, jobs, runtime
from static_data.config import CONFIG as STATIC_CONFIG
from static_data import osm_stops, refresh, rolling, routes


def test_python_loaders_match_canonical_config():
    canonical = json.loads(Path('transitview.config.json').read_text(encoding='utf-8'))
    assert REALTIME_CONFIG == canonical
    assert STATIC_CONFIG == canonical


def test_realtime_constants_reflect_config():
    cfg = REALTIME_CONFIG
    assert runtime.KEY == cfg['storage']['realtimeSnapshotKey']
    assert runtime.FEED_SECONDS == cfg['feeds']['realtime']['fetchDeadlineSeconds']
    assert runtime.MAX_BYTES == cfg['realtime']['maxSnapshotBytes']
    assert runtime.GZIP_LEVEL == cfg['compression']['realtimeSnapshotGzipLevel']
    assert runtime.URLS['positions'] == cfg['feeds']['realtime']['positionsUrl']
    assert runtime.URLS['trips'] == cfg['feeds']['realtime']['tripsUrl']
    assert collector.INACTIVITY == cfg['realtime']['inactivitySeconds']
    assert collector.STALE_AFTER == cfg['realtime']['staleAfterSeconds']
    assert jobs.KEY == {'id': cfg['storage']['demandKeyId']}
    assert jobs.PENDING_GRACE == cfg['realtime']['pendingGraceSeconds']
    assert jobs.OWNER_SECONDS == cfg['realtime']['ownerLeaseSeconds']
    assert jobs.CADENCE_SECONDS == cfg['realtime']['cadenceSeconds']


def test_static_data_constants_reflect_config():
    cfg = STATIC_CONFIG
    assert refresh.FEED == cfg['feeds']['staticGtfsUrl']
    assert refresh.ZONE.key == cfg['city']['timezone']
    assert refresh.POINTER_KEY == cfg['storage']['staticPointerKey']
    assert rolling.ZONE.key == cfg['city']['timezone']
    assert rolling.POINTER == cfg['storage']['rollingPointerKey']
    assert rolling.WINDOW_HOURS == cfg['timetable']['rollingWindowHours']
    assert rolling.GZIP_LEVEL == cfg['compression']['rollingTimetableGzipLevel']
    assert routes.FEED == cfg['feeds']['staticGtfsUrl']
    assert routes.ZONE.key == cfg['city']['timezone']
    assert routes.ROUTES_POINTER == cfg['storage']['routesPointerKey']
    assert routes.ROUTES_BLOB_PREFIX == cfg['storage']['routesBlobPrefix']
    assert routes.GZIP_LEVEL == cfg['compression']['routeGeometryGzipLevel']
    assert routes.WINDOW_DAYS == cfg['routes']['activeWindowDays']
    assert osm_stops.OSM_CACHE_KEY == cfg['storage']['osmCacheKey']
    assert osm_stops.OVERPASS_ENDPOINTS == tuple(cfg['feeds']['osm']['overpassEndpoints'])
    assert osm_stops.CACHE_MAX_AGE_DAYS == cfg['feeds']['osm']['cacheMaxAgeDays']
    assert osm_stops.MAX_OVERRIDE_DISTANCE_M == float(cfg['feeds']['osm']['maxOverrideDistanceMeters'])


def test_monitoring_registry_generator_reads_canonical_config():
    from monitoring.generate_transitview_registry import _load_app_config
    cfg = _load_app_config()
    assert cfg == REALTIME_CONFIG
    assert cfg['storage']['rollingPointerKey'] == 'rolling/current.json'
    assert cfg['deployment']['metricNamespace'] == 'TransitView/Production'
