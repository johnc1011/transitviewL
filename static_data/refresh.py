"""Build a complete version before atomically changing the current pointer."""
import hashlib
import base64
import csv
import io
import json
import os
import sqlite3
import tempfile
import urllib.request
import uuid
import zipfile
from pathlib import Path
from contextlib import closing
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo
from static_data.build import build_database
from static_data.osm_stops import load_or_fetch_osm_stops, stops_bbox
from static_data.rolling import WINDOW_HOURS, build_rolling_timetable, publish_rolling, scheduled_start
from static_data.routes import publish_routes

FEED = 'https://gtfsrt.api.translink.com.au/GTFS/SEQ_GTFS.zip'

def map_routes_key(database_key):
    return database_key.rsplit('/', 1)[0] + '/map-routes.json'

def publish_map_routes(s3, bucket, database, database_key):
    with closing(sqlite3.connect(Path(database).resolve().as_uri() + '?mode=ro', uri=True)) as db:
        routes = db.execute('SELECT route_id, route_short_name, route_type FROM routes ORDER BY route_id').fetchall()
    try:
        s3.put_object(Bucket=bucket, Key=map_routes_key(database_key),
                      Body=json.dumps(routes, separators=(',', ':')).encode(),
                      ContentType='application/json', IfNoneMatch='*')
    except Exception as error:
        if getattr(error, 'response', {}).get('Error', {}).get('Code') not in ('PreconditionFailed', '412'):
            raise

def cleanup(s3, bucket, manifest, extra_keep=()):
    # Validate all references before deleting anything, including older readers' grace versions.
    keep = set(extra_keep)
    for item in (manifest, manifest.get('previous') or {}):
        if item.get('key'): keep.add(item['key'])
        if item.get('metadata'): keep.add(item['metadata']['key'])
    for key in keep:
        if not isinstance(key, str) or not key.startswith('versions/') or not key.endswith(('/data.sqlite', '/metadata.sqlite')):
            raise ValueError('Invalid retained database key; cleanup stopped')
        s3.head_object(Bucket=bucket, Key=key)
    keep.update(map_routes_key(key) for key in tuple(keep) if key.endswith('/data.sqlite'))
    cutoff = datetime.now(timezone.utc) - timedelta(days=1)
    for page in s3.get_paginator('list_object_versions').paginate(Bucket=bucket, Prefix='versions/'):
        for obj in page.get('Versions', []):
            if obj['Key'] not in keep and obj['Key'].endswith(('/data.sqlite', '/metadata.sqlite', '/map-routes.json')) and obj['LastModified'] < cutoff:
                s3.delete_object(Bucket=bucket, Key=obj['Key'], VersionId=obj['VersionId'])


def validate_freshness(archive):
    with zipfile.ZipFile(archive) as z, z.open('feed_info.txt') as source:
        info = next(csv.DictReader(io.TextIOWrapper(source, encoding='utf-8-sig')))
    end = datetime.strptime(info['feed_end_date'], '%Y%m%d').date()
    if end < datetime.now(ZoneInfo('Australia/Brisbane')).date():
        raise ValueError(f'GTFS feed expired on {end}')
    print(f'GTFS feed valid until {end}')
    return end

