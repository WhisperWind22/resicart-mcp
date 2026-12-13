"""Private SSH transfer contracts; fixtures never contact SSH or a retailer."""
import importlib.util
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest
from ozon_mcp.grocery import StoreError
from ozon_mcp.wb_capture import encode

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/localcart-wb-sync.py'
spec = importlib.util.spec_from_file_location('wb_sync_script', SCRIPT)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
LOAD_TARGET = sync.session_target.load


def target(tmp_path, transport='ssh'):
    data = {'version': 1, 'transport': transport, 'python': sys.executable,
            'source_dir': str(SCRIPT.parents[1] / 'src'),
            'config_dir': str(tmp_path / 'custom-settings'), 'state_dir': str(tmp_path / 'state')}
    if transport == 'ssh': data['ssh_host'] = 'shopping-host'
    return data

@pytest.fixture(autouse=True)
def configured_target(monkeypatch, tmp_path):
    monkeypatch.setattr(sync.session_target, 'load', lambda path=None: target(tmp_path))


def receiver_args(tmp_path):
    t = target(tmp_path, 'local')
    return [sys.executable, '-c', sync.RECEIVER, 'home', t['source_dir'], t['config_dir'], t['state_dir']]


def sample():
    return {'version': 1, 'store': 'wildberries', 'captured_at': time.time() - 100,
            'source_path': '/__internal/search/exactmatch/ru/common/v18/search',
            'status': 200, 'content_type': 'application/json', 'dest': '-1',
            'headers': {'authorization': 'Bearer fixture-not-real-credentials-123',
                        'deviceid': 'fixture-device', 'x-userid': '123456',
                        'x-spa-version': '1.2.3', 'user-agent': 'Fixture Browser',
                        'cookie': 'fixture_cookie=fixture-secret-value'}}


def private(tmp_path, data=None):
    path = tmp_path / 'private.json'
    path.write_bytes(encode(sample() if data is None else data))
    path.chmod(0o600)
    return path


def success():
    return {'imported': True, 'live_verified': False, 'auth_context_valid': True,
            'reload_strategy': 'new_reader_per_request'}


def test_only_stdin_carries_capture_and_fixed_remote_command(monkeypatch, tmp_path):
    path = private(tmp_path); seen = []
    def run(command, **kwargs):
        seen.append((command, kwargs))
        return SimpleNamespace(returncode=0, stdout=encode(success()))
    monkeypatch.setattr(sync.subprocess, 'run', run)
    assert sync.sync_capture(path) == success()
    command, options = seen[0]
    assert command[:2] == ['ssh', '-T']
    assert 'StrictHostKeyChecking=yes' in command
    assert command[-2] == 'shopping-host'
    remote = shlex.split(command[-1])
    assert remote[:3] == [sys.executable, '-c', sync.RECEIVER]
    assert remote[3] == 'home'
    assert 'runuser' not in remote
    assert json.loads(options['input']) == json.loads(path.read_bytes())
    assert 'fixture-secret-value' not in repr(command)
    assert 'Bearer fixture' not in repr(command)
    assert isinstance(options['stderr'], int) and options['stderr'] >= 0
    assert 'env' not in options and 'shell' not in options
    assert path.exists()  # Never delete the user's source file implicitly.


@pytest.mark.parametrize('bad', ['expired', 'public', 'context', 'host', 'symlink'])
def test_bad_input_fails_before_network(monkeypatch, tmp_path, bad):
    path = private(tmp_path); options = {}
    if bad == 'expired':
        data = sample(); data['captured_at'] -= 4000; path.write_bytes(encode(data))
    if bad == 'public': path.chmod(0o644)
    if bad == 'context': options['context'] = 'home; touch bad'
    if bad == 'host': options['target'] = {**target(tmp_path), 'ssh_host': '-oProxyCommand=bad'}
    if bad == 'symlink':
        link = tmp_path / 'link'; link.symlink_to(path); path = link
    monkeypatch.setattr(sync.subprocess, 'run', lambda *a, **k: pytest.fail('network must not run'))
    with pytest.raises(StoreError): sync.sync_capture(path, **options)


