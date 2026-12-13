import os
from types import SimpleNamespace

import pytest

from ozon_mcp import courier_keeper as k

ADDRESS = 'Санкт-Петербург, Тестовая улица, 10'


@pytest.fixture
def state(tmp_path):
    tmp_path.chmod(0o700)
    fd = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    yield SimpleNamespace(_directory_fd=fd, base_cookie_sha256='a'*64, document=None)
    os.close(fd)


def test_no_policy_never_sends_requests(state):
    assert k.restore(state, lambda _: pytest.fail('unexpected request')) == {'status': 'disabled'}


def test_one_restore_per_import_and_no_old_cookie_reuse(state):
    k.configure(state, ADDRESS, True)
    calls = []
    def switch(address, entry_id=None):
        calls.append(address)
        state.document = {'status': 'verified', 'address': address}
        return {'address_verified': True, 'courier_mode_verified': True}
    assert k.restore(state, switch)['status'] == 'restored'
    assert k.restore(state, switch)['status'] == 'ready'
    assert calls == [ADDRESS]
    state.document = None  # Import retires the old verified cookie overlay.
    state.base_cookie_sha256 = 'b'*64
    assert k.restore(state, switch)['status'] == 'restored'
    assert calls == [ADDRESS, ADDRESS]


def test_failure_or_lost_reply_is_never_replayed_on_same_binding(state):
    k.configure(state, ADDRESS, True)
    calls = []
    def fail(address, entry_id=None):
        calls.append(address)
        raise RuntimeError('private fixture error')
    assert k.restore(state, fail)['status'] == 'requires_action'
    assert k.restore(state, fail)['code'] == 'COURIER_RESTORE_ALREADY_ATTEMPTED'
    assert calls == [ADDRESS]


def test_crashed_running_attempt_and_pending_mutation_stop_automatic_work(state):
    k.configure(state, ADDRESS, True)
    k._save(state, k.ATTEMPT, {'version': 1, 'base_sha256': state.base_cookie_sha256,
                             'address': ADDRESS, 'status': 'running'})
    no_request = lambda _: pytest.fail('must not replay')
    assert k.restore(state, no_request)['status'] == 'requires_action'
    state.document = {'status': 'pending', 'address': ADDRESS}
    assert k.restore(state, no_request)['code'] == 'ADDRESS_OUTCOME_UNKNOWN'


def test_explicit_disable_and_target_update(state):
    assert k.configure(state, ADDRESS, None) is False
    assert k.policy(state) is None
    assert k.configure(state, ADDRESS, True) is True
    other = 'Санкт-Петербург, Другая улица, 20'
    assert k.configure(state, other, None) is True
    assert k.policy(state)['address'] == other
    assert k.configure(state, other, False) is False
    assert k.restore(state, lambda _: pytest.fail('disabled'))['status'] == 'disabled'


def test_keeper_passes_pinned_entry_id_and_retains_it_on_disable(state):
    k.configure(state, ADDRESS, True, entry_id='fixture-entry')
    seen = []
    def select(address, entry_id):
        seen.append((address, entry_id))
        state.document = {'status': 'verified', 'address': address}
        return {'address': address, 'address_verified': True, 'courier_mode_verified': True,
                '_selected_address_book_id': entry_id}
    assert k.restore(state, select)['status'] == 'restored'
    assert seen == [(ADDRESS, 'fixture-entry')]
    k.configure(state, ADDRESS, False)
    assert k.policy(state)['entry_id'] == 'fixture-entry'


def test_invalid_or_linked_policy_fails_closed(state, tmp_path):
    path = tmp_path/k.POLICY
    path.write_text('{"version":1,"enabled":true,"address":"bad"}')
    path.chmod(0o600)
    with pytest.raises(Exception, match='COURIER_KEEPER_STATE_INVALID'):
        k.policy(state)
    path.unlink()
    path.symlink_to(tmp_path/'other')
    with pytest.raises(OSError):
        k.policy(state)


def test_disable_works_without_cookie_snapshot_and_preserves_pending_file(state, tmp_path, monkeypatch):
    k.configure(state, ADDRESS, True)
    pending = tmp_path/'state.json'
    pending.write_text('private fixture pending custody')
    pending.chmod(0o600)
    monkeypatch.setenv('OZON_ADDRESS_STATE_DIR', str(tmp_path))
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    monkeypatch.setenv('OZON_COOKIE_FILE', str(tmp_path/'absent-cookies.json'))
    assert k.disable()['keep_after_refresh'] is False
    assert k.policy(state)['enabled'] is False
    assert pending.read_text() == 'private fixture pending custody'


def test_http_refusal_is_reported_without_details_and_never_retried(state):
    from ozon_mcp.client import Blocked
    k.configure(state, ADDRESS, True, entry_id='fixture-entry')
    calls = []
    def refuse(address, entry_id):
        calls.append((address, entry_id))
        raise Blocked('HTTP_ONLY_BLOCKED (HTTP 403): private upstream detail')
    assert k.restore(state, refuse) == {'status': 'requires_action', 'code': 'HTTP_ONLY_BLOCKED'}
    assert k.restore(state, refuse)['code'] == 'COURIER_RESTORE_ALREADY_ATTEMPTED'
    assert len(calls) == 1
