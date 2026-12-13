"""Synthetic WB browser history; no retailer requests or authentication claims."""
import copy
import json
import sqlite3
import time
import uuid
from pathlib import Path

import pytest

from ozon_mcp import browser_history as h
from ozon_mcp.accounts.core import AccountError, AccountService, digest
from ozon_mcp.accounts.runtime import CAPABILITIES, Runtime, history_identity
from ozon_mcp.store_sessions import import_snapshot, save_private, normalize_snapshot


def uid():
    return str(uuid.uuid4())


def session(account='primary', value='synthetic-wb-cookie', captured_at=None):
    return {'version': 1, 'store': 'wildberries', 'context_id': account, 'scope': 'account',
            'incognito': True, 'captured_at': time.time() if captured_at is None else captured_at,
            'account_consent': True, 'yandex_sso_consent': False, 'user_agent': 'Fixture Browser',
            'cookies': [{'name': 'session_fixture', 'value': value, 'domain': '.wildberries.ru',
                         'path': '/', 'secure': True, 'httpOnly': True, 'hostOnly': False,
                         'sameSite': 'lax', 'session': True, 'expires': None}]}


@pytest.fixture
def env(tmp_path):
    config, state = tmp_path/'config', tmp_path/'state'
    import_snapshot(session(), config)
    return config, state


def rt(env, account='primary'):
    return Runtime(env[0], env[1]/'localcart-accounts', store='wildberries', account=account)


def bound(env, account='primary'):
    return h.bind(*env, account, digest(['wildberries', 'synthetic-buyer']))


def row(i=1):
    return {'order_id': f'order-{i}', 'line_id': f'rid-{i}', 'product_id': '123456',
            'title': 'Synthetic product', 'quantity': None, 'paid_minor': None, 'currency': None,
            'status': 'unknown', 'occurred_at': None, 'date_kind': 'unknown'}


def capture(env, account='primary', rows=None):
    bound(env, account)
    p = h.prepare(*env, account, uid(), store='wildberries')
    rows = [row()] if rows is None else rows
    return p, {'version': 3, 'store': 'wildberries', 'account': account, 'capture_id': uid(),
               'nonce': p['nonce'], 'session_sha256': p['session_sha256'],
               'buyer_fingerprint': p['buyer_fingerprint'], 'config_revision': p['config_revision'],
               'captured_at': p['prepared_at'], 'source_url': h.WB_SOURCE, 'source_path': h.WB_PATH,
               'incognito': True, 'orders': len({r['order_id'] for r in rows}), 'rows': rows,
               'source_kind': 'wb_purchases', 'source_requested_at': p['prepared_at'],
               'document_time_origin_ms': p['prepared_at']*1000}


def counts(env):
    with rt(env).service() as (s, _), s.db() as db:
        return tuple(db.execute(f'SELECT COUNT(*) FROM {t}').fetchone()[0]
                     for t in ('history', 'browser_history_receipts'))


def test_bind_is_explicit_readonly_idempotent_and_never_claims_auth(env):
    result = bound(env)
    assert result['bound'] is True and result['live_verified'] is result['authenticated_verified'] is False
    assert rt(env).configuration()['permissions'] == {'cart_write': False, 'checkout': False}
    assert bound(env) == result
    assert 'synthetic-wb-cookie' not in json.dumps(result)
    assert CAPABILITIES['wildberries'] == set()
    with pytest.raises(AccountError, match='CAPABILITY_UNAVAILABLE'):
        rt(env).sync_history()
    config_path = rt(env).config_base/'config.json'
    before = config_path.read_bytes()
    with pytest.raises(AccountError, match='BUYER_BINDING_CONFLICT'):
        h.bind(*env, 'primary', 'f'*64)
    assert config_path.read_bytes() == before


def test_bind_requires_fresh_exact_account_scope_session(env):
    old = time.time()-3601
    save_private(rt(env).config_base/'session.json', normalize_snapshot(session(captured_at=old), now=old))
    with pytest.raises(AccountError, match='SESSION_EXPIRED'):
        bound(env)
    assert not (rt(env).config_base/'config.json').exists()
    with pytest.raises(AccountError):
        bound(env, 'other')


