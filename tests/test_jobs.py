"""Exercise ticket fencing against Moto's DynamoDB expression implementation."""
import json
import unittest
from unittest.mock import Mock, patch

import boto3
from moto import mock_aws
from realtime import jobs
from realtime import runtime


@mock_aws
class JobTests(unittest.TestCase):
    def setUp(self):
        self.table = boto3.resource('dynamodb', region_name='ap-northeast-1').create_table(
            TableName='demand', KeySchema=[{'AttributeName':'id','KeyType':'HASH'}],
            AttributeDefinitions=[{'AttributeName':'id','AttributeType':'S'}], BillingMode='PAY_PER_REQUEST')
        self.table.put_item(Item={'id':'realtime','lastActive':1000})
        self.queue = Mock()
        self.now = 1000.0

    def state(self):
        return self.table.get_item(Key={'id':'realtime'}, ConsistentRead=True)['Item']

    def set(self, **values):
        item = self.state(); item.update(values); self.table.put_item(Item=item)

    def start(self):
        return jobs.ensure_chain(self.table, self.queue, 'queue', int(self.now))

    def execute(self, token, collect=None):
        return jobs.process_job(self.table, self.queue, 'queue', token,
                                collect or Mock(return_value={'status':'published'}), lambda:self.now)

    def test_idle_wake_does_not_enqueue(self):
        self.set(lastActive=700)
        self.assertEqual(self.start()['status'], 'idle')
        self.queue.send_message.assert_not_called()

    def test_repeated_wakes_create_one_ticket(self):
        self.assertEqual(self.start()['status'], 'started')
        ticket = self.state()['jobToken']
        for _ in range(10): self.assertEqual(self.start()['status'], 'running')
        self.assertEqual(self.queue.send_message.call_count, 1)
        self.assertEqual(json.loads(self.queue.send_message.call_args.kwargs['MessageBody']), {'token':ticket})

    def test_demand_invocation_collects_inline_and_sends_only_a_successor(self):
        duplicate = Mock()
        def collect(table, s3, token):
            self.assertEqual(self.state()['jobToken'], token)
            self.assertIn('jobOwner', self.state())
            self.queue.send_message.assert_not_called()
            self.assertEqual(jobs.collect_on_demand(self.table, self.queue, 'queue', duplicate,
                                                   lambda:self.now)['status'], 'running')
            self.assertEqual(self.execute(token, duplicate)['status'], 'duplicate')
            return {'status':'published'}
        with patch.dict('os.environ',{'COLLECTION_QUEUE_URL':'queue'}), \
             patch.object(runtime,'aws_clients',return_value=(self.table,Mock())), \
             patch.object(runtime,'queue_client',return_value=self.queue), \
             patch.object(runtime,'collection_cycle',side_effect=collect) as short, \
             patch.object(runtime.time,'time',side_effect=lambda:self.now):
            result = runtime.handler({'mode':'demand'}, Mock())
        self.assertEqual(result, {'status':'published', 'nextDue':1010})
        self.assertEqual(short.call_count, 1)
        duplicate.assert_not_called()
        self.assertEqual(self.queue.send_message.call_count, 1)
        self.assertEqual(self.queue.send_message.call_args.kwargs['DelaySeconds'], 10)

    def test_failed_inline_collection_still_schedules_successor(self):
        failed = Mock(side_effect=OSError('S3 unavailable'))
        result = jobs.collect_on_demand(self.table, self.queue, 'queue', failed, lambda:self.now)
        self.assertEqual(result, {'status':'error','nextDue':1010})
        failed.assert_called_once()
        self.queue.send_message.assert_called_once()
        self.assertNotIn('jobOwner', self.state())

    def test_duplicate_after_completion_cannot_collect_or_extend_chain(self):
        self.start(); ticket = self.state()['jobToken']; collect = Mock(return_value={'status':'published'})
        self.execute(ticket, collect)
        successor = self.state()['jobToken']
        sends = self.queue.send_message.call_count
        self.assertEqual(self.execute(ticket, collect)['status'], 'duplicate')
        self.assertEqual(collect.call_count, 1)
        self.assertEqual(self.queue.send_message.call_count, sends)
        self.assertEqual(self.state()['jobToken'], successor)

    def test_duplicate_during_collection_is_fenced(self):
        self.start(); ticket = self.state()['jobToken']
        def collect():
            duplicate = Mock()
            self.assertEqual(self.execute(ticket, duplicate)['status'], 'duplicate')
            duplicate.assert_not_called()
            self.assertEqual(self.start()['status'], 'running')
            return {'status':'published'}
        self.execute(ticket, collect)
        self.assertEqual(self.queue.send_message.call_count, 2)

    def test_delay_accounts_for_work_and_skips_elapsed_slots(self):
        for duration, expected_due, expected_delay in [(4,1010,6),(16,1020,4),(10,1010,0)]:
            with self.subTest(duration=duration):
                self.now=1000; self.table.put_item(Item={'id':'realtime','lastActive':1000})
                self.start(); ticket=self.state()['jobToken']
                def collect(): self.now += duration; return {'status':'published'}
                self.execute(ticket, collect)
                self.assertEqual(self.state()['jobDue'], expected_due)
                self.assertEqual(self.queue.send_message.call_args.kwargs['DelaySeconds'], expected_delay)

    def test_fresh_request_replaces_waiting_ticket_but_not_running_job(self):
        self.start(); ticket=self.state()['jobToken']; self.execute(ticket)
        pending=self.state()['jobToken']; self.now=1002
        self.set(lastStarted=1000, refreshAt=1002)
        self.assertEqual(self.start()['status'], 'started')
        replacement=self.state()['jobToken']
        self.assertNotEqual(pending,replacement)
        self.assertEqual(self.execute(pending)['status'], 'duplicate')
        def collect():
            self.set(refreshAt=1003)
            self.assertEqual(self.start()['status'], 'running')
            return {'status':'published'}
        self.execute(replacement,collect)

    def test_fractional_start_does_not_add_a_second_each_cycle(self):
        self.now=1000.8; self.start(); ticket=self.state()['jobToken']
        def collect(): self.now=1004.8; return {'status':'published'}
        self.execute(ticket,collect)
        self.assertEqual(self.state()['jobDue'],1010)
        self.assertEqual(self.queue.send_message.call_args.kwargs['DelaySeconds'],6)

    def test_ambiguous_initial_send_invalidates_ticket(self):
        accepted=[]
        def send(**args): accepted.append(json.loads(args['MessageBody'])['token']); raise RuntimeError('timeout')
        self.queue.send_message.side_effect=send
        with self.assertRaisesRegex(RuntimeError,'timeout'): self.start()
        self.assertNotIn('jobToken',self.state())
        self.queue.send_message.side_effect=None
        self.start()
        self.assertEqual(self.execute(accepted[0])['status'],'duplicate')

    def test_ambiguous_successor_send_does_not_leave_a_live_second_chain(self):
        self.start(); ticket=self.state()['jobToken']; accepted=[]
        def send(**args): accepted.append(json.loads(args['MessageBody'])['token']); raise RuntimeError('timeout')
        self.queue.send_message.side_effect=send
        with self.assertRaisesRegex(RuntimeError,'timeout'): self.execute(ticket)
        self.assertNotIn('jobToken',self.state())
        self.assertEqual(self.execute(accepted[0])['status'],'duplicate')

    def test_watchdog_recovers_expired_ticket_and_fences_old_delivery(self):
        self.start(); old=self.state()['jobToken']; self.now=1050
        self.assertEqual(self.start()['status'],'started')
        self.assertEqual(self.execute(old)['status'],'duplicate')

    def test_running_owner_excludes_recovery_until_timeout(self):
        self.start(); token=self.state()['jobToken']; self.set(jobOwner='crashed',jobUntil=1180)
        self.now=1179
        self.assertEqual(self.start()['status'],'running')
        self.now=1180
        self.assertEqual(self.start()['status'],'started')
        self.assertEqual(self.execute(token)['status'],'duplicate')

    def test_idle_stops_chain_and_new_demand_can_wake_immediately(self):
        self.start(); ticket=self.state()['jobToken']
        def collect(): self.now=1300; return {'status':'idle'}
        self.assertEqual(self.execute(ticket, collect)['status'],'idle')
        self.assertNotIn('jobToken', self.state())
        self.set(lastActive=1301); self.now=1301
        self.assertEqual(self.start()['status'],'started')

    def test_idle_delivery_does_no_feed_work(self):
        self.start(); ticket=self.state()['jobToken']; self.set(lastActive=700)
        collect=Mock()
        result=self.execute(ticket,collect)
        collect.assert_not_called()
        self.assertEqual(result, {'status':'idle','feedRequests':0})
        state=self.state()
        for field in ('jobToken','jobDue','jobUntil','jobOwner'):
            self.assertNotIn(field, state)
        # New demand can wake immediately without waiting for stale jobUntil
        self.set(lastActive=1001); self.now=1001
        self.assertEqual(self.start()['status'],'started')

    def test_checkin_racing_idle_delivery_keeps_chain_alive(self):
        self.start(); ticket=self.state()['jobToken']
        self.set(lastActive=1001)
        real_read = jobs.read_demand
        calls = {'n': 0}
        def racy_read(table):
            calls['n'] += 1
            if calls['n'] == 1:
                return {'id':'realtime','jobToken':ticket,'jobDue':1000,'jobUntil':1045,'lastActive':700}
            return real_read(table)
        # Force first claim(now) to fail via early clock, or simulate race by patching claim via read_demand
        self.now = 1000.0
        collect = Mock(return_value={'status':'published'})
        # Put an expired jobDue check failure on first try by running with jobDue=1001, then clock advances
        self.set(jobDue=1000, lastActive=1001)
        orig_update = jobs.update
        update_calls = {'n': 0}
        def flaky_update(table, expression, condition, values):
            update_calls['n'] += 1
            if update_calls['n'] == 1:
                return False  # Simulate first claim seeing stale lastActive before check-in
            return orig_update(table, expression, condition, values)
        with patch.object(jobs, 'read_demand', side_effect=racy_read), \
             patch.object(jobs, 'update', side_effect=flaky_update):
            result = jobs.process_job(self.table, self.queue, 'queue', ticket, collect, lambda: self.now)
        self.assertEqual(result['status'], 'published')
        self.assertEqual(collect.call_count, 1)

    def test_checkin_racing_idle_release_keeps_chain_alive(self):
        self.start(); ticket=self.state()['jobToken']
        # The read sees idle but a concurrent check-in has already updated DynamoDB.
        self.set(lastActive=1001)
        with patch.object(jobs,'read_demand',return_value={'lastActive':700}):
            result=self.execute(ticket,Mock(return_value={'status':'idle'}))
        self.assertIn('nextDue',result)
        self.assertNotEqual(self.state()['jobToken'],ticket)

    def test_expired_owner_cannot_advance_after_recovery(self):
        self.start(); ticket=self.state()['jobToken']; replacement=[]
        def collect():
            self.now=1181
            self.assertEqual(self.start()['status'],'started')
            replacement.append(self.state()['jobToken'])
            return {'status':'published'}
        self.assertEqual(self.execute(ticket,collect)['status'],'superseded')
        self.assertEqual(self.state()['jobToken'],replacement[0])

    def test_failed_old_send_cannot_erase_a_newer_ticket(self):
        replacement=[]
        def send(**kwargs):
            self.queue.send_message.side_effect=None
            self.set(lastStarted=999,refreshAt=1000)
            self.assertEqual(self.start()['status'],'started')
            replacement.append(self.state()['jobToken'])
            raise RuntimeError('old send timeout')
        self.queue.send_message.side_effect=send
        with self.assertRaisesRegex(RuntimeError,'old send timeout'): self.start()
        self.assertEqual(self.state()['jobToken'],replacement[0])

    def test_collection_lease_lock_prevents_new_chain(self):
        self.table.put_item(Item={'id':'realtime','lastActive':1000,'leaseUntil':1180})
        self.assertEqual(self.start()['status'],'running')
        self.queue.send_message.assert_not_called()

    def test_collection_error_schedules_recovery(self):
        self.start(); ticket=self.state()['jobToken']
        result=self.execute(ticket,Mock(side_effect=RuntimeError('S3 down')))
        self.assertEqual(result['status'],'error')
        self.assertNotEqual(self.state()['jobToken'],ticket)
        self.assertEqual(self.queue.send_message.call_count,2)

    def test_twenty_collections_keep_only_one_successor(self):
        self.start()
        for n in range(20):
            token=self.state()['jobToken']; self.now=1000+n*10
            self.execute(token)
            self.assertEqual(self.execute(token)['status'],'duplicate')
        self.assertEqual(self.queue.send_message.call_count,21)

    def test_sqs_handler_consumes_ticket_once_and_rejects_other_queue(self):
        self.start(); token=self.state()['jobToken']
        record={'messageId':'one','eventSource':'aws:sqs','eventSourceARN':'expected',
                'body':json.dumps({'token':token})}
        with patch.dict('os.environ',{'COLLECTION_QUEUE_URL':'queue',
                        'COLLECTION_QUEUE_ARN':'expected'}), \
             patch.object(runtime,'aws_clients',return_value=(self.table,Mock())), \
             patch.object(runtime,'queue_client',return_value=self.queue), \
             patch.object(runtime,'collection_cycle',return_value={'status':'published'}) as collect, \
             patch.object(runtime.time,'time',side_effect=lambda:self.now):
            self.assertEqual(runtime.handler({'Records':[record]},Mock()),{'batchItemFailures':[]})
            self.assertEqual(runtime.handler({'Records':[record]},Mock()),{'batchItemFailures':[]})
            self.assertEqual(collect.call_count,1)
            record['eventSourceARN']='untrusted'
            self.assertEqual(runtime.handler({'Records':[record]},Mock()),
                             {'batchItemFailures':[{'itemIdentifier':'one'}]})

    def test_early_sqs_delivery_waits_for_due_instead_of_breaking_chain(self):
        self.start(); ticket=self.state()['jobToken']
        self.execute(ticket)
        successor=self.state()['jobToken']
        self.assertEqual(self.state()['jobDue'], 1010)
        # Simulate SQS delivering 0.3s early (or 300ms negative clock skew)
        self.now=1009.7
        slept=[]
        def fake_sleep(seconds):
            slept.append(seconds)
            self.now += seconds
        collect=Mock(return_value={'status':'published'})
        result=jobs.process_job(self.table, self.queue, 'queue', successor, collect,
                                lambda:self.now, sleep=fake_sleep)
        self.assertEqual(result['status'], 'published')
        self.assertEqual(collect.call_count, 1)
        self.assertEqual(len(slept), 1)
        self.assertAlmostEqual(slept[0], 0.3, places=3)
        self.assertEqual(self.state()['jobDue'], 1020)

    def test_very_early_sqs_delivery_reschedules_in_sqs_instead_of_dropping_chain(self):
        self.start(); ticket=self.state()['jobToken']
        self.execute(ticket)
        successor=self.state()['jobToken']
        self.assertEqual(self.state()['jobDue'], 1010)
        # Simulate SQS delivering 7.2s early (> 5s sleep cap)
        self.now=1002.8
        slept=[]
        collect=Mock(return_value={'status':'published'})
        sends_before=self.queue.send_message.call_count
        result=jobs.process_job(self.table, self.queue, 'queue', successor, collect,
                                lambda:self.now, sleep=slept.append)
        self.assertEqual(result, {'status':'rescheduled','feedRequests':0,'nextDue':1010})
        collect.assert_not_called()
        self.assertEqual(slept, [])
        self.assertEqual(self.queue.send_message.call_count, sends_before + 1)
        self.assertEqual(self.queue.send_message.call_args.kwargs['DelaySeconds'], 8)
        replacement=self.state()['jobToken']
        self.assertNotEqual(replacement, successor)
        self.assertNotIn('jobOwner', self.state())
        self.assertEqual(self.state()['jobDue'], 1010)
        # Old early token is now fenced, while replacement runs cleanly at due time
        self.now=1010.0
        self.assertEqual(self.execute(successor, collect)['status'], 'duplicate')
        self.assertEqual(self.execute(replacement, collect)['status'], 'published')
        self.assertEqual(collect.call_count, 1)

    def test_sqs_ticket_bypasses_last_started_rounding_boundary(self):
        from tests.test_realtime import S3, feed
        s3=S3()
        self.start(); ticket=self.state()['jobToken']
        self.set(jobOwner='owner', jobUntil=1180, lastStarted=1001)
        # Next cycle starts at integer 1010 (< 1001 + 10) due to second-boundary rounding
        result=runtime.run(self.table, s3, 'bucket', lambda name, etag, deadline:(200,'v1',feed(1010),'h1'),
                           1010, ticket=ticket)
        self.assertEqual(result['status'], 'published')


if __name__ == '__main__': unittest.main()
