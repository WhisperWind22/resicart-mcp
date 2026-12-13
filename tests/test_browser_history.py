"""Buyer/session binding and atomic browser-history receipts, all synthetic/offline."""
import copy
import json
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest

from ozon_mcp import browser_history as history
from ozon_mcp.accounts.core import AccountError, AccountService, canonical, digest
from ozon_mcp.accounts.runtime import Runtime
from ozon_mcp.store_sessions import import_snapshot, save_private


def uid():
    return str(uuid.uuid4())


def session(*, captured_at=None, value='synthetic-cookie'):
    return {'version': 1, 'store': 'lavka', 'context_id': 'primary', 'scope': 'account',
            'incognito': True, 'captured_at': time.time() if captured_at is None else captured_at,
            'account_consent': True, 'yandex_sso_consent': False, 'user_agent': 'Fixture Browser',
            'cookies': [{'name': 'session_fixture', 'value': value, 'domain': '.lavka.yandex.ru',
                         'path': '/', 'secure': True, 'httpOnly': True, 'hostOnly': False,
                         'sameSite': 'lax', 'session': True, 'expires': None}]}


@pytest.fixture
def environment(tmp_path):
    config, state = tmp_path/'config', tmp_path/'state'
    import_snapshot(session(), config)
    policy = {'version': 1, 'store': 'lavka', 'account': 'primary', 'live_access': True,
              'permissions': {'cart_write': False, 'checkout': False},
              'adapter': {'history_transport': 'order_log_bff', 'passport_uid': '12345678901234567890'}}
    save_private(config/'accounts/lavka/primary/config.json', policy)
    return config, state, policy


def row(order='order-1', line='0:item-1'):
    return {'order_id': order, 'line_id': line, 'product_id': 'item-1', 'title': 'Продукт',
            'quantity': '2', 'paid_minor': None, 'currency': 'RUB', 'status': 'unknown',
            'occurred_at': None, 'date_kind': 'unknown'}


def captured(environment, *, rows=None, orders=None):
    config, state, _ = environment
    prepared = history.prepare(config, state, 'primary', uid())
    rows = [row()] if rows is None else rows
    snapshot = {'version': 1, 'store': 'lavka', 'account': 'primary', 'capture_id': uid(),
                'nonce': prepared['nonce'], 'session_sha256': prepared['session_sha256'],
                'buyer_fingerprint': prepared['buyer_fingerprint'], 'captured_at': prepared['prepared_at'],
                'source_url': history.SOURCE, 'source_path': history.PATH, 'incognito': True,
                'orders': len({r['order_id'] for r in rows}) if orders is None else orders, 'rows': rows}
    return prepared, snapshot


def runtime(environment):
    config, state, _ = environment
    return Runtime(config, state/'localcart-accounts', store='lavka', account='primary', mode='history')


def counts(environment):
    rt = runtime(environment)
    with sqlite3.connect(rt.state_base/'orders.sqlite3') as db:
        return (db.execute('SELECT count(*) FROM history').fetchone()[0],
                db.execute('SELECT count(*) FROM browser_history_receipts').fetchone()[0])


def test_prepare_binds_private_buyer_and_fresh_session_without_exposing_credentials(environment):
    config, state, policy = environment
    request_id = uid()
    prepared = history.prepare(config, state, 'primary', request_id)
    assert set(prepared) == history.PREPARE_KEYS
    assert prepared['request_id'] == request_id
    assert prepared['buyer_fingerprint'] == digest(['lavka', policy['adapter']['passport_uid']])
    assert prepared['prepared_at'] < prepared['valid_until'] <= prepared['prepared_at'] + 120
    assert prepared['live_verified'] is False and prepared['authenticated_verified'] is False
    assert policy['adapter']['passport_uid'] not in str(prepared) and 'synthetic-cookie' not in str(prepared)
    assert history.prepare(config, state, 'primary', request_id) == prepared


