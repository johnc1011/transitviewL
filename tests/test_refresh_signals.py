import io,json,unittest
from contextlib import redirect_stdout
from datetime import date
from unittest.mock import patch
from static_data import refresh

class RefreshSignals(unittest.TestCase):
    def test_success_including_unchanged_and_failed_publication(self):
        for failure in (False,True):
            with self.subTest(failure=failure), patch.dict('os.environ',DATA_BUCKET='fixture'), patch('boto3.client'), patch.object(refresh.urllib.request,'urlopen',return_value=io.BytesIO()), patch.object(refresh,'validate_freshness',return_value=date(2026,12,28)), patch.object(refresh,'build_database',side_effect=lambda a,p:p.write_bytes(b'x'*1048576)), patch.object(refresh,'publish',side_effect=ValueError if failure else None,return_value={'key':'k','sha256':'s','publishedAt':'p'}), patch.object(refresh,'build_rolling_timetable',return_value={'windowStart':'start','windowEnd':'end','object':{'bytes':10}}), patch.object(refresh,'publish_rolling',return_value=True) as rolling, patch.object(refresh,'publish_routes',return_value={'status':'published','routes':2,'uploaded':1}) as routes, redirect_stdout(io.StringIO()) as out:
                if failure:
                    with self.assertRaises(ValueError): refresh.handler({},None)
                else:
                    refresh.handler({'scheduledTime':'2026-12-25T17:00:00Z'},None)
                events=[json.loads(line) for line in out.getvalue().splitlines()]
                expected=[dict(event='timetable_size',size=1)]
                if not failure:
                    rolling.assert_called_once()
                    routes.assert_called_once()
                    expected.extend([dict(event='rolling_timetable',windowStart='start',windowEnd='end',bytes=10,published=True),
                                     dict(event='routes_published',status='published',routes=2,uploaded=1),
                                     dict(event='timetable_checked')])
                self.assertEqual(events,expected)

    def test_route_failure_does_not_fail_timetable_refresh(self):
        with patch.dict('os.environ',DATA_BUCKET='fixture'), patch('boto3.client'), patch.object(refresh.urllib.request,'urlopen',return_value=io.BytesIO()), patch.object(refresh,'validate_freshness',return_value=date(2026,12,28)), patch.object(refresh,'build_database',side_effect=lambda a,p:p.write_bytes(b'x'*1048576)), patch.object(refresh,'publish',return_value={'key':'k','sha256':'s','publishedAt':'p'}), patch.object(refresh,'build_rolling_timetable',return_value={'windowStart':'start','windowEnd':'end','object':{'bytes':10}}), patch.object(refresh,'publish_rolling',return_value=True), patch.object(refresh,'publish_routes',side_effect=RuntimeError('boom')), redirect_stdout(io.StringIO()) as out:
            result = refresh.handler({'scheduledTime':'2026-12-25T17:00:00Z'},None)
        self.assertEqual(result, {'status': 'ok'})
        events = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual(events[-2], {'event': 'routes_error', 'error': 'RuntimeError: boom'})
        self.assertEqual(events[-1], {'event': 'timetable_checked'})
