"""Synthetic buyer-bound history identities; credentials and write grants stay separate."""
import copy
import json
import sqlite3
import time

import pytest

from ozon_mcp.accounts import core, history_io, runtime
from ozon_mcp.accounts.mock_backend import MockShop, PRODUCTS
from ozon_mcp.store_sessions import import_snapshot, save_private
from test_store_sessions import sample

# Synthetic UID used only to exercise deterministic partitioning.
UID = '123456789012345'


def row(order='fixture-order', title='Fixture milk'):
    return {'order_id': order, 'line_id': 'fixture-line', 'product_id': 'fixture-product',
            'title': title, 'quantity': '2', 'paid_minor': None, 'currency': 'RUB',
            'status': 'received', 'occurred_at': None, 'date_kind': 'unknown'}


def configure(root, *, uid=UID, calibrated=True, store='lavka', account='primary', live=False):
    value = {'version': 1, 'store': store, 'account': account, 'live_access': live,
             'permissions': {'cart_write': False, 'checkout': False}, 'adapter': {}}
    if calibrated:
        value['adapter'] = {'history_transport': 'order_log_bff', 'passport_uid': uid}
    base = core.private_directory(root / 'config')
    for part in ('accounts', store, account):
        base = core.private_directory(base / part)
    save_private(base / 'config.json', value)
    return value


def snapshot(root, *, store='lavka', account='primary', cookie_value='fixture-session-1'):
    value = sample(store)
    value['context_id'] = account
    value['cookies'][0]['value'] = cookie_value
    import_snapshot(value, root / 'config')
    return runtime.Runtime(root / 'config', root / 'state', store=store, account=account, mode='history')


def service(root, session='a' * 64, history=None, *, adapter=None, policy=None):
    return core.AccountService(root / 'state', adapter or object(), store='lavka', account='primary',
                               session_generation=session, history_generation=history, policy=policy)


def test_same_explicit_buyer_keeps_history_after_account_cookie_rotation(tmp_path):
    root = tmp_path.resolve(); config = configure(root); rt = snapshot(root)
    with rt.service() as (before, _):
        before.import_history([row(), row('second-order')], source='browser_export')
        old_session = before.session_generation
        bound_history = before.history_generation
        cursor = before.history_page(limit=1)['next_cursor']
    snapshot(root, cookie_value='fixture-session-2')
    with rt.service() as (after, _):
        assert after.session_generation != old_session
        assert after.history_generation == bound_history == runtime.history_identity(config)
        assert len(after.search_history()['items']) == 2
        assert after.history_page(cursor=cursor)['items']
        assert after.search_history()['history_scope'] == 'buyer'
        assert after.search_history()['session_scoped'] is False
        assert after.purchase_summary()['received_lines'] == 2
        assert rt.suggest_repeat('fixture-order')['items'][0]['quantity'] == 2
    sessions = rt.history_sessions()
    assert sessions['current_generation'] == bound_history
    assert sessions['partitions'] == [{'generation': bound_history, 'lines': 2}]


def test_different_bound_uid_or_account_does_not_merge_saved_history(tmp_path):
    root = tmp_path.resolve(); configure(root); rt = snapshot(root)
    rt.import_rows([row()])
    cursor = rt.history_page(limit=1)['next_cursor']
    configure(root, uid='987654321012345')
    assert rt.search_history()['items'] == []
    # An expired/unchanged account label is never a reason to merge another UID.
    with rt.service() as (other, _):
        other_generation = other.history_generation
    configure(root)
    with rt.service() as (original, _):
        assert original.history_generation != other_generation
        assert original.search_history()['items']
    configure(root, account='other')
    other_rt = snapshot(root, account='other')
    assert other_rt.search_history()['items'] == []


def test_legacy_session_history_is_not_implicitly_carried_into_bound_buyer(tmp_path):
    root = tmp_path.resolve(); configure(root, calibrated=False); rt = snapshot(root)
    rt.import_rows([row()])
    with rt.service() as (legacy, _):
        legacy_generation = legacy.session_generation
        assert legacy.history_generation == legacy_generation
    configure(root)
    assert rt.search_history()['items'] == []
    result = rt.carry_history(legacy_generation)  # Explicit operator-only carry still exists.
    assert result['carried'] == 1 and result['approvals_carried'] is False
    assert rt.search_history()['items'][0]['order_id'] == 'fixture-order'