def test_success_commits_buyer_history_receipt_and_nonce_consumption_together(environment):
    config, state, policy = environment
    prepared, snapshot = captured(environment)
    receipt = history.import_snapshot(snapshot, config, state)
    assert receipt['snapshot_sha256'] == digest(snapshot)
    assert receipt['capture_id'] == snapshot['capture_id'] and receipt['rows'] == receipt['orders'] == 1
    assert receipt['source'] == 'browser_export' and receipt['imported'] is True
    assert receipt['live_verified'] is False and receipt['authenticated_verified'] is False
    assert counts(environment) == (1, 1)
    result = runtime(environment).history_page(include_uncertain=True)
    assert result['items'][0]['source'] == 'browser_export'
    assert result['items'][0]['product_id'] == 'item-1' and result['history_scope'] == 'buyer'
    with sqlite3.connect(runtime(environment).state_base/'orders.sqlite3') as db:
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations WHERE nonce=?',
                          (prepared['nonce'],)).fetchone()[0] == snapshot['capture_id']
    raw = (runtime(environment).state_base/'orders.sqlite3').read_bytes()
    assert policy['adapter']['passport_uid'].encode() not in raw and b'synthetic-cookie' not in raw


def test_exact_capture_replay_has_one_receipt_and_different_payload_conflicts(environment):
    config, state, _ = environment
    prepared, snapshot = captured(environment)
    first = history.import_snapshot(snapshot, config, state)
    assert history.import_snapshot(snapshot, config, state) == first
    assert history.import_snapshot(snapshot, config, state, now=prepared['valid_until']+1) == first
    changed = copy.deepcopy(snapshot);changed['rows'][0]['title'] = 'Другой продукт'
    with pytest.raises(AccountError, match='BROWSER_HISTORY_CAPTURE_CONFLICT'):
        history.import_snapshot(changed, config, state)
    assert counts(environment) == (1, 1)


def test_consumed_nonce_cannot_import_another_capture_uuid(environment):
    config, state, _ = environment
    _, snapshot = captured(environment)
    history.import_snapshot(snapshot, config, state)
    snapshot['capture_id'] = uid()
    with pytest.raises(AccountError, match='BROWSER_HISTORY_NONCE_INVALID'):
        history.import_snapshot(snapshot, config, state)
    assert counts(environment) == (1, 1)


def test_read_only_receipt_reconciliation_after_expiry_never_reimports(environment, monkeypatch):
    config, state, _ = environment
    _, snapshot = captured(environment)
    expected = history.import_snapshot(snapshot, config, state)
    monkeypatch.setattr(AccountService, '_import_history', lambda *a, **k: pytest.fail('read-only lookup'))
    # Receipt lookup validates the current private identity but not session liveness.
    from ozon_mcp.accounts import runtime as rt_module
    real = rt_module.time.time
    monkeypatch.setattr(rt_module.time, 'time', lambda: real() + 4000)
    assert history.receipt(config, state, 'primary', snapshot['capture_id']) == expected
    assert counts(environment) == (1, 1)


def test_receipt_lookup_does_not_create_database_or_tables(environment):
    config, state, _ = environment
    with pytest.raises(AccountError, match='BROWSER_HISTORY_RECEIPT_NOT_FOUND'):
        history.receipt(config, state, 'primary', uid())
    assert not state.exists()


def test_expired_nonce_and_stale_capture_fail_without_rows(environment):
    config, state, _ = environment
    prepared, snapshot = captured(environment)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.import_snapshot(snapshot, config, state, now=prepared['valid_until'] + 1)
    assert counts(environment) == (0, 0)


@pytest.mark.parametrize('change', ['session', 'buyer', 'live_access'])
def test_binding_change_between_prepare_and_capture_fails_closed(environment, change):
    config, state, policy = environment
    _, snapshot = captured(environment)
    if change == 'session':
        import_snapshot(session(value='new-session-cookie'), config)
    else:
        policy = copy.deepcopy(policy)
        if change == 'buyer':policy['adapter']['passport_uid'] = '987654321'
        else:policy['live_access'] = False
        save_private(config/'accounts/lavka/primary/config.json', policy)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED|BROWSER_HISTORY_DISABLED'):
        history.import_snapshot(snapshot, config, state)
    assert counts(environment) == (0, 0)


def test_shared_import_mutex_blocks_cookie_rotation_while_history_commits(environment, monkeypatch):
    config, state, _ = environment
    _, snapshot = captured(environment)
    original = AccountService._import_history
    outcomes = []
    def write_in_parallel(*args, **kwargs):
        def rotate():
            try:import_snapshot(session(value='concurrent-cookie'), config)
            except AccountError as exc:outcomes.append(str(exc))
        thread = threading.Thread(target=rotate);thread.start();thread.join(timeout=2)
        assert not thread.is_alive()
        return original(*args, **kwargs)
    monkeypatch.setattr(AccountService, '_import_history', write_in_parallel)
    history.import_snapshot(snapshot, config, state)
    assert outcomes == ['SESSION_IMPORT_BUSY'] and counts(environment) == (1, 1)


