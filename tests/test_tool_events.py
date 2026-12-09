import unittest

from core.agent import tools
from core.agent.tools import Tool, ToolRegistry, ToolResult, READ


class ToolEventsTest(unittest.TestCase):
    def test_start_end_events_without_args(self):
        events = []
        tools.add_listener(events.append)
        try:
            reg = ToolRegistry().add(Tool("ping", "x", {}, lambda a: ToolResult(True, data="gizli çıktı"), READ))
            res = reg.run("ping", {"secret": "123"})
        finally:
            tools._listeners.remove(events.append) if events.append in tools._listeners else None
        self.assertTrue(res.ok)
        mine = [e for e in events if e["name"] == "ping"]
        self.assertEqual([e["state"] for e in mine], ["start", "end"])
        self.assertTrue(mine[1]["ok"])
        self.assertNotIn("gizli", str(mine))

    def test_listener_error_does_not_break_tool(self):
        def bad(_):
            raise RuntimeError("x")
        tools.add_listener(bad)
        try:
            reg = ToolRegistry().add(Tool("ok", "x", {}, lambda a: ToolResult(True, data="1"), READ))
            self.assertTrue(reg.run("ok", {}).ok)
        finally:
            tools._listeners.remove(bad)


if __name__ == "__main__":
    unittest.main()
