"""Short-lived SQS collector invocation with durable demand and conditional writes."""
import gzip
import hashlib
import json
import os
import time
import urllib.error
import urllib.request
import uuid
import weakref
try:
    import orjson
except ImportError:
    orjson = None
from realtime.collector import collect, feed_status, is_active, CollectionIdle, INACTIVITY, STALE_AFTER
from realtime.config import CONFIG
from realtime.jobs import collect_on_demand, ensure_chain, process_job, OWNER_SECONDS
from realtime.parse import parse_raw_feed, parse_trip_updates

DEMAND_KEY = {'id': CONFIG['storage']['demandKeyId']}
KEY = CONFIG['storage']['realtimeSnapshotKey']
FEED_SECONDS = CONFIG['feeds']['realtime']['fetchDeadlineSeconds']
MAX_BYTES = CONFIG['realtime']['maxSnapshotBytes']
GZIP_LEVEL = CONFIG['compression']['realtimeSnapshotGzipLevel']
USER_AGENT = CONFIG['feeds']['userAgent']
URLS = {
    'positions': os.environ.get('GTFS_RT_POSITIONS_URL') or CONFIG['feeds']['realtime']['positionsUrl'],
    'trips': os.environ.get('GTFS_RT_TRIPS_URL') or CONFIG['feeds']['realtime']['tripsUrl'],
}
_aws = None
_queue = None
_snapshot_cache = weakref.WeakKeyDictionary()


def _cache_get(s3, bucket):
    try:
        return _snapshot_cache.get(s3, {}).get(bucket)
    except TypeError:
        return None


def _cache_set(s3, bucket, etag, snapshot):
    try:
        per_client = _snapshot_cache.get(s3)
        if per_client is None:
            per_client = {}
            _snapshot_cache[s3] = per_client
        per_client[bucket] = (etag, snapshot)
    except TypeError:
        pass


def _cache_clear(s3, bucket):
    try:
        per_client = _snapshot_cache.get(s3)
        if per_client is not None:
            per_client.pop(bucket, None)
    except TypeError:
        pass


def _encode_json(value):
    if orjson is not None:
        return orjson.dumps(value)
    return json.dumps(value, separators=(',', ':')).encode()


class _LazyQueue:
    """Defer SQS client creation until after snapshot publication."""
    def send_message(self, **kwargs):
        return queue_client().send_message(**kwargs)


def queue_client():
    global _queue
    if _queue is None:
        import boto3
        from botocore.config import Config
        _queue = boto3.client('sqs', config=Config(connect_timeout=3, read_timeout=5,
                                                  retries={'max_attempts':2}))
    return _queue


def aws_clients():
    global _aws
    if _aws is None:
        import boto3
        from botocore.config import Config
        config = Config(connect_timeout=3, read_timeout=25, retries={'max_attempts':2})
        table = boto3.resource('dynamodb', config=config).Table(os.environ['DEMAND_TABLE'])
        _aws = table, boto3.client('s3', config=config)
    return _aws


def code(error):
    return getattr(error, 'response', {}).get('Error', {}).get('Code')


def read_snapshot(s3, bucket):
    try:
        response = s3.get_object(Bucket=bucket, Key=KEY)
    except Exception as error:
        if code(error) in ('NoSuchKey', '404'): return None, None
        raise
    with response['Body'] as body:
        compressed = body.read(MAX_BYTES + 1)
    if len(compressed) > MAX_BYTES: raise ValueError('Snapshot exceeds size limit')
    import io
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as stream:
        raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES: raise ValueError('Expanded snapshot exceeds size limit')
    return json.loads(raw), response['ETag']


def load_previous_snapshot(s3, bucket, now):
    if not hasattr(s3, 'head_object'):
        previous, etag = read_snapshot(s3, bucket)
        return previous, etag, 'miss'
    try:
        head = s3.head_object(Bucket=bucket, Key=KEY)
    except Exception as error:
        if code(error) in ('NoSuchKey', '404', 'NotFound'):
            return None, None, 'missing'
        raise
    etag = head.get('ETag')
    cached = _cache_get(s3, bucket)
    if cached and etag and cached[0] == etag:
        return cached[1], etag, 'hit'
    last_mod = head.get('LastModified')
    if last_mod is not None and (now - last_mod.timestamp()) > STALE_AFTER:
        return None, etag, 'stale_skip'
    previous, etag = read_snapshot(s3, bucket)
    if previous is not None and etag:
        _cache_set(s3, bucket, etag, previous)
    return previous, etag, 'miss'


