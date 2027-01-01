"""Generate a local, git-ignored StandaloneHealth registry from a deployed TransitView stack."""
import argparse
import shutil
from pathlib import Path
import boto3
import yaml


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stack-name', default='transitview', help='TransitView CloudFormation stack name')
    parser.add_argument('--health-stack-name', default='StandaloneHealth', help='StandaloneHealth stack name')
    parser.add_argument('--region', required=True, help='AWS region where TransitView is deployed')
    parser.add_argument('--profile', default=None, help='Optional AWS CLI profile name')
    parser.add_argument('--out', default='monitoring/local', help='Output directory (git-ignored)')
    args = parser.parse_args()

    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    cfn = session.client('cloudformation')
    resources = cfn.describe_stack_resources(StackName=args.stack_name)['StackResources']
    by_logical = {r['LogicalResourceId']: r['PhysicalResourceId'] for r in resources}

    required = ('CollectorChecker', 'Collector', 'Refresh', 'CollectionDeadLetters', 'TransitData')
    missing = [k for k in required if k not in by_logical]
    if missing:
        raise SystemExit(f'Stack {args.stack_name} is missing expected resources: {", ".join(missing)}')

    template_dir = Path(__file__).resolve().parent / 'templates' / 'transitview'
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    for name in ('monitor.yaml', 'transitview.yaml'):
        shutil.copy2(template_dir / name, out_dir / name)

    registry = yaml.safe_load((template_dir / 'registry.yaml').read_text(encoding='utf-8'))
    targets = registry['targets']
    targets['checker']['function'] = f'{args.health_stack_name}-checker'
    targets['tv_checker']['function'] = by_logical['CollectorChecker']
    targets['tv_collector']['function'] = by_logical['Collector']
    targets['tv_refresh']['function'] = by_logical['Refresh']
    targets['tv_dlq']['url'] = by_logical['CollectionDeadLetters']
    targets['tv_rolling_manifest']['bucket'] = by_logical['TransitData']

    out_registry = out_dir / 'registry.yaml'
    out_registry.write_text(yaml.safe_dump(registry, sort_keys=False), encoding='utf-8')
    print(f'Wrote {out_registry} (git-ignored)')


if __name__ == '__main__':
    main()
