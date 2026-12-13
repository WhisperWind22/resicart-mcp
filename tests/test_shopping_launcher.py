"""Fake Podman contracts, not a real container/WSL test."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import sys

SCRIPT=Path(__file__).resolve().parents[1]/'scripts/ozon-mcp-http'
@unittest.skipUnless(sys.platform.startswith('linux'), 'Launcher requires Linux Bash and GNU utilities')
class ShoppingLauncherTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
        self.bin=self.root/'bin';self.bin.mkdir();self.cfg=self.root/'config'/'ozon-mcp';self.cfg.mkdir(parents=True)
        self.private('ozon.env','OZON_EXPECT_CITY=Санкт-Петербург\n')
        self.executable('id','#!/bin/sh\necho 1000\n')
        self.executable('stat',f'''#!/bin/sh
if [ "$2" = "%u" ]; then echo 1000; else exec {shutil.which('stat')} "$@"; fi
''')
        self.executable('podman','''#!/usr/bin/env python3
import json,os,sys
args=sys.argv[1:]
if 'info' in args: print('true' if 'Rootless' in args[-1] else 'v2')
elif 'image' in args: pass
else: print(json.dumps({'args':args,'secret':os.getenv('OPENAI_API_KEY')}))
''')
        self.env={**os.environ,'PATH':str(self.bin)+':'+os.environ['PATH'],'XDG_CONFIG_HOME':str(self.cfg.parent),
                  'OPENAI_API_KEY':'SYNTHETIC','OZON_INSTANCE':'test'}
    def tearDown(self):self.tmp.cleanup()
    def executable(self,name,text):
        p=self.bin/name;p.write_text(text);p.chmod(0o700)
    def private(self,name,text='{}'):
        p=self.cfg/name;p.write_text(text);p.chmod(0o600);return p
    def run_launcher(self,*args):
        return subprocess.run(['bash',str(SCRIPT),*args],env=self.env,text=True,capture_output=True,timeout=5)
    def test_new_mode_no_published_ports(self):
        p=self.run_launcher('shopping');self.assertEqual(p.returncode,0,p.stderr);d=json.loads(p.stdout);a=d['args']
        self.assertEqual(a[-4:],['localhost/ozon-http:local','python','-m','ozon_mcp.shopping'])
        for flag in ['--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--memory=384m','--pids-limit=64']:
            self.assertIn(flag,a)
        self.assertNotIn('-p',a);self.assertIsNone(d['secret'])
    def test_lavka_mounts_only_imported_home_cookie_jar(self):
        for name in ['samokat-cookies.json','lavka-cookies.json','samokat-profile.json','lavka-profile.json','pairing-key','runtime-key']:
            self.private(name)
        for context in ('home','work'):
            (self.cfg/'contexts'/context).mkdir(parents=True)
            for name in ('lavka.json','lavka-cookies.json','pairing-key'):
                self.private('contexts/'+context+'/'+name)
        cookie=self.cfg/'contexts/home/lavka-cookies.json'
        for mode in ('shopping','addressed'):
            with self.subTest(mode=mode):
                p=self.run_launcher(mode);self.assertEqual(p.returncode,0,p.stderr);a=json.loads(p.stdout)['args']
                mounts=[a[i+1] for i,x in enumerate(a) if x=='--volume']
                self.assertEqual([x for x in mounts if 'lavka' in x],
                                 [str(cookie)+':/run/shopping/contexts/home/lavka-cookies.json:ro'])
                diagnostics = str(self.cfg/'diagnostics')+':/run/localcart-diagnostics:rw'
                self.assertEqual(mounts.count(diagnostics), 1)
                self.assertEqual(len(mounts),5 if mode=='shopping' else 3)
                self.assertTrue(all(x.endswith(':ro') for x in mounts if x != diagnostics))
                self.assertNotIn('pairing-key',str(mounts));self.assertNotIn('runtime-key',str(mounts))
                self.assertNotIn('/work/',str(mounts))
    def test_lavka_home_cookie_jar_must_be_private_and_not_symlink(self):
        (self.cfg/'contexts/home').mkdir(parents=True)
        cookie=self.private('contexts/home/lavka-cookies.json');cookie.chmod(0o644)
        self.assertNotEqual(self.run_launcher('shopping').returncode,0)
        cookie.unlink();cookie.symlink_to(self.private('target'))
        self.assertNotEqual(self.run_launcher('addressed').returncode,0)
    def test_default_ozon_does_not_mount_other_stores(self):
        self.private('samokat-cookies.json');p=self.run_launcher();self.assertEqual(p.returncode,0,p.stderr)
        a=json.loads(p.stdout)['args'];self.assertEqual(a[-1],'localhost/ozon-http:local');self.assertNotIn('samokat-cookies',str(a))
    def test_shared_config_not_mounted(self):
        p=self.run_launcher('shopping');a=json.loads(p.stdout)['args'];self.assertNotIn(str(self.cfg)+':',str(a))
    def test_insecure_store_file_rejected(self):
        self.private('samokat-cookies.json').chmod(0o644);self.assertNotEqual(self.run_launcher('shopping').returncode,0)
    def test_symlink_store_file_rejected(self):
        target=self.private('target');(self.cfg/'samokat-cookies.json').symlink_to(target)
        self.assertNotEqual(self.run_launcher('shopping').returncode,0)
    def test_addressed_requires_no_ozon_env(self):
        (self.cfg/'ozon.env').unlink()
        p=self.run_launcher('addressed');self.assertEqual(p.returncode,0,p.stderr)
        a=json.loads(p.stdout)['args'];self.assertEqual(a[-1],'ozon_mcp.addressed');self.assertNotIn('--env-file',a)
    def test_addressed_mounts_only_selected_context(self):
        for context in ('home','work'):
            folder=self.cfg/'contexts'/context;folder.mkdir(parents=True)
            for name in ('kuper.json','kuper-cookies.json','pairing-key'):
                f=folder/name;f.write_text('{}');f.chmod(0o600)
        p=self.run_launcher('addressed');self.assertEqual(p.returncode,0,p.stderr)
        a=json.loads(p.stdout)['args'];mounts=[a[i+1] for i,x in enumerate(a) if x=='--volume']
        diagnostics = str(self.cfg/'diagnostics')+':/run/localcart-diagnostics:rw'
        self.assertEqual(mounts.count(diagnostics),1)
        self.assertEqual(len(mounts),4);self.assertTrue(all(x.endswith(':ro') for x in mounts if x != diagnostics))
        self.assertNotIn('/work/',str(mounts));self.assertNotIn('pairing-key',str(mounts))
    def test_addressed_context_traversal_rejected(self):
        self.env['SHOPPING_CONTEXT_ID']='../other';self.assertNotEqual(self.run_launcher('addressed').returncode,0)
    def test_addressed_refuses_parent_symlink(self):
        (self.cfg/'contexts').mkdir();target=self.root/'target';target.mkdir()
        (self.cfg/'contexts/home').symlink_to(target,target_is_directory=True)
        file=target/'kuper.json';file.write_text('{}');file.chmod(0o600)
        self.assertNotEqual(self.run_launcher('addressed').returncode,0)
    def test_arbitrary_mode_rejected(self):
        self.assertNotEqual(self.run_launcher('shell').returncode,0);self.assertNotEqual(self.run_launcher('shopping','bash').returncode,0)
if __name__=='__main__':unittest.main()