def test_timeout_is_unknown_no_retry_or_secret_echo(monkeypatch, tmp_path):
    calls = []
    def run(*args, **kwargs):
        calls.append(1)
        raise subprocess.TimeoutExpired(args[0], 1, output=b'fixture-secret-value')
    monkeypatch.setattr(sync.subprocess, 'run', run)
    result = sync.sync_capture(private(tmp_path))
    assert len(calls) == 1
    assert result == {'imported': None, 'live_verified': False, 'error': 'WB_SYNC_OUTCOME_UNKNOWN'}


@pytest.mark.parametrize('stderr,returncode,stdout,denied', [
    (b'LOCALCART_SSH_DENIED\n', 126, b'', True),
    (b'LOCALCART_SSH_DENIED\n', 255, b'', False),
    (b'LOCALCART_SSH_DENIED\n', 126, b'other', False),
    (b'LOCALCART_SSH_DENIED', 126, b'', False),
    (b'LOCALCART_SSH_DENIED\nprivate', 126, b'', False),
    (b'private\nLOCALCART_SSH_DENIED\n', 126, b'', False),
    (b'LOCALCART_SSH_DENIED\n' + b'x' * 1024, 126, b'', False),
])
def test_only_exact_bounded_ssh_rejection_proves_not_imported(monkeypatch, tmp_path, stderr, returncode, stdout, denied):
    calls = []
    def run(command, **kwargs):
        calls.append(command)
        os.write(kwargs['stderr'], stderr)
        return SimpleNamespace(returncode=returncode, stdout=stdout)
    monkeypatch.setattr(sync.subprocess, 'run', run)
    result = sync.sync_capture(private(tmp_path))
    assert len(calls) == 1
    assert result == ({'imported': False, 'live_verified': False, 'error': 'WB_SYNC_COMMAND_DENIED'} if denied
                      else {'imported': None, 'live_verified': False, 'error': 'WB_SYNC_OUTCOME_UNKNOWN'})
    assert 'private' not in repr(result)


def test_local_transport_cannot_turn_process_exit_into_ssh_rejection(monkeypatch, tmp_path):
    monkeypatch.setattr(sync.subprocess, 'run', lambda *a, **k: SimpleNamespace(returncode=126, stdout=b''))
    result = sync.sync_capture(private(tmp_path), target=target(tmp_path, 'local'))
    assert result == {'imported': None, 'live_verified': False, 'error': 'WB_SYNC_OUTCOME_UNKNOWN'}


def test_ssh_stderr_is_drained_without_retaining_oversized_output():
    child = [sys.executable, '-c', 'import sys; sys.stderr.buffer.write(b"x" * 1048576); sys.exit(126)']
    process, stderr = sync._run_ssh(child, b'', 5)
    assert process.returncode == 126
    assert stderr is None


def test_ssh_stderr_must_reach_eof_before_denial_is_definite(monkeypatch, tmp_path):
    retained = []
    def run(command, **kwargs):
        retained.append(os.dup(kwargs['stderr']))
        os.write(kwargs['stderr'], b'LOCALCART_SSH_DENIED\n')
        return SimpleNamespace(returncode=126, stdout=b'')
    monkeypatch.setattr(sync.subprocess, 'run', run)
    try:
        result = sync.sync_capture(private(tmp_path))
    finally:
        for fd in retained:
            os.close(fd)
    assert result == {'imported': None, 'live_verified': False, 'error': 'WB_SYNC_OUTCOME_UNKNOWN'}


