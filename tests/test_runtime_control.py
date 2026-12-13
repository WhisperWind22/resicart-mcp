"""Maintenance receipts describe real effects, including existing-process resets."""
import importlib.util
import json
import os
from pathlib import Path
import select
import struct
import subprocess
import sys
import uuid

import pytest

ROOT = Path(__file__).resolve().parents[1]


def request(operation='reset_cooldown', store='all'):
    return {'version': 1, 'operation': operation, 'request_id': str(uuid.uuid4()),
            **({'store': store} if operation == 'reset_cooldown' else {})}


def private_json(path, data):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    path.write_text(json.dumps(data))
    path.chmod(0o600)
    return path


def target(root):
    return {'version': 1, 'transport': 'local', 'python': sys.executable,
            'source_dir': str(ROOT/'src'), 'config_dir': str(root),
            'state_dir': str(root/'state')}


def native_request(message, config_path):
    raw = json.dumps(message).encode()
    done = subprocess.run([sys.executable, str(ROOT/'scripts/localcart-wb-native.py'),
        '--extension-id', 'a'*32, '--target-config', str(config_path),
        'chrome-extension://'+'a'*32+'/'], input=struct.pack('=I', len(raw))+raw,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15, check=False)
    size = struct.unpack('=I', done.stdout[:4])[0]
    assert len(done.stdout) == size+4, done.stderr.decode()
    return json.loads(done.stdout[4:])


WORKER = r'''
import json,sys,time
from pathlib import Path
from ozon_mcp import store_gate
from ozon_mcp.http_transport import Browser, BrowserError, API
b=Browser(Path(sys.argv[1]))
b._cooldown_until=time.monotonic()+900
store_gate.refuse('wildberries','FIRST')
store_gate.refuse('lamoda','FIRST')
print('ready',flush=True)
for line in sys.stdin:
 op=line.strip()
 if op=='refuse':
  store_gate.refuse('wildberries','NEW')
  b._refuse()
  print('blocked',flush=True)
 else:
  try:b._raw(API+'%2F')
  except BrowserError:pass
  print(json.dumps({'wb':store_gate.status('wildberries')['blocked'],
   'lamoda':store_gate.status('lamoda')['blocked'],
   'ozon':b._cooldown_until>time.monotonic()}),flush=True)
'''


def line(process):
    assert select.select([process.stdout], [], [], 8)[0], 'worker did not respond'
    value = process.stdout.readline().strip()
    assert value, 'worker exited before its result'
    return value


