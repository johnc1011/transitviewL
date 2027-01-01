import json
import unittest
from datetime import UTC, datetime
from io import BytesIO
from unittest.mock import Mock, patch

from monitor.profiles import load
from monitor.readers import NoRedirect, read, validate_response


class Readers(unittest.TestCase):
    def setUp(self):
        reg = load("examples/registry.yaml")
        self.checks = {c["id"]: c for c in reg["profiles"][1]["checks"]}
        self.targets = reg["targets"]
        self.aws = Mock()

    def get(self, name):
        c = self.checks[name]
        return read(c, self.targets[c["target"]], 360000, None, lambda *a: self.aws)[0][
            0
        ]["status"]

    def test_metrics(self):
        self.aws.get_metric_statistics.return_value = {"Datapoints": []}
        self.assertEqual(self.get("errors"), "IDLE")
        self.assertEqual(self.get("throughput"), "UNKNOWN")
        self.aws.get_metric_statistics.return_value = {"Datapoints": [{"Sum": 1}]}
        self.assertEqual(self.get("errors"), "CRITICAL")
        self.assertEqual(self.get("throughput"), "OK")

    def test_queue(self):
        self.aws.get_queue_attributes.return_value = {
            "Attributes": {"ApproximateNumberOfMessages": "1"}
        }
        self.assertEqual(self.get("queue"), "CRITICAL")

    def test_object(self):
        self.aws.head_object.return_value = {
            "LastModified": datetime.fromtimestamp(360000 - 26 * 3600, UTC),
            "ContentLength": 256,
        }
        self.assertEqual(self.get("file"), "CRITICAL")
        self.checks["file"].update(measure="size_bytes", critical_gte=257)
        self.assertEqual(self.get("file"), "OK")

    def test_http(self):
        self.assertIsNone(NoRedirect().redirect_request(None))
        with patch("monitor.readers.build_opener") as opener:
            for value, status in [("ok", "OK"), ("bad", "CRITICAL")]:
                res = BytesIO(json.dumps({"status": value}).encode())
                res.status = 200
                opener.return_value.open.return_value = res
                self.assertEqual(self.get("web"), status)

    def test_invalid_results(self):
        row = {"id": "test", "observed_at": 100, "status": "OK", "message": "Good"}
        for change in [
            {"complete": False},
            {"schema_version": 2},
            {"checks": [row, row]},
            {"checks": []},
            *[
                {"checks": [dict(row, **edit)]}
                for edit in [
                    {"id": "other"},
                    {"observed_at": 0},
                    {"observed_at": 999},
                    {"status": "bad"},
                    {"value": True},
                    {"message": "abc\nbad"},
                    {"destination": "evil"},
                ]
            ],
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_response(
                    {
                        "schema_version": 1,
                        "complete": True,
                        "checks": [row],
                        **change,
                    },
                    [{"id": "test"}],
                    50,
                    100,
                )

    def test_lambda_errors_and_limit(self):
        c = load("examples/registry.yaml")["profiles"][0]["checks"][0]
        for val in [{"FunctionError": "Handled"}, {"StatusCode": 200}]:
            self.aws.invoke.return_value = dict(val, Payload=BytesIO(b"x" * 65537))
            with self.assertRaises(ValueError):
                read(c, self.targets["invoices"], 600, None, lambda *a: self.aws)
