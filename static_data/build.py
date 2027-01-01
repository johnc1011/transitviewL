"""Build an indexed, read-only SQLite copy of the Translink GTFS feed."""
import csv
from contextlib import closing
import io
import sqlite3
import zipfile
from pathlib import Path
from static_data.bearings import bearing_for_shape
from static_data.osm_stops import resolve_osm_overrides

SCHEMA = {
    'stops': [('stop_id','TEXT'), ('stop_name','TEXT'), ('stop_lat','REAL'), ('stop_lon','REAL')],
    'routes': [('route_id','TEXT'), ('route_short_name','TEXT'), ('route_type','INTEGER')],
    'trips': [('route_id','TEXT'), ('service_id','TEXT'), ('trip_id','TEXT'), ('trip_headsign','TEXT'), ('direction_id','INTEGER'), ('shape_id','TEXT')],
    'stop_times': [('trip_id','TEXT'), ('arrival_time','TEXT'), ('departure_time','TEXT'), ('stop_id','TEXT'), ('stop_sequence','INTEGER')],
    'calendar': [('service_id','TEXT'), *[(day,'INTEGER') for day in ('monday','tuesday','wednesday','thursday','friday','saturday','sunday')], ('start_date','TEXT'), ('end_date','TEXT')],
    'calendar_dates': [('service_id','TEXT'), ('date','TEXT'), ('exception_type','INTEGER')],
    'shapes': [('shape_id','TEXT'), ('shape_pt_lat','REAL'), ('shape_pt_lon','REAL'), ('shape_pt_sequence','INTEGER')],
}

def compact_time(value):
    """Keep unusual strings intact, including unpadded hours and empty values."""
    if value and len(value) == 8 and value[2] == value[5] == ':' and (value[:2]+value[3:5]+value[6:]).isascii() and (value[:2]+value[3:5]+value[6:]).isdigit():
        h, m, sec = map(int, value.split(':'))
        if m < 60 and sec < 60:
            return h * 3600 + m * 60 + sec
    return value or None


def load_stop_times(db, reader):
    # Explicit integer keys survive VACUUM. Keep the input row order for
    # bearing selection and the web reader's rowid-based deduplication.
    db.execute('CREATE TABLE trip_keys (id INTEGER PRIMARY KEY, trip_id TEXT UNIQUE)')
    db.execute('INSERT INTO trip_keys(trip_id) SELECT trip_id FROM trips')
    keys = dict(db.execute('SELECT trip_id, id FROM trip_keys'))
    db.execute("""CREATE TABLE times (
        id INTEGER PRIMARY KEY, trip_key INTEGER, arr, dep, stop_id TEXT,
        stop_sequence INTEGER, arrival_seconds INTEGER)""")

    def rows():
        for row in reader:
            arrival = compact_time(row['arrival_time'])
            departure = compact_time(row['departure_time'])
            seconds = arrival if isinstance(arrival, int) else arrival_seconds(arrival)
            yield (keys[row['trip_id']], arrival, departure, row['stop_id'] or None,
                   row['stop_sequence'] or None, seconds)

    db.executemany('INSERT INTO times VALUES (NULL,?,?,?,?,?,?)', rows())
    db.execute('CREATE INDEX times_stop_arrival ON times(stop_id, arrival_seconds)')
    db.execute('CREATE INDEX times_trip ON times(trip_key, stop_sequence)')
    db.execute("""CREATE VIEW stop_times AS
        SELECT times.id AS rowid, trip_keys.trip_id,
            CASE typeof(arr) WHEN 'integer' THEN printf('%02d:%02d:%02d',arr/3600,arr/60%60,arr%60) ELSE arr END AS arrival_time,
            CASE typeof(dep) WHEN 'integer' THEN printf('%02d:%02d:%02d',dep/3600,dep/60%60,dep%60) ELSE dep END AS departure_time,
            stop_id, stop_sequence, arrival_seconds
        FROM times JOIN trip_keys ON trip_keys.id=times.trip_key""")