def test_native_reset_reaches_running_process_without_clearing_new_refusals(tmp_path):
    """A reset of the receiver's own memory cannot make this test pass."""
    root = tmp_path/'private'; root.mkdir(mode=0o700)
    paired = private_json(tmp_path/'session-target.json', target(root))
    env = {**os.environ, 'PYTHONPATH': str(ROOT/'src'), 'SHOPPING_CONFIG_DIR': str(root),
           'OZON_EXPECT_CITY': 'Москва', 'OZON_COOKIE_FILE': '', 'OZON_USER_AGENT': ''}
    worker = subprocess.Popen([sys.executable, '-u', '-c', WORKER, str(root)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=env, text=True)
    try:
        assert line(worker) == 'ready'
        msg = request(store='wildberries')
        receipt = native_request(msg, paired)
        assert receipt == {**msg, 'ok': True, 'code': 'COOLDOWN_RESET_SCHEDULED',
                           'live_verified': False}
        worker.stdin.write('status\n'); worker.stdin.flush()
        assert json.loads(line(worker)) == {'wb': False, 'lamoda': True, 'ozon': True}
        worker.stdin.write('refuse\n'); worker.stdin.flush()
        assert line(worker) == 'blocked'
        worker.stdin.write('status\n'); worker.stdin.flush()
        assert json.loads(line(worker)) == {'wb': True, 'lamoda': True, 'ozon': True}
        receipt = native_request(request(), paired)
        assert receipt['ok'] is True
        worker.stdin.write('status\n'); worker.stdin.flush()
        assert json.loads(line(worker)) == {'wb': False, 'lamoda': False, 'ozon': False}
        # A refusal recorded after the reset but before the next status consumes it.
        assert native_request(request(), paired)['ok'] is True
        worker.stdin.write('refuse\n'); worker.stdin.flush()
        assert line(worker) == 'blocked'
        worker.stdin.write('status\n'); worker.stdin.flush()
        assert json.loads(line(worker)) == {'wb': True, 'lamoda': False, 'ozon': True}
    finally:
        worker.terminate()
        worker.communicate(timeout=5)


def control_config(root, scope='system', unit='localcart-openai-tunnel.service'):
    return private_json(root/'mcp-control.json',
        {'version': 1, 'restart': {'manager': 'systemd', 'scope': scope, 'unit': unit}})


def state(invocation='a'*32, start=100, active='active'):
    return ('LoadState=loaded\nActiveState='+active+'\nInvocationID='+invocation+
            '\nExecMainStartTimestampMonotonic='+str(start)+'\nMainPID=123\n').encode()


def test_restart_confirms_new_service_activation_and_preserves_user_bus(tmp_path, monkeypatch):
    from ozon_mcp import runtime_control as control
    control_config(tmp_path, scope='user', unit='localcart-mcp.service')
    monkeypatch.setenv('XDG_RUNTIME_DIR', '/run/user/1000')
    monkeypatch.setenv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/1000/bus')
    observed = []
    def run(args, **kwargs):
        observed.append(args)
        assert kwargs['env']['XDG_RUNTIME_DIR'] == '/run/user/1000'
        assert kwargs['env']['DBUS_SESSION_BUS_ADDRESS'] == 'unix:path=/run/user/1000/bus'
        assert kwargs.get('shell') is not True
        assert '--user' in args and '--no-ask-password' in args
        output = state() if len(observed) == 1 else state('b'*32, 200)
        return subprocess.CompletedProcess(args, 0, output)
    msg = request('restart_mcp')
    out = control.receive(msg, tmp_path, runner=run)
    assert out == {**msg, 'ok': True, 'code': 'MCP_RESTARTED', 'live_verified': False}
    assert len(observed) == 3 and 'restart' in observed[1]
    assert all('localcart-mcp.service' in args for args in observed)


@pytest.mark.parametrize('after', [state(), state('b'*32, 200, 'failed'), b'broken'])
def test_active_without_new_activation_never_claims_restart(tmp_path, after):
    from ozon_mcp import runtime_control as control
    control_config(tmp_path)
    outputs = iter([state(), b'', after])
    def run(args, **kwargs):
        return subprocess.CompletedProcess(args, 0, next(outputs))
    out = control.receive(request('restart_mcp'), tmp_path, runner=run)
    assert out['ok'] is None and out['code'] == 'CONTROL_OUTCOME_UNKNOWN'
    assert out['live_verified'] is False


def test_restart_is_explicit_and_never_accepts_commands_from_browser(tmp_path):
    from ozon_mcp import runtime_control as control
    def forbidden(*args, **kwargs):
        pytest.fail('configuration validation must happen before subprocess execution')
    out = control.receive(request('restart_mcp'), tmp_path, runner=forbidden)
    assert out['ok'] is False and out['code'] == 'CONTROL_NOT_CONFIGURED'
    control_config(tmp_path, unit='sshd.service')
    out = control.receive(request('restart_mcp'), tmp_path, runner=forbidden)
    assert out['code'] == 'CONTROL_CONFIG_INVALID'
    for injection in ({'unit':'evil.service'}, {'command':'id'}, {'path':'/etc/passwd'}, {'store':'all'}):
        out = control.receive({**request('restart_mcp'), **injection}, tmp_path, runner=forbidden)
        assert out['code'] == 'NATIVE_REQUEST_INVALID'


def test_restart_permission_failure_and_timeout_are_truthful(tmp_path):
    from ozon_mcp import runtime_control as control
    control_config(tmp_path)
    for timeout in (False, True):
        calls = []
        def run(args, **kwargs):
            calls.append(args)
            if len(calls) == 1: return subprocess.CompletedProcess(args, 0, state())
            if timeout: raise subprocess.TimeoutExpired(args, 30)
            return subprocess.CompletedProcess(args, 1, b'')
        out = control.receive(request('restart_mcp'), tmp_path, runner=run)
        assert out['ok'] is (None if timeout else False)
        assert out['code'] == ('CONTROL_OUTCOME_UNKNOWN' if timeout else 'CONTROL_FAILED')


def test_bad_or_lost_remote_receipt_never_reports_success(tmp_path):
    from ozon_mcp import runtime_control as control
    msg = request()
    for raw in (b'{}', json.dumps({**msg, 'ok': True, 'code': 'MCP_RESTARTED',
                                  'live_verified': False}).encode()):
        def run(args, **kwargs):
            return subprocess.CompletedProcess(args, 0, raw)
        out = control.handle(msg, target=target(tmp_path), runner=run)
        assert out['ok'] is None and out['code'] == 'CONTROL_OUTCOME_UNKNOWN'


def test_reset_ignores_hostile_marker_and_keeps_gates_private(tmp_path, monkeypatch):
    from ozon_mcp import store_gate, runtime_control as control
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    store_gate.refuse('wildberries', 'CHALLENGE')
    marker = private_json(tmp_path/'runtime-control/cooldown-reset.json',
        {'version': 1, 'generations': {'wildberries': str(uuid.uuid4())}})
    marker.chmod(0o644)
    assert store_gate.status('wildberries')['blocked']
    out = control.receive(request(store='wildberries'), tmp_path)
    assert out['ok'] is False and out['code'] == 'CONTROL_CONFIG_INVALID'
    assert store_gate.status('wildberries')['blocked']


def test_nonblocking_control_lock_refuses_overlap_without_mutation(tmp_path):
    import fcntl
    from ozon_mcp import runtime_control as control
    directory = tmp_path/'runtime-control'; directory.mkdir(mode=0o700)
    with (directory/'control.lock').open('w') as lock:
        os.fchmod(lock.fileno(), 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        out = control.receive(request(), tmp_path)
    assert out['ok'] is False and out['code'] == 'CONTROL_BUSY'
    assert not (directory/'cooldown-reset.json').exists()


def test_unreadable_reset_does_not_release_invalid_cookie_namespace(tmp_path, monkeypatch):
    from ozon_mcp import runtime_control as control
    from ozon_mcp.http_transport import Browser, BrowserError, API
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    monkeypatch.setenv('OZON_EXPECT_CITY', 'Москва')
    browser = Browser(tmp_path)
    browser._cookie_namespace_failed = True
    assert control.receive(request(), tmp_path)['ok'] is True
    with pytest.raises(BrowserError, match='COOKIE_NAMESPACE_INVALID'):
        browser._raw(API+'%2F')


@pytest.mark.parametrize('message', [None, {}, {'operation': []},
    {'version': True, 'operation': 'reset_cooldown', 'request_id': str(uuid.uuid4()), 'store': 'all'},
    {'version': 1, 'operation': 'reset_cooldown', 'request_id': str(uuid.uuid4()), 'store': []}])
def test_malformed_requests_have_sanitized_rejection(tmp_path, message):
    from ozon_mcp import runtime_control as control
    out = control.receive(message, tmp_path)
    assert out['ok'] is False and out['code'] == 'NATIVE_REQUEST_INVALID'
    assert not (tmp_path/'runtime-control').exists()
