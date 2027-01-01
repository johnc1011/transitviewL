"""Generate and publish cleaned per-route GeoJSON files from a Translink GTFS feed."""
import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import closing, contextmanager
import csv
from datetime import date, datetime, timedelta, timezone
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tempfile
import urllib.request
import zipfile
from zoneinfo import ZoneInfo

from static_data.bearings import bearing_for_shape
from static_data.config import CONFIG

FEED = os.environ.get('GTFS_FEED_URL') or CONFIG['feeds']['staticGtfsUrl']
FEED_TIMEOUT = CONFIG['feeds']['staticDownloadTimeoutSeconds']
USER_AGENT = CONFIG['feeds']['userAgent']
ZONE = ZoneInfo(os.environ.get('TRANSIT_TIMEZONE') or CONFIG['city']['timezone'])
ROUTE_TYPES = frozenset(CONFIG['routes']['allowedRouteTypes'])
WEEKDAYS = ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')
WINDOW_DAYS = CONFIG['routes']['activeWindowDays']
DEDUP_EPSILON = 1e-5
GENERATOR_VERSION = 3
ROUTES_POINTER = CONFIG['storage']['routesPointerKey']
ROUTES_BLOB_PREFIX = CONFIG['storage']['routesBlobPrefix']
GZIP_LEVEL = CONFIG['compression']['routeGeometryGzipLevel']
RETENTION_DAYS = CONFIG['routes']['retentionDays']
MIN_START_REMAINING_MS = CONFIG['routes']['minStartRemainingMs']
MIN_UPLOAD_REMAINING_MS = CONFIG['routes']['minUploadRemainingMs']
UPLOAD_WORKERS = CONFIG['routes']['uploadWorkers']


@contextmanager
def _open_gtfs_csv(source: Path, filename: str, *, required: bool = True):
    if source.is_dir():
        path = source / filename
        if not path.exists():
            if required:
                raise FileNotFoundError(path)
            yield iter(())
            return
        with path.open('r', encoding='utf-8-sig', newline='') as f:
            yield csv.DictReader(f)
        return

    with zipfile.ZipFile(source) as z:
        try:
            info = z.getinfo(filename)
        except KeyError:
            if required:
                raise FileNotFoundError(f'{filename} not in {source}')
            yield iter(())
            return
        with z.open(info) as raw:
            yield csv.DictReader(io.TextIOWrapper(raw, encoding='utf-8-sig', newline=''))


ROUTE_NAME_RE = re.compile(r'^[A-Za-z0-9_-]{1,32}$')


def _safe_route_name(raw: str | None) -> str | None:
    if not raw:
        return None
    name = raw.strip()
    if not ROUTE_NAME_RE.match(name):
        return None
    return name


def active_service_weights(source: Path, start_date: date, window_days: int = WINDOW_DAYS) -> dict[str, int]:
    """Count active service days per service_id over [start_date, start_date + window_days)."""
    calendars = []
    with _open_gtfs_csv(source, 'calendar.txt', required=False) as reader:
        for row in reader:
            sid = (row.get('service_id') or '').strip()
            if not sid:
                continue
            calendars.append((
                sid,
                (row.get('start_date') or '').strip(),
                (row.get('end_date') or '').strip(),
                tuple((row.get(day) or '').strip() == '1' for day in WEEKDAYS),
            ))

    added: dict[str, set[str]] = defaultdict(set)
    removed: dict[str, set[str]] = defaultdict(set)
    with _open_gtfs_csv(source, 'calendar_dates.txt', required=False) as reader:
        for row in reader:
            sid = (row.get('service_id') or '').strip()
            dt = (row.get('date') or '').strip()
            ex = (row.get('exception_type') or '').strip()
            if not sid or not dt:
                continue
            if ex == '1':
                added[dt].add(sid)
            elif ex == '2':
                removed[dt].add(sid)

    weights: dict[str, int] = defaultdict(int)
    for offset in range(window_days):
        day = start_date + timedelta(days=offset)
        ds = day.strftime('%Y%m%d')
        wd = day.weekday()
        active = {
            sid for sid, start, end, flags in calendars
            if start <= ds <= end and flags[wd]
        }
        active |= added.get(ds, set())
        active -= removed.get(ds, set())
        for sid in active:
            weights[sid] += 1
    return dict(weights)