def test_existing_session_import_lock_refuses_history_without_retry(environment):
    config, state, _ = environment
    _, snapshot = captured(environment)
    lock = config/'accounts/lavka/primary/.session.json.import-lock';lock.mkdir()
    try:
        with pytest.raises(AccountError, match='^SESSION_IMPORT_BUSY$'):
            history.import_snapshot(snapshot, config, state)
    finally:lock.rmdir()
    assert counts(environment) == (0, 0)


def test_config_identity_race_rolls_back_rows_receipt_and_nonce_consumption(environment, monkeypatch):
    config, state, policy = environment
    _, snapshot = captured(environment)
    original = AccountService._import_history
    def change_uid(*args, **kwargs):
        result = original(*args, **kwargs)
        changed = copy.deepcopy(policy);changed['adapter']['passport_uid'] = '987654321'
        save_private(config/'accounts/lavka/primary/config.json', changed)
        return result
    monkeypatch.setattr(AccountService, '_import_history', change_uid)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        history.import_snapshot(snapshot, config, state)
    assert counts(environment) == (0, 0)
    with sqlite3.connect(runtime(environment).state_base/'orders.sqlite3') as db:
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations').fetchone()[0] is None


def test_injected_failure_after_history_sql_rolls_back_everything(environment, monkeypatch):
    config, state, _ = environment
    _, snapshot = captured(environment)
    original = AccountService._import_history
    def fail(*args, **kwargs):
        original(*args, **kwargs)
        raise AccountError('BROWSER_HISTORY_INVALID')
    monkeypatch.setattr(AccountService, '_import_history', fail)
    with pytest.raises(AccountError):history.import_snapshot(snapshot, config, state)
    assert counts(environment) == (0, 0)


def test_nonce_expiring_during_import_rolls_back_rows_and_receipt(environment, monkeypatch):
    config, state, _ = environment
    prepared, snapshot = captured(environment)
    times = iter([prepared['prepared_at'] + 0.1, prepared['valid_until'] + 1])
    monkeypatch.setattr(history, 'time', SimpleNamespace(time=lambda: next(times)))
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.import_snapshot(snapshot, config, state)
    assert counts(environment) == (0, 0)


def test_only_explicit_zero_order_capture_can_import_no_rows(environment):
    config, state, _ = environment
    _, snapshot = captured(environment, rows=[])
    result = history.import_snapshot(snapshot, config, state)
    assert result['rows'] == result['orders'] == 0
    assert counts(environment) == (0, 1)
    snapshot['orders'] = 1
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):history.normalize(snapshot)


@pytest.mark.parametrize('field,value', [
    ('source_url', 'https://evil.test/history'), ('source_path', '/checkout'),
    ('incognito', False), ('store', 'lamoda'), ('account', '../primary'),
    ('capture_id', 'not-uuid'), ('nonce', 'not-uuid'), ('session_sha256', 'private'),
    ('buyer_fingerprint', 'bad'), ('captured_at', float('nan')), ('orders', True),
])
def test_snapshot_provenance_is_strict(environment, field, value):
    _, snapshot = captured(environment)
    snapshot[field] = value
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):history.normalize(snapshot)


def test_raw_browser_fields_duplicate_rows_and_oversized_snapshot_are_rejected(environment):
    _, snapshot = captured(environment)
    raw = {**snapshot, 'headers': {'secret': 'not allowed'}}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):history.normalize(raw)
    duplicate = {**snapshot, 'rows': snapshot['rows'] * 2}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):history.normalize(duplicate)
    big = {**snapshot, 'rows': [row(line=str(i)) | {'title': 'x' * 512} for i in range(1000)]}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_TOO_LARGE'):history.normalize(big)


def target(config='/trusted/config', state='/trusted/state'):
    return {'version': 1, 'transport': 'local', 'python': sys.executable,
            'source_dir': str(Path(history.__file__).resolve().parents[1]),
            'config_dir': str(config), 'state_dir': str(state)}


