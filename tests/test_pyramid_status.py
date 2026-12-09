import os
import tempfile
import unittest
from unittest import mock

from core import pyramid_plugin as pp

MISSING = os.path.join(tempfile.gettempdir(), "yok-mcp.js")


class PyramidStatusTest(unittest.TestCase):
    def test_not_found(self):
        with mock.patch.object(pp, "SERVER", MISSING):
            self.assertEqual(pp.status()["state"], "not_found")

    def test_no_node(self):
        with tempfile.TemporaryDirectory() as d:
            srv = os.path.join(d, "mcp.js")
            open(srv, "w").write("")
            with mock.patch.object(pp, "SERVER", srv), mock.patch("shutil.which", return_value=None):
                self.assertEqual(pp.status()["state"], "no_node")

    def test_no_notes_dir_then_ready(self):
        with tempfile.TemporaryDirectory() as d:
            srv = os.path.join(d, "mcp.js")
            open(srv, "w").write("")
            with mock.patch.object(pp, "SERVER", srv), mock.patch("shutil.which", return_value="node"):
                with mock.patch.dict(os.environ, {"PYRAMID_NOTES_DIR": os.path.join(d, "yok")}):
                    self.assertEqual(pp.status()["state"], "no_notes_dir")
                with mock.patch.dict(os.environ, {"PYRAMID_NOTES_DIR": d}):
                    self.assertEqual(pp.status()["state"], "ready")

    def test_tools_follow_install_without_restart(self):
        with tempfile.TemporaryDirectory() as d:
            srv = os.path.join(d, "mcp.js")
            with mock.patch.object(pp, "SERVER", srv), mock.patch("shutil.which", return_value="node"), \
                 mock.patch.dict(os.environ, {"PYRAMID_NOTES_DIR": d}):
                self.assertEqual([t.name for t in pp.agent_tools()], ["pyramid_durum"])
                open(srv, "w").write("")  # "kuruldu"
                names = [t.name for t in pp.agent_tools()]
                self.assertIn("pyramid_ara", names)
                self.assertEqual(len(names), 16)

    def test_call_unavailable_tells_user(self):
        with mock.patch.object(pp, "SERVER", MISSING):
            res = pp.call("notes_search", {"query": "x"})
        self.assertFalse(res.ok)
        self.assertIn("not alamıyorum", res.error)

    def test_failed_start_is_not_remembered_forever(self):
        with tempfile.TemporaryDirectory() as d:
            srv = os.path.join(d, "mcp.js")
            open(srv, "w").write("")
            with mock.patch.object(pp, "SERVER", srv), mock.patch("shutil.which", return_value="node"), \
                 mock.patch.dict(os.environ, {"PYRAMID_NOTES_DIR": d}):
                pp._last_failure["detail"] = "eski hata"
                self.assertEqual(pp.status()["state"], "server_failed")
                pp._last_failure["detail"] = ""
                self.assertEqual(pp.status()["state"], "ready")


if __name__ == "__main__":
    unittest.main()
