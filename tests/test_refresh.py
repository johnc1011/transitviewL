import json
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path
from contextlib import closing
from static_data.refresh import publish, validate_freshness


def make_db(path, routes=(('42-4', '42', 3), ('T-5', 'T', 2))):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('CREATE TABLE routes(route_id, route_short_name, route_type)')
        db.executemany('INSERT INTO routes VALUES (?, ?, ?)', routes)
    return path.read_bytes()


class FakeS3:
    def __init__(self): self.objects = {}; self.fail_upload = False
    def put_object(self, **kw):
        if kw['Key'].endswith('data.sqlite') and self.fail_upload: raise RuntimeError('upload failed')
        if kw.get('IfNoneMatch') == '*' and kw['Key'] in self.objects: raise RuntimeError('conflict')
        self.objects[kw['Key']] = kw['Body'].read() if hasattr(kw['Body'], 'read') else kw['Body']
    def get_object(self, **kw):
        if kw['Key'] not in self.objects:
            e = Exception('missing'); e.response = {'Error': {'Code':'NoSuchKey'}}; raise e
        import io
        return {'Body': io.BytesIO(self.objects[kw['Key']]), 'ETag':'"old"'}
    def head_object(self, **kw):
        if kw['Key'] not in self.objects: raise RuntimeError('missing retained object')
    def get_paginator(self, name): return self
    def paginate(self, **kw): return iter([{'Versions': []}])


class PublicationTest(unittest.TestCase):
    def test_expired_feed_is_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'feed.zip'
            with zipfile.ZipFile(p, 'w') as z:
                z.writestr('feed_info.txt', 'feed_start_date,feed_end_date\n20200101,20200102\n')
            with self.assertRaises(ValueError): validate_freshness(p)

    def test_failed_upload_leaves_manifest_unchanged(self):
        s = FakeS3(); s.objects['current.json'] = b'{"key":"old"}'; s.fail_upload = True
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'data.sqlite'; make_db(p)
            with self.assertRaises(RuntimeError): publish(s, 'bucket', p, 'v2')
        self.assertEqual(json.loads(s.objects['current.json'])['key'], 'old')

    def test_publishes_manifest_and_route_index_from_database(self):
        s = FakeS3()
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'data.sqlite'; raw = make_db(p); publish(s, 'bucket', p, 'v1')
        manifest = json.loads(s.objects['current.json'])
        self.assertEqual(manifest['key'], 'versions/v1/data.sqlite')
        self.assertNotIn('metadata', manifest)
        self.assertEqual(s.objects['versions/v1/data.sqlite'], raw)
        self.assertEqual(json.loads(s.objects['versions/v1/map-routes.json']), [['42-4','42',3],['T-5','T',2]])
