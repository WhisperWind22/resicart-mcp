"""Launcher contract tests with fake Podman/id/stat/tunnel binaries.

These do not create namespaces, start containers, install WSL, or contact OpenAI/Ozon.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import sys

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(sys.platform.startswith('linux'), 'Launcher requires Linux Bash and GNU utilities')
class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.bin = self.base / 'bin'
        self.bin.mkdir()
        self.cfg = self.base / 'config'
        (self.cfg / 'ozon-mcp').mkdir(parents=True)
        (self.cfg / 'ozon-tunnel').mkdir()
        self.config = self.cfg / 'ozon-mcp' / 'ozon.env'
        self.write_private(self.config, 'OZON_EXPECT_CITY=Санкт-Петербург\nOZON_MIN_INTERVAL=2\n')
        self.capture = self.base / 'capture.json'
        self.env = dict(os.environ,
            PATH=str(self.bin) + os.pathsep + os.environ['PATH'],
            HOME=str(self.base), XDG_CONFIG_HOME=str(self.cfg), CAPTURE=str(self.capture),
            FAKE_UID='1000', FAKE_ROOTLESS='true', FAKE_CGROUP='v2',
            CONTROL_PLANE_API_KEY='secret-should-not-reach-podman',
            OPENAI_API_KEY='another-secret', OPENAI_ADMIN_KEY='admin-secret')
        self.env.pop('OZON_MEMORY_LIMIT', None)
        self.env.pop('OZON_CPU_LIMIT', None)
        self.script('id', '''#!/bin/bash
printf '%s\\n' "${FAKE_UID:-1000}"
''')
        realstat = shutil.which('stat')
        self.script('stat', f'''#!/bin/bash
if [[ "$2" == '%u' ]]; then
  if [[ "${{@: -1}}" == */address-state && -n "${{FAKE_STATE_OWNER:-}}" ]]; then
    printf '%s\\n' "$FAKE_STATE_OWNER"
  else
    printf '%s\\n' "${{FAKE_UID:-1000}}"
  fi
else
  exec {realstat} "$@"
fi
''')
        self.script('podman', r'''#!/bin/bash
if [[ "$1" == --remote=false ]]; then shift; fi
case "$1" in
 info)
  if [[ "${@: -1}" == *Rootless* ]]; then
   printf '%s\n' "$FAKE_ROOTLESS"
  else
   printf '%s\n' "$FAKE_CGROUP"
  fi ;;
 image) exit 0 ;;
 run)
  python3 - "$@" <<'MOCKPY'
import json,os,sys
from pathlib import Path
Path(os.environ['CAPTURE']).write_text(json.dumps({
  'argv':sys.argv[1:],
  'secret_env_present': any(k in os.environ for k in ('CONTROL_PLANE_API_KEY','OPENAI_API_KEY','OPENAI_ADMIN_KEY'))
}))
print('MCP_WIRE_SENTINEL')
MOCKPY
  ;;
 *) exit 90 ;;
esac
''')
        self.script('tunnel-client', '''#!/usr/bin/env python3
import json,os,sys
from pathlib import Path
Path(os.environ['CAPTURE']).write_text(json.dumps({
 'argv':sys.argv[1:], 'runtime_key':os.environ.get('CONTROL_PLANE_API_KEY'),
 'admin_key_present':'OPENAI_ADMIN_KEY' in os.environ
}))
''')

    def script(self, name, text):
        p=self.bin/name; p.write_text(text); p.chmod(0o755)

    def write_private(self, path, text):
        path.write_text(text, encoding='utf-8'); path.chmod(0o600)

    def run_script(self, script='ozon-mcp-http', args=()):
        return subprocess.run(['bash', str(ROOT/'scripts'/script), *args],
                              env=self.env, text=True, capture_output=True, timeout=8)

    def capture_data(self):
        return json.loads(self.capture.read_text())

    def test_mcp_has_caps_isolation_and_clean_stdout(self):
        r=self.run_script(); self.assertEqual(r.returncode,0,r.stderr)
        self.assertEqual(r.stdout,'MCP_WIRE_SENTINEL\n')
        d=self.capture_data(); a=d['argv']
        self.assertFalse(d['secret_env_present'])
        for item in ('--read-only','--read-only-tmpfs=false','--cap-drop=ALL',
                     '--security-opt=no-new-privileges','--memory=384m','--cpus=1',
                     '--cgroup-conf=memory.swap.max=0','--pids-limit=64',
                     '--userns=keep-id','--pull=never','--log-driver=none'):
            self.assertIn(item,a)
        for item in ('-p','-t','-d','--privileged','--network=host'):
            self.assertNotIn(item,a)
        self.assertEqual(a[-1],'localhost/ozon-http:local')

    def test_separate_client_instance_name(self):
        self.env['OZON_INSTANCE'] = 'claude'
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        args = self.capture_data()['argv']
        self.assertEqual(args[args.index('--name') + 1], 'ozon-http-mcp-claude')

    def test_runtime_controls_mount_only_private_directory_read_only(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        args = self.capture_data()['argv']
        directory = self.cfg/'ozon-mcp/runtime-control'
        self.assertTrue(directory.is_dir())
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        self.assertIn(str(directory)+':/run/localcart-control:ro', args)
        self.assertIn('LOCALCART_CONTROL_DIR=/run/localcart-control', args)
        self.assertNotIn(str(self.cfg/'ozon-mcp')+':/run/localcart-control:ro', args)

    def test_runtime_controls_refuse_symlink_or_public_directory(self):
        directory = self.cfg/'ozon-mcp/runtime-control'
        directory.mkdir(mode=0o755)
        self.assertNotEqual(self.run_script().returncode, 0)
        directory.rmdir()
        destination = self.base/'elsewhere'; destination.mkdir(mode=0o700)
        directory.symlink_to(destination)
        self.assertNotEqual(self.run_script().returncode, 0)
        self.assertFalse(self.capture.exists())

    def test_invalid_instance_rejected_before_container_start(self):
        self.env['OZON_INSTANCE'] = '../other'
        self.assertNotEqual(self.run_script().returncode, 0)
        self.assertFalse(self.capture.exists())

    def test_probe_selects_fixed_program(self):
        r=self.run_script(args=('probe',)); self.assertEqual(r.returncode,0,r.stderr)
        self.assertEqual(self.capture_data()['argv'][-2:],['python','/app/probe_http.py'])

    def test_limits_selects_fixed_diagnostic(self):
        r=self.run_script(args=('limits',)); self.assertEqual(r.returncode,0,r.stderr)
        self.assertIn('memory.swap.max',self.capture_data()['argv'][-1])

    def test_root_is_rejected(self):
        self.env['FAKE_UID']='0'
        self.assertNotEqual(self.run_script().returncode,0)
        self.assertFalse(self.capture.exists())

    def test_nonrootless_engine_rejected(self):
        self.env['FAKE_ROOTLESS']='false'
        self.assertNotEqual(self.run_script().returncode,0)

    def test_cgroup_v1_rejected(self):
        self.env['FAKE_CGROUP']='v1'
        self.assertNotEqual(self.run_script().returncode,0)

    def test_world_readable_config_rejected(self):
        self.config.chmod(0o644)
        self.assertNotEqual(self.run_script().returncode,0)

    def test_unexpected_env_secret_rejected(self):
        self.write_private(self.config,'OZON_EXPECT_CITY=Москва\nOPENAI_API_KEY=abc\n')
        self.assertNotEqual(self.run_script().returncode,0)

    def test_lavka_private_default_address_is_allowed(self):
        self.write_private(self.config,'OZON_EXPECT_CITY=Москва\nLAVKA_DEFAULT_ADDRESS=Москва, Тестовая улица, 10\n')
        self.assertEqual(self.run_script().returncode, 0)

    def test_missing_city_rejected(self):
        self.write_private(self.config,'OZON_MIN_INTERVAL=2\n')
        self.assertNotEqual(self.run_script().returncode,0)

    def test_crlf_rejected(self):
        self.write_private(self.config,'OZON_EXPECT_CITY=Москва\r\n')
        self.assertNotEqual(self.run_script().returncode,0)

    def test_duplicate_and_quoted_values_rejected(self):
        for text in ('OZON_EXPECT_CITY=Москва\nOZON_EXPECT_CITY=Москва\n',
                     'OZON_EXPECT_CITY="Москва"\n'):
            self.write_private(self.config,text)
            self.assertNotEqual(self.run_script().returncode,0)

    def test_secure_cookie_mounted_read_only(self):
        p=self.cfg/'ozon-mcp'/'ozon-cookies.json'; self.write_private(p,'{"cookies":[]}')
        r=self.run_script(); self.assertEqual(r.returncode,0,r.stderr)
        a=self.capture_data()['argv']
        self.assertIn(str(p)+':/run/ozon-cookies.json:ro',a)
        self.assertIn('OZON_COOKIE_FILE=/run/ozon-cookies.json',a)

    def test_insecure_cookie_rejected(self):
        p=self.cfg/'ozon-mcp'/'ozon-cookies.json'; self.write_private(p,'[]'); p.chmod(0o644)
        self.assertNotEqual(self.run_script().returncode,0)

    def test_address_switch_mounts_only_exact_private_state_directory(self):
        state = self.cfg/'ozon-mcp'/'address-state'
        state.mkdir(mode=0o700)
        cookie = self.cfg/'ozon-mcp'/'ozon-cookies.json'
        self.write_private(cookie, '[]')
        self.write_private(self.config, 'OZON_EXPECT_CITY=Москва\nOZON_ADDRESS_SWITCH_ENABLED=1\n')
        for mode in ('mcp', 'shopping'):
            result = self.run_script(args=(mode,))
            self.assertEqual(result.returncode, 0, result.stderr)
            args = self.capture_data()['argv']
            mounts = [args[i+1] for i, arg in enumerate(args) if arg == '--volume']
            self.assertEqual(mounts, [str(self.cfg/'ozon-mcp/runtime-control')+':/run/localcart-control:ro',
                                      str(self.cfg/'ozon-mcp/diagnostics')+':/run/localcart-diagnostics:rw',
                                      str(cookie)+':/run/ozon-cookies.json:ro',
                                      str(state)+':/run/ozon-address-state:rw'])
            self.assertIn('OZON_ADDRESS_STATE_DIR=/run/ozon-address-state', args)
            self.assertIn('--read-only', args)

    def test_address_switch_disabled_does_not_mount_state(self):
        state = self.cfg/'ozon-mcp'/'address-state'
        state.mkdir(mode=0o700)
        for flag in ('', 'OZON_ADDRESS_SWITCH_ENABLED=0\n'):
            self.write_private(self.config, 'OZON_EXPECT_CITY=Москва\n'+flag)
            result = self.run_script()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('/run/ozon-address-state', str(self.capture_data()['argv']))

    def test_address_switch_is_not_enabled_by_inherited_environment(self):
        self.env['OZON_ADDRESS_SWITCH_ENABLED'] = '1'
        self.env['OZON_ADDRESS_STATE_DIR'] = '/other'
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('/run/ozon-address-state', str(self.capture_data()['argv']))
        self.assertNotIn('/other', str(self.capture_data()['argv']))

    def test_address_switch_requires_precreated_directory(self):
        self.write_private(self.config, 'OZON_EXPECT_CITY=Москва\nOZON_ADDRESS_SWITCH_ENABLED=1\n')
        result = self.run_script()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.capture.exists())
        self.assertFalse((self.cfg/'ozon-mcp'/'address-state').exists())

    def test_address_switch_rejects_symlink_directory(self):
        self.write_private(self.config, 'OZON_EXPECT_CITY=Москва\nOZON_ADDRESS_SWITCH_ENABLED=1\n')
        target = self.base/'target'
        target.mkdir(mode=0o700)
        (self.cfg/'ozon-mcp'/'address-state').symlink_to(target, target_is_directory=True)
        self.assertNotEqual(self.run_script().returncode, 0)
        self.assertFalse(self.capture.exists())

    def test_address_switch_rejects_wrong_owner_or_permissions(self):
        self.write_private(self.config, 'OZON_EXPECT_CITY=Москва\nOZON_ADDRESS_SWITCH_ENABLED=1\n')
        state = self.cfg/'ozon-mcp'/'address-state'
        state.mkdir(mode=0o750)
        self.assertNotEqual(self.run_script().returncode, 0)
        state.chmod(0o700)
        self.env['FAKE_STATE_OWNER'] = '1001'
        self.assertNotEqual(self.run_script().returncode, 0)
        self.assertFalse(self.capture.exists())

    def test_address_switch_flag_is_strict_and_state_path_cannot_be_supplied(self):
        for value in ('true', '2', '', '1\nOZON_ADDRESS_STATE_DIR=/other'):
            self.write_private(self.config, 'OZON_EXPECT_CITY=Москва\nOZON_ADDRESS_SWITCH_ENABLED='+value+'\n')
            self.assertNotEqual(self.run_script().returncode, 0)
            self.assertFalse(self.capture.exists())

    def test_diagnostic_modes_do_not_get_writable_state(self):
        self.write_private(self.config, 'OZON_EXPECT_CITY=Москва\nOZON_ADDRESS_SWITCH_ENABLED=1\n')
        for mode in ('probe', 'limits', 'addressed'):
            result = self.run_script(args=(mode,))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('/run/ozon-address-state', str(self.capture_data()['argv']))

    def test_symlink_cookie_rejected(self):
        target=self.base/'actual-cookie'; self.write_private(target,'[]')
        (self.cfg/'ozon-mcp'/'ozon-cookies.json').symlink_to(target)
        self.assertNotEqual(self.run_script().returncode,0)

    def test_limits_can_be_explicitly_adjusted(self):
        self.env['OZON_MEMORY_LIMIT']='512m'; self.env['OZON_CPU_LIMIT']='0.5'
        r=self.run_script(); self.assertEqual(r.returncode,0,r.stderr)
        a=self.capture_data()['argv']; self.assertIn('--memory=512m',a); self.assertIn('--cpus=0.5',a)

    def test_bad_memory_or_zero_cpu_rejected(self):
        self.env['OZON_MEMORY_LIMIT']='unlimited'
        self.assertNotEqual(self.run_script().returncode,0)
        self.env['OZON_MEMORY_LIMIT']='384m'; self.env['OZON_CPU_LIMIT']='0'
        self.assertNotEqual(self.run_script().returncode,0)

    def test_arbitrary_command_and_extra_args_rejected(self):
        self.assertNotEqual(self.run_script(args=('shell',)).returncode,0)
        self.assertNotEqual(self.run_script(args=('probe','bash')).returncode,0)

    def test_tunnel_key_only_goes_to_tunnel(self):
        self.write_private(self.cfg/'ozon-tunnel'/'runtime-key','test-runtime-key\n')
        r=self.run_script('ozon-tunnel'); self.assertEqual(r.returncode,0,r.stderr)
        d=self.capture_data(); self.assertEqual(d['runtime_key'],'test-runtime-key')
        self.assertFalse(d['admin_key_present'])
        self.assertEqual(d['argv'],['run','--profile','ozon','--health.listen-addr','127.0.0.1:0'])
        self.assertNotIn('test-runtime-key', r.stdout+r.stderr)

    def test_tunnel_insecure_or_multiline_key_rejected(self):
        p=self.cfg/'ozon-tunnel'/'runtime-key'
        self.write_private(p,'key'); p.chmod(0o644)
        self.assertNotEqual(self.run_script('ozon-tunnel').returncode,0)
        self.write_private(p,'key\nextra')
        self.assertNotEqual(self.run_script('ozon-tunnel').returncode,0)

    def test_tunnel_rejects_symlink_in_runtime_key_parent_path(self):
        folder = self.cfg/'ozon-tunnel'
        target = self.base/'tunnel-key-target'
        folder.rename(target)
        self.write_private(target/'runtime-key', 'synthetic-runtime-key\n')
        folder.symlink_to(target, target_is_directory=True)
        result = self.run_script('ozon-tunnel')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.capture.exists())

    def test_tunnel_rejects_relative_config_path(self):
        self.write_private(self.cfg/'ozon-tunnel'/'runtime-key', 'synthetic-runtime-key\n')
        self.env['XDG_CONFIG_HOME'] = os.path.relpath(self.cfg, ROOT)
        result = subprocess.run(['bash', str(ROOT/'scripts/ozon-tunnel')],
                                cwd=ROOT, env=self.env, text=True, capture_output=True, timeout=8)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.capture.exists())

    def test_gateway_secrets_are_removed_before_all_podman_commands(self):
        self.env['CF_ACCESS_CLIENT_SECRET'] = 'synthetic-access-secret'
        self.env['TUNNEL_TOKEN'] = 'synthetic-cloudflare-tunnel-token'
        self.script('podman', '''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
secrets = ('CONTROL_PLANE_API_KEY', 'OPENAI_API_KEY', 'OPENAI_ADMIN_KEY',
           'CF_ACCESS_CLIENT_SECRET', 'TUNNEL_TOKEN')
with Path(os.environ['CAPTURE']).open('a') as stream:
    stream.write(json.dumps({'has_secret': any(key in os.environ for key in secrets)}) + '\\n')
args = sys.argv[1:]
if 'info' in args:
    print('true' if 'Rootless' in args[-1] else 'v2')
''')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = [json.loads(line) for line in self.capture.read_text().splitlines()]
        self.assertEqual(len(calls), 4)
        self.assertTrue(all(not call['has_secret'] for call in calls))

    def test_openai_tunnel_does_not_inherit_cloudflare_keys(self):
        self.write_private(self.cfg/'ozon-tunnel'/'runtime-key', 'synthetic-runtime-key\n')
        self.env['CF_ACCESS_CLIENT_SECRET'] = 'synthetic-access-secret'
        self.env['TUNNEL_TOKEN'] = 'synthetic-cloudflare-tunnel-token'
        self.script('tunnel-client', '''#!/usr/bin/env python3
import json, os
from pathlib import Path
Path(os.environ['CAPTURE']).write_text(json.dumps({
    'has_cloudflare_key': any(key in os.environ for key in ('CF_ACCESS_CLIENT_SECRET', 'TUNNEL_TOKEN')),
    'has_runtime_key': os.environ.get('CONTROL_PLANE_API_KEY') == 'synthetic-runtime-key',
}))
''')
        result = self.run_script('ozon-tunnel')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.capture_data()['has_runtime_key'])
        self.assertFalse(self.capture_data()['has_cloudflare_key'])


if __name__=='__main__':
    unittest.main()
