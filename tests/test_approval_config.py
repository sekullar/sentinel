import os
import tempfile
import unittest
from unittest import mock

from core import approval_config as ac
from core.agent.loop import requires_approval
from core.agent.tools import DESTRUCTIVE, READ, Tool, ToolResult


def _tool(name, risk=DESTRUCTIVE):
    return Tool(name, "x", {}, lambda a: ToolResult(True, "ok"), risk)


class ApprovalConfigTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.patch = mock.patch.object(ac, "_PATH", os.path.join(self.tmp.name, "skip.json"))
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def test_default_asks(self):
        self.assertTrue(requires_approval(_tool("request_shutdown"), {}))

    def test_optional_tool_can_skip(self):
        ac.set_skipped(["request_shutdown"])
        self.assertFalse(requires_approval(_tool("request_shutdown"), {}))

    def test_tainted_always_asks(self):
        ac.set_skipped(["request_shutdown"])
        self.assertTrue(requires_approval(_tool("request_shutdown"), {}, tainted=True))

    def test_non_optional_cannot_skip(self):
        ac.set_skipped(["run_terminal", "request_shutdown"])
        self.assertEqual(ac.get_skipped(), {"request_shutdown"})
        self.assertTrue(requires_approval(_tool("run_terminal"), {}))


if __name__ == "__main__":
    unittest.main()
