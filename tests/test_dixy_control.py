"""Real process/lock boundaries using synthetic metadata; no store requests."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

import pytest

from ozon_mcp import dixy_control as control, store_gate
from ozon_mcp.grocery import StoreError


@pytest.fixture(autouse=True)
def isolate(monkeypatch,tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))
    store_gate._STATE.clear()
    yield
    store_gate._STATE.clear()


def child(root, code):
    env = {**os.environ, 'PYTHONPATH': str(Path(__file__).parents[1] / 'src')}
    return subprocess.run([sys.executable, '-c',
        'from ozon_mcp import dixy_control as c, store_gate; from pathlib import Path; '
        f'root=Path({str(root)!r}); ' + code], env=env, capture_output=True, text=True, timeout=10)


def test_status_missing_is_read_only(tmp_path):
    root = tmp_path/'absent'
    assert control.status(root)['status'] == 'idle'
    assert not root.exists()


def test_success_is_idle_and_contains_only_metadata(tmp_path):
    with control.operation(tmp_path) as lease:
        view = control.status(tmp_path)
        assert view['status'] == 'running' and view['busy'] and not view['requires_recovery']
        lease.complete()
    assert control.status(tmp_path)['status'] == 'idle'
    assert control.status(tmp_path)['retry_after_until'] == 0
    assert control.status(tmp_path)['retry_after_seconds'] == 0
    raw = json.loads((tmp_path/'address-state/dixy-control.json').read_text())
    assert set(raw) == control._KEYS
    assert (tmp_path/'address-state/dixy-control.json').stat().st_mode & 0o777 == 0o600


def test_upstream_refusal_blocks_another_process_and_survives_floor(tmp_path, monkeypatch):
    proc = child(tmp_path, "\nwith c.operation(root):\n store_gate.refuse('dixy','HTTP_403','1800')\n")
    assert proc.returncode == 0, proc.stderr
    before = control.status(tmp_path)
    assert before['status'] == 'recovery_required' and before['reason'] == 'UPSTREAM_REFUSAL'
    assert before['retry_after_seconds'] >= 1800
    proc = child(tmp_path, "\nwith c.operation(root):\n raise AssertionError('must not dispatch')\n")
    assert proc.returncode != 0 and 'DIXY_CONTROL_RECOVERY_REQUIRED' in proc.stderr
    with pytest.raises(StoreError, match='IDENTITY_MISMATCH'):
        control.clear('wrong', root=tmp_path)
    with pytest.raises(StoreError, match='COOLDOWN'):
        control.clear(before['op_id'], root=tmp_path)
    monkeypatch.setattr(control.time, 'time', lambda:before['retry_after_until']+1)
    assert control.status(tmp_path)['requires_recovery']  # Never automatically unlock at 900s.
    cleared = control.clear(before['op_id'], root=tmp_path)
    assert cleared['status'] == 'idle' and cleared['retry_after_until'] == 0
    assert cleared['retry_after_seconds'] == 0


def test_abandoned_running_is_unknown_and_not_replayed(tmp_path):
    proc = child(tmp_path, "\nwith c.operation(root):\n __import__('os')._exit(17)\n")
    assert proc.returncode == 17
    view = control.status(tmp_path)
    assert view['status'] == 'recovery_required' and not view['busy']
    assert view['reason'] == 'OUTCOME_UNKNOWN' and view['retry_after_seconds'] >= 899
    with pytest.raises(StoreError, match='RECOVERY_REQUIRED'):
        with control.operation(tmp_path):
            pytest.fail('must not run')


def test_busy_process_cannot_clear_or_start_and_does_not_alter_owner(tmp_path):
    with control.operation(tmp_path) as lease:
        before = control.status(tmp_path)
        proc = child(tmp_path, "\nwith c.operation(root):\n raise AssertionError('busy')\n")
        assert proc.returncode != 0 and 'DIXY_CONTROL_BUSY' in proc.stderr
        with pytest.raises(StoreError, match='BUSY'):
            control.clear(before['op_id'], root=tmp_path)
        assert control.status(tmp_path)['op_id'] == before['op_id']
        lease.complete()
    assert control.status(tmp_path)['status'] == 'idle'


@pytest.mark.parametrize('code', ['SESSION_CHANGED_RECONNECT_CONTEXT','CONTEXT_CHANGED_RETRY','SESSION_EXPIRED'])
def test_known_local_revision_failures_do_not_poison_provider(tmp_path, code):
    with pytest.raises(StoreError, match=code):
        with control.operation(tmp_path):
            raise StoreError(code)
    assert control.status(tmp_path)['status'] == 'idle'


def test_unexpected_failure_latches_without_leaking_message(tmp_path):
    with pytest.raises(RuntimeError):
        with control.operation(tmp_path):
            raise RuntimeError('secret-cookie=value')
    assert control.status(tmp_path)['reason'] == 'OUTCOME_UNKNOWN'
    assert 'secret' not in (tmp_path/'address-state/dixy-control.json').read_text()


def test_corrupt_or_symlink_state_fails_closed(tmp_path):
    with control.operation(tmp_path) as lease:
        lease.complete()
    path = tmp_path/'address-state/dixy-control.json'
    path.write_text('{"cookie":"never exposed"}')
    assert control.status(tmp_path)['status'] == 'recovery_required'
    with pytest.raises(StoreError):
        with control.operation(tmp_path):
            pytest.fail('corrupt state')
    path.unlink()
    path.symlink_to(tmp_path/'outside')
    assert control.status(tmp_path)['requires_recovery']
