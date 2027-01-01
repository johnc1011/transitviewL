import copy
import unittest
from unittest.mock import Mock, patch
import types
import gzip
import io
import json
from threading import Barrier
from datetime import datetime
from zoneinfo import ZoneInfo
from realtime.collector import collect, is_active, feed_status
from realtime.parse import parse_raw_feed, parse_trip_updates
from realtime.runtime import run
import realtime.runtime as runtime
from google.transit import gtfs_realtime_pb2 as pb


def feed(timestamp=1000):
    return {'header': {'timestamp': str(timestamp)}, 'entity': []}


class RealtimeTests(unittest.TestCase):
    def test_activity_boundary_and_absent_demand(self):
        self.assertFalse(is_active({}, 1000))
        self.assertTrue(is_active({'lastActive': 701}, 1000))
        self.assertFalse(is_active({'lastActive': 700}, 1000))

    def test_initial_snapshot_and_independent_304_failure_recovery(self):
        def fetch(name, etag):
            return 200, name, feed(), 'h1'
        first = collect(None, 1000, fetch)
        self.assertEqual(first['feeds']['positions']['lastChanged'], 1000)
        original = copy.deepcopy(first)
        def partial(name, etag):
            self.assertEqual(etag, name)
            if name == 'positions': return 304, etag, None, None
            raise RuntimeError('HTTP 503')
        second = collect(first, 1060, partial)
        self.assertEqual(first, original)
        self.assertEqual(second['feeds']['positions']['lastSuccessfulCheck'], 1060)
        self.assertEqual(second['feeds']['positions']['lastChanged'], 1000)
        self.assertEqual(second['feeds']['trips']['lastSuccessfulCheck'], 1000)
        self.assertIn('HTTP 503', second['feeds']['trips']['error'])
        recovered = collect(second, 1120, fetch)
        self.assertIsNone(recovered['feeds']['trips']['error'])

    def test_production_fetches_overlap_and_strip_legacy_parsed_data(self):
        previous = collect(None, 1000, lambda name, _: (200, name, feed(), 'h1'))
        for name in ('positions', 'trips'):
            previous['feeds'][name]['parsed'] = {'legacy': True}
        barrier = Barrier(2, timeout=2)
        def fetch(name, etag):
            self.assertEqual(name, etag)
            barrier.wait()
            if name == 'trips': raise TimeoutError('feed timeout')
            return 304, etag, None, None
        result = collect(previous, 1010, fetch)
        self.assertEqual(result['feeds']['positions']['lastSuccessfulCheck'], 1010)
        self.assertEqual(result['feeds']['trips']['lastSuccessfulCheck'], 1000)
        self.assertIn('feed timeout', result['feeds']['trips']['error'])
        for name in ('positions', 'trips'):
            self.assertEqual(previous['feeds'][name]['parsed'], {'legacy': True})
            self.assertNotIn('parsed', result['feeds'][name])
            self.assertIs(result['feeds'][name]['raw'], previous['feeds'][name]['raw'])

    def test_unchanged_payloads_are_shared_without_mutating_prior_snapshot(self):
        first = collect(None, 1000, lambda name, _: (200, name, feed(), 'h1'))
        original = copy.deepcopy(first)
        def fetch(name, etag):
            if name == 'positions':
                return 304, etag, None, None
            raise RuntimeError('HTTP 503')
        second = collect(first, 1060, fetch)
        self.assertEqual(first, original)
        self.assertIsNot(second['feeds'], first['feeds'])
        for name in ('positions', 'trips'):
            self.assertIsNot(second['feeds'][name], first['feeds'][name])
            self.assertIs(second['feeds'][name]['raw'], first['feeds'][name]['raw'])
        self.assertEqual(second['feeds']['positions']['lastSuccessfulCheck'], 1060)
        self.assertIn('HTTP 503', second['feeds']['trips']['error'])

    def test_out_of_order_feed_and_initial_304_are_rejected(self):
        first = collect(None, 1000, lambda *_: (200, 'v1', feed(), 'h1'))
        second = collect(first, 1060, lambda *_: (200, 'old', feed(999), 'h2'))
        self.assertEqual(second['feeds']['trips']['etag'], 'v1')
        self.assertEqual(second['feeds']['trips']['feedTimestamp'], 1000)
        self.assertIsNotNone(second['feeds']['trips']['error'])
        empty = collect(None, 1000, lambda *_: (304, 'missing', None, None))
        self.assertEqual(feed_status(empty['feeds']['trips'], 1000)['status'], 'unavailable')

    def test_freshness_uses_feed_timestamp_not_304_check(self):
        snapshot = collect(None, 1000, lambda *_: (200, 'v1', feed(), 'h1'))
        later = collect(snapshot, 1400, lambda *_: (304, 'v1', None, None))
        self.assertEqual(feed_status(later['feeds']['trips'], 1400)['status'], 'stale')
        self.assertEqual(feed_status(later['feeds']['trips'], 1100)['status'], 'fresh')

    def test_future_feed_timestamp_cannot_poison_recovery(self):
        first = collect(None, 1000, lambda *_: (200, 'v1', feed(), 'h1'))
        future = collect(first, 1060, lambda *_: (200, 'future', feed(999999), 'h2'))
        self.assertEqual(future['feeds']['trips']['etag'], 'v1')
        self.assertIsNotNone(future['feeds']['trips']['error'])
        recovered = collect(future, 1120, lambda *_: (200, 'v2', feed(1120), 'h3'))
        self.assertEqual(recovered['feeds']['trips']['etag'], 'v2')

    def test_parser_keeps_raw_fields_and_compact_trip_updates(self):
        f = pb.FeedMessage(); f.header.gtfs_realtime_version = '2.0'; f.header.timestamp = 1000
        u = f.entity.add(); u.id = 'entity1'; t = u.trip_update
        t.trip.trip_id = 'trip1'; t.trip.start_date = '20261028'; t.vehicle.id = 'vehicle1'
        s = t.stop_time_update.add(); s.stop_sequence = 2; s.arrival.delay = -30
        s.arrival.time = 1793149500; s.departure.time = 1793149560
        c = f.entity.add(); c.id = 'cancel'; c.trip_update.trip.trip_id = 'trip2'
        c.trip_update.trip.schedule_relationship = pb.TripDescriptor.CANCELED
        content = f.SerializeToString()
        raw = parse_raw_feed(content)
        compact = parse_trip_updates(content)
        self.assertEqual(compact['header']['timestamp'], '1000')
        self.assertEqual(compact['entity'][0]['trip_update']['trip'], {'trip_id': 'trip1', 'start_date': '20261028'})
        self.assertEqual(compact['entity'][0]['trip_update']['vehicle'], {'id': 'vehicle1'})
        self.assertEqual(compact['entity'][0]['trip_update']['stop_time_update'], [
            {'stop_sequence': 2, 'arrival': {'delay': -30}, 'departure': {'time': '1793149560'}}
        ])
        self.assertEqual(compact['entity'][1]['trip_update']['trip'], {'trip_id': 'trip2', 'schedule_relationship': pb.TripDescriptor.CANCELED})
        self.assertEqual(raw['entity'][0]['trip_update']['vehicle']['id'], 'vehicle1')

    def test_differential_feed_is_not_silently_treated_as_full(self):
        f = pb.FeedMessage(); f.header.gtfs_realtime_version = '2.0'
        f.header.incrementality = pb.FeedHeader.DIFFERENTIAL
        with self.assertRaisesRegex(ValueError, 'DIFFERENTIAL'):
            parse_raw_feed(f.SerializeToString())
        with self.assertRaisesRegex(ValueError, 'DIFFERENTIAL'):
            parse_trip_updates(f.SerializeToString())

    def test_trip_fast_path_preserves_zero_values_and_strips_unused_fields(self):
        f = pb.FeedMessage()
        f.header.gtfs_realtime_version = '2.0'
        entity = f.entity.add(id='trip', is_deleted=False)
        entity.trip_update.trip.trip_id = '0001'
        entity.trip_update.trip.start_time = '08:00:00'
        stop = entity.trip_update.stop_time_update.add(stop_sequence=0, stop_id='')
        stop.arrival.delay = 0
        stop.arrival.time = 1793149500
        stop.arrival.uncertainty = 30
        stop.departure.time = 0
        stop.departure.uncertainty = 30
        stop.schedule_relationship = pb.TripUpdate.StopTimeUpdate.SCHEDULED
        skipped = entity.trip_update.stop_time_update.add(stop_sequence=1, stop_id='s1')
        skipped.schedule_relationship = pb.TripUpdate.StopTimeUpdate.SKIPPED
        content = f.SerializeToString()
        compact = parse_trip_updates(content)
        self.assertEqual(compact, {
            'header': {'gtfs_realtime_version': '2.0'},
            'entity': [{
                'trip_update': {
                    'trip': {'trip_id': '0001'},
                    'stop_time_update': [
                        {'stop_sequence': 0, 'stop_id': '', 'arrival': {'delay': 0}, 'departure': {'time': '0'}},
                        {'stop_sequence': 1, 'stop_id': 's1', 'schedule_relationship': pb.TripUpdate.StopTimeUpdate.SKIPPED},
                    ],
                }
            }],
        })

    def test_vehicle_fields_and_identifiers_remain_lossless(self):
        f = pb.FeedMessage(); f.header.gtfs_realtime_version = '2.0'
        e = f.entity.add(); e.id = 'entity'; v = e.vehicle
        v.trip.trip_id = '000trip'; v.vehicle.id = '000vehicle'
        v.position.latitude = -27.5; v.position.longitude = 153.0
        v.current_stop_sequence = 7; v.timestamp = 1234
        raw = parse_raw_feed(f.SerializeToString())
        self.assertEqual(raw['entity'][0]['vehicle']['vehicle']['id'], '000vehicle')
        self.assertEqual(raw['entity'][0]['vehicle']['current_stop_sequence'], 7)
        self.assertEqual(raw['entity'][0]['vehicle']['timestamp'], '1234')