@pytest.mark.parametrize('payload,returncode', [
    (b'raw secret traceback', 255),
    (encode({**success(), 'cookies': 'secret'}), 0),
    (encode({'imported': True, 'live_verified': True}), 0),
    (encode({'imported': True, 'live_verified': False}), 0),
    (encode({'imported': False, 'live_verified': False, 'error': ['bad']}), 2),
    (encode(success()), 255),
])
def test_remote_output_allowlist(monkeypatch, tmp_path, payload, returncode):
    monkeypatch.setattr(sync.subprocess, 'run', lambda *a, **k: SimpleNamespace(stdout=payload, returncode=returncode))
    assert sync.sync_capture(private(tmp_path))['error'] == 'WB_SYNC_OUTCOME_UNKNOWN'


def test_receiver_import_preserves_time_cleans_temp_and_refuses_dest_change(tmp_path):
    state = tmp_path / 'state'; state.mkdir(mode=0o700)
    config = tmp_path / 'custom-settings'
    source = str(SCRIPT.parents[1] / 'src')
    receiver = sync.RECEIVER
    env = {**os.environ, 'XDG_CONFIG_HOME': str(config.parent), 'XDG_CACHE_HOME': str(state)}
    data = sample()
    run = subprocess.run([sys.executable, '-c', receiver, *receiver_args(tmp_path)[3:]], input=encode(data), capture_output=True, env=env)
    assert run.returncode == 0, run.stderr.decode()
    assert json.loads(run.stdout) == success()
    base = config / 'contexts/home'
    cookie = json.loads((base / 'wildberries-cookies.json').read_bytes())
    assert cookie['captured_at'] == data['captured_at']
    assert cookie['valid_until'] == data['captured_at'] + 3600
    assert not list(state.glob('.wb-sync-*'))
    names=('wildberries-cookies.json','wildberries-session.json','wildberries-fashion.json')
    old={name:(base/name).read_bytes() for name in names}
    data['dest'] = '-2'
    run = subprocess.run([sys.executable, '-c', receiver, *receiver_args(tmp_path)[3:]], input=encode(data), capture_output=True, env=env)
    assert run.returncode == 2
    assert json.loads(run.stdout) == {'imported': False, 'live_verified': False, 'error': 'WB_DESTINATION_CHANGED'}
    assert {name:(base/name).read_bytes() for name in names} == old
    assert not list(state.glob('.wb-sync-*'))
    assert b'fixture-secret-value' not in run.stdout + run.stderr


def test_destination_code_after_possible_write_remains_unknown(tmp_path):
    state=tmp_path/'state';state.mkdir(mode=0o700)
    config=tmp_path/'custom-settings'
    injection = '''
def import_capture(capture, root, context):
    root.mkdir(parents=True)
    (root / 'partial-write').write_text('fixture')
    raise StoreError('WB_DESTINATION_CHANGED')
'''
    receiver=sync.RECEIVER.replace("result = {'imported': False",injection+"\nresult = {'imported': False",1)
    run=subprocess.run([sys.executable,'-c',receiver,*receiver_args(tmp_path)[3:]],
                       input=encode(sample()),capture_output=True)
    assert run.returncode==2
    assert json.loads(run.stdout)=={'imported':None,'live_verified':False,'error':'WB_DESTINATION_CHANGED'}
    assert (config/'partial-write').exists()
    assert not list(state.iterdir())


def test_receiver_stale_snapshot_cleans_temporary_file(tmp_path):
    state = tmp_path / 'state'; state.mkdir(mode=0o700)
    config = tmp_path / 'custom-settings'
    receiver = sync.RECEIVER
    data = sample(); data['captured_at'] -= 4000
    run = subprocess.run([sys.executable, '-c', receiver, *receiver_args(tmp_path)[3:]], input=encode(data), capture_output=True)
    assert run.returncode == 2
    assert json.loads(run.stdout)['error'] == 'WB_CAPTURE_EXPIRED'
    assert not list(state.iterdir())
    assert not config.exists()


