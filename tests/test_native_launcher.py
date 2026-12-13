"""Offline portable-launcher checks; do not start MCP, tunnel or a browser."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("localcart_native", Path(__file__).parents[1] / "scripts/localcart-native.py")
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


@unittest.skipUnless(os.name == "posix", "Native launcher is POSIX-only")
class NativeLauncherTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        (self.root / "ozon-mcp").mkdir(mode=0o700)
        (self.root / "ozon-tunnel").mkdir(mode=0o700)
        self.write("ozon-mcp/ozon.env", "OZON_EXPECT_CITY=Тестовый город\nOZON_MIN_INTERVAL=2\n")
        self.environment = patch.dict(os.environ, {"XDG_CONFIG_HOME": str(self.root),
            "CONTROL_PLANE_API_KEY": "SYNTHETIC", "OPENAI_API_KEY": "SYNTHETIC", "OPENAI_ADMIN_KEY": "SYNTHETIC",
            "OZON_PROXY": "must-not-inherit", "SHOPPING_CONFIG_DIR": "/wrong"}, clear=False)
        self.environment.start()
        # Test runners can be root; production launch explicitly rejects root.
        self.uid = patch.object(native.os, "getuid", return_value=self.root.stat().st_uid)
        self.uid.start()

    def tearDown(self):
        self.uid.stop(); self.environment.stop(); self.temp.cleanup()

    def write(self, name, text):
        p = self.root / name; p.write_text(text); p.chmod(0o600); return p

    def call_nonroot(self, mode="shopping", context="home"):
        # Only the first getuid() is the non-root guard; file ownership stays real.
        uid = self.root.stat().st_uid
        with patch.object(native.os, "getuid", side_effect=[10001] + [uid] * 30):
            return native.command(mode, context)

    def test_parser_does_not_inherit_cloud_keys(self):
        argv, env = self.call_nonroot()
        self.assertEqual(argv[-1], "ozon_mcp.shopping")
        for key in ("CONTROL_PLANE_API_KEY", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY"):
            self.assertNotIn(key, set(env))
        self.assertNotIn("OZON_PROXY", env)
        self.assertEqual(env["SHOPPING_CONFIG_DIR"], str(self.root / "ozon-mcp"))

    def test_account_mutex_root_is_fixed_private_and_preserved(self):
        root=self.root/'account-session-locks';root.mkdir(mode=0o700)
        with patch.object(native,'ACCOUNT_LOCK_ROOT',str(root)), patch.dict(os.environ,{'LOCALCART_ACCOUNT_LOCK_ROOT':str(root)}):
            self.assertEqual(self.call_nonroot()[1]['LOCALCART_ACCOUNT_LOCK_ROOT'],str(root))
            root.chmod(0o755)
            with self.assertRaises(native.ConfigError):self.call_nonroot()
        with patch.dict(os.environ,{'LOCALCART_ACCOUNT_LOCK_ROOT':'/untrusted/override'}):
            with self.assertRaises(native.ConfigError):self.call_nonroot()

    def test_account_mutex_symlink_or_wrong_owner_is_refused(self):
        root=self.root/'account-session-locks';root.mkdir(mode=0o700)
        with patch.object(native,'ACCOUNT_LOCK_ROOT',str(root)), patch.dict(os.environ,{'LOCALCART_ACCOUNT_LOCK_ROOT':str(root)}):
            uid=root.stat().st_uid
            with patch.object(native.os,'getuid',return_value=uid+1):
                with self.assertRaises(native.ConfigError):native.command('shopping')
            target=self.root/'mutex-target';root.rename(target);root.symlink_to(target)
            with self.assertRaises(native.ConfigError):self.call_nonroot()

    def test_parser_does_not_inherit_cloudflare_keys(self):
        with patch.dict(os.environ, {"CF_ACCESS_CLIENT_SECRET": "fixture-access",
                                     "TUNNEL_TOKEN": "fixture-cloudflare"}):
            _, env = self.call_nonroot()
        self.assertNotIn("CF_ACCESS_CLIENT_SECRET", set(env))
        self.assertNotIn("TUNNEL_TOKEN", set(env))

    def test_lavka_address_is_explicit_not_inherited(self):
        with patch.dict(os.environ, {"LAVKA_DEFAULT_ADDRESS": "ambient-address"}):
            self.assertNotIn("LAVKA_DEFAULT_ADDRESS", self.call_nonroot()[1])
            self.write("ozon-mcp/ozon.env", "OZON_EXPECT_CITY=X\nLAVKA_DEFAULT_ADDRESS=Test address\n")
            self.assertEqual(self.call_nonroot()[1]["LAVKA_DEFAULT_ADDRESS"], "Test address")

    def test_catalogue_check_policy_comes_only_from_private_config(self):
        key = 'OZON_CATALOG_ADDRESS_CHECK_ENABLED'
        with patch.dict(os.environ, {key: '0'}):
            self.assertNotIn(key, self.call_nonroot()[1])
        for value in ('0', '1'):
            self.write('ozon-mcp/ozon.env', 'OZON_EXPECT_CITY=X\n' + key + '=' + value + '\n')
            self.assertEqual(self.call_nonroot()[1][key], value)
        with self.assertRaises(native.ConfigError):
            native.parse_env('OZON_EXPECT_CITY=X\n' + key + '=false\n')

    def test_addressed_does_not_require_ozon_env(self):
        (self.root / "ozon-mcp/ozon.env").unlink()
        argv, env = self.call_nonroot("addressed", "work")
        self.assertEqual(argv[-1], "ozon_mcp.addressed")
        self.assertEqual(env["SHOPPING_CONTEXT_ID"], "work")

    def test_private_permissions(self):
        p = self.root / "ozon-mcp/ozon.env"; p.chmod(0o644)
        with self.assertRaises(native.ConfigError): self.call_nonroot()

    def test_symlink_refused(self):
        p = self.root / "ozon-mcp/ozon.env"; p.rename(p.with_suffix('.original')); p.symlink_to(p.with_suffix('.original'))
        with self.assertRaises(native.ConfigError): self.call_nonroot()

    def test_invalid_configuration(self):
        for text in ["OZON_EXPECT_CITY=X\r\n", "export OZON_EXPECT_CITY=X", "OZON_EXPECT_CITY='X'", "OZON_EXPECT_CITY=X\nOZON_EXPECT_CITY=Y", "OZON_EXPECT_CITY=X\nOZON_ADDRESS_SWITCH_ENABLED=yes", "OPENAI_API_KEY=SYNTHETIC", "OZON_EXPECT_CITY="]:
            with self.subTest(text=text), self.assertRaises(native.ConfigError): native.parse_env(text)

    def test_context_path_traversal_refused(self):
        with self.assertRaises(native.ConfigError): self.call_nonroot(context="../../work")

    def test_cookie_not_returned_in_command(self):
        self.write("ozon-mcp/ozon-cookies.json", '[{"name":"test","value":"SYNTHETIC"}]')
        argv, env = self.call_nonroot()
        self.assertNotIn("SYNTHETIC", repr(argv)); self.assertNotIn("SYNTHETIC", repr(env))
        self.assertTrue(env["OZON_COOKIE_FILE"].endswith("ozon-cookies.json"))

    def test_address_state_must_be_private(self):
        self.write("ozon-mcp/ozon.env", "OZON_EXPECT_CITY=X\nOZON_ADDRESS_SWITCH_ENABLED=1\n")
        with self.assertRaises(native.ConfigError): self.call_nonroot()
        (self.root / "ozon-mcp/address-state").mkdir(mode=0o700)
        self.assertIn("OZON_ADDRESS_STATE_DIR", self.call_nonroot()[1])

    def test_tunnel_reads_key_not_command_line(self):
        self.write("ozon-tunnel/runtime-key", "SYNTHETIC\n")
        executable = self.write("test-tunnel", "#!/bin/sh\nexit 0\n"); executable.chmod(0o700)
        with patch.dict(os.environ, {"TUNNEL_CLIENT": str(executable)}):
            argv, env = self.call_nonroot("tunnel")
        self.assertNotIn("SYNTHETIC", repr(argv)); self.assertEqual(env["CONTROL_PLANE_API_KEY"], "SYNTHETIC")
        self.assertNotIn("OPENAI_API_KEY", env)

    def test_multiline_runtime_key_refused(self):
        self.write("ozon-tunnel/runtime-key", "SYNTHETIC\nOTHER\n")
        with self.assertRaises(native.ConfigError): self.call_nonroot("tunnel")

    def test_openai_tunnel_does_not_inherit_cloudflare_keys(self):
        self.write("ozon-tunnel/runtime-key", "SYNTHETIC\n")
        executable = self.write("test-tunnel", "#!/bin/sh\nexit 0\n"); executable.chmod(0o700)
        with patch.dict(os.environ, {"TUNNEL_CLIENT": str(executable),
                                     "CF_ACCESS_CLIENT_SECRET": "fixture-access",
                                     "TUNNEL_TOKEN": "fixture-cloudflare"}):
            _, env = self.call_nonroot("tunnel")
        self.assertEqual(env["CONTROL_PLANE_API_KEY"], "SYNTHETIC")
        self.assertNotIn("CF_ACCESS_CLIENT_SECRET", set(env))
        self.assertNotIn("TUNNEL_TOKEN", set(env))

    def test_root_refused(self):
        with patch.object(native.os, "getuid", return_value=0), self.assertRaises(native.ConfigError): native.command("shopping")

    def test_relative_config_refused(self):
        with patch.dict(os.environ, {"XDG_CONFIG_HOME": "relative"}), self.assertRaises(native.ConfigError): self.call_nonroot()


if __name__ == '__main__': unittest.main()
