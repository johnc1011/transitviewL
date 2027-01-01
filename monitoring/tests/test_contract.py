import json
import unittest
from io import BytesIO
from unittest.mock import Mock

from examples.invoice_callback import handler
from monitor.profiles import load
from monitor.readers import read


class Contract(unittest.TestCase):
    def test_custom_callback(self):
        reg = load("examples/registry.yaml")
        profile = reg["profiles"][0]
        client = Mock()

        def invoke(**kw):
            self.assertTrue(kw["FunctionName"].endswith(":stable"))
            self.assertEqual(kw["InvocationType"], "RequestResponse")
            response = handler(json.loads(kw["Payload"]), None)
            return {
                "Payload": BytesIO(json.dumps(response).encode()),
                "StatusCode": 200,
            }

        client.invoke.side_effect = invoke
        results, cursor = read(
            profile["checks"][0],
            reg["targets"]["invoices"],
            1800,
            None,
            lambda *args: client,
        )
        self.assertEqual([r["status"] for r in results], ["WARNING", "OK"])
        self.assertIsNone(cursor)