class ConditionalError(Exception):
    response = {'Error': {'Code': 'ConditionalCheckFailedException'}}


class Table:
    def __init__(self, active=1000): self.item = {'lastActive': active}; self.updates = []
    def get_item(self, **kwargs): return {'Item': dict(self.item)}
    def update_item(self, **kwargs):
        self.updates.append(kwargs)
        values = kwargs['ExpressionAttributeValues']
        if kwargs['UpdateExpression'].startswith('SET'):
            now = values[':now']
            if self.item.get('leaseUntil', 0) > now or self.item['lastActive'] <= now - 300:
                raise ConditionalError()
            if ':ticket' in values and (self.item.get('jobToken') != values[':ticket'] or 'jobOwner' not in self.item or self.item.get('jobUntil', 0) <= now):
                raise ConditionalError()
            self.item.update(leaseToken=values[':token'], leaseUntil=values[':until'], lastStarted=now)
        elif self.item.get('leaseToken') == values[':token']:
            self.item.pop('leaseToken', None); self.item.pop('leaseUntil', None)


class S3:
    def __init__(self): self.body = None; self.etag = None; self.calls = []
    def get_object(self, **kwargs):
        self.calls.append('get')
        if self.body is None:
            e = Exception(); e.response = {'Error':{'Code':'NoSuchKey'}}; raise e
        return {'Body':io.BytesIO(self.body), 'ETag':self.etag}
    def put_object(self, **kwargs):
        self.calls.append('put')
        if kwargs.get('IfMatch') != self.etag or (kwargs.get('IfNoneMatch') == '*' and self.etag):
            e = Exception(); e.response = {'Error':{'Code':'PreconditionFailed'}}; raise e
        self.body = kwargs['Body']; self.etag = str(int(self.etag or '0')+1)
        return {'ETag':self.etag}