def test_bind_uses_shared_session_import_fence(env):
    lock = rt(env).config_base/'.session.json.import-lock'
    lock.mkdir()
    try:
        with pytest.raises(AccountError, match='SESSION_IMPORT_BUSY'):
            bound(env)
    finally:
        lock.rmdir()
    assert not (rt(env).config_base/'config.json').exists()


def test_import_atomic_receipt_replay_and_buyer_partition_survives_cookie_rotation(env):
    prepared, snapshot = capture(env)
    result = h.import_snapshot(snapshot, *env)
    assert result['snapshot_version'] == 3 and result['source_kind'] == 'wb_purchases'
    assert result['config_revision'] == prepared['config_revision']
    assert result['authenticated_verified'] is False
    assert h.import_snapshot(snapshot, *env, now=prepared['valid_until']+1) == result
    assert counts(env) == (1, 1)
    identity = history_identity(rt(env).configuration())
    import_snapshot(session(value='rotated-synthetic-cookie'), env[0])
    assert history_identity(rt(env).configuration()) == identity
    page = rt(env).history_page(include_uncertain=True)
    assert page['history_scope'] == 'buyer' and len(page['items']) == 1
    assert h.receipt(*env, 'primary', snapshot['capture_id'], store='wildberries') == result
    changed = copy.deepcopy(snapshot);changed['rows'][0]['title'] = 'Changed'
    with pytest.raises(AccountError, match='BROWSER_HISTORY_CAPTURE_CONFLICT'):
        h.import_snapshot(changed, *env)
    assert counts(env) == (1, 1)


def test_wb_over21_orders_allowed_but_1000rows_bound(env):
    _, snapshot = capture(env, rows=[row(i) for i in range(30)])
    assert h.import_snapshot(snapshot, *env)['orders'] == 30
    invalid = {**snapshot, 'rows': [row(i) for i in range(1001)], 'orders': 1001}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.normalize(invalid)


@pytest.mark.parametrize('field,value', [
    ('store','lavka'), ('version',1), ('source_kind','lavka_ssr_initial'),
    ('source_path','/api/other'), ('source_url','https://evil.invalid/lk/myorders/archive'),
    ('source_url','https://www.wildberries.ru/lk/myorders/archive?x=1'),
    ('config_revision','z'*64), ('document_time_origin_ms',float('inf'))])
def test_schema_rejects_cross_store_routes_and_untrusted_fields(env, field, value):
    _, snapshot = capture(env);snapshot[field] = value
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.normalize(snapshot)


def test_bare_host_normalizes_only_exact_verified_route(env):
    _, snapshot = capture(env)
    snapshot['source_url'] = 'https://wildberries.ru/lk/myorders/archive'
    assert h.normalize(snapshot)['source_url'] == h.WB_SOURCE
    snapshot['source_url'] += '/'
    with pytest.raises(AccountError):
        h.normalize(snapshot)


@pytest.mark.parametrize('field,age', [('source_requested_at',121), ('source_requested_at',-31), ('document_time_origin_ms',-31)])
def test_old_or_future_original_source_rejected(env, field, age):
    p, snapshot = capture(env)
    snapshot[field] = (p['prepared_at']-age)*(1000 if field.endswith('_ms') else 1)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        h.import_snapshot(snapshot, *env, now=p['prepared_at'])
    assert counts(env) == (0, 0)