def arrival_seconds(value):
    try:
        parts = value.split(':')
        if len(parts) != 3: return None
        return sum(int(part) * multiplier for part, multiplier in zip(parts, (3600, 60, 1)))
    except (AttributeError, ValueError): return None


def build_database(archive, output, osm_stops=None, osm_stats=None):
    output = Path(output)
    if output.exists(): raise FileExistsError(output)
    try:
        with zipfile.ZipFile(archive) as z, closing(sqlite3.connect(output)) as db, db:
            db.execute('PRAGMA journal_mode=OFF')
            for table, columns in SCHEMA.items():
                if table != 'stop_times':
                    db.execute(f"CREATE TABLE {table} ({', '.join(name + ' ' + kind for name, kind in columns)})")
                with z.open(table + '.txt') as source:
                    reader = csv.DictReader(io.TextIOWrapper(source, encoding='utf-8-sig', newline=''))
                    required = [name for name, _ in columns]
                    missing = set(required) - set(reader.fieldnames or ())
                    if missing: raise ValueError(f'{table}: missing columns {sorted(missing)}')
                    if table == 'stop_times':
                        load_stop_times(db, reader)
                    else:
                        placeholders = ','.join('?' for _ in columns)
                        db.executemany(f'INSERT INTO {table} VALUES ({placeholders})', ([row[name] or None for name in required] for row in reader))
                if db.execute(f'SELECT count(*) FROM {table}').fetchone()[0] == 0 and table != 'calendar_dates':
                    raise ValueError(f'{table} is empty')
            for sql in ('CREATE UNIQUE INDEX stops_id ON stops(stop_id)', 'CREATE INDEX stops_lat ON stops(stop_lat)', 'CREATE UNIQUE INDEX routes_id ON routes(route_id)', 'CREATE UNIQUE INDEX trips_id ON trips(trip_id)', 'CREATE INDEX trips_service ON trips(service_id)', 'CREATE INDEX calendar_service ON calendar(service_id)', 'CREATE INDEX exceptions_service_date ON calendar_dates(service_id, date)', 'CREATE INDEX shapes_id ON shapes(shape_id,shape_pt_sequence)'):
                db.execute(sql)
            if osm_stops:
                gtfs_stops = {
                    sid: (lat, lon)
                    for sid, lat, lon in db.execute(
                        'SELECT stop_id, stop_lat, stop_lon FROM stops WHERE stop_lat IS NOT NULL AND stop_lon IS NOT NULL'
                    )
                }
                overrides, stats = resolve_osm_overrides(gtfs_stops, osm_stops)
                if overrides:
                    db.executemany(
                        'UPDATE stops SET stop_lat=?, stop_lon=? WHERE stop_id=?',
                        ((lat, lon, sid) for sid, (lat, lon) in overrides.items()),
                    )
                if isinstance(osm_stats, dict):
                    osm_stats.update(stats)
            db.execute('ALTER TABLE stops ADD COLUMN bearing REAL')
            candidates = db.execute('SELECT s.stop_id,s.stop_lat,s.stop_lon,t.shape_id FROM stops s JOIN (SELECT stop_id, MIN(id) AS rid FROM times GROUP BY stop_id) x ON x.stop_id=s.stop_id JOIN stop_times st ON st.rowid=x.rid JOIN trips t ON t.trip_id=st.trip_id WHERE t.shape_id IS NOT NULL').fetchall()
            from functools import lru_cache
            @lru_cache(maxsize=1000)
            def shape(shape_id):
                return db.execute('SELECT shape_pt_lat,shape_pt_lon FROM shapes WHERE shape_id=? ORDER BY shape_pt_sequence', (shape_id,)).fetchall()
            for sid, lat, lon, shape_id in candidates:
                bearing = bearing_for_shape(lat, lon, shape(shape_id))
                if bearing is not None: db.execute('UPDATE stops SET bearing=? WHERE stop_id=?', (bearing, sid))
            db.execute('DROP TABLE shapes')
            db.commit()
            db.execute('VACUUM')
            if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok': raise ValueError('SQLite integrity check failed')
    except Exception:
        output.unlink(missing_ok=True)
        raise
