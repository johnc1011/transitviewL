"""Provision CloudWatch log metric filters consumed by StandaloneHealth."""
import argparse
import json
from pathlib import Path
import boto3
from botocore.exceptions import ClientError

_CONFIG = json.loads((Path(__file__).resolve().parent.parent / 'transitview.config.json').read_text(encoding='utf-8'))
NS = _CONFIG['deployment']['metricNamespace']
LOG_RETENTION_DAYS = _CONFIG['deployment']['logRetentionDays']
DEFAULT_FUNCTION = _CONFIG['deployment']['defaultStackName']


def _ensure_log_group(logs, group):
    try:
        logs.create_log_group(logGroupName=group)
    except ClientError as error:
        if error.response.get('Error', {}).get('Code') != 'ResourceAlreadyExistsException':
            raise
    logs.put_retention_policy(logGroupName=group, retentionInDays=LOG_RETENTION_DAYS)


def filters(logs, refresh, function_name=DEFAULT_FUNCTION):
    web_log_group = f'/aws/lambda/web/{function_name}'
    _ensure_log_group(logs, web_log_group)
    for group, name, pattern, metric, value in [
        ('/aws/lambda/' + refresh, 'Size', '{ $.event = "timetable_size" }', 'SizeMiB', '$.size'),
        (web_log_group, 'Mismatch', '"TransitForecastMismatch"', 'ForecastMismatch', '1'),
        (web_log_group, 'Matched', '"TransitForecastMatched"', 'ForecastMismatch', '0'),
    ]:
        logs.put_metric_filter(
            logGroupName=group,
            filterName='TransitView' + name,
            filterPattern=pattern,
            metricTransformations=[
                dict(metricNamespace=NS, metricName=metric, metricValue=value)
            ],
        )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('refresh', help='Physical name of the Refresh Lambda function')
    parser.add_argument('--function-name', default=DEFAULT_FUNCTION, help='Lambda Web Function name')
    parser.add_argument('--region', default=None, help='AWS region')
    parser.add_argument('--profile', default=None, help='Optional AWS CLI profile')
    args = parser.parse_args()
    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    filters(session.client('logs'), args.refresh, args.function_name)
