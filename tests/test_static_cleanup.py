import hashlib, json, sqlite3, tempfile, unittest
from contextlib import closing
from datetime import datetime, timezone, timedelta
from pathlib import Path
from static_data.refresh import publish


def make_db(path):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('CREATE TABLE routes(route_id, route_short_name, route_type)')
        db.execute("INSERT INTO routes VALUES ('42-4','42',3)")
    return path.read_bytes()


class Storage:
    def __init__(self):
        self.objects = {}
    def get_object(self, Bucket, Key):
        import io
        if Key not in self.objects:
            e = Exception('missing'); e.response = {'Error': {'Code': 'NoSuchKey'}}; raise e
        return {'Body': io.BytesIO(self.objects[Key]), 'ETag': 'etag'}
    def put_object(self, Bucket, Key, Body, **kw):
        if kw.get('IfNoneMatch') == '*' and Key in self.objects:
            e = Exception('precondition'); e.response = {'Error': {'Code': 'PreconditionFailed'}}; raise e
        self.objects[Key] = Body.read() if hasattr(Body, 'read') else Body
    def head_object(self, Bucket, Key):
        if Key not in self.objects: raise RuntimeError('missing retained object')
        return {}
    def get_paginator(self, name): return self
    def paginate(self, Bucket, Prefix):
        old = datetime.now(timezone.utc) - timedelta(days=2)
        yield {'Versions': [{'Key': k, 'VersionId': k, 'LastModified': old} for k in list(self.objects) if k.startswith(Prefix)]}
    def delete_object(self, Bucket, Key, VersionId): del self.objects[Key]


class CleanupTest(unittest.TestCase):
    def test_unchanged_refresh_removes_old_versions_but_keeps_current_and_previous(self):
        s = Storage(); current = 'versions/current/data.sqlite'; previous = 'versions/previous/data.sqlite'; old = 'versions/old/data.sqlite'; old_meta = 'versions/old/metadata.sqlite'
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'data.sqlite'; raw = make_db(p)
            s.objects.update({current: raw, previous: b'previous', old: b'old', old_meta: b'old_meta', 'current.json': json.dumps({'key': current, 'sha256': hashlib.sha256(raw).hexdigest(), 'previous': {'key': previous, 'sha256': 'x'}}).encode()})
            publish(s, 'bucket', p, 'new')
        self.assertEqual(set(s.objects), {'current.json', current, 'versions/current/map-routes.json', previous})

    def test_missing_previous_prevents_any_deletion(self):
        s = Storage(); current = 'versions/current/data.sqlite'; old = 'versions/old/data.sqlite'
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'data.sqlite'; raw = make_db(p)
            s.objects.update({current: raw, old: b'old', 'current.json': json.dumps({'key': current, 'sha256': hashlib.sha256(raw).hexdigest(), 'previous': {'key': 'versions/missing/data.sqlite'}}).encode()})
            with self.assertRaises(RuntimeError): publish(s, 'bucket', p, 'new')
        self.assertIn(old, s.objects)
