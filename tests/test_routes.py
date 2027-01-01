from datetime import date, datetime, timedelta, timezone
import gzip
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from static_data import routes as routes_mod
from static_data.routes import active_service_weights, build_routes, publish_routes


def _write_gtfs_zip(path: Path, files: dict[str, str]) -> Path:
    with zipfile.ZipFile(path, 'w') as z:
        for name, content in files.items():
            z.writestr(name, content)
    return path


def _write_gtfs_dir(path: Path, files: dict[str, str]) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    for name, content in files.items():
        (path / name).write_text(content, encoding='utf-8')
    return path


class RouteBuilderTest(unittest.TestCase):
    def test_merges_duplicate_route_short_names_and_strips_whitespace(self):
        files = {
            'routes.txt': (
                'route_id,route_short_name,route_type\n'
                'BRSH-1, BRSH ,2\n'
                'BRSH-2,BRSH,2\n'
                'BAD-1,../evil,3\n'
                'BAD-2,City Hopper,3\n'
                'TRAM-1,GLKN,0\n'
            ),
            'calendar.txt': (
                'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
                's1,1,1,1,1,1,1,1,20261201,20270131\n'
            ),
            'calendar_dates.txt': 'service_id,date,exception_type\n',
            'trips.txt': (
                'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n'
                'BRSH-1,s1,t0,Shorncliffe station,0,sh0\n'
                'BRSH-2,s1,t1,Brisbane City,1,sh1\n'
                'BAD-1,s1,tb,Nope,0,sh0\n'
                'TRAM-1,s1,tt,Tram,0,sh0\n'
            ),
            'shapes.txt': (
                'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n'
                'sh0,-27.4700,153.0250,1\n'
                'sh0,-27.4600,153.0350,2\n'
                'sh1,-27.4600,153.0350,1\n'
                'sh1,-27.4700,153.0250,2\n'
            ),
            'stops.txt': (
                'stop_id,stop_name,stop_lat,stop_lon\n'
                'st1,Central,-27.4700,153.0250\n'
                'st2,North,-27.4600,153.0350\n'
            ),
            'stop_times.txt': (
                'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
                't0,08:00:00,08:00:00,st1,1\n'
                't0,08:10:00,08:10:00,st2,2\n'
                't1,08:00:00,08:00:00,st2,1\n'
                't1,08:10:00,08:10:00,st1,2\n'
            ),
        }
        with tempfile.TemporaryDirectory() as d:
            archive = _write_gtfs_zip(Path(d) / 'feed.zip', files)
            out = Path(d) / 'out'
            out.mkdir()
            (out / 'OBSOLETE.geojson').write_text('{}', encoding='utf-8')

            summary = build_routes(archive, out, start_date=date(2026, 12, 30))
            self.assertEqual(summary['routes_written'], 1)
            self.assertEqual(summary['directions_written'], 2)
            self.assertEqual(summary['stale_removed'], 1)
            self.assertFalse((out / 'OBSOLETE.geojson').exists())

            data = json.loads((out / 'BRSH.geojson').read_text(encoding='utf-8'))
            lines = [f for f in data['features'] if f['properties']['type'] == 'route_line']
            self.assertEqual({f['properties']['direction_id'] for f in lines}, {0, 1})
            self.assertEqual({f['properties']['route_num'] for f in lines}, {'BRSH'})

    def test_prefers_active_dominant_pattern_over_expired_or_rare_detour(self):
        files = {
            'routes.txt': 'route_id,route_short_name,route_type\n700-1,700,3\n',
            'calendar.txt': (
                'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
                'expired,1,1,1,1,1,1,1,20260101,20260201\n'
                'weekday,1,1,1,1,1,0,0,20261201,20270131\n'
                'sunday,0,0,0,0,0,0,1,20261201,20270131\n'
            ),
            'calendar_dates.txt': (
                'service_id,date,exception_type\n'
                'weekday,20270101,2\n'
                'oneoff,20270101,1\n'
            ),
            'trips.txt': (
                'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n'
                '700-1,expired,t_exp1,Old Route,0,sh_exp\n'
                '700-1,expired,t_exp2,Old Route,0,sh_exp\n'
                '700-1,expired,t_exp3,Old Route,0,sh_exp\n'
                '700-1,oneoff,t_detour,GCUH,0,sh_detour\n'
                '700-1,weekday,t_main1,Broadbeach,0,sh_main\n'
                '700-1,weekday,t_main2,Broadbeach,0,sh_main\n'
            ),
            'shapes.txt': (
                'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n'
                'sh_exp,-28.00,153.40,1\n'
                'sh_exp,-28.05,153.42,2\n'
                'sh_detour,-28.00,153.40,1\n'
                'sh_detour,-28.02,153.41,2\n'
                'sh_detour,-28.04,153.42,3\n'
                'sh_main,-28.00,153.40,1\n'
                'sh_main,-28.01,153.41,2\n'
            ),
            'stops.txt': (
                'stop_id,stop_name,stop_lat,stop_lon\n'
                's1,Stop 1,-28.00,153.40\n'
                's2,Stop 2,-28.01,153.41\n'
                's3,Stop 3,-28.02,153.41\n'
                's4,Stop 4,-28.04,153.42\n'
            ),
            'stop_times.txt': (
                'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
                't_detour,07:00:00,07:00:00,s1,1\n'
                't_detour,07:05:00,07:05:00,s2,2\n'
                't_detour,07:10:00,07:10:00,s3,3\n'
                't_detour,07:15:00,07:15:00,s4,4\n'
                't_main1,08:00:00,08:00:00,s1,1\n'
                't_main1,08:10:00,08:10:00,s2,2\n'
                't_main2,09:00:00,09:00:00,s1,1\n'
                't_main2,09:10:00,09:10:00,s2,2\n'
            ),
        }
        with tempfile.TemporaryDirectory() as d:
            folder = _write_gtfs_dir(Path(d) / 'gtfs', files)
            weights = active_service_weights(folder, date(2026, 12, 30), window_days=14)
            self.assertNotIn('expired', weights)
            self.assertEqual(weights['oneoff'], 1)
            self.assertEqual(weights['weekday'], 9)

            out = Path(d) / 'out'
            build_routes(folder, out, start_date=date(2026, 12, 30))
            data = json.loads((out / '700.geojson').read_text(encoding='utf-8'))
            lines = [f for f in data['features'] if f['properties']['type'] == 'route_line']
            self.assertEqual(len(lines), 2)
            self.assertEqual([f['properties']['shape_id'] for f in lines], ['sh_main', 'sh_detour'])
            self.assertEqual(lines[0]['properties']['destination'], 'Broadbeach')
            self.assertTrue(lines[0]['properties']['is_default'])
            self.assertEqual(lines[1]['properties']['destination'], 'GCUH')
            self.assertFalse(lines[1]['properties']['is_default'])
            stops = [f for f in data['features'] if f['properties']['type'] == 'transit_stop']
            self.assertEqual(len(stops), 4)
            by_name = {f['properties']['stop_name']: f['properties']['shape_ids'] for f in stops}
            self.assertEqual(by_name, {
                'Stop 1': ['sh_main', 'sh_detour'],
                'Stop 2': ['sh_main', 'sh_detour'],
                'Stop 3': ['sh_detour'],
                'Stop 4': ['sh_detour'],
            })

    def test_emits_deduplicated_per_shape_stops_for_multi_leg_same_direction_route(self):
        files = {
            'routes.txt': 'route_id,route_short_name,route_type\n599-4,599,3\n',
            'calendar.txt': (
                'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
                's1,1,1,1,1,1,1,1,20261201,20270131\n'
            ),
            'calendar_dates.txt': 'service_id,date,exception_type\n',
            'trips.txt': (
                'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n'
                '599-4,s1,t_a1,Chermside Interchange,0,5990047\n'
                '599-4,s1,t_a2,Chermside Interchange,0,5990047\n'
                '599-4,s1,t_b1,Toowong,0,5990048\n'
                '599-4,s1,t_c1,Garden City,0,5990055\n'
            ),
            'shapes.txt': (
                'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n'
                '5990047,-27.48,152.99,1\n'
                '5990047,-27.39,153.03,2\n'
                '5990048,-27.56,153.08,1\n'
                '5990048,-27.48,152.99,2\n'
                '5990055,-27.39,153.03,1\n'
                '5990055,-27.56,153.08,2\n'
            ),
            'stops.txt': (
                'stop_id,stop_name,stop_lat,stop_lon\n'
                'toowong,Toowong,-27.48,152.99\n'
                'chermside,Chermside,-27.39,153.03\n'
                'gardencity,Garden City,-27.56,153.08\n'
            ),
            'stop_times.txt': (
                'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
                't_a1,08:00:00,08:00:00,toowong,1\n'
                't_a1,08:30:00,08:30:00,chermside,2\n'
                't_a1,08:35:00,08:35:00,chermside,3\n'
                't_b1,08:00:00,08:00:00,gardencity,1\n'
                't_b1,08:30:00,08:30:00,toowong,2\n'
                't_c1,08:00:00,08:00:00,chermside,1\n'
                't_c1,08:30:00,08:30:00,gardencity,2\n'
            ),
        }
        with tempfile.TemporaryDirectory() as d:
            archive = _write_gtfs_zip(Path(d) / 'feed.zip', files)
            out = Path(d) / 'out'
            build_routes(archive, out, start_date=date(2026, 12, 30))
            data = json.loads((out / '599.geojson').read_text(encoding='utf-8'))
            lines = [f for f in data['features'] if f['properties']['type'] == 'route_line']
            self.assertEqual([f['properties']['shape_id'] for f in lines], ['5990047', '5990048', '5990055'])
            self.assertEqual([f['properties']['is_default'] for f in lines], [True, False, False])
            stops = [f for f in data['features'] if f['properties']['type'] == 'transit_stop']
            self.assertEqual(len(stops), 3)
            by_name = {f['properties']['stop_name']: f['properties']['shape_ids'] for f in stops}
            self.assertEqual(by_name, {
                'Toowong': ['5990047', '5990048'],
                'Chermside': ['5990047', '5990055'],
                'Garden City': ['5990048', '5990055'],
            })

    def test_deduplicates_shape_points_fixes_bearings_and_handles_missing_shapes(self):
        files = {
            'routes.txt': 'route_id,route_short_name,route_type\n100-1,100,3\n',
            'calendar.txt': (
                'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
                's1,1,1,1,1,1,1,1,20261201,20270131\n'
            ),
            'calendar_dates.txt': 'service_id,date,exception_type\n',
            'trips.txt': (
                'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n'
                '100-1,s1,t0,,0,sh_missing\n'
                '100-1,s1,t1,,1,sh_dup\n'
            ),
            'shapes.txt': (
                'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n'
                'sh_dup,-27.50000,153.00000,1\n'
                'sh_dup,-27.50000,153.00500,2\n'
                'sh_dup,-27.50000,153.00500,3\n'
                'sh_dup,-27.50000,153.01000,4\n'
            ),
            'stops.txt': (
                'stop_id,stop_name,stop_lat,stop_lon\n'
                'st1,Mid Stop,-27.50000,153.00500\n'
            ),
            'stop_times.txt': (
                'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
                't0,08:00:00,08:00:00,st1,1\n'
                't1,08:00:00,08:00:00,st1,1\n'
            ),
        }
        with tempfile.TemporaryDirectory() as d:
            archive = _write_gtfs_zip(Path(d) / 'feed.zip', files)
            out = Path(d) / 'out'
            summary = build_routes(archive, out, start_date=date(2026, 12, 30))
            self.assertEqual(summary['directions_written'], 1)
            self.assertEqual(summary['zero_bearing_stops'], 0)

            data = json.loads((out / '100.geojson').read_text(encoding='utf-8'))
            lines = [f for f in data['features'] if f['properties']['type'] == 'route_line']
            stops = [f for f in data['features'] if f['properties']['type'] == 'transit_stop']
            self.assertEqual(len(lines), 1)
            self.assertEqual(lines[0]['properties']['direction_id'], 1)
            self.assertEqual(lines[0]['properties']['destination'], 'Unknown')
            self.assertEqual(len(lines[0]['geometry']['coordinates']), 3)
            self.assertEqual(len(stops), 1)
            self.assertGreater(stops[0]['properties']['bearing'], 80.0)


