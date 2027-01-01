"""Fetch, cache, and match OpenStreetMap bus stop coordinates to TransLink GTFS stops."""
import csv
from datetime import datetime, timedelta, timezone
import gzip
import io
import json
import math
from pathlib import Path
import urllib.parse
import urllib.request
import zipfile

from botocore.exceptions import ClientError
from static_data.config import CONFIG

OSM_CACHE_KEY = CONFIG['storage']['osmCacheKey']
OVERPASS_ENDPOINTS = tuple(CONFIG['feeds']['osm']['overpassEndpoints'])
OVERPASS_TIMEOUT = CONFIG['feeds']['osm']['queryTimeoutSeconds']
USER_AGENT = CONFIG['feeds']['userAgent']
BBOX_PAD = CONFIG['feeds']['osm']['bboxPadDegrees']
MAX_OVERRIDE_DISTANCE_M = float(CONFIG['feeds']['osm']['maxOverrideDistanceMeters'])
CACHE_MAX_AGE_DAYS = CONFIG['feeds']['osm']['cacheMaxAgeDays']
MIN_VALID_OSM_NODES = CONFIG['feeds']['osm']['minValidNodes']


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rad = math.pi / 180.0
    dlat = (lat2 - lat1) * rad
    dlon = (lon2 - lon1) * rad
    a = math.sin(dlat / 2.0) ** 2 + math.cos(lat1 * rad) * math.cos(lat2 * rad) * math.sin(dlon / 2.0) ** 2
    return 6371000.0 * 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def extract_stop_id(gtfs_stop_id: str | None, ref: str | None) -> str | None:
    """Return the matched GTFS stop_id from explicit OSM tags, or None."""
    if gtfs_stop_id:
        sid = str(gtfs_stop_id).strip()
        if sid:
            return sid
    if ref:
        r = str(ref).strip()
        # Only accept 6-digit zero-padded TransLink stop codes (e.g. '001234' -> '1234')
        # so short local platform refs ('1', '2', '3') do not collide across suburbs.
        if len(r) == 6 and r.isascii() and r.isdigit():
            return r.lstrip('0') or '0'
    return None


def stops_bbox(archive: Path, pad: float = BBOX_PAD) -> tuple[float, float, float, float] | None:
    """Compute (south, west, north, east) bounding box from stops.txt inside a GTFS zip."""
    min_lat = min_lon = math.inf
    max_lat = max_lon = -math.inf
    try:
        with zipfile.ZipFile(archive) as z, z.open('stops.txt') as source:
            reader = csv.DictReader(io.TextIOWrapper(source, encoding='utf-8-sig', newline=''))
            for row in reader:
                try:
                    lat = float(row['stop_lat'])
                    lon = float(row['stop_lon'])
                except (KeyError, TypeError, ValueError):
                    continue
                if not (math.isfinite(lat) and math.isfinite(lon)):
                    continue
                if lat < min_lat: min_lat = lat
                if lat > max_lat: max_lat = lat
                if lon < min_lon: min_lon = lon
                if lon > max_lon: max_lon = lon
    except (zipfile.BadZipFile, KeyError, OSError):
        return None
    if not (math.isfinite(min_lat) and math.isfinite(min_lon)):
        return None
    return (
        round(min_lat - pad, 4),
        round(min_lon - pad, 4),
        round(max_lat + pad, 4),
        round(max_lon + pad, 4),
    )


def normalize_osm_elements(elements: list[dict]) -> list[list]:
    """Convert raw Overpass JSON elements into compact [lat, lon, is_bus_stop, gtfs_stop_id, ref] rows."""
    seen_ids: set[int] = set()
    rows: list[list] = []
    for el in elements:
        if el.get('type') != 'node':
            continue
        oid = el.get('id')
        if oid is not None:
            if oid in seen_ids:
                continue
            seen_ids.add(oid)
        try:
            lat = float(el['lat'])
            lon = float(el['lon'])
        except (KeyError, TypeError, ValueError):
            continue
        if not (math.isfinite(lat) and math.isfinite(lon)):
            continue
        tags = el.get('tags') or {}
        gtfs_id = str(tags.get('gtfs:stop_id') or '').strip()
        ref = str(tags.get('ref') or '').strip()
        if not extract_stop_id(gtfs_id, ref):
            continue
        is_bus_stop = 1 if tags.get('highway') == 'bus_stop' else 0
        rows.append([round(lat, 7), round(lon, 7), is_bus_stop, gtfs_id, ref])
    return rows


