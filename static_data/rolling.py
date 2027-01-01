"""Build and publish the daily 36-hour Arrivals timetable."""
import base64
from contextlib import closing
from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
from zoneinfo import ZoneInfo

from botocore.exceptions import ClientError
from static_data.config import CONFIG

ZONE = ZoneInfo(os.environ.get('TRANSIT_TIMEZONE') or CONFIG['city']['timezone'])
POINTER = CONFIG['storage']['rollingPointerKey']
VERSIONS_PREFIX = CONFIG['storage']['rollingVersionsPrefix']
DB_FILENAME = CONFIG['storage']['rollingDatabaseFilename']
START_HOUR = CONFIG['timetable']['rollingStartHour']
WINDOW_HOURS = CONFIG['timetable']['rollingWindowHours']
LOOKBACK_MINUTES = CONFIG['timetable']['rollingLookbackMinutes']
GZIP_LEVEL = CONFIG['compression']['rollingTimetableGzipLevel']
RETENTION_DAYS = CONFIG['timetable']['rollingRetentionDays']
WEEKDAYS = ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')


def scheduled_start(scheduled_time=None):
    now = datetime.fromisoformat(scheduled_time) if scheduled_time else datetime.now(timezone.utc)
    if now.tzinfo is None:
        raise ValueError('Use an offset-aware scheduled timestamp')
    local = now.astimezone(ZONE)
    start = local.replace(hour=START_HOUR, minute=0, second=0, microsecond=0)
    return start if local >= start else start - timedelta(days=1)