def test_receiver_reports_older_capture_rejection_without_private_data(tmp_path):
    state=tmp_path/'state';state.mkdir(mode=0o700)
    args=[sys.executable,'-c',sync.RECEIVER,*receiver_args(tmp_path)[3:]]
    data=sample()
    first=subprocess.run(args,input=encode(data),capture_output=True)
    assert first.returncode==0
    path=tmp_path/'custom-settings/contexts/home/wildberries-session.json'
    before=path.read_bytes();data['captured_at']-=10
    older=subprocess.run(args,input=encode(data),capture_output=True)
    assert older.returncode==2
    receipt=json.loads(older.stdout)
    # The generic receiver conservatively marks any importer exception unknown.
    assert receipt['imported'] is None and receipt['error']=='SOURCE_CHANGED'
    assert path.read_bytes()==before and not list(state.glob('.wb-sync-*'))
    assert b'fixture-secret-value' not in older.stdout+older.stderr


def test_cli_invalid_input_redacts_contents(tmp_path):
    path = private(tmp_path, {'secret': 'never-print-this-private-value'})
    run = subprocess.run([sys.executable, str(SCRIPT), str(path)], capture_output=True, text=True)
    assert run.returncode == 2
    assert json.loads(run.stdout)['error'] == 'WB_CAPTURE_INVALID'
    assert 'never-print-this-private-value' not in run.stdout + run.stderr


def test_partial_import_failure_reports_unknown_and_cleans_temp(tmp_path):
    state = tmp_path / 'state'; state.mkdir(mode=0o700)
    config = tmp_path / 'custom-settings'
    receiver = sync.RECEIVER
    injection = '''
def import_capture(capture, root, context):
    root.mkdir(parents=True)
    (root / 'partial-write').write_text('fixture')
    raise OSError('fixture-private-error-must-not-leak')
'''
    receiver = receiver.replace("result = {'imported': False", injection + "\nresult = {'imported': False", 1)
    run = subprocess.run([sys.executable, '-c', receiver, *receiver_args(tmp_path)[3:]], input=encode(sample()), capture_output=True)
    assert run.returncode == 2
    assert json.loads(run.stdout) == {'imported': None, 'live_verified': False, 'error': 'WB_REMOTE_IMPORT_FAILED'}
    assert (config / 'partial-write').exists()
    assert not list(state.iterdir())
    assert b'fixture-private-error' not in run.stdout + run.stderr


def test_unknown_import_receipt_is_preserved_only_for_failure(monkeypatch, tmp_path):
    receipt = {'imported': None, 'live_verified': False, 'error': 'WB_REMOTE_IMPORT_FAILED'}
    monkeypatch.setattr(sync.subprocess, 'run', lambda *a, **k: SimpleNamespace(stdout=encode(receipt), returncode=2))
    assert sync.sync_capture(private(tmp_path)) == receipt
    monkeypatch.setattr(sync.subprocess, 'run', lambda *a, **k: SimpleNamespace(stdout=encode(receipt), returncode=0))
    assert sync.sync_capture(private(tmp_path))['error'] == 'WB_SYNC_OUTCOME_UNKNOWN'


def test_local_transport_actual_receiver(tmp_path):
    result = sync.sync_capture(private(tmp_path), target=target(tmp_path, 'local'))
    assert result == success()
    assert (tmp_path / 'custom-settings/contexts/home/wildberries-session.json').exists()


def test_explicit_run_as_is_only_from_target(monkeypatch, tmp_path):
    seen=[]
    monkeypatch.setattr(sync.subprocess, 'run', lambda command, **kw: (seen.append(command) or SimpleNamespace(stdout=encode(success()),returncode=0)))
    sync.sync_capture(private(tmp_path), target={**target(tmp_path), 'run_as':'catalog'})
    assert shlex.split(seen[0][-1])[:4] == ['runuser','-u','catalog','--']


def test_unconfigured_target_never_launches_process(monkeypatch, tmp_path):
    monkeypatch.setattr(sync.session_target, 'load', LOAD_TARGET)
    monkeypatch.setattr(sync.subprocess, 'run', lambda *a, **k: pytest.fail('target required'))
    with pytest.raises(StoreError):
        sync.sync_capture(private(tmp_path), config_path=tmp_path/'no-target.json')