def _deduplicate_shape(points: list[tuple[int, float, float]]) -> tuple[list[tuple[float, float]], list[list[float]]]:
    """Sort by sequence, drop consecutive near-duplicate points, and round to 5 decimals."""
    points.sort(key=lambda item: item[0])
    lat_lon: list[tuple[float, float]] = []
    geojson_coords: list[list[float]] = []
    for _, lat, lon in points:
        if lat_lon and abs(lat - lat_lon[-1][0]) <= DEDUP_EPSILON and abs(lon - lat_lon[-1][1]) <= DEDUP_EPSILON:
            continue
        lat_lon.append((lat, lon))
        geojson_coords.append([round(lon, 5), round(lat, 5)])
    return lat_lon, geojson_coords


def _rank_shapes(bucket: dict[str, dict]) -> list[tuple[str, str, str]]:
    """Order all shapes for one (route, direction) by active trip-days descending."""
    ranked = sorted(
        bucket.items(),
        key=lambda item: (-item[1]['weight'], -item[1]['trips'], item[0]),
    )
    results: list[tuple[str, str, str]] = []
    for shape_id, info in ranked:
        headsigns: dict[str, int] = info['headsigns']
        non_empty = {h: w for h, w in headsigns.items() if h}
        if non_empty:
            best_headsign = min(non_empty.items(), key=lambda item: (-item[1], item[0]))[0]
            sample_trip = info['sample_trips'][best_headsign]
        else:
            best_headsign = 'Unknown'
            sample_trip = info['sample_trips'].get('', next(iter(info['sample_trips'].values())))
        results.append((shape_id, best_headsign, sample_trip))
    return results


def _new_shape_stats():
    return {'weight': 0, 'trips': 0, 'headsigns': defaultdict(int), 'sample_trips': {}}


def _record_trip(pool: dict, key: tuple[str, int], shape_id: str, headsign: str, trip_id: str, weight: int):
    info = pool[key][shape_id]
    info['weight'] += weight
    info['trips'] += 1
    info['headsigns'][headsign] += weight
    existing = info['sample_trips'].get(headsign)
    if existing is None or trip_id < existing:
        info['sample_trips'][headsign] = trip_id