class FakeRoutesS3:
    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.etags: dict[str, str] = {}
        self.versions: list[dict] = []
        self.put_calls: list[str] = []
        self.deleted: list[tuple[str, str]] = []
        self._seq = 0

    def get_object(self, **kw):
        key = kw['Key']
        if key not in self.objects:
            err = RuntimeError('missing')
            err.response = {'Error': {'Code': 'NoSuchKey'}}
            raise err
        return {'Body': io.BytesIO(self.objects[key]), 'ETag': self.etags[key]}

    def put_object(self, **kw):
        key = kw['Key']
        if kw.get('IfNoneMatch') == '*' and key in self.objects:
            err = RuntimeError('exists')
            err.response = {'Error': {'Code': 'PreconditionFailed'}}
            raise err
        if 'IfMatch' in kw and self.etags.get(key) != kw['IfMatch']:
            err = RuntimeError('etag mismatch')
            err.response = {'Error': {'Code': 'PreconditionFailed'}}
            raise err
        body = kw['Body'].read() if hasattr(kw['Body'], 'read') else kw['Body']
        self._seq += 1
        self.objects[key] = body
        self.etags[key] = f'"e{self._seq}"'
        self.put_calls.append(key)
        self.versions.append({
            'Key': key,
            'VersionId': f'v{self._seq}',
            'LastModified': datetime.now(timezone.utc),
        })

    def get_paginator(self, name):
        return self

    def paginate(self, **kw):
        prefix = kw.get('Prefix', '')
        return iter([{'Versions': [v for v in self.versions if v['Key'].startswith(prefix)]}])

    def delete_object(self, **kw):
        self.deleted.append((kw['Key'], kw['VersionId']))


