import unittest
from datetime import datetime, timezone, timedelta
from scripts.cleanup_deployments import candidates

class CleanupTest(unittest.TestCase):
    def test_keeps_three_successful_packages_and_all_endpoint_packages(self):
        now = datetime(2026, 10, 30, tzinfo=timezone.utc)
        refs = [{'key': f'lambda-web/transitview/{i}.zip', 'versionId': str(i), 'createdAt': now-timedelta(days=40+i), 'revisionId': str(i)} for i in range(5)]
        versions = [{'Key': r['key'], 'VersionId': r['versionId'], 'LastModified': now-timedelta(days=40)} for r in refs]
        self.assertEqual(candidates(refs, versions, {'4'}, now), [(refs[3]['key'], '3')])
    def test_recent_and_unrecognized_objects_are_preserved(self):
        now = datetime(2026, 10, 30, tzinfo=timezone.utc)
        refs = [{'key': f'lambda-web/transitview/{i}.zip', 'versionId': str(i), 'createdAt': now-timedelta(days=i), 'revisionId': str(i)} for i in range(4)]
        versions = [{'Key': r['key'], 'VersionId': r['versionId'], 'LastModified': now-timedelta(days=2)} for r in refs]
        versions.append({'Key':'lambda-web/transitview/unknown.zip','VersionId':'u','LastModified':now-timedelta(days=100)})
        self.assertEqual(candidates(refs, versions, set(), now), [])