def test_default_service_and_uncalibrated_runtime_remain_session_scoped(tmp_path):
    root = tmp_path.resolve()
    before = service(root); before.import_history([row()], source='operator_export')
    assert before.history_generation == before.session_generation
    assert before.search_history()['session_scoped'] is True
    assert service(root, session='b' * 64).search_history()['items'] == []
    configure(root, calibrated=False); rt = snapshot(root)
    rt.import_rows([row('runtime-order')])
    snapshot(root, cookie_value='rotated')
    assert rt.search_history()['items'] == []


@pytest.mark.parametrize('change', [
    lambda c: c.update(store='ozon'), lambda c: c.update(backend='mock'),
    lambda c: c.update(account='../foreign'), lambda c: c['adapter'].pop('passport_uid'),
    lambda c: c['adapter'].update(passport_uid=True), lambda c: c['adapter'].update(passport_uid='001'),
    lambda c: c['adapter'].update(passport_uid='1' * 21), lambda c: c['adapter'].pop('history_transport'),
])
def test_stable_identity_requires_explicit_valid_lavka_calibration(change):
    config = {'store': 'lavka', 'account': 'primary',
              'adapter': {'history_transport': 'order_log_bff', 'passport_uid': UID}}
    change(config)
    assert runtime.history_identity(config) is None


def test_history_identity_formula_is_exact_and_does_not_depend_on_credentials():
    config = {'store': 'lavka', 'account': 'primary', 'live_access': False,
              'adapter': {'history_transport': 'order_log_bff', 'passport_uid': UID}}
    expected = core.digest({'store': 'lavka', 'account': 'primary', 'buyer': UID,
                            'basis': 'bound_browser_history_identity'})
    assert runtime.history_identity(config) == expected
    config['live_access'] = True
    assert runtime.history_identity(config) == expected
    assert UID not in expected


def test_rotating_credentials_does_not_carry_checkout_approval_or_cart_plan(tmp_path):
    root = tmp_path.resolve(); shop = MockShop(root / 'shop', 'lavka')
    policy = {'cart_write': True, 'checkout': True, 'max_total_minor': 1000000}
    old = service(root, history='7' * 64, adapter=shop, policy=policy)
    old.context_fingerprint = 'fixture-context'
    old.import_history([row()], source='browser_export')
    second_product = PRODUCTS['lavka'][1]
    plan = old.plan_cart([{'product_id': second_product, 'quantity': 2}])
    quote = old.prepare_checkout(); old.approve_local(quote['quote_id'])
    after = service(root, session='b' * 64, history='7' * 64, adapter=shop, policy=policy)
    after.context_fingerprint = 'fixture-context'
    assert after.search_history()['items']
    before_cart = shop.cart()
    with pytest.raises(core.AccountError, match='^SESSION_CHANGED$'):
        after.apply_cart_plan(plan['plan_id'])
    with pytest.raises(core.AccountError, match='^SESSION_CHANGED$'):
        after.commit_checkout(quote['quote_id'])
    assert shop.cart() == before_cart
    with after.db() as db:
        assert db.execute('SELECT generation,state FROM quotes').fetchone()['generation'] == 'a' * 64
        assert db.execute('SELECT generation FROM cart_plans').fetchone()['generation'] == 'a' * 64


def test_browser_export_source_roundtrip_uses_bound_history_partition(tmp_path):
    root = tmp_path.resolve(); bound = service(root, history='7' * 64)
    bound.import_history([row()], source='browser_export')
    rotated = service(root, session='b' * 64, history='7' * 64)
    result = history_io.export_file(rotated, root / 'export/data.json')
    document = json.loads((root / 'export/data.json').read_text())
    assert result['exported'] == 1 and document['items'][0]['source'] == 'browser_export'
    assert history_io.import_document(document, 'lavka') == [row()]
    target = core.AccountService(root / 'other', object(), store='lavka', account='primary',
                                 session_generation='c' * 64, history_generation='7' * 64)
    target.import_history(history_io.import_document(document, 'lavka'), source='browser_export')
    assert target.search_history()['items'][0]['source'] == 'browser_export'