class RoutePublishTest(unittest.TestCase):
    def _sample_files(self, headsign_a='City', headsign_b='North'):
        return {
            'routes.txt': (
                'route_id,route_short_name,route_type\n'
                '100-1,100,3\n'
                '200-1,200,3\n'
            ),
            'calendar.txt': (
                'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
                's1,1,1,1,1,1,1,1,20261201,20270131\n'
            ),
            'calendar_dates.txt': 'service_id,date,exception_type\n',
            'trips.txt': (
                'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n'
                f'100-1,s1,t1,{headsign_a},0,sh1\n'
                f'200-1,s1,t2,{headsign_b},0,sh2\n'
            ),
            'shapes.txt': (
                'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n'
                'sh1,-27.47,153.02,1\n'
                'sh1,-27.48,153.03,2\n'
                'sh2,-27.45,153.01,1\n'
                'sh2,-27.46,153.02,2\n'
            ),
            'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nst1,Stop 1,-27.47,153.02\n',
            'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt1,08:00:00,08:00:00,st1,1\n',
        }

    def test_incremental_publish_unchanged_noop_and_cleanup(self):
        s3 = FakeRoutesS3()
        with tempfile.TemporaryDirectory() as d:
            z1 = _write_gtfs_zip(Path(d) / 'f1.zip', self._sample_files('City', 'North'))
            r1 = publish_routes(s3, 'bucket', z1, start_date=date(2026, 12, 30))
            self.assertEqual(r1['status'], 'published')
            self.assertEqual(r1['uploaded'], 2)
            manifest = json.loads(s3.objects['routes/current.json'])
            self.assertEqual(set(manifest['routes']), {'100', '200'})
            blob_100 = s3.objects[manifest['routes']['100']['key']]
            self.assertEqual(hashlib.sha256(blob_100).hexdigest(), manifest['routes']['100']['sha256'])
            decoded = json.loads(gzip.decompress(blob_100))
            self.assertEqual(decoded['features'][0]['properties']['destination'], 'City')

            # Second identical run uploads nothing and does not rewrite current.json.
            puts_before = len(s3.put_calls)
            r2 = publish_routes(s3, 'bucket', z1, start_date=date(2026, 12, 30))
            self.assertEqual(r2['status'], 'unchanged')
            self.assertEqual(r2['uploaded'], 0)
            self.assertEqual(len(s3.put_calls), puts_before)

            # Third run changes only route 100 -> uploads only 1 blob, keeps previous route 100 blob.
            old_orphan = 'routes/blobs/999/' + ('a' * 64) + '.geojson.gz'
            s3.versions.append({
                'Key': old_orphan,
                'VersionId': 'old1',
                'LastModified': datetime.now(timezone.utc) - timedelta(days=5),
            })
            z2 = _write_gtfs_zip(Path(d) / 'f2.zip', self._sample_files('South', 'North'))
            r3 = publish_routes(s3, 'bucket', z2, start_date=date(2026, 12, 30))
            self.assertEqual(r3['status'], 'published')
            self.assertEqual(r3['changed'], 1)
            self.assertEqual(r3['uploaded'], 1)
            self.assertEqual(r3['deleted'], 1)
            self.assertEqual(s3.deleted, [(old_orphan, 'old1')])
            manifest3 = json.loads(s3.objects['routes/current.json'])
            self.assertIn('100', manifest3['previousRoutes'])
            self.assertNotIn('200', manifest3['previousRoutes'])

    def test_low_remaining_time_skips_or_aborts_without_touching_manifest(self):
        s3 = FakeRoutesS3()
        with tempfile.TemporaryDirectory() as d:
            z1 = _write_gtfs_zip(Path(d) / 'f1.zip', self._sample_files())
            skipped = publish_routes(s3, 'bucket', z1, start_date=date(2026, 12, 30), remaining_ms=lambda: 60_000)
            self.assertEqual(skipped['status'], 'skipped')
            self.assertNotIn('routes/current.json', s3.objects)

            calls = iter([200_000, 10_000, 10_000, 10_000])
            with self.assertRaises(TimeoutError):
                publish_routes(s3, 'bucket', z1, start_date=date(2026, 12, 30), remaining_ms=lambda: next(calls))
            self.assertNotIn('routes/current.json', s3.objects)

    def test_fast_skip_avoids_recalculation_when_source_and_calendar_weights_match(self):
        s3 = FakeRoutesS3()
        src_v1 = {'key': 'versions/v1/data.sqlite', 'sha256': 's1', 'publishedAt': '2026-12-30T00:00:00Z'}
        src_v2 = {'key': 'versions/v2/data.sqlite', 'sha256': 's2', 'publishedAt': '2026-12-31T00:00:00Z'}
        files = self._sample_files()
        files['calendar_dates.txt'] = 'service_id,date,exception_type\ns1,20270114,2\n'
        with tempfile.TemporaryDirectory() as d:
            z1 = _write_gtfs_zip(Path(d) / 'f1.zip', files)
            r1 = publish_routes(s3, 'bucket', z1, start_date=date(2026, 12, 30), source_ref=src_v1)
            self.assertEqual(r1['status'], 'published')
            self.assertFalse(r1['skippedBuild'])
            puts_after_first = len(s3.put_calls)

            # Same source sha256 and same 14-day active weights -> skips generate_route_payloads entirely.
            with patch.object(routes_mod, 'generate_route_payloads', side_effect=AssertionError('should skip')):
                r2 = publish_routes(s3, 'bucket', z1, start_date=date(2026, 12, 30), source_ref=src_v1)
            self.assertEqual(r2['status'], 'unchanged')
            self.assertTrue(r2['skippedBuild'])
            self.assertEqual(r2['uploaded'], 0)
            self.assertEqual(len(s3.put_calls), puts_after_first)

            # Advancing into the exception date (2027-01-14) changes weights -> must recalculate, not skip.
            r3 = publish_routes(s3, 'bucket', z1, start_date=date(2027, 1, 2), source_ref=src_v1)
            self.assertEqual(r3['status'], 'unchanged')
            self.assertFalse(r3['skippedBuild'])
            self.assertEqual(r3['uploaded'], 0)

            # New source sha256 with identical routes recalculates once, updates manifest metadata, then skips next run.
            r4 = publish_routes(s3, 'bucket', z1, start_date=date(2027, 1, 2), source_ref=src_v2)
            self.assertEqual(r4['status'], 'unchanged')
            self.assertFalse(r4['skippedBuild'])
            self.assertEqual(r4['uploaded'], 0)
            with patch.object(routes_mod, 'generate_route_payloads', side_effect=AssertionError('should skip')):
                r5 = publish_routes(s3, 'bucket', z1, start_date=date(2027, 1, 2), source_ref=src_v2)
            self.assertEqual(r5['status'], 'unchanged')
            self.assertTrue(r5['skippedBuild'])


if __name__ == '__main__':
    unittest.main()
