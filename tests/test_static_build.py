import sqlite3, tempfile, unittest, zipfile
from contextlib import closing
from pathlib import Path
from static_data.build import build_database

class BuildTest(unittest.TestCase):
    def test_compact_round_trip(self):
        from static_data.build import load_stop_times
        with closing(sqlite3.connect(':memory:')) as db:
            db.execute('CREATE TABLE trips(trip_id TEXT)')
            db.executemany('INSERT INTO trips VALUES (?)', [('001',), ('1',)])
            values = [('001', '00:00:00', '', '01', 1), ('1', '9:12:34', '09:12:34', '01', 1),
                      ('001', '25:59:59', '26:00:01', '02', 2)]
            load_stop_times(db, [dict(zip(('trip_id','arrival_time','departure_time','stop_id','stop_sequence'), row)) for row in values])
            self.assertEqual(db.execute('SELECT rowid, trip_id, arrival_time, departure_time, stop_id, stop_sequence, arrival_seconds FROM stop_times ORDER BY rowid').fetchall(),
                             [(1,'001','00:00:00',None,'01',1,0), (2,'1','9:12:34','09:12:34','01',1,33154),
                              (3,'001','25:59:59','26:00:01','02',2,93599)])

    def test_indexes_preserve_ids_and_trip_order(self):
        with tempfile.TemporaryDirectory() as d:
            archive = Path(d) / 'feed.zip'
            files = {
                'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\n001,Example,-27.5,153.0\n',
                'routes.txt': 'route_id,route_short_name,route_type\nr1,42,3\n',
                'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\nr1,s1,t1,Town,1,shape\n',
                'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt1,25:01:00,25:02:00,001,2\n',
                'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\ns1,1,1,1,1,1,0,0,20260101,20261231\n',
                'calendar_dates.txt': 'service_id,date,exception_type\ns1,20261028,2\n',
                'shapes.txt': 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\nshape,-27.5,153,1\nshape,-27.5,153.001,2\n',
            }
            with zipfile.ZipFile(archive, 'w') as z:
                for name, data in files.items(): z.writestr(name, data)
            db = Path(d) / 'data.sqlite'
            build_database(archive, db)
            with closing(sqlite3.connect(db)) as c:
                self.assertEqual(c.execute('select stop_id, stop_name from stops').fetchone(), ('001', 'Example'))
                self.assertEqual(c.execute('select trip_id, stop_id, stop_sequence, arrival_time from stop_times').fetchone(), ('t1', '001', 2, '25:01:00'))
                self.assertEqual(c.execute('select arrival_seconds from stop_times').fetchone(), (90060,))
                plan = c.execute('EXPLAIN QUERY PLAN SELECT * FROM stop_times WHERE stop_id=? AND arrival_seconds BETWEEN ? AND ?', ('001', 0, 100000)).fetchall()
                self.assertTrue(any('times_stop_arrival' in str(row) for row in plan))
                indexes = {row[1] for row in c.execute('PRAGMA index_list(times)')}
                self.assertNotIn('times_stop', indexes)
                self.assertIn('times_trip', indexes)
                self.assertEqual(c.execute('SELECT rowid, departure_time FROM stop_times').fetchone(), (1, '25:02:00'))
                path = c.execute('EXPLAIN QUERY PLAN SELECT * FROM stop_times WHERE trip_id=? ORDER BY stop_sequence', ('t1',)).fetchall()
                self.assertTrue(any('times_trip' in str(row) for row in path))
                self.assertEqual(c.execute('SELECT typeof(trip_key), typeof(arr), typeof(dep) FROM times').fetchone(), ('integer',)*3)
                self.assertEqual(c.execute('select service_id, date, exception_type from calendar_dates').fetchone(), ('s1','20261028',2))
                self.assertGreater(c.execute('select bearing from stops where stop_id=?', ('001',)).fetchone()[0], 80)

if __name__ == '__main__': unittest.main()