def select_trips(db, data_start, end):
    db.execute('CREATE TEMP TABLE selected(id INTEGER PRIMARY KEY)')
    longest = db.execute('SELECT max(arrival_seconds) FROM src.times').fetchone()[0]
    if longest is None:
        raise ValueError('Source has no valid scheduled stop times')
    service_date = data_start.date() - timedelta(days=max(0, longest // 86400))
    while service_date <= end.date():
        midnight = datetime.combine(service_date, datetime.min.time(), ZONE)
        lower = int((data_start - midnight).total_seconds())
        upper = int((end - midnight).total_seconds())
        if upper <= 0 or lower > longest:
            service_date += timedelta(days=1)
            continue
        date = service_date.strftime('%Y%m%d')
        weekday = WEEKDAYS[service_date.weekday()]
        db.execute(f'''
            INSERT OR IGNORE INTO selected
            WITH active(service_id) AS (
                SELECT service_id FROM src.calendar WHERE start_date<=? AND end_date>=? AND {weekday}=1
                UNION SELECT service_id FROM src.calendar_dates WHERE date=? AND exception_type=1
                EXCEPT SELECT service_id FROM src.calendar_dates WHERE date=? AND exception_type=2
            )
            SELECT k.id FROM active a
            CROSS JOIN src.trips t ON t.service_id=a.service_id
            JOIN src.trip_keys k ON k.trip_id=t.trip_id
            WHERE EXISTS (SELECT 1 FROM src.times x
                WHERE x.trip_key=k.id AND x.arrival_seconds>=? AND x.arrival_seconds<?)
        ''', (date, date, date, date, lower, upper))
        service_date += timedelta(days=1)


def build_sqlite(source, database, data_start, end):
    with closing(sqlite3.connect(database.as_uri(), uri=True)) as db, db:
        db.execute('PRAGMA journal_mode=OFF')
        db.execute('ATTACH DATABASE ? AS src', (source.resolve().as_uri() + '?mode=ro',))
        select_trips(db, data_start, end)
        definitions = dict(db.execute('SELECT name,sql FROM src.sqlite_master WHERE sql IS NOT NULL'))
        for table in ('stops', 'routes', 'trips', 'calendar', 'calendar_dates', 'trip_keys'):
            db.execute(definitions[table])
        for table in ('routes', 'trips', 'calendar', 'calendar_dates'):
            db.execute(f'INSERT INTO {table} SELECT * FROM src.{table}')
        db.execute('INSERT INTO stops SELECT * FROM src.stops ORDER BY rowid')
        for index, table, field in (('stops_id', 'stops', 'stop_id'),
                                    ('routes_id', 'routes', 'route_id'),
                                    ('trips_id', 'trips', 'trip_id')):
            db.execute(f'CREATE UNIQUE INDEX {index} ON {table}({field})')
        db.execute('CREATE INDEX stops_lat ON stops(stop_lat)')
        db.execute('INSERT INTO trip_keys SELECT k.* FROM selected s JOIN src.trip_keys k ON k.id=s.id')
        db.execute('''CREATE TABLE times(id INTEGER PRIMARY KEY, trip_key INTEGER, arr,
                      stop_key INTEGER, stop_sequence INTEGER, other_seconds INTEGER)''')
        db.execute('''
            INSERT INTO times
            SELECT x.id,x.trip_key,x.arr,s.rowid,x.stop_sequence,
                   CASE WHEN typeof(x.arr)<>'integer' THEN x.arrival_seconds END
            FROM selected k CROSS JOIN src.times x INDEXED BY times_trip ON x.trip_key=k.id
            LEFT JOIN stops s ON s.stop_id=x.stop_id
        ''')
        db.execute('CREATE TABLE departures(id INTEGER PRIMARY KEY, dep)')
        db.execute('''INSERT INTO departures SELECT x.id,x.dep
                      FROM times t CROSS JOIN src.times x ON x.id=t.id WHERE x.dep IS NOT x.arr''')
        db.execute("CREATE INDEX times_stop_arrival ON times(stop_key,CASE typeof(arr) WHEN 'integer' THEN arr ELSE other_seconds END)")
        db.execute('CREATE INDEX times_trip ON times(trip_key,stop_sequence)')
        db.execute('''CREATE VIEW stop_times AS
            SELECT id AS rowid,trip_id,
              CASE typeof(arr) WHEN 'integer' THEN printf('%02d:%02d:%02d',arr/3600,arr/60%60,arr%60) ELSE arr END AS arrival_time,
              CASE typeof(dep) WHEN 'integer' THEN printf('%02d:%02d:%02d',dep/3600,dep/60%60,dep%60) ELSE dep END AS departure_time,
              stop_id,stop_sequence,
              CASE typeof(arr) WHEN 'integer' THEN arr ELSE other_seconds END AS arrival_seconds
            FROM (
              SELECT t.id,k.trip_id,t.arr,CASE WHEN d.id IS NULL THEN t.arr ELSE d.dep END AS dep,
                     s.stop_id,t.stop_sequence,t.other_seconds
              FROM times t JOIN trip_keys k ON k.id=t.trip_key
              LEFT JOIN stops s ON s.rowid=t.stop_key LEFT JOIN departures d ON d.id=t.id
            )''')
        if db.execute('SELECT count(*) FROM times').fetchone()[0] == 0:
            raise ValueError('Rolling window has no stop times')
        if db.execute('PRAGMA integrity_check').fetchone() != ('ok',):
            raise ValueError('Rolling SQLite integrity check failed')


def build_rolling_timetable(source: Path, output: Path, window_start: datetime) -> dict:
    if window_start.tzinfo is None:
        raise ValueError('Window start requires a timezone')
    start = window_start.astimezone(ZONE)
    if (start.hour, start.minute, start.second, start.microsecond) != (START_HOUR, 0, 0, 0):
        raise ValueError(f'Rolling timetable must start at {START_HOUR:02d}:00 in {ZONE.key}')
    end = start + timedelta(hours=WINDOW_HOURS)
    data_start = start - timedelta(minutes=LOOKBACK_MINUTES)
    if output.exists():
        raise FileExistsError(output)
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        database = Path(directory) / 'window.sqlite'
        build_sqlite(source, database, data_start, end)
        with database.open('rb') as file:
            digest = hashlib.file_digest(file, 'sha256').hexdigest()
        compressed = Path(directory) / 'window.gz'
        with database.open('rb') as file, compressed.open('wb') as wire:
            with gzip.GzipFile(filename='', fileobj=wire, mode='wb', compresslevel=GZIP_LEVEL, mtime=0) as zipped:
                shutil.copyfileobj(file, zipped, 1024 * 1024)
        with gzip.open(compressed, 'rb') as zipped:
            if hashlib.file_digest(zipped, 'sha256').hexdigest() != digest:
                raise ValueError('Rolling gzip checksum mismatch')
        compressed.replace(output)
        return {
            'schemaVersion': 1, 'timezone': ZONE.key,
            'windowStart': start.isoformat(), 'windowEnd': end.isoformat(),
            'dataStart': data_start.isoformat(), 'generatedAt': datetime.now(timezone.utc).isoformat(),
            'object': {'key': f'{VERSIONS_PREFIX}{digest}/{DB_FILENAME}', 'encoding': 'gzip',
                       'bytes': output.stat().st_size, 'sqliteBytes': database.stat().st_size, 'sha256': digest},
        }


def missing(error):
    return error.response['Error']['Code'] in ('NoSuchKey', '404', 'NotFound')


def publish_rolling(s3, bucket, archive, manifest):
    try:
        response = s3.get_object(Bucket=bucket, Key=POINTER)
    except ClientError as error:
        if not missing(error):
            raise
        previous, condition = None, {'IfNoneMatch': '*'}
    else:
        with closing(response['Body']) as body:
            previous = json.load(body)
        if datetime.fromisoformat(previous['windowStart']) > datetime.fromisoformat(manifest['windowStart']):
            return False
        condition = {'IfMatch': response['ETag']}
    obj = manifest['object']
    if archive.stat().st_size != obj['bytes']:
        raise ValueError('Rolling archive length mismatch')
    with gzip.open(archive, 'rb') as decoded:
        if hashlib.file_digest(decoded, 'sha256').hexdigest() != obj['sha256']:
            raise ValueError('Rolling archive checksum mismatch')
    with archive.open('rb') as data:
        checksum = base64.b64encode(hashlib.file_digest(data, 'sha256').digest()).decode()
        data.seek(0)
        try:
            s3.put_object(Bucket=bucket, Key=obj['key'], Body=data, ContentType='application/gzip',
                          ChecksumSHA256=checksum, IfNoneMatch='*')
        except ClientError as error:
            if error.response['Error']['Code'] not in ('PreconditionFailed', '412'):
                raise
    head = s3.head_object(Bucket=bucket, Key=obj['key'], ChecksumMode='ENABLED')
    if head['ContentLength'] != obj['bytes'] or head.get('ChecksumSHA256') != checksum:
        raise ValueError('Published rolling timetable failed verification')
    if previous and previous['windowStart'] == manifest['windowStart']:
        previous = previous.get('previous')
    if previous:
        previous = {key: value for key, value in previous.items() if key != 'previous'}
    s3.put_object(Bucket=bucket, Key=POINTER, Body=json.dumps({**manifest, 'previous': previous}).encode(),
                  ContentType='application/json', **condition)
    keep = {obj['key'], previous['object']['key'] if previous else None}
    cutoff = datetime.now(timezone.utc) - timedelta(days=RETENTION_DAYS)
    for page in s3.get_paginator('list_object_versions').paginate(Bucket=bucket, Prefix=VERSIONS_PREFIX):
        for version in page.get('Versions', ()):
            if (version['Key'] not in keep and version['Key'].endswith(f'/{DB_FILENAME}')
                    and version['LastModified'] < cutoff):
                s3.delete_object(Bucket=bucket, Key=version['Key'], VersionId=version['VersionId'])
    return True