def run(table, s3, bucket, fetch, now, observe=None, *, ticket=None):
    observe = observe or (lambda *args, **kwargs: None)
    observe('start')
    demand = table.get_item(Key=DEMAND_KEY, ConsistentRead=True).get('Item', {})
    if not is_active(demand, now): return {'status':'idle', 'feedRequests':0}
    token = uuid.uuid4().hex
    try:
        condition = 'lastActive > :cutoff AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now)'
        values = {':token':token, ':until':now+OWNER_SECONDS, ':now':now, ':cutoff':now-INACTIVITY}
        if ticket:
            condition += ' AND jobToken = :ticket AND attribute_exists(jobOwner) AND jobUntil > :now'
            values[':ticket'] = ticket
        table.update_item(Key=DEMAND_KEY,
            UpdateExpression='SET leaseToken = :token, leaseUntil = :until, lastStarted = :now',
            ConditionExpression=condition, ExpressionAttributeValues=values)
    except Exception as error:
        if code(error) == 'ConditionalCheckFailedException': return {'status':'busy', 'feedRequests':0}
        raise
    try:
        stage_start = time.monotonic()
        previous, etag, prev_cache = load_previous_snapshot(s3, bucket, now)
        observe('previous', durationMs=elapsed_ms(stage_start), cache=prev_cache, snapshot='present' if previous else 'missing')
        if previous and previous.get('checkedAt', 0) > now: return {'status':'superseded'}
        try:
            if not is_active(table.get_item(Key=DEMAND_KEY, ConsistentRead=True).get('Item', {}), now):
                raise CollectionIdle()
            deadline = time.monotonic() + FEED_SECONDS
            snapshot = collect(previous, now, lambda name, etag: fetch(name, etag, deadline), observe)
        except CollectionIdle:
            return {'status':'idle'}
        # Check ownership before publication. ETag CAS is the final fencing gate.
        owner = table.get_item(Key=DEMAND_KEY, ConsistentRead=True).get('Item', {})
        if owner.get('leaseToken') != token: return {'status':'superseded'}
        if ticket and owner.get('jobToken') != ticket: return {'status':'superseded'}
        stage_start = time.monotonic()
        encoded = _encode_json(snapshot)
        observe('encoded', bytes=len(encoded), durationMs=elapsed_ms(stage_start))
        if len(encoded) > MAX_BYTES: raise ValueError('Expanded snapshot exceeds size limit')
        stage_start = time.monotonic()
        compressed = gzip.compress(encoded, compresslevel=GZIP_LEVEL, mtime=0)
        observe('compressed', bytes=len(compressed), durationMs=elapsed_ms(stage_start))
        condition = {'IfMatch':etag} if etag else {'IfNoneMatch':'*'}
        stage_start = time.monotonic()
        try:
            put_response = s3.put_object(Bucket=bucket, Key=KEY, Body=compressed,
                          ContentType='application/json', ContentEncoding='gzip', **condition)
            new_etag = put_response.get('ETag') if isinstance(put_response, dict) else None
            if new_etag:
                _cache_set(s3, bucket, new_etag, snapshot)
            observe('published', durationMs=elapsed_ms(stage_start))
        except Exception as error:
            if code(error) in ('PreconditionFailed', 'ConditionalRequestConflict', '412', '409'):
                _cache_clear(s3, bucket)
                return {'status':'superseded'}
            raise
        statuses = {name: feed_status(value, now) for name, value in snapshot['feeds'].items()}
        for name, value in statuses.items():
            if value.get('error'): print(json.dumps({'event':'feed_error', 'feed':name, 'error':value['error']}))
            if value['status'] != 'fresh': print(json.dumps({'event':'feed_stale', 'feed':name, 'status':value['status']}))
        return {'status':'published', 'bytes':len(compressed), 'feeds':statuses}
    finally:
        try:
            table.update_item(Key=DEMAND_KEY, UpdateExpression='REMOVE leaseToken, leaseUntil',
                              ConditionExpression='leaseToken = :token', ExpressionAttributeValues={':token':token})
        except Exception as error:
            if code(error) != 'ConditionalCheckFailedException': raise


def elapsed_ms(start):
    return round((time.monotonic() - start) * 1000)


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError('Feed deadline exceeded')
    return seconds


