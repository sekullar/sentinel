import json
import os
import tempfile
import unittest

from core import plugin_secrets as ps


class PluginSecretsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._old = ps.SETTINGS_FILE
        ps.SETTINGS_FILE = os.path.join(self.tmp, "plugin_settings.json")
        for k in ps.FIELDS:
            os.environ.pop(k, None)

    def tearDown(self):
        ps.SETTINGS_FILE = self._old
        for k in ps.FIELDS:
            os.environ.pop(k, None)

    def test_whitelist(self):
        with self.assertRaises(ValueError):
            ps.save({"EVIL": "x"}, [])
        with self.assertRaises(ValueError):
            ps.save({}, ["PATH"])

    def test_secret_returned_for_gui(self):
        ps.save({"BRAVE_API_KEY": "FAKE-KEY-123456789"}, [])
        f = {x["key"]: x for x in ps.describe()["fields"]}["BRAVE_API_KEY"]
        self.assertEqual(f["value"], "FAKE-KEY-123456789")
        self.assertTrue(f["set"])
        self.assertTrue(f["preview"].endswith("6789"))

    def test_nonsecret_returned(self):
        ps.save({"SPOTIPY_CLIENT_ID": "abc"}, [])
        f = {x["key"]: x for x in ps.describe()["fields"]}["SPOTIPY_CLIENT_ID"]
        self.assertEqual(f["value"], "abc")

    def test_empty_keeps_and_clear_deletes(self):
        ps.save({"BRAVE_API_KEY": "FAKE-KEY-123456789"}, [])
        ps.save({"BRAVE_API_KEY": ""}, [])
        self.assertEqual(os.environ["BRAVE_API_KEY"], "FAKE-KEY-123456789")
        ps.save({}, ["BRAVE_API_KEY"])
        self.assertNotIn("BRAVE_API_KEY", os.environ)
        self.assertFalse({x["key"]: x for x in ps.describe()["fields"]}["BRAVE_API_KEY"]["set"])

    def test_apply_priority_and_env_untouched(self):
        ps.save({"HF_TOKEN": "FAKE-HF-0000"}, [])
        os.environ["HF_TOKEN"] = "other"
        os.environ["SD_CLI_PATH"] = "keep"
        ps.apply_to_environ()
        self.assertEqual(os.environ["HF_TOKEN"], "FAKE-HF-0000")
        self.assertEqual(os.environ["SD_CLI_PATH"], "keep")

    def test_corrupt_file(self):
        with open(ps.SETTINGS_FILE, "w") as fh:
            fh.write("{bozuk")
        self.assertEqual(ps.describe()["fields"][0]["set"], False)
        ps.apply_to_environ()

    def test_validation_restart_and_warning(self):
        with self.assertRaises(ValueError):
            ps.save({"BRAVE_API_KEY": "a\nb"}, [])
        r = ps.save({"TELEGRAM_TOKEN": "FAKE:TOKEN-1234", "SD_MODELS_DIR": os.path.join(self.tmp, "yok")}, [])
        self.assertEqual(r["restart_required"], ["TELEGRAM_TOKEN"])
        self.assertIn("SD_MODELS_DIR", r["warnings"])


if __name__ == "__main__":
    unittest.main()