def generate_route_payloads(
    source: Path | str,
    *,
    start_date: date | None = None,
    window_days: int = WINDOW_DAYS,
    include_stops: bool = True,
    service_weights: dict[str, int] | None = None,
) -> tuple[dict[str, bytes], dict]:
    """Build deterministic GeoJSON bytes per route_short_name and summary stats."""
    source = Path(source)
    if start_date is None:
        start_date = datetime.now(ZONE).date()

    # 1. Load routes grouped by normalized route_short_name.
    route_id_to_name: dict[str, str] = {}
    with _open_gtfs_csv(source, 'routes.txt') as reader:
        for row in reader:
            try:
                rtype = int((row.get('route_type') or '').strip())
            except ValueError:
                continue
            if rtype not in ROUTE_TYPES:
                continue
            route_id = (row.get('route_id') or '').strip()
            short_name = _safe_route_name(row.get('route_short_name'))
            if route_id and short_name:
                route_id_to_name[route_id] = short_name

    # 2. Compute active service weights over the rolling calendar window.
    if service_weights is None:
        service_weights = active_service_weights(source, start_date, window_days)

    # 3. Aggregate trips per (route_short_name, direction_id, shape_id).
    active_pool: dict[tuple[str, int], dict[str, dict]] = defaultdict(lambda: defaultdict(_new_shape_stats))
    fallback_pool: dict[tuple[str, int], dict[str, dict]] = defaultdict(lambda: defaultdict(_new_shape_stats))

    with _open_gtfs_csv(source, 'trips.txt') as reader:
        for row in reader:
            route_name = route_id_to_name.get((row.get('route_id') or '').strip())
            if not route_name:
                continue
            try:
                direction_id = int((row.get('direction_id') or '').strip())
            except ValueError:
                continue
            if direction_id not in (0, 1):
                continue
            shape_id = (row.get('shape_id') or '').strip()
            trip_id = (row.get('trip_id') or '').strip()
            if not shape_id or not trip_id:
                continue
            headsign = (row.get('trip_headsign') or '').strip()
            service_id = (row.get('service_id') or '').strip()
            key = (route_name, direction_id)

            _record_trip(fallback_pool, key, shape_id, headsign, trip_id, 1)
            weight = service_weights.get(service_id, 0)
            if weight > 0:
                _record_trip(active_pool, key, shape_id, headsign, trip_id, weight)

    chosen: dict[tuple[str, int], list[tuple[str, str, str]]] = {}
    fallback_directions = 0
    all_keys = sorted(set(active_pool) | set(fallback_pool))
    for key in all_keys:
        if key in active_pool:
            chosen[key] = _rank_shapes(active_pool[key])
        else:
            chosen[key] = _rank_shapes(fallback_pool[key])
            fallback_directions += 1

    needed_shapes = {shape_id for entries in chosen.values() for shape_id, _, _ in entries}
    needed_trips = {trip_id for entries in chosen.values() for _, _, trip_id in entries}

    # 4. Load and deduplicate only the needed shapes.
    raw_shapes: dict[str, list[tuple[int, float, float]]] = defaultdict(list)
    with _open_gtfs_csv(source, 'shapes.txt') as reader:
        for row in reader:
            shape_id = (row.get('shape_id') or '').strip()
            if shape_id not in needed_shapes:
                continue
            try:
                seq = int(row['shape_pt_sequence'])
                lat = float(row['shape_pt_lat'])
                lon = float(row['shape_pt_lon'])
            except (KeyError, TypeError, ValueError):
                continue
            raw_shapes[shape_id].append((seq, lat, lon))

    shapes: dict[str, tuple[list[tuple[float, float]], list[list[float]]]] = {}
    for shape_id, pts in raw_shapes.items():
        lat_lon, geojson_coords = _deduplicate_shape(pts)
        if len(geojson_coords) >= 2:
            shapes[shape_id] = (lat_lon, geojson_coords)

    # 5. Optionally load stop sequences for only the chosen representative trips.
    trip_stops: dict[str, list[tuple[int, str]]] = defaultdict(list)
    stop_lookup: dict[str, tuple[str, float, float]] = {}
    if include_stops and needed_trips:
        needed_stop_ids: set[str] = set()
        with _open_gtfs_csv(source, 'stop_times.txt') as reader:
            for row in reader:
                trip_id = (row.get('trip_id') or '').strip()
                if trip_id not in needed_trips:
                    continue
                stop_id = (row.get('stop_id') or '').strip()
                try:
                    seq = int(row['stop_sequence'])
                except (KeyError, TypeError, ValueError):
                    continue
                if stop_id:
                    trip_stops[trip_id].append((seq, stop_id))
                    needed_stop_ids.add(stop_id)
        for stops_list in trip_stops.values():
            stops_list.sort(key=lambda item: item[0])

        with _open_gtfs_csv(source, 'stops.txt') as reader:
            for row in reader:
                stop_id = (row.get('stop_id') or '').strip()
                if stop_id not in needed_stop_ids:
                    continue
                try:
                    lat = float(row['stop_lat'])
                    lon = float(row['stop_lon'])
                except (KeyError, TypeError, ValueError):
                    continue
                name = (row.get('stop_name') or '').strip() or stop_id
                stop_lookup[stop_id] = (name, lat, lon)

    # 6. Serialize per-route GeoJSON payloads.
    payloads: dict[str, bytes] = {}
    route_names = sorted({name for name, _ in chosen})
    directions_written = 0
    shapes_written = 0
    single_direction_routes = 0
    stops_written = 0
    zero_bearing_stops = 0
    total_bytes = 0

    for route_name in route_names:
        features = []
        route_dir_count = 0
        for direction_id in (0, 1):
            entries = chosen.get((route_name, direction_id))
            if not entries:
                continue
            valid_entries = [
                (shape_id, destination, trip_id, shapes[shape_id])
                for shape_id, destination, trip_id in entries
                if shape_id in shapes
            ]
            if not valid_entries:
                continue
            route_dir_count += 1
            directions_written += 1

            dir_stops: dict[str, dict] = {}
            for idx, (shape_id, destination, trip_id, shape_data) in enumerate(valid_entries):
                lat_lon, line_coords = shape_data
                is_default = idx == 0
                shapes_written += 1
                features.append({
                    'type': 'Feature',
                    'properties': {
                        'type': 'route_line',
                        'route_num': route_name,
                        'direction_id': direction_id,
                        'destination': destination,
                        'shape_id': shape_id,
                        'is_default': is_default,
                    },
                    'geometry': {'type': 'LineString', 'coordinates': line_coords},
                })

                if include_stops:
                    for _, stop_id in trip_stops.get(trip_id, ()):
                        stop = stop_lookup.get(stop_id)
                        if stop is None:
                            continue
                        entry = dir_stops.get(stop_id)
                        if entry is None:
                            stop_name, stop_lat, stop_lon = stop
                            bearing = bearing_for_shape(stop_lat, stop_lon, lat_lon)
                            bearing_val = 0.0 if bearing is None else bearing
                            if bearing_val == 0.0:
                                zero_bearing_stops += 1
                            entry = {
                                'stop_name': stop_name,
                                'stop_lat': stop_lat,
                                'stop_lon': stop_lon,
                                'bearing': bearing_val,
                                'shape_ids': [shape_id],
                            }
                            dir_stops[stop_id] = entry
                        elif shape_id not in entry['shape_ids']:
                            entry['shape_ids'].append(shape_id)

            for entry in dir_stops.values():
                stops_written += 1
                features.append({
                    'type': 'Feature',
                    'properties': {
                        'type': 'transit_stop',
                        'stop_name': entry['stop_name'],
                        'route_num': route_name,
                        'direction_id': direction_id,
                        'shape_ids': entry['shape_ids'],
                        'bearing': entry['bearing'],
                    },
                    'geometry': {
                        'type': 'Point',
                        'coordinates': [round(entry['stop_lon'], 5), round(entry['stop_lat'], 5)],
                    },
                })

        if not features:
            continue
        if route_dir_count == 1:
            single_direction_routes += 1

        payload = json.dumps(
            {'type': 'FeatureCollection', 'features': features},
            separators=(',', ':'),
            allow_nan=False,
        ).encode('utf-8')
        payloads[route_name] = payload
        total_bytes += len(payload)

    stats = {
        'routes_written': len(payloads),
        'directions_written': directions_written,
        'shapes_written': shapes_written,
        'single_direction_routes': single_direction_routes,
        'stops_written': stops_written,
        'zero_bearing_stops': zero_bearing_stops,
        'fallback_directions': fallback_directions,
        'total_bytes': total_bytes,
    }
    return payloads, stats


