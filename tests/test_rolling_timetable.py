import base64
import gzip
import hashlib
import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock

from static_data.build import load_stop_times
from static_data.rolling import build_rolling_timetable, publish_rolling, scheduled_start


class RollingTimetableTest(unittest.TestCase):
    def test_daily_slot(self):
        self.assertEqual(scheduled_start('2026-12-25T16:59:00Z').isoformat(), '2026-12-25T03:00:00+10:00')
        self.assertEqual(scheduled_start('2026-12-25T17:00:00Z').isoformat(), '2026-12-26T03:00:00+10:00')

    def test_window_keeps_complete_paths_and_the_network_catalogue(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'full.sqlite'
            with closing(sqlite3.connect(source)) as db, db:
                db.executescript("""
                    CREATE TABLE stops(stop_id TEXT,stop_name TEXT,stop_lat REAL,stop_lon REAL,bearing REAL);
                    INSERT INTO stops VALUES ('001','Central',-27.5,153,180);
                    CREATE TABLE routes(route_id TEXT,route_short_name TEXT,route_type INTEGER);
                    INSERT INTO routes VALUES ('r','42',3);
                    CREATE TABLE trips(route_id TEXT,service_id TEXT,trip_id TEXT,
                                       trip_headsign TEXT,direction_id INTEGER);
                    INSERT INTO trips VALUES ('r','fri','night','Town',0),('r','sun','tail','Town',0),
                                             ('r','sun','excluded','Town',0),('r','holiday','cancelled','Town',0);
                    CREATE TABLE calendar(service_id TEXT,monday INTEGER,tuesday INTEGER,wednesday INTEGER,
                          thursday INTEGER,friday INTEGER,saturday INTEGER,sunday INTEGER,start_date TEXT,end_date TEXT);
                    INSERT INTO calendar VALUES ('fri',0,0,0,0,1,0,0,'20261225','20261227'),
                                              ('sun',0,0,0,0,0,0,1,'20261225','20261227'),
                                              ('holiday',0,0,0,0,0,0,1,'20261225','20261227');
                    CREATE TABLE calendar_dates(service_id TEXT,date TEXT,exception_type INTEGER);
                    INSERT INTO calendar_dates VALUES ('holiday','20261227',2);
                """)
                fields = ('trip_id','arrival_time','departure_time','stop_id','stop_sequence')
                rows = [('night','26:39:00','26:39:00','001',1),('night','26:50:00','','001',2),
                        ('tail','20:59:00','20:59:00','001',1),('tail','21:50:00','21:50:00','001',2),
                        ('excluded','21:00:00','21:00:00','001',1),('cancelled','11:00:00','11:00:00','001',1)]
                load_stop_times(db,(dict(zip(fields,row)) for row in rows))
            output = Path(folder) / 'data.sqlite.gz'
            result = build_rolling_timetable(source,output,datetime.fromisoformat('2026-12-26T03:00:00+10:00'))
            self.assertEqual(result['windowEnd'],'2026-12-27T21:00:00+10:00')
            self.assertEqual(result['dataStart'],'2026-12-26T02:40:00+10:00')
            decoded = Path(folder) / 'decoded.sqlite'
            decoded.write_bytes(gzip.decompress(output.read_bytes()))
            with closing(sqlite3.connect(decoded)) as db:
                self.assertEqual(db.execute('SELECT count(*) FROM trips').fetchone(),(4,))
                self.assertEqual(db.execute('SELECT trip_id, arrival_time, departure_time FROM stop_times ORDER BY rowid').fetchall(),
                    [('night','26:39:00','26:39:00'),('night','26:50:00',None),
                     ('tail','20:59:00','20:59:00'),('tail','21:50:00','21:50:00')])

    def test_publisher_advances_window_with_same_source_and_rejects_older_retry(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder) / 'data.sqlite.gz'
            raw = b'fixture'
            wire = gzip.compress(raw,mtime=0)
            archive.write_bytes(wire)
            digest = hashlib.sha256(raw).hexdigest()
            obj = {'key':f'rolling/versions/{digest}/data.sqlite.gz','bytes':len(wire),'sha256':digest}
            old = {'windowStart':'2026-12-25T03:00:00+10:00','object':obj,'source':{'sha256':'same'}}
            next_day = {**old,'windowStart':'2026-12-26T03:00:00+10:00'}
            s3=Mock()
            s3.get_object.side_effect=lambda **_: {'Body':io.BytesIO(json.dumps(old).encode()),'ETag':'old-etag'}
            s3.head_object.return_value={'ContentLength':len(wire),
                'ChecksumSHA256':base64.b64encode(hashlib.sha256(wire).digest()).decode()}
            s3.get_paginator.return_value.paginate.return_value=[]
            self.assertTrue(publish_rolling(s3,'fixtures',archive,next_day))
            pointer=s3.put_object.call_args.kwargs
            self.assertEqual(pointer['IfMatch'],'old-etag')
            self.assertEqual(json.loads(pointer['Body'])['previous'],old)
            s3.put_object.reset_mock()
            s3.get_object.side_effect=lambda **_: {'Body':io.BytesIO(json.dumps(next_day).encode()),'ETag':'new-etag'}
            self.assertFalse(publish_rolling(s3,'fixtures',archive,old))
            s3.put_object.assert_not_called()
