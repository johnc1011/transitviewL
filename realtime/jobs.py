"""One fenced SQS ticket at a time. Waiting happens in SQS, never in Lambda.

Delivery is at least once. jobToken is a single-use ticket; jobOwner consumes it
atomically before any feed work. Replacing the ticket fences old/redelivered
messages. A crash is recovered by the minute watchdog after jobUntil expires.
"""
import json
import math
import uuid
from realtime.collector import is_active, INACTIVITY
from realtime.config import CONFIG

KEY = {'id': CONFIG['storage']['demandKeyId']}
PENDING_GRACE = CONFIG['realtime']['pendingGraceSeconds']
OWNER_SECONDS = CONFIG['realtime']['ownerLeaseSeconds']  # Must exceed the SQS Lambda timeout (120 seconds).
CADENCE_SECONDS = CONFIG['realtime']['cadenceSeconds']


def conditional(error):
    return getattr(error, 'response', {}).get('Error', {}).get('Code') == 'ConditionalCheckFailedException'


def read_demand(table):
    return table.get_item(Key=KEY, ConsistentRead=True).get('Item', {})


def update(table, expression, condition, values):
    try:
        table.update_item(Key=KEY, UpdateExpression=expression,
                          ConditionExpression=condition, ExpressionAttributeValues=values)
        return True
    except Exception as error:
        if conditional(error): return False
        raise


def discard(table, token):
    return update(table, 'REMOVE jobToken, jobDue, jobUntil, jobOwner',
                  'jobToken = :token', {':token':token})


def send(table, queue, url, token, due, now):
    try:
        queue.send_message(QueueUrl=url, MessageBody=json.dumps({'token':token}),
                           DelaySeconds=max(0, min(900, math.ceil(due-now))))
    except Exception:
        # Even an accepted-but-timed-out send must be fenced before a new wake.
        discard(table, token)
        raise


def claim_chain(table, now, token, owner=None):
    values = {':token':token, ':now':now, ':cutoff':now-INACTIVITY}
    if owner is None:
        ownership = ' REMOVE jobOwner'
        values[':until'] = now + PENDING_GRACE
    else:
        ownership = ', jobOwner = :owner'
        values.update({':owner':owner, ':until':now+OWNER_SECONDS})
    return update(table,
        'SET jobToken = :token, jobDue = :now, jobUntil = :until' + ownership,
        'lastActive > :cutoff '
        'AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now) '
        'AND (attribute_not_exists(jobUntil) OR jobUntil <= :now '
        'OR (attribute_not_exists(jobOwner) AND refreshAt > lastStarted))',
        values)


def wake_status(table, now):
    return {'status':'running' if is_active(read_demand(table), now) else 'idle', 'feedRequests':0}


def ensure_chain(table, queue, url, now):
    token = uuid.uuid4().hex
    if not claim_chain(table, now, token): return wake_status(table, now)
    send(table, queue, url, token, now, now)
    return {'status':'started','feedRequests':0}


def collect_on_demand(table, queue, url, collect, clock):
    now, token, owner = int(clock()), uuid.uuid4().hex, uuid.uuid4().hex
    if not claim_chain(table, now, token, owner): return wake_status(table, now)
    return finish_job(table, queue, url, token, owner, lambda: collect(token), clock)


def process_job(table, queue, url, token, collect, clock, sleep=None):
    import time
    sleep = sleep or time.sleep
    now_f = clock()
    now, owner = int(now_f), uuid.uuid4().hex
    def claim(ts):
        return update(table, 'SET jobOwner = :owner, jobUntil = :until',
            'jobToken = :token AND attribute_not_exists(jobOwner) '
            'AND jobDue <= :now AND jobUntil > :now AND lastActive > :cutoff',
            {':token':token, ':owner':owner, ':until':ts+OWNER_SECONDS, ':now':ts, ':cutoff':ts-INACTIVITY})
    claimed = claim(now)
    if not claimed:
        demand = read_demand(table)
        if demand.get('jobToken') == token and 'jobOwner' not in demand:
            if not is_active(demand, now):
                released = update(table, 'REMOVE jobToken, jobDue, jobUntil, jobOwner',
                    'jobToken = :token AND attribute_not_exists(jobOwner) AND lastActive <= :cutoff',
                    {':token':token, ':cutoff':now-INACTIVITY})
                if released: return {'status':'idle','feedRequests':0}
                demand = read_demand(table)
                now_f = clock()
                now = int(now_f)
                if demand.get('jobToken') == token and 'jobOwner' not in demand and is_active(demand, now):
                    claimed = claim(now)
            if not claimed and demand.get('jobToken') == token and 'jobOwner' not in demand and is_active(demand, now):
                due = int(demand.get('jobDue', 0))
                early = due - now_f
                if 0 < early <= 5:
                    sleep(early)
                    now_f = clock()
                    now = int(now_f)
                    if now < due:
                        sleep(0.05)
                        now_f = clock()
                        now = int(now_f)
                    claimed = claim(now)
                    if not claimed:
                        after_sleep = read_demand(table)
                        if (after_sleep.get('jobToken') == token and 'jobOwner' not in after_sleep
                                and not is_active(after_sleep, now)):
                            released = update(table, 'REMOVE jobToken, jobDue, jobUntil, jobOwner',
                                'jobToken = :token AND attribute_not_exists(jobOwner) AND lastActive <= :cutoff',
                                {':token':token, ':cutoff':now-INACTIVITY})
                            if released: return {'status':'idle','feedRequests':0}
                elif early > 5:
                    replacement = uuid.uuid4().hex
                    rescheduled = update(table,
                        'SET jobToken = :next',
                        'jobToken = :token AND attribute_not_exists(jobOwner) AND jobDue > :now AND lastActive > :cutoff',
                        {':next':replacement, ':token':token, ':now':now, ':cutoff':now-INACTIVITY})
                    if rescheduled:
                        send(table, queue, url, replacement, due, clock())
                        return {'status':'rescheduled','feedRequests':0,'nextDue':due}
    if not claimed: return {'status':'duplicate','feedRequests':0}
    return finish_job(table, queue, url, token, owner, collect, clock)


def finish_job(table, queue, url, token, owner, collect, clock):
    started = clock()
    try:
        result = collect()
    except Exception as error:
        print(json.dumps({'event':'worker_error','error':str(error)[:500]}))
        result = {'status':'error'}
    finished = clock()
    # Conditional idle release handles a check-in racing this read.
    if not is_active(read_demand(table), int(finished)):
        released = update(table, 'REMOVE jobToken, jobDue, jobUntil, jobOwner',
            'jobToken = :token AND jobOwner = :owner AND lastActive <= :cutoff',
            {':token':token, ':owner':owner, ':cutoff':int(finished)-INACTIVITY})
        if released: return {'status':'idle','collectionStatus':result['status']}
    # Preserve start-to-start cadence. Skip missed slots, never build a backlog.
    due = int(started) + max(1, math.ceil((finished-started)/CADENCE_SECONDS))*CADENCE_SECONDS
    successor = uuid.uuid4().hex
    advanced = update(table,
        'SET jobToken = :next, jobDue = :due, jobUntil = :until REMOVE jobOwner',
        'jobToken = :token AND jobOwner = :owner AND jobUntil > :now',
        {':next':successor, ':due':due, ':until':due+PENDING_GRACE,
         ':token':token, ':owner':owner, ':now':int(finished)})
    if not advanced: return {'status':'superseded'}
    send(table, queue, url, successor, due, clock())
    return {**result, 'nextDue':due}