def build_routes(
    source: Path | str,
    output_dir: Path | str,
    *,
    start_date: date | None = None,
    window_days: int = WINDOW_DAYS,
    include_stops: bool = True,
    clean: bool = True,
) -> dict:
    """Build per-route GeoJSON files from a GTFS zip or directory."""
    output_dir = Path(output_dir)
    payloads, stats = generate_route_payloads(
        source,
        start_date=start_date,
        window_days=window_days,
        include_stops=include_stops,
    )

    output_dir.mkdir(parents=True, exist_ok=True)
    written_files: set[str] = set()
    for route_name, payload in payloads.items():
        filename = f'{route_name}.geojson'
        written_files.add(filename)
        target = output_dir / filename
        tmp = output_dir / f'.{filename}.tmp'
        tmp.write_bytes(payload)
        tmp.replace(target)

    stale_removed = 0
    if clean:
        for existing in output_dir.glob('*.geojson'):
            if existing.name not in written_files:
                existing.unlink()
                stale_removed += 1

    return {**stats, 'stale_removed': stale_removed}


def _gzip_deterministic(data: bytes) -> bytes:
    buf = io.BytesIO()
    with gzip.GzipFile(filename='', fileobj=buf, mode='wb', compresslevel=GZIP_LEVEL, mtime=0) as gz:
        gz.write(data)
    return buf.getvalue()


def _error_code(error: Exception) -> str:
    return str(getattr(error, 'response', {}).get('Error', {}).get('Code', ''))


def cleanup_route_blobs(s3, bucket: str, keep: set[str], *, retention_days: int = RETENTION_DAYS) -> int:
    """Delete unreferenced route blob versions older than retention_days."""
    for key in keep:
        if not isinstance(key, str) or not key.startswith(ROUTES_BLOB_PREFIX) or not key.endswith('.geojson.gz'):
            raise ValueError(f'Invalid retained route blob key: {key}')
    cutoff = datetime.now(timezone.utc) - timedelta(days=retention_days)
    deleted = 0
    for page in s3.get_paginator('list_object_versions').paginate(Bucket=bucket, Prefix=ROUTES_BLOB_PREFIX):
        for version in page.get('Versions', ()):
            key = version['Key']
            if key not in keep and key.endswith('.geojson.gz') and version['LastModified'] < cutoff:
                s3.delete_object(Bucket=bucket, Key=key, VersionId=version['VersionId'])
                deleted += 1
    return deleted


