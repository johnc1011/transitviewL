# StandaloneHealth (Optional Email Alerting)

`StandaloneHealth` is an **optional** background monitor that checks your TransitView AWS stack every 5 minutes and emails you (via AWS SNS) if live feeds stop updating, daily timetables go stale, dead-letter queues pile up, or Lambda functions start throwing errors.

You do **not** need this to run TransitView — only set it up if you want automated health emails.

## Quick Start for TransitView

1. **Deploy TransitView first** (see [docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md)).
2. **Install the local monitoring tools:**
   ```powershell
   python -m pip install -r monitoring/requirements-dev.txt
   ```
3. **Generate your private, git-ignored config automatically from your deployed TransitView stack:**
   ```powershell
   python monitoring/generate_transitview_registry.py --stack-name transitview --region ap-northeast-1
   ```
4. **Stage the monitor in safe test ("shadow") mode first** (it runs all checks and writes logs, but does **not** send emails yet; set `$env:AWS_PROFILE` first if using a named AWS profile):
   ```powershell
   .\monitoring\release.ps1 -Registry monitoring\local\registry.yaml -Stage -Bucket <your-artifact-bucket> -Region ap-northeast-1
   ```
   This prepares a CloudFormation **change set** (a preview of what AWS will create) without running it yet. Review and execute it in the AWS Console under **CloudFormation → StandaloneHealth → Change sets**.
5. **Turn on live emails:** In the AWS Console under **SNS**, subscribe your email address to the topic `StandaloneHealth` created, click the confirmation link AWS emails you, and re-run step 4 with `-Mode live -Alarm on`.

---

*`StandaloneHealth` is a self-contained, reusable checker. The files under `examples/` and `demo.py` are synthetic demo fixtures used by the offline unit tests (`python -m unittest discover -s tests -v`).*

<details>
<summary><strong>Advanced Reference: StandaloneHealth Architecture, Callback Contract &amp; Generic Examples</strong></summary>

## Standalone Lambda Health Checker

Run a shared checker on a five-minute schedule. Each application supplies a YAML profile and can implement its own read-only health-check callback in any Lambda runtime. A callback can return several independent results. The monitor owns incident history, escalation, reminders, recovery, notification delivery and one optional heartbeat alarm per stack.

## Try it locally

Use Python 3.13 and PowerShell from this directory. No AWS account is needed for the demo, tests or build.

~~~powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements-dev.txt
python demo.py
python -m unittest discover -s tests -v
.\release.ps1 -Registry examples/registry.yaml
~~~

The demo calls [the sample callback](examples/invoice_callback.py) locally with synthetic data. It prints a warning and a recovery over three scheduled runs. It does not send email. The tests deliberately simulate reader and delivery failures.

## Add an application

1. Copy [examples](examples) to the ignored local directory. Replace all sample resources. Start with a single profile if preferred. The deployment owner controls the registry, including the binding of file, app ID, environment, allowed targets and notification destination. Keep a separate registry for each region and trust boundary.
2. For built-in checks follow [export.yaml](examples/export.yaml). For custom logic use [invoices.yaml](examples/invoices.yaml). Deploy the callback separately under a named alias with its own read-only permissions. Register that alias ARN under targets. Never point it at a production business handler.
3. Set a stable ID for each result, unique within its application and environment. Changes to thresholds retain incident history. Removing a rule retires its history on the next run. Review open incidents and pending deliveries before removing or renaming targets.
4. Build again. The registry and IAM bindings can change independently of the checker ZIP. Update the stack configuration to select the new registry. Preserve the previous template and artifact keys for rollback.

The registry must be trusted, reviewed deployment input. Use literal, approved HTTPS origins with stable DNS. Never include credentials, query tokens or private data. Restrict outbound access separately if the trust boundary requires it. Use separate stacks for applications that cannot safely share an execution role.

## Callback contract

The event contains schema_version 1, scheduled_at, window_start, window_end (UTC epoch seconds), check_ids and cursor. The cursor starts as null. Return a JSON object directly. HTTP response wrappers are invalid.

~~~json
{
  "schema_version": 1,
  "complete": true,
  "checks": [
    {"id":"overdue","status":"WARNING","message":"Overdue invoices","value":9,"observed_at":1800000000},
    {"id":"reconciliation","status":"OK","message":"Balanced","observed_at":1800000000}
  ]
}
~~~