class RuntimeTests(unittest.TestCase):
    def test_memory_observations_are_emitted_without_snapshot_data(self):
        table, s3 = Table(), S3()
        observations = []
        result = run(table, s3, 'bucket', lambda name, etag, deadline: (200, 'v1', feed(), 'h1'), 1000,
                     observe=lambda stage, **values: observations.append((stage, values)))
        self.assertEqual(result['status'], 'published')
        self.assertEqual(observations[0][0], 'start')
        self.assertEqual(observations[1][0], 'previous')
        self.assertEqual(observations[2][0], 'copied')
        self.assertEqual(set(stage for stage, _ in observations[3:5]), {'positions', 'trips'})
        self.assertEqual([stage for stage, _ in observations[5:]], ['encoded', 'compressed', 'published'])
        self.assertTrue(next(values for stage, values in observations if stage == 'encoded')['bytes'] > 0)
        self.assertTrue(next(values for stage, values in observations if stage == 'compressed')['bytes'] > 0)
        self.assertNotIn('entity', repr(observations))

    def test_demand_expiring_between_feeds_preserves_snapshot_without_feed_error(self):
        table, s3 = Table(), S3()
        run(table, s3, 'bucket', lambda name, etag, deadline: (200, 'v1', feed(), 'h1'), 1000)
        previous = s3.body
        def fetch(name, etag, deadline):
            if name == 'trips': raise runtime.CollectionIdle()
            return 200, 'v2', feed(1010), 'h2'
        result = run(table, s3, 'bucket', fetch, 1010)
        self.assertEqual(result['status'], 'idle')
        self.assertEqual(s3.body, previous)
        self.assertNotIn('leaseToken', table.item)

    def test_warm_checks_reuse_aws_clients(self):
        boto = types.SimpleNamespace(resource=Mock(), client=Mock())
        config = types.SimpleNamespace(Config=Mock())
        with patch.dict('sys.modules', {'boto3':boto,'botocore.config':config}), patch.dict('os.environ', {'DEMAND_TABLE':'table'}):
            runtime._aws = None
            first = runtime.aws_clients()
            self.assertEqual(first, runtime.aws_clients())
            self.assertEqual(boto.resource.call_count,1)
            self.assertEqual(boto.client.call_count,1)
            runtime._aws = None

    def test_idle_never_reads_s3_or_fetches_and_restart_works(self):
        table, s3 = Table(700), S3()
        self.assertEqual(run(table, s3, 'bucket', lambda *_: self.fail('idle fetch'), 1000)['status'], 'idle')
        self.assertEqual(s3.calls, [])
        table.item['lastActive'] = 1001
        result = run(table, s3, 'bucket', lambda name, etag, deadline: (200, 'v1', feed(1001), 'h1'), 1001)
        self.assertEqual(result['status'], 'published')
        self.assertEqual(json.loads(gzip.decompress(s3.body))['checkedAt'], 1001)
        self.assertNotIn('leaseToken', table.item)
        table.item['leaseUntil'] = 1100
        self.assertEqual(run(table, s3, 'bucket', lambda *_: self.fail('duplicate fetch'), 1005)['status'], 'busy')
        table.item.pop('leaseUntil')
        self.assertEqual(run(table, s3, 'bucket', lambda name, etag, deadline: (304, 'v1', None, None), 1011)['status'], 'published')

    def test_expired_run_cannot_publish_after_successor(self):
        table, s3 = Table(), S3()
        def fetch(*_):
            table.item['leaseToken'] = 'successor'
            return 200, 'v1', feed(), 'h1'
        self.assertEqual(run(table, s3, 'b', fetch, 1000)['status'], 'superseded')
        self.assertIsNone(s3.body)

    def test_cas_rejects_overlapping_publication(self):
        table, s3 = Table(), S3()
        def fetch(*_):
            s3.etag = 'newer'
            return 200, 'v1', feed(), 'h1'
        self.assertEqual(run(table, s3, 'b', fetch, 1000)['status'], 'superseded')
        self.assertIsNone(s3.body)

    def test_multiple_sessions_and_idle_resume_keep_previous_snapshot(self):
        table, s3 = Table(), S3()
        fetch = lambda name, etag, deadline: (200, 'v1', feed(), 'h1')
        run(table, s3, 'b', fetch, 1000)
        table.item['lastActive'] = 1200  # Another browser checks in after the first closes.
        self.assertEqual(run(table, s3, 'b', fetch, 1300)['status'], 'published')
        previous = s3.body
        self.assertEqual(run(table, s3, 'b', lambda *_: self.fail('idle'), 1500)['status'], 'idle')
        self.assertEqual(s3.body, previous)
        table.item['lastActive'] = 1600
        self.assertEqual(run(table, s3, 'b', fetch, 1600)['status'], 'published')

    def test_concurrent_cold_stale_skips_s3_get_and_warm_reuses_memory_cache(self):
        class HeadS3(S3):
            def __init__(self):
                super().__init__()
                self.last_modified = None
            def head_object(self, **kwargs):
                self.calls.append('head')
                if self.body is None:
                    e = Exception(); e.response = {'Error': {'Code': '404'}}; raise e
                return {'ETag': self.etag, 'LastModified': self.last_modified}
            def put_object(self, **kwargs):
                res = super().put_object(**kwargs)
                self.last_modified = datetime.fromtimestamp(1000, ZoneInfo('UTC'))
                return res

        import time as _time
        now = int(_time.time())
        table, s3 = Table(now), HeadS3()
        table.item.update(jobToken='t1', jobOwner='o1', jobUntil=now + 200)
        # Seed a stale snapshot (>180s old) directly in S3, without memory cache.
        s3.body = gzip.compress(b'{"schemaVersion":1,"checkedAt":1000,"feeds":{}}')
        s3.etag = '1'
        s3.last_modified = datetime.fromtimestamp(now - 500, ZoneInfo('UTC'))
        observations = []
        res = run(table, s3, 'b', lambda name, etag, deadline: (200, 'e1', feed(now), 'h1'),
                  now, ticket='t1', observe=lambda st, **v: observations.append((st, v)))
        self.assertEqual(res['status'], 'published')
        self.assertEqual(s3.calls, ['head', 'put'])
        prev_obs = next(v for st, v in observations if st == 'previous')
        self.assertEqual(prev_obs['cache'], 'stale_skip')

        # Second run with matching ETag should hit memory cache without S3 get_object.
        s3.calls.clear()
        s3.last_modified = datetime.fromtimestamp(now, ZoneInfo('UTC'))
        observations.clear()
        res2 = run(table, s3, 'b', lambda name, etag, deadline: (304, etag, None, None),
                   now + 10, ticket='t1', observe=lambda st, **v: observations.append((st, v)))
        self.assertEqual(res2['status'], 'published')
        self.assertEqual(s3.calls, ['head', 'put'])
        prev_obs2 = next(v for st, v in observations if st == 'previous')
        self.assertEqual(prev_obs2['cache'], 'hit')

        # Clean up cache entry created by this test.
        runtime._snapshot_cache.pop(s3, None)


if __name__ == '__main__': unittest.main()
