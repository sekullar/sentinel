import os
import tempfile
import unittest
from unittest import mock

from core import gmail_auth, plugin_secrets


class GmailAuthTest(unittest.TestCase):
    def test_client_config_from_env(self):
        with mock.patch.dict(os.environ, {"GOOGLE_CLIENT_ID": "id", "GOOGLE_CLIENT_SECRET": "sec"}):
            cfg = gmail_auth.client_config()
        self.assertEqual(cfg["installed"]["client_id"], "id")
        self.assertEqual(cfg["installed"]["client_secret"], "sec")

    def test_login_requires_config(self):
        with mock.patch.object(gmail_auth, "client_config", return_value=None):
            self.assertEqual(gmail_auth.start_login(), {"ok": False, "code": "not_configured"})

    def _patched(self, d):
        return mock.patch.multiple(gmail_auth, ACCOUNTS_DIR=d, _LEGACY_TOKENS=(os.path.join(d, "none.json"),))

    def _fake(self, d, email):
        import json
        open(os.path.join(d, email + ".json"), "w").write(json.dumps({"sentinel_email": email}))

    def test_status_without_accounts(self):
        with tempfile.TemporaryDirectory() as d, self._patched(d),              mock.patch.object(gmail_auth, "client_config", return_value=None):
            st = gmail_auth.status()
        self.assertFalse(st["connected"])
        self.assertEqual(st["accounts"], [])
        self.assertEqual(st["max"], 3)
        self.assertEqual(set(st), {"configured", "max", "accounts", "connected", "state", "error"})

    def test_resolve_account(self):
        with tempfile.TemporaryDirectory() as d, self._patched(d):
            for e in ("a@gmail.com", "b@gmail.com"):
                self._fake(d, e)
            self.assertEqual(gmail_auth.resolve_account("gmail")[0], ["a@gmail.com", "b@gmail.com"])
            self.assertEqual(gmail_auth.resolve_account("B@gmail.com")[0], ["b@gmail.com"])
            self.assertEqual(gmail_auth.resolve_account("gmail:a")[0], ["a@gmail.com"])
            self.assertTrue(gmail_auth.resolve_account("zzz")[1])

    def test_logout_one_and_all(self):
        with tempfile.TemporaryDirectory() as d, self._patched(d):
            for e in ("a@gmail.com", "b@gmail.com"):
                self._fake(d, e)
            self.assertEqual(gmail_auth.logout("a@gmail.com")["removed"], ["a@gmail.com"])
            self.assertEqual(gmail_auth.list_accounts(), ["b@gmail.com"])
            gmail_auth.logout()
            self.assertEqual(gmail_auth.list_accounts(), [])

    def test_google_keys_are_whitelisted_and_secret_hidden(self):
        self.assertIn("GOOGLE_CLIENT_ID", plugin_secrets.FIELDS)
        self.assertTrue(plugin_secrets.FIELDS["GOOGLE_CLIENT_SECRET"][6])


if __name__ == "__main__":
    unittest.main()