Use actual observation timestamps. Return exactly one result per requested ID. Valid statuses are OK, WARNING, CRITICAL, UNKNOWN and IDLE. A numeric rule in the profile evaluates the supplied value in place of a callback severity for eligible evidence. To let the callback decide severity, omit thresholds. Optional samples and min_samples can exclude small samples. Use a unique event_id only for discrete events. The checker remembers the last 24 IDs per result. A complete response can return an opaque cursor of up to 512 characters. Omission resets the cursor. A rejected or incomplete response preserves the old cursor.

Keep the response within 64 KiB. Only return safe, short messages suitable for email. The service rejects malformed evidence and unexpected routing fields. It cannot detect every kind of sensitive text. Application owners are responsible for redaction. See [response schema](schemas/observation.json) and [profile schema](schemas/profile.json).

## Rules

| Type | Configuration |
| --- | --- |
| lambda_metric | Errors, Invocations, Duration or Throttles for an approved function. Specify the appropriate statistic, for example Maximum for duration in milliseconds. |
| metric | Namespace, metric name and dimensions in the registry. Use a single window, with Sum as the default statistic. |
| sqs_depth | Approximate visible message count from a regional queue URL. |
| s3_object | Select age_hours, size_bytes or exists. Missing keys reported as 404 are critical. Permission failures are unknown. |
| https | Fixed HTTPS GET, default 200, optional top-level JSON fields. Redirects are not followed. |
| callback | One synchronous invocation per group. Declare independent results, thresholds and actions under results. |

Set interval_minutes on the profile or check in multiples of five, aligned to UTC epoch slots. Choose warning_gte and critical_gte for upper bounds or warning_lte and critical_lte for lower bounds. Metric missing policies are unknown, idle, critical and zero. Choose idle for genuinely optional work. Use window_minutes to adjust the query window. For source-specific ingestion delays and multi-bucket rules, implement the calculation in the callback.

fail_after and recover_after default to one sample. Two consecutive unreadable results generate an evidence warning. Idle and unknown results never clear an existing fault. The default reminder interval is 1,440 minutes. The checker consolidates changes by application and environment, includes remaining open problems and suppresses unchanged results. Application schedules and alarms are independent of the lifecycle of target stacks.

## Future AWS rollout

The offline build creates .build/checker.zip, registry.json, keys.json and stack.json. The runtime uses Python's standard library and the Lambda runtime's boto3. Only the build needs YAML and jsonschema. The generated template scopes service permissions to configured targets where possible. CloudWatch metric reads use a wildcard. Provision a private same-region artifact bucket with restricted writes. The examples contain fictional resource identifiers.

- Run release.ps1 with your local registry. Add -Stage -Bucket BUCKET -Region REGION only to upload artifacts and prepare an unexecuted CloudFormation change set. Review the account, region, template, resource names, permissions and recipients before executing it separately. Keep all supplied targets and topics in the deployment account and region.
- Defaults are shadow mode and alarm off. Shadow still invokes callbacks and probes, so use safe targets. It records isolated state and logs changes without SNS publish permission. Use the stack-created topic or pass -OperatorTopic with an existing SNS topic ARN. Confirm the email subscription separately. The destination alias stack resolves to the operator topic. The stack does not manage existing subscriptions.
- Observe at least 72 hours in shadow, test with two applications and simulate downtime in a sandbox. Allow for cost from S3, DynamoDB, API calls, notifications, CloudWatch metrics, logs and the monitored callbacks. Measure worst-case timings before adding apps. The 240-second checker uses one reserved concurrency slot. Review the conservative registry budget against real latency.
- Stage again with -Mode live and the same bucket, region, stack and topic settings. Verify completed live runs and actual email receipt. Then include -Alarm on for the independent heartbeat. Always pass the intended mode and alarm settings on future updates. Test missed runs and recovery in isolation. Never disable a shared production schedule for testing.
- The heartbeat expects a completed live run every five minutes and treats three missing periods as a monitor failure. Monitor failures include unavailable state and failed SNS publishing. A detected application problem counts as a completed check. Verify inbox delivery periodically since SNS acceptance alone cannot prove receipt.
- State is scoped by stack, account, region, mode, app and environment. A conditional DynamoDB write stores incident state and up to eight pending digests together. Failed deliveries retry oldest first on later invocations. A crash after publishing can duplicate a message with the same reference. Inspect the retained table and delivery permissions before changing destinations. Resolve a blocked backlog before it reaches the cap.
- Restore a known-good registry and previous stack configuration to roll back. Drain pending messages first. Removing the stack retains DynamoDB state for recovery and does not delete external topics, callbacks or the artifact bucket. A new stack does not automatically reattach a retained table.

</details>
