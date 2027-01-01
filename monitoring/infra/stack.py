"""Generate least-privilege IAM and a stack from an administrator-approved registry."""


def ref(name):
    return {"Ref": name}


def sub(text):
    return {"Fn::Sub": text}


def attr(name):
    return {"Fn::GetAtt": [name, "Arn"]}


def allow(action, resource):
    return {"Effect": "Allow", "Action": action, "Resource": resource}


def role(service, rules):
    trust = {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Principal": {"Service": service + ".amazonaws.com"},
                "Action": "sts:AssumeRole",
            }
        ],
    }
    return {
        "AssumeRolePolicyDocument": trust,
        "Policies": [
            {
                "PolicyName": "Health",
                "PolicyDocument": {"Version": "2012-10-17", "Statement": rules},
            }
        ],
    }


def template(reg, keys):
    resources = {}

    def add(name, kind, **props):
        resources[name] = {"Type": "AWS::" + kind, "Properties": props}

    params = {
        "Bucket": {"Type": "String"},
        "Mode": {
            "Type": "String",
            "Default": "shadow",
            "AllowedValues": ["shadow", "live"],
        },
        "Alarm": {"Type": "String", "Default": "off", "AllowedValues": ["off", "on"]},
        "OperatorTopic": {"Type": "String", "Default": ""},
    }
    conditions = {
        "CreateTopic": {"Fn::Equals": [ref("OperatorTopic"), ""]},
        "Live": {"Fn::Equals": [ref("Mode"), "live"]},
        "AlarmEnabled": {
            "Fn::And": [{"Condition": "Live"}, {"Fn::Equals": [ref("Alarm"), "on"]}]
        },
    }
    add("Alerts", "SNS::Topic")
    resources["Alerts"]["Condition"] = "CreateTopic"
    topic = {"Fn::If": ["CreateTopic", ref("Alerts"), ref("OperatorTopic")]}
    add(
        "State",
        "DynamoDB::Table",
        BillingMode="PAY_PER_REQUEST",
        KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}],
        AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}],
    )
    resources["State"].update(DeletionPolicy="Retain", UpdateReplacePolicy="Retain")
    scope = sub("${AWS::AccountId}/${AWS::Region}/${AWS::StackName}")
    add(
        "Logs",
        "Logs::LogGroup",
        LogGroupName=sub("/aws/lambda/${AWS::StackName}-checker"),
        RetentionInDays=7,
    )
    rules = [
        allow(["dynamodb:GetItem", "dynamodb:PutItem"], attr("State")),
        allow(["logs:CreateLogStream", "logs:PutLogEvents"], attr("Logs")),
        allow(
            "s3:GetObject",
            sub("arn:${AWS::Partition}:s3:::${Bucket}/" + keys["registry.json"]),
        ),
        dict(
            allow("cloudwatch:PutMetricData", "*"),
            Condition={"StringEquals": {"cloudwatch:namespace": "StandaloneHealth"}},
        ),
    ]
    targets = {c["target"] for p in reg["profiles"] for c in p["checks"]}
    if any(reg["targets"][n]["type"] in ("metric", "lambda_metric") for n in targets):
        rules.append(allow("cloudwatch:GetMetricStatistics", "*"))
    for name in sorted(targets):
        t = reg["targets"][name]
        if t["type"] == "callback":
            rules.append(allow("lambda:InvokeFunction", t["arn"]))
        if t["type"] == "sqs_depth":
            _, _, host, account, queue = t["url"].split("/")
            rules.append(
                allow(
                    "sqs:GetQueueAttributes",
                    f"arn:aws:sqs:{host.split('.')[1]}:{account}:{queue}",
                )
            )
        if t["type"] == "s3_object":
            rules.append(
                allow("s3:GetObject", f"arn:aws:s3:::{t['bucket']}/{t['key']}")
            )
    topics = sorted({reg["destinations"][p["destination"]] for p in reg["profiles"]})
    rules.append(
        {
            "Fn::If": [
                "Live",
                allow("sns:Publish", [topic if t == "stack" else t for t in topics]),
                ref("AWS::NoValue"),
            ]
        }
    )
    add("RuntimeRole", "IAM::Role", **role("lambda", rules))
    add(
        "Checker",
        "Lambda::Function",
        FunctionName=sub("${AWS::StackName}-checker"),
        Role=attr("RuntimeRole"),
        Runtime="python3.13",
        Handler="monitor.handler.handler",
        Timeout=240,
        MemorySize=256,
        ReservedConcurrentExecutions=1,
        Code={"S3Bucket": ref("Bucket"), "S3Key": keys["checker.zip"]},
        Environment={
            "Variables": {
                "TABLE": ref("State"),
                "SCOPE": scope,
                "MODE": ref("Mode"),
                "BUCKET": ref("Bucket"),
                "REGISTRY": keys["registry.json"],
                "TOPIC": topic,
            }
        },
    )
    resources["Checker"]["DependsOn"] = "Logs"
    add(
        "SchedulerRole",
        "IAM::Role",
        **role("scheduler", [allow("lambda:InvokeFunction", attr("Checker"))]),
    )
    add(
        "Schedule",
        "Scheduler::Schedule",
        FlexibleTimeWindow={"Mode": "OFF"},
        ScheduleExpression="cron(0/5 * * * ? *)",
        Target={
            "Arn": attr("Checker"),
            "RoleArn": attr("SchedulerRole"),
            "Input": '{"scheduled_at":"<aws.scheduler.scheduled-time>"}',
            "RetryPolicy": {"MaximumEventAgeInSeconds": 240, "MaximumRetryAttempts": 1},
        },
    )
    add(
        "Heartbeat",
        "CloudWatch::Alarm",
        Namespace="StandaloneHealth",
        MetricName="CompletedRun",
        Dimensions=[
            {"Name": "Stack", "Value": scope},
            {"Name": "Mode", "Value": "live"},
        ],
        Statistic="Sum",
        Period=300,
        EvaluationPeriods=3,
        Threshold=1,
        ComparisonOperator="LessThanThreshold",
        TreatMissingData="breaching",
        AlarmActions=[topic],
        OKActions=[topic],
    )
    resources["Heartbeat"]["Condition"] = "AlarmEnabled"
    return {
        "AWSTemplateFormatVersion": "2010-09-09",
        "Parameters": params,
        "Conditions": conditions,
        "Resources": resources,
        "Outputs": {
            "OperatorTopicArn": {"Value": topic},
            "CheckerName": {"Value": ref("Checker")},
        },
    }