def http_fetch(name, etag, deadline, observe):
    headers = {'User-Agent': USER_AGENT}
    if etag: headers['If-None-Match'] = etag
    started = time.monotonic()
    status = 'error'
    size = 0
    try:
        request = urllib.request.Request(URLS[name], headers=headers)
        with urllib.request.urlopen(request, timeout=remaining(deadline)) as response:
            content = bytearray()
            while True:
                remaining(deadline)
                chunk = response.read1(min(1024 * 1024, MAX_BYTES + 1 - len(content)))
                if not chunk:
                    break
                content.extend(chunk)
                if len(content) > MAX_BYTES:
                    raise ValueError('Feed exceeds size limit')
            remaining(deadline)
            status, size = response.status, len(content)
            etag = response.headers.get('ETag')
    except urllib.error.HTTPError as error:
        if error.code != 304:
            raise
        with error:
            remaining(deadline)
            status = 304
        return 304, etag, None, None
    finally:
        observe(f'{name}_download', bytes=size, status=status, durationMs=elapsed_ms(started))
    started = time.monotonic()
    parsed_status = 'error'
    try:
        raw_bytes = bytes(content)
        raw_hash = hashlib.sha256(raw_bytes).hexdigest()
        parser = parse_trip_updates if name == 'trips' else parse_raw_feed
        raw = parser(raw_bytes)
        remaining(deadline)
        parsed_status = 'ok'
        return status, etag, raw, raw_hash
    finally:
        observe(f'{name}_parse', status=parsed_status, durationMs=elapsed_ms(started))


def memory_sample():
    """Current and high-water process RSS on Lambda Linux, in KiB."""
    try:
        with open('/proc/self/status', encoding='ascii') as status:
            values = {}
            for line in status:
                if line.startswith(('VmRSS:', 'VmHWM:')):
                    key, value, *_ = line.split()
                    values[{'VmRSS:':'rssKiB', 'VmHWM:':'peakRssKiB'}[key]] = int(value)
            return values
    except (OSError, ValueError, IndexError):
        return {}


def collection_cycle(table, s3, ticket=None):
    started_at, cycle_start = time.time(), time.monotonic()
    now = int(started_at)
    samples = []
    def observe(stage, **values):
        samples.append({'stage':stage, 'elapsedMs':elapsed_ms(cycle_start), **memory_sample(), **values})
    def fetch(name, etag, deadline):
        observe(f'{name}_request', cache='conditional' if etag else 'miss')
        return http_fetch(name, etag, deadline, observe)
    result = run(table, s3, os.environ['REALTIME_BUCKET'], fetch, now, observe, ticket=ticket)
    requests = sum(sample['stage'].endswith('_request') for sample in samples)
    print(json.dumps({'event':'collection', 'ticket':ticket, 'startedAt':now, 'startedAtMs':round(started_at*1000), 'feedRequests':requests,
                      'durationMs':elapsed_ms(cycle_start), 'memory':samples, **result}))
    return result


def handler(event, context):
    started = time.monotonic()
    table, s3 = aws_clients()
    queue, url = _LazyQueue(), os.environ['COLLECTION_QUEUE_URL']
    if event.get('mode') == 'demand' and 'Records' not in event:
        result = collect_on_demand(table, queue, url, lambda token: collection_cycle(table, s3, token), time.time)
        print(json.dumps({'event':'demand_exit', 'durationMs':elapsed_ms(started), **result}))
        return result
    if 'Records' not in event:
        result = ensure_chain(table, queue, url, int(time.time()))
        print(json.dumps({'event':'watchdog', **result}))
        return result
    failures = []
    for record in event['Records']:
        try:
            if record.get('eventSource') != 'aws:sqs' or record.get('eventSourceARN') != os.environ['COLLECTION_QUEUE_ARN']:
                raise ValueError('Unexpected queue source')
            token = json.loads(record['body'])['token']
            if not isinstance(token, str) or len(token) != 32:
                raise ValueError('Invalid job ticket')
            result = process_job(table, queue, url, token, lambda:collection_cycle(table, s3, token), time.time)
            print(json.dumps({'event':'job_exit','ticket':token,
                              'durationMs':round((time.monotonic()-started)*1000), **result}))
        except Exception as error:
            print(json.dumps({'event':'job_error','error':str(error)[:500]}))
            failures.append({'itemIdentifier':record['messageId']})
    return {'batchItemFailures':failures}


# Pre-warm AWS DynamoDB and S3 clients during Lambda INIT burst CPU.
if os.environ.get('DEMAND_TABLE'):
    aws_clients()
