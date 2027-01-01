import json
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path

import jsonschema
import yaml

from build import build
from examples.invoice_callback import handler
from monitor.model import digest, update
from monitor.profiles import load


class Portability(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        shutil.copytree("examples", self.path / "examples")
        self.registry = self.path / "examples/registry.yaml"
        self.profile = self.path / "examples/invoices.yaml"

    def change(self, path, fn):
        data = yaml.safe_load(path.read_text())
        fn(data)
        path.write_text(yaml.safe_dump(data))

    def test_no_application_code_in_artifact(self):
        initial = build(self.registry, self.path)
        with zipfile.ZipFile(self.path / "checker.zip") as package:
            self.assertIn("monitor/handler.py", package.namelist())
            for n in package.namelist():
                self.assertTrue(n.startswith("monitor/"))
                self.assertNotIn(b"invoice", package.read(n).lower())
        self.change(self.profile, lambda p: p.update(interval_minutes=20))
        changed = build(self.registry, self.path)
        self.change(self.registry, lambda r: r["profiles"].pop(0))
        single = build(self.registry, self.path)
        self.assertEqual(initial["checker.zip"], changed["checker.zip"])
        self.assertEqual(initial["checker.zip"], single["checker.zip"])
        self.assertEqual(
            len({k["registry.json"] for k in [initial, changed, single]}), 3
        )
        stack = (self.path / "stack.json").read_text()
        self.assertNotIn("invoice-health", stack)
        self.assertNotIn("FinanceAlerts", stack)
        policy = json.loads(stack)["Resources"]["RuntimeRole"]["Properties"][
            "Policies"
        ][0]
        self.assertNotIn("lambda:InvokeFunction", json.dumps(policy))
        self.assertEqual(stack.count("AWS::CloudWatch::Alarm"), 1)

    def test_contract_schema(self):
        schema = json.loads(Path("schemas/observation.json").read_text())
        jsonschema.validate(
            handler(
                {"check_ids": ["overdue", "reconciliation"], "scheduled_at": 300}, None
            ),
            schema,
        )

    def test_reject_invalid_profiles(self):
        original = self.profile.read_text()
        for edit in [
            lambda p: p.update(app_id="other"),
            lambda p: p.update(destination="operations"),
            lambda p: p.update(interval_minutes=2),
            lambda p: p["checks"][0].update(target="backlog"),
            lambda p: p["checks"][0]["results"].append({"id": "overdue"}),
            lambda p: p["checks"][0]["results"][0].update(
                critical_gte=4, warning_gte=8
            ),
        ]:
            self.profile.write_text(original)
            self.change(self.profile, edit)
            with self.assertRaises((ValueError, jsonschema.ValidationError)):
                load(self.registry)

    def test_no_unqualified_callback(self):
        self.change(
            self.registry,
            lambda r: r["targets"]["invoices"].update(
                arn="arn:aws:lambda:ap-southeast-2:111122223333:function:invoice-health"
            ),
        )
        with self.assertRaises(ValueError):
            load(self.registry)

    def test_duplicate_yaml_key(self):
        self.profile.write_text(self.profile.read_text() + "environment: other\n")
        with self.assertRaises(ValueError):
            load(self.registry)

    def test_reminders_and_no_false_clear(self):
        p = load(self.registry)["profiles"][0]
        rule = p["checks"][0]["results"][0]
        state = {}

        def observe(status, now, **kw):
            changes = update(
                state,
                rule,
                dict(status=status, observed_at=now, message="fixture", **kw),
                now,
            )
            return digest(p, {"overdue": state}, changes, now)

        self.assertIn("WARNING", observe("WARNING", 0)["subject"])
        self.assertIsNone(observe("IDLE", 60))
        self.assertIsNone(observe("UNKNOWN", 120))
        self.assertIsNone(observe("WARNING", 86399))
        self.assertIn("reminder", observe("WARNING", 86400)["message"])
        self.assertIn(
            "CRITICAL", observe("CRITICAL", 86500, event_id="event1")["subject"]
        )
        self.assertIsNone(observe("OK", 86600, event_id="event1"))
        self.assertIn("RECOVERED", observe("OK", 86700)["subject"])