def test_native_uses_only_paired_state_path_and_binds_prepare_response(environment):
    config, state, _ = environment
    request = {'version': 1, 'operation': 'history_browser_prepare', 'request_id': uid(),
               'store': 'lavka', 'account': 'primary'}
    expected = history.prepare(config, state, 'primary', request['request_id'])
    calls = []
    def runner(command, **kwargs):
        calls.append((command, kwargs))
        return SimpleNamespace(returncode=0, stdout=canonical(expected).encode())
    assert history.handle(request, target=target(), runner=runner) == expected
    command, kwargs = calls[0]
    assert command[-2:] == ['/trusted/config', '/trusted/state']
    assert kwargs['input'] == canonical(request).encode() and kwargs['timeout'] == 45
    bad = {**request, 'state_dir': '/caller-controlled'}
    assert history.handle(bad, target=target(), runner=lambda *a, **k: pytest.fail('reject before dispatch'))['error'] == 'NATIVE_REQUEST_INVALID'


def test_native_unknown_reply_is_not_retried_and_retains_capture_id(environment):
    _, snapshot = captured(environment)
    request = {'version': 1, 'operation': 'history_browser_import', 'request_id': uid(), 'snapshot': snapshot}
    calls = []
    def runner(*args, **kwargs):
        calls.append(1);raise subprocess.TimeoutExpired('fixed command', 45)
    result = history.handle(request, target=target(), runner=runner)
    assert len(calls) == 1 and result['error'] == 'BROWSER_HISTORY_OUTCOME_UNKNOWN'
    assert result['capture_id'] == snapshot['capture_id'] and result['imported'] is None


def test_native_receiver_round_trip_uses_real_private_database(environment):
    config, state, _ = environment
    prepared = history.handle({'version': 1, 'operation': 'history_browser_prepare', 'request_id': uid(),
                              'store': 'lavka', 'account': 'primary'}, target=target(config, state))
    assert 'error' not in prepared
    snapshot = {'version': 1, 'store': 'lavka', 'account': 'primary', 'capture_id': uid(),
                'nonce': prepared['nonce'], 'session_sha256': prepared['session_sha256'],
                'buyer_fingerprint': prepared['buyer_fingerprint'], 'captured_at': time.time(),
                'source_url': history.SOURCE, 'source_path': history.PATH, 'incognito': True,
                'orders': 1, 'rows': [row()]}
    request = {'version': 1, 'operation': 'history_browser_import', 'request_id': uid(), 'snapshot': snapshot}
    receipt = history.handle(request, target=target(config, state))
    assert set(receipt) == history.RECEIPT_KEYS and receipt['rows'] == 1
    lookup = history.handle({'version': 1, 'operation': 'history_browser_receipt', 'request_id': uid(),
                             'store': 'lavka', 'account': 'primary', 'capture_id': snapshot['capture_id']},
                            target=target(config, state))
    assert {k: v for k, v in lookup.items() if k != 'request_id'} == {k: v for k, v in receipt.items() if k != 'request_id'}
    assert counts(environment) == (1, 1)


def initial_capture(environment):
    prepared, snapshot = captured(environment)
    return prepared, {**snapshot, 'version': 2, 'source_kind': 'lavka_ssr_initial', 'source_path': '/history',
                      'source_updated_at_ms': (prepared['prepared_at'] - 2) * 1000,
                      'document_time_origin_ms': (prepared['prepared_at'] - 3) * 1000}


def test_initial_page_snapshot_retains_original_provenance_in_atomic_receipt(environment):
    config, state, _ = environment
    _, snapshot = initial_capture(environment)
    result = history.import_snapshot(snapshot, config, state)
    assert set(result) == (history.RECEIPT_KEYS - {'request_id'}) | history.SSR_RECEIPT_KEYS
    assert result['snapshot_version'] == 2 and result['source_kind'] == 'lavka_ssr_initial'
    assert result['source_updated_at_ms'] == snapshot['source_updated_at_ms']
    assert result['document_time_origin_ms'] == snapshot['document_time_origin_ms']
    assert result['captured_at'] == snapshot['captured_at']
    assert result['snapshot_sha256'] == digest(snapshot) and counts(environment) == (1, 1)
    assert history.receipt(config, state, 'primary', snapshot['capture_id']) == result


@pytest.mark.parametrize('field,delta', [('source_updated_at_ms', -121), ('document_time_origin_ms', -121),
                                      ('source_updated_at_ms', 31), ('document_time_origin_ms', 31)])