def _service_weights_hash(weights: dict[str, int], *, include_stops: bool, window_days: int) -> str:
    payload = {
        'generatorVersion': GENERATOR_VERSION,
        'includeStops': include_stops,
        'windowDays': window_days,
        'weights': weights,
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()


def publish_routes(
    s3,
    bucket: str,
    source: Path | str,
    *,
    start_date: date | None = None,
    window_days: int = WINDOW_DAYS,
    include_stops: bool = True,
    source_ref: dict | None = None,
    remaining_ms=None,
) -> dict:
    """Build routes from GTFS and incrementally publish changed gzipped blobs to S3."""
    if remaining_ms is not None and remaining_ms() < MIN_START_REMAINING_MS:
        return {'status': 'skipped', 'reason': 'insufficient_time', 'remainingMs': remaining_ms()}

    source = Path(source)
    if start_date is None:
        start_date = datetime.now(ZONE).date()

    service_weights = active_service_weights(source, start_date, window_days)
    weights_sha = _service_weights_hash(service_weights, include_stops=include_stops, window_days=window_days)

    try:
        response = s3.get_object(Bucket=bucket, Key=ROUTES_POINTER)
    except Exception as error:
        if _error_code(error) not in ('NoSuchKey', '404', 'NotFound'):
            raise
        previous, condition = None, {'IfNoneMatch': '*'}
    else:
        with closing(response['Body']) as body:
            previous = json.load(body)
        condition = {'IfMatch': response['ETag']}

    prev_routes = (previous or {}).get('routes') or {}
    prev_retained = (previous or {}).get('previousRoutes') or {}
    source_sha = (source_ref or {}).get('sha256')
    prev_source_sha = ((previous or {}).get('source') or {}).get('sha256')

    if (
        previous
        and source_sha
        and prev_source_sha == source_sha
        and previous.get('serviceWeightsSha256') == weights_sha
        and prev_routes
    ):
        keep = {entry['key'] for entry in prev_routes.values()} | {entry['key'] for entry in prev_retained.values()}
        deleted = cleanup_route_blobs(s3, bucket, keep)
        return {
            'status': 'unchanged',
            'skippedBuild': True,
            'routesVersion': previous.get('routesVersion'),
            'routes': len(prev_routes),
            'uploaded': 0,
            'deleted': deleted,
        }

    payloads, stats = generate_route_payloads(
        source,
        start_date=start_date,
        window_days=window_days,
        include_stops=include_stops,
        service_weights=service_weights,
    )
    if not payloads:
        raise ValueError('Route generation produced no route geometry')

    compressed: dict[str, tuple[str, str, bytes]] = {}
    new_routes: dict[str, dict] = {}
    total_gzip_bytes = 0
    for route_name, raw_bytes in payloads.items():
        gz_bytes = _gzip_deterministic(raw_bytes)
        digest = hashlib.sha256(gz_bytes).hexdigest()
        key = f'{ROUTES_BLOB_PREFIX}{route_name}/{digest}.geojson.gz'
        compressed[route_name] = (key, digest, gz_bytes)
        new_routes[route_name] = {'key': key, 'sha256': digest, 'bytes': len(gz_bytes)}
        total_gzip_bytes += len(gz_bytes)

    routes_version = hashlib.sha256(
        json.dumps(new_routes, sort_keys=True, separators=(',', ':')).encode('utf-8')
    ).hexdigest()

    if previous and previous.get('routesVersion') == routes_version and prev_routes == new_routes:
        if previous.get('serviceWeightsSha256') != weights_sha or (source_sha and prev_source_sha != source_sha):
            refreshed_manifest = {
                **previous,
                'generatedAt': datetime.now(timezone.utc).isoformat(),
                'windowStart': start_date.isoformat(),
                'windowDays': window_days,
                'source': source_ref or previous.get('source'),
                'serviceWeightsSha256': weights_sha,
            }
            s3.put_object(
                Bucket=bucket,
                Key=ROUTES_POINTER,
                Body=json.dumps(refreshed_manifest, separators=(',', ':'), allow_nan=False).encode('utf-8'),
                ContentType='application/json',
                **condition,
            )
        keep = {entry['key'] for entry in new_routes.values()} | {entry['key'] for entry in prev_retained.values()}
        deleted = cleanup_route_blobs(s3, bucket, keep)
        return {
            'status': 'unchanged',
            'skippedBuild': False,
            'routesVersion': routes_version,
            'routes': len(new_routes),
            'uploaded': 0,
            'deleted': deleted,
            'gzipBytes': total_gzip_bytes,
            **stats,
        }

    to_upload = [
        (route_name, *compressed[route_name])
        for route_name, entry in new_routes.items()
        if prev_routes.get(route_name) != entry
    ]

    def _upload_one(item: tuple[str, str, str, bytes]) -> bool:
        if remaining_ms is not None and remaining_ms() < MIN_UPLOAD_REMAINING_MS:
            raise TimeoutError('Insufficient remaining Lambda time for route blob upload')
        _, key, digest, gz_bytes = item
        checksum = base64.b64encode(bytes.fromhex(digest)).decode()
        try:
            s3.put_object(
                Bucket=bucket,
                Key=key,
                Body=gz_bytes,
                ContentType='application/geo+json',
                ContentEncoding='gzip',
                ChecksumSHA256=checksum,
                IfNoneMatch='*',
            )
            return True
        except Exception as error:
            if _error_code(error) in ('PreconditionFailed', '412'):
                return False
            raise

    uploaded = 0
    if to_upload:
        with ThreadPoolExecutor(max_workers=min(UPLOAD_WORKERS, len(to_upload))) as pool:
            futures = [pool.submit(_upload_one, item) for item in to_upload]
            for future in as_completed(futures):
                if future.result():
                    uploaded += 1

    if remaining_ms is not None and remaining_ms() < MIN_UPLOAD_REMAINING_MS:
        raise TimeoutError('Insufficient remaining Lambda time before manifest commit')

    replaced_routes = {
        name: entry
        for name, entry in prev_routes.items()
        if new_routes.get(name) != entry
    }
    manifest = {
        'schemaVersion': 1,
        'routesVersion': routes_version,
        'generatedAt': datetime.now(timezone.utc).isoformat(),
        'windowStart': start_date.isoformat(),
        'windowDays': window_days,
        'source': source_ref,
        'serviceWeightsSha256': weights_sha,
        'routes': new_routes,
        'previousRoutes': replaced_routes,
    }
    s3.put_object(
        Bucket=bucket,
        Key=ROUTES_POINTER,
        Body=json.dumps(manifest, separators=(',', ':'), allow_nan=False).encode('utf-8'),
        ContentType='application/json',
        **condition,
    )

    keep = (
        {entry['key'] for entry in new_routes.values()}
        | {entry['key'] for entry in replaced_routes.values()}
        | {entry['key'] for entry in prev_retained.values()}
    )
    deleted = cleanup_route_blobs(s3, bucket, keep)

    return {
        'status': 'published',
        'skippedBuild': False,
        'routesVersion': routes_version,
        'routes': len(new_routes),
        'changed': len(to_upload),
        'uploaded': uploaded,
        'deleted': deleted,
        'gzipBytes': total_gzip_bytes,
        **stats,
    }


def download_feed(destination: Path, url: str = FEED, timeout: int = FEED_TIMEOUT) -> Path:
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as response, destination.open('wb') as out:
        while chunk := response.read(1024 * 1024):
            out.write(chunk)
    return destination


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Build cleaned per-route GeoJSON files from GTFS.')
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--source', type=Path, help='Path to GTFS zip archive or extracted folder')
    group.add_argument('--download', action='store_true', help='Download the live Translink SEQ_GTFS.zip feed')
    parser.add_argument('--output', type=Path, default=Path('transit_routes'), help='Output directory (default: transit_routes)')
    parser.add_argument('--date', dest='start_date', help='Active calendar window start date YYYY-MM-DD (default: Brisbane today)')
    parser.add_argument('--window-days', type=int, default=WINDOW_DAYS, help=f'Active calendar window length in days (default: {WINDOW_DAYS})')
    parser.add_argument('--no-stops', action='store_true', help='Omit transit_stop Point features')
    parser.add_argument('--no-clean', action='store_true', help='Do not delete obsolete .geojson files in output directory')
    args = parser.parse_args(argv)

    start_date = date.fromisoformat(args.start_date) if args.start_date else None
    if args.download:
        with tempfile.TemporaryDirectory() as d:
            archive = download_feed(Path(d) / 'SEQ_GTFS.zip')
            summary = build_routes(
                archive,
                args.output,
                start_date=start_date,
                window_days=args.window_days,
                include_stops=not args.no_stops,
                clean=not args.no_clean,
            )
    else:
        summary = build_routes(
            args.source,
            args.output,
            start_date=start_date,
            window_days=args.window_days,
            include_stops=not args.no_stops,
            clean=not args.no_clean,
        )
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