def test_request_before_prepare_rejected_even_if_recent(env):
    p, snapshot = capture(env);snapshot['source_requested_at'] -= .001
    with pytest.raises(AccountError, match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        h.import_snapshot(snapshot, *env)
    assert counts(env) == (0, 0)


@pytest.mark.parametrize('what', ['session', 'config'])
def test_session_or_config_changed_after_prepare_rejected(env, what):
    _, snapshot = capture(env)
    if what == 'session':
        import_snapshot(session(value='rotated-synthetic-cookie'), env[0])
    else:
        config = rt(env).configuration();config['permissions']['max_total_minor'] = 1
        save_private(rt(env).config_base/'config.json', config)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        h.import_snapshot(snapshot, *env)
    assert counts(env) == (0, 0)


def test_config_changed_during_sql_rolls_back_rows_receipt_nonce(env, monkeypatch):
    _, snapshot = capture(env)
    original = AccountService._import_history
    def racing(service, db, rows, **kw):
        result = original(service, db, rows, **kw)
        config = rt(env).configuration();config['permissions']['max_total_minor'] = 2
        save_private(rt(env).config_base/'config.json', config)
        return result
    monkeypatch.setattr(AccountService, '_import_history', racing)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        h.import_snapshot(snapshot, *env)
    assert counts(env) == (0, 0)
    with rt(env).service() as (s, _), s.db() as db:
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations').fetchone()[0] is None


def test_nonce_and_receipt_cannot_cross_accounts(env):
    _, snapshot = capture(env)
    import_snapshot(session(account='other'), env[0]);bound(env, 'other')
    changed = {**snapshot, 'account':'other'}
    # Session binding already differs before nonce lookup.
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        h.import_snapshot(changed, *env)
    h.import_snapshot(snapshot, *env)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_RECEIPT_NOT_FOUND'):
        h.receipt(*env, 'other', snapshot['capture_id'], store='wildberries')


def test_dispatch_bind_prepare_import_receipt_exact_contract(env):
    def dispatch(op, **extra):
        return h.dispatch({'version':1,'operation':op,'request_id':uid(), **extra}, *env)
    b = dispatch('history_browser_bind', store='wildberries', account='primary', buyer_fingerprint='a'*64)
    assert set(b) == h.BIND_KEYS
    p = dispatch('history_browser_prepare', store='wildberries', account='primary')
    assert set(p) == h.PREPARE_KEYS|{'config_revision'}
    # Empty history must be an explicit source capture, never an inferred success.
    snapshot = {'version':3, 'store':'wildberries', 'account':'primary', 'capture_id':uid(),
                **{k:p[k] for k in ('nonce','session_sha256','buyer_fingerprint','config_revision')},
                'captured_at':p['prepared_at'], 'source_url':h.WB_SOURCE,'source_path':h.WB_PATH,
                'incognito':True,'orders':0,'rows':[], 'source_kind':'wb_purchases',
                'source_requested_at':p['prepared_at'],'document_time_origin_ms':p['prepared_at']*1000}
    result = dispatch('history_browser_import', snapshot=snapshot)
    assert set(result) == h.RECEIPT_KEYS|h.WB_RECEIPT_KEYS
    lookup = dispatch('history_browser_receipt',store='wildberries',account='primary',capture_id=snapshot['capture_id'])
    assert {k:v for k,v in result.items() if k!='request_id'} == {k:v for k,v in lookup.items() if k!='request_id'}


@pytest.mark.parametrize('document_age', [0, 1000])
@pytest.mark.parametrize('snapshot_version', [3, 4])
def test_native_real_receiver_bind_prepare_import_lookup(env, document_age, snapshot_version):
    import sys
    target = {'version':1, 'transport':'local', 'python':sys.executable,
              'source_dir':str(Path(h.__file__).resolve().parents[1]),
              'config_dir':str(env[0]), 'state_dir':str(env[1])}
    def call(operation, **extra):
        return h.handle({'version':1,'request_id':uid(),'operation':operation, **extra},target=target)
    b = call('history_browser_bind', store='wildberries',account='primary',buyer_fingerprint='b'*64)
    assert set(b) == h.BIND_KEYS
    p = call('history_browser_prepare',store='wildberries',account='primary')
    assert set(p) == h.PREPARE_KEYS|{'config_revision'}
    snapshot = {'version':snapshot_version,'store':'wildberries','account':'primary','capture_id':uid(),
                **{k:p[k] for k in ('nonce','session_sha256','buyer_fingerprint','config_revision')},
                'captured_at':time.time(),'source_requested_at':p['prepared_at'],
                'source_kind':'wb_purchases','document_time_origin_ms':(p['prepared_at']-document_age)*1000,
                'source_url':h.WB_SOURCE,'source_path':h.WB_PATH,'incognito':True,'orders':1,'rows':[row()]}
    if snapshot_version == 4:
        snapshot.update(unknown_order_lines=1, orders=0, rows=[{**row(), 'order_id':None}])
    result = call('history_browser_import',snapshot=snapshot)
    assert set(result) == h.RECEIPT_KEYS|h.WB_RECEIPT_KEYS|(h.WB_UNKNOWN_KEYS if snapshot_version == 4 else set())
    assert result['rows'] == 1 and result['snapshot_sha256'] == digest(snapshot)
    if snapshot_version == 4:
        assert result['unknown_order_lines'] == 1 and result['orders'] == 0
    lookup = call('history_browser_receipt',store='wildberries',account='primary',capture_id=snapshot['capture_id'])
    assert {k:v for k,v in result.items() if k!='request_id'} == {k:v for k,v in lookup.items() if k!='request_id'}
    assert counts(env) == (1, 1)


def test_import_cookie_rotation_is_fenced_while_sql_transaction_runs(env, monkeypatch):
    _, snapshot = capture(env)
    original = AccountService._import_history
    outcomes = []
    def writing(service, db, rows, **kw):
        try:
            import_snapshot(session(value='concurrent-fixture'), env[0])
        except AccountError as exc:
            outcomes.append(str(exc))
        return original(service, db, rows, **kw)
    monkeypatch.setattr(AccountService,'_import_history',writing)
    h.import_snapshot(snapshot,*env)
    assert outcomes == ['SESSION_IMPORT_BUSY'] and counts(env) == (1, 1)


def test_bind_detects_session_swap_before_writing_config(env, monkeypatch):
    original = h.load_session
    calls = []
    def swapping(*args, **kw):
        result = original(*args,**kw)
        calls.append(1)
        if len(calls) == 2:
            result = {**result, 'user_agent':'Different fixture'}
        return result
    monkeypatch.setattr(h,'load_session',swapping)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        bound(env)
    assert not (rt(env).config_base/'config.json').exists()


def test_bind_detects_config_swap_and_preserves_other_buyer(env, monkeypatch):
    bound(env)
    original = Runtime.configuration
    calls = []
    def swapping(runtime):
        config = original(runtime)
        if runtime.store == 'wildberries':
            calls.append(1)
            if len(calls) == 2:
                config['adapter']['buyer_fingerprint'] = 'f'*64
                save_private(runtime.config_base/'config.json',config)
        return config
    monkeypatch.setattr(Runtime,'configuration',swapping)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        bound(env)
    assert original(rt(env))['adapter']['buyer_fingerprint'] == 'f'*64


def test_unknown_raw_row_fields_and_oversize_payload_never_imported(env):
    _, snapshot = capture(env)
    bad = copy.deepcopy(snapshot);bad['rows'][0]['headers'] = {'Authorization':'synthetic-never-store'}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.import_snapshot(bad,*env)
    bad = {**snapshot,'rows':[{**row(i),'title':'x'*512} for i in range(1000)],'orders':1000}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_TOO_LARGE'):
        h.import_snapshot(bad,*env)
    assert counts(env) == (0, 0)


def test_unknown_money_currency_survives_import_search_and_export(env, tmp_path):
    from ozon_mcp.accounts.history_io import import_document
    unknown = {**row(), 'currency':None}
    _, snapshot = capture(env, rows=[unknown])
    assert h.import_snapshot(snapshot,*env)['rows'] == 1
    saved = rt(env).history_page(include_uncertain=True)['items'][0]
    assert saved['currency'] is saved['paid_minor'] is saved['quantity'] is None
    path = tmp_path/'private-export'/'history.json'
    assert rt(env).export_history(path, include_uncertain=True)['exported'] == 1
    exported = json.loads(path.read_text())
    assert import_document(exported,'wildberries') == [unknown]


@pytest.mark.parametrize('paid,currency', [(0,None), (1,None), (None,'USD'), (1,'USD')])
def test_unknown_currency_never_accepted_for_known_price(env, paid, currency):
    from ozon_mcp.accounts.core import validate_history
    with pytest.raises(AccountError, match='HISTORY_SCHEMA_INVALID'):
        validate_history({**row(),'paid_minor':paid,'currency':currency})


def test_fresh_wb_request_on_old_document_is_accepted(env):
    _, snapshot = capture(env)
    snapshot['document_time_origin_ms'] -= 1000*1000
    receipt = h.import_snapshot(snapshot,*env)
    assert receipt['rows'] == 1
    assert receipt['document_time_origin_ms'] == snapshot['document_time_origin_ms']


@pytest.mark.parametrize('limiting_field', ['source_requested_at','captured_at'])
def test_wb_document_origin_cannot_follow_request_or_capture_by_over30s(env, limiting_field):
    p, snapshot = capture(env)
    # Test each bound independently without clock/nonce checks masking it.
    snapshot['source_requested_at'] = p['prepared_at']+60
    snapshot['captured_at'] = p['prepared_at']+60
    snapshot[limiting_field] = p['prepared_at']
    snapshot['document_time_origin_ms'] = (p['prepared_at']+31)*1000
    with pytest.raises(AccountError, match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        h._ssr_fresh(snapshot,p['prepared_at']+60)


@pytest.mark.parametrize('operation', ['prepare','import'])
def test_service_configuration_aba_cannot_use_another_buyer_partition(env, monkeypatch, operation):
    _, snapshot = capture(env)
    original = Runtime.configuration
    calls = []
    def aba(runtime):
        config = original(runtime)
        calls.append(1)
        # prepare acquires its service first; import checks binding first.
        service_read = 1 if operation == 'prepare' else 2
        if len(calls) == service_read:
            config['adapter']['buyer_fingerprint'] = 'f'*64
        return config
    monkeypatch.setattr(Runtime,'configuration',aba)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        if operation == 'prepare':
            h.prepare(*env,'primary',uid(),store='wildberries')
        else:
            h.import_snapshot(snapshot,*env)
    assert counts(env) == (0, 0)


def capture_unknown_orders(env, rows):
    prepared, snapshot = capture(env, rows=rows)
    snapshot.update(version=4, orders=len({r['order_id'] for r in rows if r['order_id'] is not None}),
                    unknown_order_lines=sum(r['order_id'] is None for r in rows))
    return prepared, snapshot


def test_v4_preserves_all_positions_unknown_orders_idempotency_and_later_correction(env):
    rows = [{**row(i), 'order_id': None if i < 4 else f'order-{i}'} for i in range(100)]
    prepared, snapshot = capture_unknown_orders(env, rows)
    result = h.import_snapshot(snapshot, *env)
    assert result['snapshot_version'] == 4 and result['orders'] == 96
    assert result['unknown_order_lines'] == 4 and result['rows'] == 100
    assert result['snapshot_sha256'] == digest(snapshot)
    assert h.import_snapshot(snapshot, *env, now=prepared['valid_until']+1) == result
    assert counts(env) == (100, 1)
    page = rt(env).history_page(include_uncertain=True, limit=100)
    assert len(page['items']) == 100 and sum(r['order_id'] is None for r in page['items']) == 4
    assert {r['line_id'] for r in page['items']} == {r['line_id'] for r in rows}
    assert all(r['paid_minor'] is r['quantity'] is r['currency'] is None for r in page['items'])
    _, repeated = capture_unknown_orders(env, rows)
    h.import_snapshot(repeated, *env)
    assert counts(env) == (100, 2)
    corrected = [{**rows[0], 'order_id': 'later-known-order'}]
    _, correction = capture_unknown_orders(env, corrected)
    h.import_snapshot(correction, *env)
    assert counts(env) == (100, 3)
    saved = rt(env).history_page(include_uncertain=True, limit=100)['items']
    assert [r['order_id'] for r in saved if r['line_id'] == rows[0]['line_id']] == ['later-known-order']
    import_snapshot(session(value='rotated-v4-cookie'), env[0])
    assert len(rt(env).history_page(include_uncertain=True, limit=100)['items']) == 100


def test_v4_counts_known_orders_separately_and_rejects_wrong_counts_and_duplicate_rid(env):
    rows = [{**row(1), 'order_id': None}, {**row(2), 'order_id': None},
            {**row(3), 'order_id': 'shared-order'}, {**row(4), 'order_id': 'shared-order'}]
    _, snapshot = capture_unknown_orders(env, rows)
    assert h.normalize(snapshot)['orders'] == 1
    for field, value in [('orders', 2), ('unknown_order_lines', 1), ('unknown_order_lines', True)]:
        with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
            h.normalize({**snapshot, field: value})
    old = {k:v for k,v in snapshot.items() if k != 'unknown_order_lines'}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.normalize({**old, 'version': 3})
    duplicate = copy.deepcopy(snapshot)
    duplicate['rows'][1]['line_id'] = duplicate['rows'][0]['line_id']
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.normalize(duplicate)
    assert counts(env) == (0, 0)


@pytest.mark.parametrize('value', ['', 0, False, 'x'*129, 'bad\nidentifier'])
def test_v4_unknown_order_is_explicit_null_not_other_invalid_values(env, value):
    _, snapshot = capture_unknown_orders(env, [{**row(), 'order_id': None}])
    snapshot['rows'][0]['order_id'] = value
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.normalize(snapshot)


def test_v4_empty_capture_has_explicit_zero_unknown_count_and_v3_stays_exact(env):
    _, snapshot = capture_unknown_orders(env, [])
    assert h.import_snapshot(snapshot,*env)['unknown_order_lines'] == 0
    missing = {k:v for k,v in snapshot.items() if k != 'unknown_order_lines'}
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.normalize(missing)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        h.normalize({**snapshot, 'version': 3})


@pytest.mark.parametrize('store,source', [('wildberries','browser_export'), ('wildberries','operator_export'),
    ('wildberries','store_api'), ('lavka','browser_export'), ('ozon','browser_export'), ('lamoda','browser_export')])
def test_nullable_order_id_is_scoped_to_wb_browser_history(tmp_path, store, source):
    s = AccountService(tmp_path/'private', object(), store=store, account='primary', session_generation='a'*64)
    missing = {**row(), 'order_id': None}
    if (store, source) == ('wildberries','browser_export'):
        assert s.import_history([missing], source=source)['imported'] == 1
        from ozon_mcp.accounts.reorder import suggest
        with pytest.raises(AccountError, match='INVALID_IDENTIFIER'):
            suggest(s, None)
    else:
        with pytest.raises(AccountError, match='INVALID_IDENTIFIER'):
            s.import_history([missing], source=source)
        assert s.search_history(include_uncertain=True)['items'] == []


def test_wb_summary_does_not_count_unknown_orders_as_one_purchase(tmp_path):
    s = AccountService(tmp_path/'private', object(), store='wildberries', account='primary', session_generation='a'*64)
    rows = [{**row(i), 'status': 'received', 'order_id': None if i < 2 else 'known-order'} for i in range(4)]
    s.import_history(rows, source='browser_export')
    summary = s.purchase_summary()
    assert summary['received_lines'] == 4 and summary['unknown_order_lines'] == 2
    assert summary['products'][0]['purchase_count'] == 1
    assert summary['products'][0]['unknown_order_lines'] == 2


def test_wb_browser_same_rid_across_orders_is_rejected_before_any_write(tmp_path):
    s = AccountService(tmp_path/'private', object(), store='wildberries', account='primary', session_generation='a'*64)
    with pytest.raises(AccountError, match='DUPLICATE_HISTORY_LINE'):
        s.import_history([row(), {**row(), 'order_id': 'other-order'}], source='browser_export')
    assert s.search_history(include_uncertain=True)['items'] == []
