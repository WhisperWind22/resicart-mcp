"""Test launcher construction with a stub, not an installed MCP proxy."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT=Path(__file__).resolve().parents[1]/"scripts/ozon-cloud-bridge"


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix="bridge tests ")
        self.root=Path(self.tmp.name)
        self.bin=self.root/"bin"; self.bin.mkdir()
        self.home=self.root/"home with spaces"; (self.home/".local/bin").mkdir(parents=True)
        self.launcher=self.home/".local/bin/ozon-mcp-http"
        self.launcher.write_text("#!/bin/sh\nexit 0\n"); self.launcher.chmod(0o700)
        proxy=self.bin/"mcp-proxy"
        proxy.write_text("#!/usr/bin/env python3\nimport json,os,sys\nprint(json.dumps({'args':sys.argv[1:],'secret':os.getenv('OPENAI_API_KEY'),'tunnel':os.getenv('CONTROL_PLANE_API_KEY'),'cf':os.getenv('CF_ACCESS_CLIENT_SECRET')}))\n")
        proxy.chmod(0o700)
        self.env={**os.environ,"HOME":str(self.home),"PATH":str(self.bin)+":"+os.environ["PATH"],
                  "OPENAI_API_KEY":"SYNTHETIC","CONTROL_PLANE_API_KEY":"SYNTHETIC",
                  "CF_ACCESS_CLIENT_SECRET":"SYNTHETIC","XDG_RUNTIME_DIR":"/run/user/12345"}
    def tearDown(self): self.tmp.cleanup()
    def run_script(self,*args):
        return subprocess.run(["bash",str(SCRIPT),*args],env=self.env,capture_output=True,text=True,timeout=5)
    def test_loopback_and_explicit_environment(self):
        p=self.run_script(); self.assertEqual(p.returncode,0,p.stderr)
        data=json.loads(p.stdout); args=data["args"]
        self.assertIn("--host=127.0.0.1",args); self.assertIn("--port=18766",args)
        self.assertIn("--no-pass-environment",args); self.assertIn("--stateless",args)
        self.assertEqual(args[-2:],["--",str(self.launcher)])
        self.assertNotIn("--allow-origin",args)
        self.assertIsNone(data["secret"]);self.assertIsNone(data["tunnel"]);self.assertIsNone(data["cf"])
    def test_shopping_uses_same_loopback_and_fixed_entrypoint(self):
        p=self.run_script("shopping");self.assertEqual(p.returncode,0,p.stderr)
        args=json.loads(p.stdout)["args"]
        self.assertEqual(args[-3:],["--",str(self.launcher),"shopping"])
        self.assertIn("--host=127.0.0.1",args)
    def test_no_remote_command_or_extra_args(self):
        p=self.run_script("--host=0.0.0.0"); self.assertEqual(p.returncode,2)
    def test_help_describes_auth_boundary(self):
        p=self.run_script("--help");self.assertEqual(p.returncode,0)
        self.assertIn("NOT authenticated",p.stdout)
    def test_missing_launcher(self):
        self.launcher.unlink();self.assertEqual(self.run_script().returncode,2)


if __name__=="__main__":unittest.main()
