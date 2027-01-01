import hashlib
import json
import os
import time
import unittest
from datetime import UTC
from io import BytesIO
from unittest.mock import Mock, patch

import boto3
from moto import mock_aws

from examples.invoice_callback import handler as callback
from monitor import handler
from monitor.profiles import load
from monitor.runtime import Store, run


class Runtime(unittest.TestCase):
    def setUp(self):
        mock = mock_aws()
        mock.start()
        self.addCleanup(mock.stop)
        self.session = boto3.Session(region_name="us-east-1")
        self.db = self.session.client("dynamodb")
        self.db.create_table(
            TableName="health",
            BillingMode="PAY_PER_REQUEST",
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}],
        )
        self.store = Store(self.db, "health")
        self.reg = load("examples/registry.yaml")
        p = self.reg["profiles"][0]
        q = json.loads(json.dumps(p))
        q.update(app_id="other", destination="operations")
        self.reg["profiles"] = [p, q]
        self.sns = Mock()
        self.sns.publish.return_value = {"MessageId": "test"}
        self.cw = Mock()
        self.fn = Mock()
        self.fn.invoke.side_effect = self.invoke
        self.balanced = False
        self.ok = False
        self.client = lambda name, timeout: {
            "lambda": self.fn,
            "cloudwatch": self.cw,
            "sns": self.sns,
            "dynamodb": self.db,
        }[name]

    def invoke(self, **kw):
        response = callback(json.loads(kw["Payload"]), None)
        response["cursor"] = "next"
        if not self.balanced:
            response["checks"][1]["status"] = "CRITICAL"
        if self.ok:
            response["checks"][0]["status"] = "OK"
        return {"Payload": BytesIO(json.dumps(response).encode()), "StatusCode": 200}

    def tick(self, t, mode="live"):
        return run(
            self.reg,
            t,
            "stack",
            mode,
            "v1",
            "operators",
            self.store,
            self.client,
            time.monotonic() + 60,
        )

    def test_isolation_recovery_duplicate_and_cursor(self):
        self.tick(300)
        self.assertEqual(self.sns.publish.call_count, 2)
        first, second = [x.kwargs for x in self.sns.publish.call_args_list]
        self.assertEqual(first["TopicArn"], self.reg["destinations"]["finance"])
        self.assertEqual(second["TopicArn"], "operators")
        self.assertNotIn("invoices / demo", second["Message"])
        self.assertIn("2 open", first["Subject"])
        self.tick(300)
        self.tick(0)
        self.assertEqual(self.fn.invoke.call_count, 2)
        self.balanced = self.ok = True
        self.tick(600)
        self.assertEqual(
            json.loads(self.fn.invoke.call_args.kwargs["Payload"])["cursor"], "next"
        )
        self.assertIn("1 open", self.sns.publish.call_args.kwargs["Subject"])
        self.tick(900)
        self.assertIn("RECOVERED", self.sns.publish.call_args.kwargs["Subject"])
        self.tick(1200)
        self.assertEqual(self.sns.publish.call_count, 6)

    def test_shadow_has_distinct_state(self):
        self.tick(300, "shadow")
        self.sns.publish.assert_not_called()
        self.assertEqual(
            self.cw.put_metric_data.call_args.kwargs["MetricData"][0]["Dimensions"][1][
                "Value"
            ],
            "shadow",
        )
        self.tick(300)
        self.assertEqual(self.sns.publish.call_count, 2)

    def test_timeout_then_unknown_and_recovery(self):
        count = 0

        def invoke(**kw):
            nonlocal count
            count += 1
            if count in (1, 3):
                raise TimeoutError("private details")
            return self.invoke(**kw)

        self.fn.invoke.side_effect = invoke
        self.tick(300)
        self.assertEqual(self.sns.publish.call_args.kwargs["TopicArn"], "operators")
        self.tick(600)
        self.assertIn("UNKNOWN", self.sns.publish.call_args.kwargs["Message"])
        self.assertNotIn("private", self.sns.publish.call_args.kwargs["Message"])
        self.tick(900)
        self.assertIn("evidence restored", self.sns.publish.call_args.kwargs["Message"])

    def test_outbox_retries_after_crash_without_repoll(self):
        self.reg["profiles"] = self.reg["profiles"][:1]
        self.sns.publish.side_effect = TimeoutError()
        with patch("monitor.runtime.time.time", return_value=1000):
            with self.assertRaises(RuntimeError):
                self.tick(300)
            with self.assertRaises(RuntimeError):
                self.tick(300)
        self.cw.put_metric_data.assert_not_called()
        self.sns.publish.side_effect = None
        self.tick(300)
        self.assertEqual(self.fn.invoke.call_count, 1)
        self.assertEqual(
            self.sns.publish.call_args_list[0], self.sns.publish.call_args_list[1]
        )
        self.cw.put_metric_data.assert_called_once()

    def test_concurrent_write_rejected(self):
        first = self.store.get("a")
        second = self.store.get("a")
        self.store.save("a", first)
        with self.assertRaises(self.db.exceptions.ConditionalCheckFailedException):
            self.store.save("a", second)

    def test_storage_failure_no_heartbeat(self):
        with (
            patch.object(self.store, "save", side_effect=RuntimeError()),
            self.assertRaises(RuntimeError),
        ):
            self.tick(300)
        self.cw.put_metric_data.assert_not_called()

    def test_handler_with_simulated_aws(self):
        from datetime import datetime

        s3 = self.session.client("s3")
        s3.create_bucket(Bucket="monitor-artifacts")
        raw = json.dumps(self.reg).encode()
        key = hashlib.sha256(raw).hexdigest() + ".json"
        s3.put_object(Bucket="monitor-artifacts", Key=key, Body=raw)
        env = {
            "BUCKET": "monitor-artifacts",
            "REGISTRY": key,
            "TABLE": "health",
            "MODE": "shadow",
            "TOPIC": "operators",
            "SCOPE": "stack",
        }
        ctx = Mock()
        ctx.get_remaining_time_in_millis.return_value = 240000
        with (
            patch.dict(os.environ, env),
            patch.object(
                handler,
                "client",
                side_effect=lambda n, t: s3 if n == "s3" else self.client(n, t),
            ),
        ):
            result = handler.handler(
                {"scheduled_at": datetime.now(UTC).isoformat()}, ctx
            )
            self.assertEqual(result, {"completed": 2})
            self.sns.publish.assert_not_called()
            s3.put_object(Bucket="monitor-artifacts", Key=key, Body=b"{}")
            with self.assertRaises(ValueError):
                handler.handler({"scheduled_at": datetime.now(UTC).isoformat()}, ctx)
