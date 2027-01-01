"""Generate a local, git-ignored StandaloneHealth registry from a deployed TransitView stack."""
import argparse
import json
import shutil
from pathlib import Path
import boto3


def _load_app_config() -> dict:
    path = Path(__file__).resolve().parent.parent / 'transitview.config.json'
    if path.is_file():
        return json.loads(path.read_text(encoding='utf-8'))
    return {}


def main():
    import yaml
    app_cfg = _load_app_config()
    deploy_cfg = app_cfg.get('deployment', {})
    storage_cfg = app_cfg.get('storage', {})
    city_cfg = app_cfg.get('city', {})

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stack-name', default=deploy_cfg.get('defaultStackName', 'transitview'), help='TransitView CloudFormation stack name')
    parser.add_argument('--health-stack-name', default='StandaloneHealth', help='StandaloneHealth stack name')
    parser.add_argument('--region', default=deploy_cfg.get('defaultRegion'), required=not deploy_cfg.get('defaultRegion'), help='AWS region where TransitView is deployed')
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
    shutil.copy2(template_dir / 'monitor.yaml', out_dir / 'monitor.yaml')

    tv_profile = yaml.safe_load((template_dir / 'transitview.yaml').read_text(encoding='utf-8'))
    if city_cfg.get('timezone'):
        tv_profile['timezone'] = city_cfg['timezone']
    (out_dir / 'transitview.yaml').write_text(yaml.safe_dump(tv_profile, sort_keys=False), encoding='utf-8')

    registry = yaml.safe_load((template_dir / 'registry.yaml').read_text(encoding='utf-8'))
    targets = registry['targets']
    targets['checker']['function'] = f'{args.health_stack_name}-checker'
    targets['tv_checker']['function'] = by_logical['CollectorChecker']
    targets['tv_collector']['function'] = by_logical['Collector']
    targets['tv_refresh']['function'] = by_logical['Refresh']
    targets['tv_dlq']['url'] = by_logical['CollectionDeadLetters']
    targets['tv_rolling_manifest']['bucket'] = by_logical['TransitData']
    if storage_cfg.get('rollingPointerKey'):
        targets['tv_rolling_manifest']['key'] = storage_cfg['rollingPointerKey']
    if deploy_cfg.get('collectorMetricNamespace'):
        targets['tv_feed_problems']['namespace'] = deploy_cfg['collectorMetricNamespace']
    if deploy_cfg.get('metricNamespace'):
        for key in ('tv_size', 'tv_routes_problems', 'tv_forecast_mismatch'):
            targets[key]['namespace'] = deploy_cfg['metricNamespace']

    out_registry = out_dir / 'registry.yaml'
    out_registry.write_text(yaml.safe_dump(registry, sort_keys=False), encoding='utf-8')
    print(f'Wrote {out_registry} (git-ignored)')


if __name__ == '__main__':
    main()
