import os
import pathlib
import textwrap
import types
import unittest
from unittest.mock import MagicMock, patch


class CheckerTests(unittest.TestCase):
    def setUp(self):
        template = pathlib.Path('infrastructure.yaml').read_text(encoding='utf-8')
        block = template.split('  CollectorChecker:\n', 1)[1].split('  CheckerLogs:\n', 1)[0]
        source = textwrap.dedent(block.split('        ZipFile: |\n', 1)[1])
        self.db = MagicMock()
        self.invoker = MagicMock()
        boto = types.SimpleNamespace(client=lambda service: self.db if service == 'dynamodb' else self.invoker)
        self.env = patch.dict(os.environ, {'DEMAND_TABLE': 'demand', 'COLLECTOR_FUNCTION': 'collector'})
        self.env.start()
        self.addCleanup(self.env.stop)
        with patch.dict('sys.modules', {'boto3': boto}):
            self.module = {}
            exec(compile(source, 'checker', 'exec'), self.module)

    def test_idle_and_boundary_do_not_invoke(self):
        for last in (None, 700):
            self.db.get_item.return_value = {'Item': {} if last is None else {'lastActive': {'N': str(last)}}}
            with patch('time.time', return_value=1000):
                self.assertEqual(self.module['handler']({}, None)['status'], 'idle')
        self.invoker.invoke.assert_not_called()
        self.assertTrue(self.db.get_item.call_args.kwargs['ConsistentRead'])

    def test_active_invokes_collector_asynchronously(self):
        self.db.get_item.return_value = {'Item': {'lastActive': {'N': '701'}}}
        with patch('time.time', return_value=1000):
            self.assertEqual(self.module['handler']({}, None)['status'], 'invoked')
        self.invoker.invoke.assert_called_once_with(FunctionName='collector', InvocationType='Event', Payload=b'{}')

    def test_read_failure_is_visible(self):
        self.db.get_item.side_effect = RuntimeError('unavailable')
        with self.assertRaises(RuntimeError):
            self.module['handler']({}, None)

    def test_invoke_failure_is_visible(self):
        self.db.get_item.return_value = {'Item': {'lastActive': {'N': '999'}}}
        self.invoker.invoke.side_effect = RuntimeError('unavailable')
        with patch('time.time', return_value=1000), self.assertRaises(RuntimeError):
            self.module['handler']({}, None)

if __name__ == '__main__':
    unittest.main()
