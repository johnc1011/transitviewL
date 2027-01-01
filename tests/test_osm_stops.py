import io
import json
import sqlite3
import tempfile
import unittest
import zipfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from static_data.build import build_database
from static_data.osm_stops import (
    OSM_CACHE_KEY,
    extract_stop_id,
    load_or_fetch_osm_stops,
    normalize_osm_elements,
    resolve_osm_overrides,
    stops_bbox,
)


class FakeS3:
    def __init__(self):
        self.objects = {}

    def get_object(self, **kw):
        key = kw['Key']
        if key not in self.objects:
            err = Exception('missing')
            err.response = {'Error': {'Code': 'NoSuchKey'}}
            raise err
        return {'Body': io.BytesIO(self.objects[key])}

    def put_object(self, **kw):
        body = kw['Body']
        self.objects[kw['Key']] = body.read() if hasattr(body, 'read') else body


class OsmStopsTest(unittest.TestCase):
    def test_extract_stop_id_prefers_gtfs_tag_and_rejects_short_refs(self):
        self.assertEqual(extract_stop_id('2001', '002001'), '2001')
        self.assertEqual(extract_stop_id('', '002001'), '2001')
        self.assertEqual(extract_stop_id(None, '000001'), '1')
        self.assertIsNone(extract_stop_id(None, '1'))
        self.assertIsNone(extract_stop_id(None, '53'))
        self.assertIsNone(extract_stop_id('', 'A12345'))

    def test_resolve_osm_overrides_applies_guardrails_and_prefers_bus_stop(self):
        gtfs = {
            '2001': (-27.469800, 153.025100),
            '2002': (-27.470060, 153.025130),
            '1001': (-27.470000, 153.025000),
            '1002': (-27.480000, 153.025000),
            '1003': (-27.490000, 153.025000),
            'place_centra': (-27.466000, 153.026000),
        }
        elements = [
            # ~47m shift for 2001
            {'type': 'node', 'id': 1, 'lat': -27.470166, 'lon': 153.025344, 'tags': {'highway': 'bus_stop', 'gtfs:stop_id': '2001', 'ref': '002001'}},
            # 2002 has both bus_stop and stop_position -> prefer bus_stop
            {'type': 'node', 'id': 2, 'lat': -27.470068, 'lon': 153.025128, 'tags': {'highway': 'bus_stop', 'gtfs:stop_id': '2002'}},
            {'type': 'node', 'id': 3, 'lat': -27.470046, 'lon': 153.025175, 'tags': {'public_transport': 'stop_position', 'gtfs:stop_id': '2002'}},
            # 1001 has two conflicting bus_stop nodes -> skip ambiguous
            {'type': 'node', 'id': 4, 'lat': -27.470010, 'lon': 153.025010, 'tags': {'highway': 'bus_stop', 'ref': '001001'}},
            {'type': 'node', 'id': 5, 'lat': -27.470090, 'lon': 153.025090, 'tags': {'highway': 'bus_stop', 'ref': '001001'}},
            # 1002 is >150m away -> reject outlier
            {'type': 'node', 'id': 6, 'lat': -27.482000, 'lon': 153.025000, 'tags': {'highway': 'bus_stop', 'gtfs:stop_id': '1002'}},
            # 1003 matched via 6-digit ref only
            {'type': 'node', 'id': 7, 'lat': -27.490050, 'lon': 153.025020, 'tags': {'highway': 'bus_stop', 'ref': '001003'}},
            # place_* parent station should be ignored
            {'type': 'node', 'id': 8, 'lat': -27.466010, 'lon': 153.026010, 'tags': {'gtfs:stop_id': 'place_centra'}},
        ]
        normalized = normalize_osm_elements(elements)
        overrides, stats = resolve_osm_overrides(gtfs, normalized)
        self.assertEqual(set(overrides.keys()), {'2001', '2002', '1003'})
        self.assertAlmostEqual(overrides['2001'][0], -27.470166, places=6)
        self.assertAlmostEqual(overrides['2002'][0], -27.470068, places=6)
        self.assertEqual(stats['matched'], 3)
        self.assertEqual(stats['skippedAmbiguous'], 1)
        self.assertEqual(stats['skippedDistance'], 1)
        self.assertEqual(stats['shiftedGt20m'], 1)

    def test_s3_cache_fresh_stale_and_fallback(self):
        s3 = FakeS3()
        t0 = datetime(2026, 12, 31, 3, 0, tzinfo=timezone.utc)
        sample_nodes = [[-27.5, 153.0, 1, str(i), ''] for i in range(5)]
        fetch_calls = []

        def fake_fetch(bbox):
            fetch_calls.append(bbox)
            return sample_nodes

        # 1. Cold cache -> fetches and stores in S3
        nodes, meta = load_or_fetch_osm_stops(
            s3, 'bucket', (-28.0, 152.0, -26.0, 154.0),
            now=t0, min_nodes=3, fetch_fn=fake_fetch,
        )
        self.assertEqual(meta['source'], 'overpass')
        self.assertEqual(len(nodes), 5)
        self.assertEqual(len(fetch_calls), 1)
        self.assertIn(OSM_CACHE_KEY, s3.objects)

        # 2. Fresh cache (2 days later) -> reuses cache without hitting Overpass
        t1 = datetime(2027, 1, 2, 3, 0, tzinfo=timezone.utc)
        nodes2, meta2 = load_or_fetch_osm_stops(
            s3, 'bucket', (-28.0, 152.0, -26.0, 154.0),
            now=t1, min_nodes=3, fetch_fn=fake_fetch,
        )
        self.assertEqual(meta2['source'], 'cache')
        self.assertEqual(len(nodes2), 5)
        self.assertEqual(len(fetch_calls), 1)

        # 3. Stale cache (10 days later) + Overpass fails -> falls back to stale cache
        t2 = datetime(2027, 1, 10, 3, 0, tzinfo=timezone.utc)

        def failing_fetch(_bbox):
            raise RuntimeError('429 Too Many Requests')

        nodes3, meta3 = load_or_fetch_osm_stops(
            s3, 'bucket', (-28.0, 152.0, -26.0, 154.0),
            now=t2, min_nodes=3, fetch_fn=failing_fetch,
        )
        self.assertEqual(meta3['source'], 'stale_cache')
        self.assertEqual(len(nodes3), 5)
        self.assertIn('429', meta3['error'])

        # 4. Stale cache + Overpass returns suspiciously few nodes -> rejects and keeps stale cache
        nodes4, meta4 = load_or_fetch_osm_stops(
            s3, 'bucket', (-28.0, 152.0, -26.0, 154.0),
            now=t2, min_nodes=3, fetch_fn=lambda _: [[-27.5, 153.0, 1, '1', '']],
        )
        self.assertEqual(meta4['source'], 'stale_cache')
        self.assertEqual(len(nodes4), 5)

    def test_build_database_applies_osm_overrides(self):
        with tempfile.TemporaryDirectory() as d:
            archive = Path(d) / 'feed.zip'
            files = {
                'stops.txt': (
                    'stop_id,stop_name,stop_lat,stop_lon\n'
                    '2001,Queen St at Albert St,-27.469800,153.025100\n'
                    '2002,Queen St at Albert St,-27.470060,153.025130\n'
                ),
                'routes.txt': 'route_id,route_short_name,route_type\nr1,100,3\n',
                'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\nr1,s1,t1,Brisbane City,1,sh1\n',
                'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt1,10:00:00,10:00:00,2001,1\n',
                'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\ns1,1,1,1,1,1,0,0,20260101,20261231\n',
                'calendar_dates.txt': 'service_id,date,exception_type\n',
                'shapes.txt': (
                    'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n'
                    'sh1,-27.4698,153.0251,1\n'
                    'sh1,-27.4702,153.0254,2\n'
                ),
            }
            with zipfile.ZipFile(archive, 'w') as z:
                for name, data in files.items():
                    z.writestr(name, data)

            bbox = stops_bbox(archive)
            self.assertIsNotNone(bbox)
            self.assertLess(bbox[0], -27.51)

            db_path = Path(d) / 'data.sqlite'
            osm_nodes = [[-27.470166, 153.025344, 1, '2001', '002001']]
            stats = {}
            build_database(archive, db_path, osm_stops=osm_nodes, osm_stats=stats)
            self.assertEqual(stats['matched'], 1)
            with closing(sqlite3.connect(db_path)) as c:
                lat01, lon01 = c.execute('SELECT stop_lat, stop_lon FROM stops WHERE stop_id=?', ('2001',)).fetchone()
                lat02, lon02 = c.execute('SELECT stop_lat, stop_lon FROM stops WHERE stop_id=?', ('2002',)).fetchone()
            self.assertAlmostEqual(lat01, -27.470166, places=6)
            self.assertAlmostEqual(lon01, 153.025344, places=6)
            self.assertAlmostEqual(lat02, -27.470060, places=6)
            self.assertAlmostEqual(lon02, 153.025130, places=6)


if __name__ == '__main__':
    unittest.main()
