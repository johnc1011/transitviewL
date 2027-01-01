"""Remove old, known Lambda Web packages after a successful deployment."""
import argparse
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import boto3

_CONFIG = json.loads((Path(__file__).resolve().parent.parent / 'transitview.config.json').read_text(encoding='utf-8'))
FUNCTION = _CONFIG['deployment']['defaultStackName']
DEFAULT_REGION = _CONFIG['deployment']['defaultRegion']
RETENTION_DAYS = _CONFIG['deployment']['packageRetentionDays']
PREFIX = f'lambda-web/{FUNCTION}/'

def candidates(refs, versions, endpoint_revisions, now):
    if not endpoint_revisions or not endpoint_revisions.issubset({r['revisionId'] for r in refs}):
        return []
    ordered = sorted(refs, key=lambda r: r['createdAt'], reverse=True)
    keep = {(r['key'], r['versionId']) for r in refs if r['revisionId'] in endpoint_revisions}
    distinct = []
    for ref in ordered:
        identity = (ref['key'], ref['versionId'])
        if identity not in distinct: distinct.append(identity)
    if len(distinct) < 3: return []
    keep.update(distinct[:3])
    for current in (r for r in refs if r['revisionId'] in endpoint_revisions):
        prior = []
        for ref in ordered:
            identity = (ref['key'], ref['versionId'])
            if ref['createdAt'] < current['createdAt'] and identity != (current['key'], current['versionId']) and identity not in prior:
                prior.append(identity)
        keep.update(prior[:2])
    known = set(distinct)
    cutoff = now - timedelta(days=RETENTION_DAYS)
    return [(v['Key'], v['VersionId']) for v in versions
            if (v['Key'], v['VersionId']) in known and (v['Key'], v['VersionId']) not in keep
            and v['LastModified'] < cutoff]

def run(session, apply=False, function_name=FUNCTION):
    prefix = f'lambda-web/{function_name}/'
    web = session.client('lambda-web'); s3 = session.client('s3')
    revisions = [r for p in web.get_paginator('list_web_function_revisions').paginate(functionName=function_name) for r in p['revisions'] if r['state'] == 'Active']
    endpoints = [e for p in web.get_paginator('list_web_function_endpoints').paginate(functionName=function_name) for e in p['endpoints']]
    if not endpoints or any(e['state'] != 'Active' or e.get('updateStatus') != 'Successful' for e in endpoints):
        raise RuntimeError('Endpoint state is not stable; cleanup stopped')
    endpoint_ids = {w['revisionId'] for e in endpoints for w in e['revisionWeights']}
    refs = []; bucket = None
    for revision in revisions:
        detail = web.get_web_function_revision(functionName=function_name, revisionId=revision['revisionId'])
        obj = detail['buildConfig']['codeConfig']['s3Object']
        if not obj.get('versionId') or not obj['key'].startswith(prefix):
            raise RuntimeError('Unexpected package reference; cleanup stopped')
        if bucket is not None and bucket != obj['bucket']: raise RuntimeError('Multiple package buckets; cleanup stopped')
        bucket = obj['bucket']
        refs.append({'key':obj['key'], 'versionId':obj['versionId'], 'createdAt':revision['createdAt'], 'revisionId':revision['revisionId']})
    if not bucket or not endpoint_ids or not endpoint_ids.issubset({r['revisionId'] for r in refs}):
        raise RuntimeError('Cannot identify all active endpoint packages; cleanup stopped')
    # A ready revision alone does not prove that it was successfully deployed.
    # Record endpoint revisions only after the deploy command has succeeded.
    ledger_prefix = prefix + 'successful-deployments/'
    if apply:
        for revision_id in endpoint_ids:
            s3.put_object(Bucket=bucket, Key=ledger_prefix + revision_id + '.json',
                          Body=json.dumps({'revisionId': revision_id}).encode(), ContentType='application/json')
    active_ids = {r['revisionId'] for r in refs}
    recorded = set()
    stale_ledger_keys = []
    for page in s3.get_paginator('list_objects_v2').paginate(Bucket=bucket, Prefix=ledger_prefix):
        for obj in page.get('Contents', []):
            body = s3.get_object(Bucket=bucket, Key=obj['Key'])['Body']
            try:
                rev_id = json.loads(body.read())['revisionId']
            finally:
                body.close()
            if rev_id in active_ids or rev_id in endpoint_ids:
                recorded.add(rev_id)
            else:
                stale_ledger_keys.append(obj['Key'])
    refs = [r for r in refs if r['revisionId'] in recorded or r['revisionId'] in endpoint_ids]
    versions = [v for p in s3.get_paginator('list_object_versions').paginate(Bucket=bucket, Prefix=prefix) for v in p.get('Versions', [])]
    available = {(v['Key'], v['VersionId']) for v in versions}
    protected = sorted(refs, key=lambda r:r['createdAt'], reverse=True)[:3]
    protected += [r for r in refs if r['revisionId'] in endpoint_ids]
    if any((r['key'], r['versionId']) not in available for r in protected):
        raise RuntimeError('A retained package is missing; cleanup stopped')
    remove = candidates(refs, versions, endpoint_ids, datetime.now(timezone.utc))
    for key, version in remove:
        if apply: s3.delete_object(Bucket=bucket, Key=key, VersionId=version)
        print(('Deleted ' if apply else 'Would delete ') + key + ' version ' + version)
    for ledger_key in stale_ledger_keys:
        if apply: s3.delete_object(Bucket=bucket, Key=ledger_key)
        print(('Deleted stale ledger ' if apply else 'Would delete stale ledger ') + ledger_key)
    print(f"{'Deleted' if apply else 'Eligible'}: {len(remove)} package versions; retained current endpoints, three recorded successful packages and packages under {RETENTION_DAYS} days old.")

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--profile', default=None)
    parser.add_argument('--region', default=DEFAULT_REGION)
    parser.add_argument('--function-name', default=FUNCTION)
    args = parser.parse_args()
    run(boto3.Session(profile_name=args.profile, region_name=args.region), args.apply, args.function_name)