def fetch_osm_stops(
    bbox: tuple[float, float, float, float],
    endpoints: tuple[str, ...] = OVERPASS_ENDPOINTS,
    timeout: int = OVERPASS_TIMEOUT,
) -> list[list]:
    south, west, north, east = bbox
    box_str = f'{south:.4f},{west:.4f},{north:.4f},{east:.4f}'
    query = (
        f'[out:json][timeout:{timeout}];\n'
        '(\n'
        f'  node["highway"="bus_stop"]["ref"]({box_str});\n'
        f'  node["gtfs:stop_id"]({box_str});\n'
        f'  node["public_transport"="platform"]["ref"]({box_str});\n'
        f'  node["railway"="platform"]["ref"]({box_str});\n'
        f'  node["amenity"="ferry_terminal"]["ref"]({box_str});\n'
        ');\n'
        'out body;'
    )
    payload = ('data=' + urllib.parse.quote(query)).encode('utf-8')
    last_error: Exception | None = None
    for endpoint in endpoints:
        try:
            req = urllib.request.Request(
                endpoint,
                data=payload,
                headers={
                    'User-Agent': USER_AGENT,
                    'Accept-Encoding': 'gzip',
                },
            )
            with urllib.request.urlopen(req, timeout=timeout + 15) as resp:
                raw = resp.read()
                if resp.headers.get('Content-Encoding', '').lower() == 'gzip':
                    raw = gzip.decompress(raw)
            data = json.loads(raw.decode('utf-8'))
            return normalize_osm_elements(data.get('elements') or [])
        except Exception as err:
            last_error = err
    assert last_error is not None
    raise last_error


def _is_missing_s3_key(error: Exception) -> bool:
    if isinstance(error, ClientError):
        return error.response.get('Error', {}).get('Code') in ('NoSuchKey', '404', 'NotFound')
    return getattr(error, 'response', {}).get('Error', {}).get('Code') in ('NoSuchKey', '404', 'NotFound')


def load_or_fetch_osm_stops(
    s3,
    bucket: str,
    bbox: tuple[float, float, float, float] | None,
    *,
    now: datetime | None = None,
    force_refresh: bool = False,
    cache_max_age_days: int = CACHE_MAX_AGE_DAYS,
    min_nodes: int = MIN_VALID_OSM_NODES,
    fetch_fn=fetch_osm_stops,
) -> tuple[list[list], dict]:
    """Load cached OSM stop coordinates from S3, refreshing from Overpass when stale or missing."""
    current_time = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    cached_nodes: list[list] | None = None
    cached_fetched_at: str | None = None
    cache_fresh = False

    try:
        resp = s3.get_object(Bucket=bucket, Key=OSM_CACHE_KEY)
        body = resp['Body'].read()
        parsed = json.loads(body.decode('utf-8') if isinstance(body, (bytes, bytearray)) else body)
        nodes = parsed.get('nodes')
        fetched_at = parsed.get('fetchedAt')
        if isinstance(nodes, list) and len(nodes) >= min_nodes:
            cached_nodes = nodes
            cached_fetched_at = fetched_at
            if isinstance(fetched_at, str):
                try:
                    age = current_time - datetime.fromisoformat(fetched_at).astimezone(timezone.utc)
                    cache_fresh = age < timedelta(days=cache_max_age_days)
                except ValueError:
                    cache_fresh = False
    except Exception as err:
        if not _is_missing_s3_key(err):
            cached_nodes = None

    if cache_fresh and cached_nodes is not None and not force_refresh:
        return cached_nodes, {
            'source': 'cache',
            'nodes': len(cached_nodes),
            'fetchedAt': cached_fetched_at,
        }

    if bbox is None:
        if cached_nodes is not None:
            return cached_nodes, {
                'source': 'cache',
                'nodes': len(cached_nodes),
                'fetchedAt': cached_fetched_at,
            }
        return [], {'source': 'skipped', 'nodes': 0}

    try:
        fresh_nodes = fetch_fn(bbox)
        if len(fresh_nodes) < min_nodes:
            raise ValueError(f'Overpass returned only {len(fresh_nodes)} stop nodes (minimum {min_nodes})')
        fetched_iso = current_time.isoformat()
        cache_doc = {
            'schemaVersion': 1,
            'fetchedAt': fetched_iso,
            'bbox': list(bbox),
            'nodes': fresh_nodes,
        }
        s3.put_object(
            Bucket=bucket,
            Key=OSM_CACHE_KEY,
            Body=json.dumps(cache_doc, separators=(',', ':')).encode('utf-8'),
            ContentType='application/json',
        )
        return fresh_nodes, {
            'source': 'overpass',
            'nodes': len(fresh_nodes),
            'fetchedAt': fetched_iso,
        }
    except Exception as err:
        err_msg = f'{type(err).__name__}: {err}'
        if cached_nodes is not None:
            return cached_nodes, {
                'source': 'stale_cache',
                'nodes': len(cached_nodes),
                'fetchedAt': cached_fetched_at,
                'error': err_msg,
            }
        return [], {'source': 'unavailable', 'nodes': 0, 'error': err_msg}