def test_fresh_nonce_and_extraction_cannot_renew_old_or_future_ssr_provenance(environment, field, delta):
    config, state, _ = environment
    prepared, snapshot = initial_capture(environment)
    snapshot[field] = (prepared['prepared_at'] + delta) * 1000
    with pytest.raises(AccountError, match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        history.import_snapshot(snapshot, config, state, now=prepared['prepared_at'])
    assert counts(environment) == (0, 0)


def test_initial_source_expiring_during_import_rolls_back_before_nonce_expiry(environment, monkeypatch):
    config, state, _ = environment
    prepared, snapshot = initial_capture(environment)
    snapshot['source_updated_at_ms'] = (prepared['prepared_at'] - 119) * 1000
    times = iter([prepared['prepared_at'] + 0.1, prepared['prepared_at'] + 2])
    monkeypatch.setattr(history, 'time', SimpleNamespace(time=lambda: next(times)))
    with pytest.raises(AccountError, match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        history.import_snapshot(snapshot, config, state)
    assert counts(environment) == (0, 0)


@pytest.mark.parametrize('change', [
    {'version': 1}, {'source_kind': 'network'}, {'source_path': history.PATH},
    {'source_updated_at_ms': '1000'}, {'document_time_origin_ms': float('nan')},
    {'source_updated_at_ms': True}, {'orders': 21},
])
def test_initial_source_schema_does_not_silently_downgrade_to_network_snapshot(environment, change):
    _, snapshot = initial_capture(environment)
    snapshot.update(change)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        history.normalize(snapshot)


def test_native_initial_import_and_read_only_lookup_preserve_extended_receipt_schema(environment):
    config, state, _ = environment
    _, snapshot = initial_capture(environment)
    imported = history.handle({'version': 1, 'operation': 'history_browser_import', 'request_id': uid(),
                               'snapshot': snapshot}, target=target(config, state))
    assert set(imported) == history.RECEIPT_KEYS | history.SSR_RECEIPT_KEYS
    assert imported['source_kind'] == 'lavka_ssr_initial' and imported['rows'] == 1
    lookup = history.handle({'version': 1, 'operation': 'history_browser_receipt', 'request_id': uid(),
                             'store': 'lavka', 'account': 'primary', 'capture_id': snapshot['capture_id']},
                            target=target(config, state))
    assert lookup['snapshot_sha256'] == imported['snapshot_sha256']
    assert lookup['source_updated_at_ms'] == snapshot['source_updated_at_ms']
    assert lookup['document_time_origin_ms'] == snapshot['document_time_origin_ms']


def test_initial_and_later_network_pages_form_one_buyer_history_union_without_duplicates(environment):
    config, state, _ = environment
    _, initial = initial_capture(environment)
    first = history.import_snapshot(initial, config, state)
    _, later = captured(environment, rows=[{**row(), 'quantity': '3'}, row(order='order-2')])
    second = history.import_snapshot(later, config, state)
    assert first['rows'] == 1 and second['rows'] == 2
    assert counts(environment) == (2, 2)
    items = runtime(environment).history_page(include_uncertain=True)['items']
    assert len(items) == 2 and len({(r['order_id'], r['line_id']) for r in items}) == 2
    assert next(r for r in items if r['order_id'] == 'order-1')['quantity'] == '3'
    assert history.receipt(config, state, 'primary', initial['capture_id']) == first


@pytest.mark.parametrize('initial', [False, True])
def test_namespaced_product_id_and_whole_identifier_hash_survive_import_without_core_changes(environment, initial):
    config, state, _ = environment
    _, snapshot = initial_capture(environment) if initial else captured(environment)
    product = 'namespace_01:product-0123456789abcdef0123456'
    snapshot['rows'][0].update(product_id=product, line_id='0:' + digest(product)[:32])
    history.import_snapshot(snapshot, config, state)
    [saved] = runtime(environment).history_page(include_uncertain=True)['items']
    assert saved['product_id'] == product
    assert saved['line_id'] == '0:' + digest(product)[:32]


@pytest.mark.parametrize('operation', ['prepare', 'import'])
def test_lavka_service_configuration_aba_rejected_before_history_transaction(environment, monkeypatch, operation):
    config, state, _ = environment
    _, snapshot = captured(environment)
    original = Runtime.configuration
    calls = []
    def aba(runtime):
        value = original(runtime)
        calls.append(1)
        if len(calls) == (1 if operation == 'prepare' else 2):
            value['adapter']['passport_uid'] = '9876543210'
        return value
    monkeypatch.setattr(Runtime, 'configuration', aba)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        if operation == 'prepare':
            history.prepare(config, state, 'primary', uid())
        else:
            history.import_snapshot(snapshot, config, state)
    assert counts(environment) == (0, 0)