@pytest.mark.parametrize('source', ['arbitrary', 'Browser_export', {}, []])
def test_import_sources_are_finite_and_rejected_before_writes(tmp_path, source):
    s = service(tmp_path.resolve())
    with pytest.raises(core.AccountError, match='^HISTORY_SOURCE_INVALID$'):
        s.import_history([row()], source=source)
    assert s.search_history()['items'] == []
    document = [{**row(), 'source': source}]
    with pytest.raises(core.AccountError, match='^HISTORY_SOURCE_INVALID$'):
        history_io.import_document(document, 'lavka')


def test_helper_requires_caller_transaction_and_validates_full_batch_first(tmp_path):
    s = service(tmp_path.resolve(), history='7' * 64)
    invalid = {**row('invalid-order'), 'quantity': 'not-a-count'}
    with s.db() as db:
        with pytest.raises(core.AccountError, match='^HISTORY_TRANSACTION_REQUIRED$'):
            s._import_history(db, [row()], source='browser_export')
        db.execute('BEGIN IMMEDIATE')
        with pytest.raises(core.AccountError, match='^INVALID_QUANTITY$'):
            s._import_history(db, [row(), invalid], source='browser_export')
        assert db.execute('SELECT COUNT(*) FROM history').fetchone()[0] == 0
        assert s._import_history(db, [row()], source='browser_export') == {'imported': 1, 'complete': False}
        assert db.in_transaction
    assert s.search_history()['items']


def test_history_and_receipt_share_one_atomic_transaction(tmp_path):
    s = service(tmp_path.resolve(), history='7' * 64)
    with s.db() as db:
        db.execute('CREATE TABLE browser_receipts(id TEXT PRIMARY KEY)')
    with pytest.raises(RuntimeError, match='fixture failure'):
        with s.db() as db:
            db.execute('BEGIN IMMEDIATE')
            s._import_history(db, [row()], source='browser_export')
            db.execute('INSERT INTO browser_receipts VALUES (?)', ('fixture-receipt',))
            raise RuntimeError('fixture failure')
    with s.db() as db:
        assert db.execute('SELECT COUNT(*) FROM history').fetchone()[0] == 0
        assert db.execute('SELECT COUNT(*) FROM browser_receipts').fetchone()[0] == 0
    with s.db() as db:
        db.execute('BEGIN IMMEDIATE')
        s._import_history(db, [row()], source='browser_export')
        db.execute('INSERT INTO browser_receipts VALUES (?)', ('fixture-receipt',))
    with s.db() as db:
        assert db.execute('SELECT COUNT(*) FROM history').fetchone()[0] == 1
        assert db.execute('SELECT COUNT(*) FROM browser_receipts').fetchone()[0] == 1


def test_sql_partial_failure_rolls_back_complete_import_and_keeps_previous_rows(tmp_path):
    s = service(tmp_path.resolve())
    s.import_history([row(title='Original')], source='store_api')
    with s.db() as db:
        db.execute("CREATE TRIGGER fixture_failure BEFORE INSERT ON history WHEN NEW.order_id='failure' BEGIN SELECT RAISE(ABORT,'fixture failure'); END")
    with pytest.raises(sqlite3.IntegrityError, match='fixture failure'):
        s.import_history([row(title='Changed'), row('failure')], source='browser_export')
    result = s.search_history()['items']
    assert len(result) == 1 and result[0]['title'] == 'Original'


def test_duplicate_batch_is_rejected_before_any_insert(tmp_path):
    s = service(tmp_path.resolve())
    with pytest.raises(core.AccountError, match='^DUPLICATE_HISTORY_LINE$'):
        s.import_history([row(), row()], source='browser_export')
    assert s.search_history()['items'] == []