def resolve_osm_overrides(
    gtfs_stops: dict[str, tuple[float, float]],
    osm_nodes: list,
    max_distance_m: float = MAX_OVERRIDE_DISTANCE_M,
) -> tuple[dict[str, tuple[float, float]], dict]:
    """Match normalized OSM nodes to GTFS stop_ids and return safe coordinate overrides + stats."""
    candidates: dict[str, list[tuple[float, float, int, float]]] = {}
    skipped_distance = 0

    for item in osm_nodes:
        if isinstance(item, dict):
            tags = item.get('tags') or {}
            sid = extract_stop_id(tags.get('gtfs:stop_id'), tags.get('ref'))
            lat, lon = item.get('lat'), item.get('lon')
            is_bus_stop = 1 if tags.get('highway') == 'bus_stop' else 0
        else:
            if len(item) < 5:
                continue
            lat, lon, is_bus_stop, gtfs_id, ref = item[0], item[1], int(item[2]), item[3], item[4]
            sid = extract_stop_id(gtfs_id, ref)

        if not sid or sid.startswith('place_') or sid not in gtfs_stops:
            continue
        try:
            olat, olon = float(lat), float(lon)
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(olat) and math.isfinite(olon)):
            continue

        glat, glon = gtfs_stops[sid]
        dist = haversine_m(olat, olon, glat, glon)
        if dist > max_distance_m:
            skipped_distance += 1
            continue
        candidates.setdefault(sid, []).append((olat, olon, is_bus_stop, dist))

    overrides: dict[str, tuple[float, float]] = {}
    skipped_ambiguous = 0
    shifted_gt_5m = 0
    shifted_gt_20m = 0
    max_shift_m = 0.0

    for sid, items in candidates.items():
        bus_items = [c for c in items if c[2] == 1]
        chosen = bus_items if bus_items else items
        if len(chosen) != 1:
            skipped_ambiguous += 1
            continue
        olat, olon, _, dist = chosen[0]
        overrides[sid] = (olat, olon)
        if dist > 5.0:
            shifted_gt_5m += 1
        if dist > 20.0:
            shifted_gt_20m += 1
        if dist > max_shift_m:
            max_shift_m = dist

    stats = {
        'matched': len(overrides),
        'shiftedGt5m': shifted_gt_5m,
        'shiftedGt20m': shifted_gt_20m,
        'skippedAmbiguous': skipped_ambiguous,
        'skippedDistance': skipped_distance,
        'maxShiftM': round(max_shift_m, 1),
    }
    return overrides, stats