def publish(s3, bucket, database, version):
    try:
        old = s3.get_object(Bucket=bucket, Key='current.json')
        previous = json.loads(old['Body'].read())
        old['Body'].close()
        condition = {'IfMatch': old['ETag']}
    except Exception as e:
        if getattr(e, 'response', {}).get('Error', {}).get('Code') not in ('NoSuchKey', '404', 'NotFound'): raise
        previous = None
        condition = {'IfNoneMatch': '*'}
    def checksum(path):
        digest = hashlib.sha256()
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b''): digest.update(chunk)
        return digest.hexdigest()
    def upload(path, key, digest):
        with open(path, 'rb') as f:
            s3.put_object(Bucket=bucket, Key=key, Body=f, ContentType='application/vnd.sqlite3',
                          ChecksumSHA256=base64.b64encode(bytes.fromhex(digest)).decode())
        s3.head_object(Bucket=bucket, Key=key)
    digest = checksum(database)
    unchanged = previous and previous.get('sha256') == digest
    if unchanged:
        publish_map_routes(s3, bucket, database, previous['key'])
        print('Transit data unchanged; keeping current version')
        cleanup(s3, bucket, previous)
        return previous
    if Path(database).stat().st_size > 480 * 1024 * 1024:
        raise ValueError('Transit database exceeds the Web Function cache limit')
    key = f'versions/{version}/data.sqlite'
    upload(database, key, digest)
    publish_map_routes(s3, bucket, database, key)
    old_ref = {k: previous[k] for k in ('key', 'sha256') if k in previous} if previous else None
    manifest = {'key': key, 'sha256': digest, 'publishedAt': datetime.now(timezone.utc).isoformat(), 'previous': old_ref}
    s3.put_object(Bucket=bucket, Key='current.json', Body=json.dumps(manifest).encode(), ContentType='application/json', **condition)
    old_previous = (previous or {}).get('previous') or {}
    keep = [old_previous['key']] if old_previous.get('key') else []
    cleanup(s3, bucket, manifest, keep)
    return manifest


def handler(event, context):
    import boto3
    start = scheduled_start((event or {}).get('scheduledTime'))
    with tempfile.TemporaryDirectory(dir='/tmp') as d:
        archive = Path(d) / 'feed.zip'; database = Path(d) / 'data.sqlite'
        req = urllib.request.Request(FEED, headers={'User-Agent': 'TranslinkTracker/1.0'})
        with urllib.request.urlopen(req, timeout=120) as response, archive.open('wb') as f:
            while chunk := response.read(1024 * 1024): f.write(chunk)
        feed_end = validate_freshness(archive)
        s3, bucket = boto3.client('s3'), os.environ['DATA_BUCKET']
        osm_nodes, osm_meta = load_or_fetch_osm_stops(
            s3, bucket, stops_bbox(archive),
            force_refresh=bool((event or {}).get('refreshOsm')),
        )
        osm_stats = {}
        if osm_nodes:
            build_database(archive, database, osm_stops=osm_nodes, osm_stats=osm_stats)
        else:
            build_database(archive, database)
        if osm_meta.get('source') != 'skipped':
            print(json.dumps({'event': 'osm_stops', **osm_meta, **osm_stats}))
        print(json.dumps({'event':'timetable_size', 'size':database.stat().st_size / (1024 * 1024)}))
        source = publish(s3, bucket, database, uuid.uuid4().hex)
        if source is not None:
            if feed_end < (start + timedelta(hours=WINDOW_HOURS)).date():
                raise ValueError('Feed expires before the end of the rolling timetable')
            rolling_path = Path(d) / 'rolling.sqlite.gz'
            rolling = build_rolling_timetable(database, rolling_path, start)
            rolling['source'] = {key: source[key] for key in ('key', 'sha256', 'publishedAt')}
            published = publish_rolling(s3, bucket, rolling_path, rolling)
            print(json.dumps({'event': 'rolling_timetable', 'windowStart': rolling['windowStart'],
                              'windowEnd': rolling['windowEnd'], 'bytes': rolling['object']['bytes'],
                              'published': published}))
            remaining_ms = getattr(context, 'get_remaining_time_in_millis', None)
            try:
                routes_result = publish_routes(
                    s3, bucket, archive,
                    start_date=start.date(),
                    source_ref={key: source[key] for key in ('key', 'sha256', 'publishedAt') if key in source},
                    remaining_ms=remaining_ms,
                )
                print(json.dumps({'event': 'routes_published', **routes_result}))
            except Exception as error:
                print(json.dumps({'event': 'routes_error', 'error': f'{type(error).__name__}: {error}'}))
    print(json.dumps({'event':'timetable_checked'}))
    return {'status': 'ok'}
