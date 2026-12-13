import time

import pytest
from mcp.server.mcpserver.exceptions import ToolError

from ozon_mcp import account_history_tools as tools
from ozon_mcp.accounts import runtime as account_runtime
from ozon_mcp.accounts.runtime import Runtime
from ozon_mcp.store_sessions import import_snapshot, save_private


class MCP:
    def __init__(self):
        self.tools = {}
        self.annotations = {}

    def tool(self, **kwargs):
        def register(fn):
            self.tools[fn.__name__] = fn
            self.annotations[fn.__name__] = kwargs['annotations']
            return fn
        return register


@pytest.fixture
def registered(tmp_path):
    root = tmp_path.resolve()
    mcp = MCP()
    tools.register_tools(mcp, config_root=root / 'config', state_root=root / 'state')
    return mcp, root


def configure(root, store='lavka', account='primary', *, live=True):
    domain = {'lavka': '.lavka.yandex.ru', 'ozon': '.ozon.ru',
              'wildberries': '.wildberries.ru', 'lamoda': '.lamoda.ru'}[store]
    snapshot = {'version': 1, 'store': store, 'context_id': account, 'scope': 'account',
                'incognito': True, 'captured_at': time.time(), 'account_consent': True,
                'yandex_sso_consent': False, 'user_agent': 'Fixture',
                'cookies': [{'name': 'fixture', 'value': 'private-fixture', 'domain': domain,
                             'path': '/', 'secure': True, 'hostOnly': False, 'httpOnly': True,
                             'sameSite': 'lax', 'session': True, 'expires': None}]}
    import_snapshot(snapshot, root / 'config')
    config = {'version': 1, 'store': store, 'account': account, 'live_access': live,
              'permissions': {'cart_write': True, 'checkout': True, 'max_total_minor': 10000},
              'adapter': {}}
    save_private(root / 'config' / 'accounts' / store / account / 'config.json', config)
    return Runtime(root / 'config', root / 'state', store=store, account=account, mode='history')


def row(order='order-1', title='Example milk'):
    return {'order_id': order, 'line_id': 'line-1', 'product_id': 'product-1', 'title': title,
            'quantity': '1', 'paid_minor': None, 'currency': 'RUB', 'status': 'received',
            'occurred_at': None, 'date_kind': 'unknown'}


def no_http(*args, **kwargs):
    pytest.fail('A local/unsupported history operation attempted retailer access')


def test_only_history_tools_are_registered_and_privileges_are_fixed(registered, monkeypatch):
    mcp, root = registered
    assert set(mcp.tools) == {'account_history_status', 'sync_purchase_history',
                              'search_purchase_history', 'summarize_purchase_history'}
    assert all(a['destructiveHint'] is False for a in mcp.annotations.values())
    assert mcp.annotations['sync_purchase_history']['readOnlyHint'] is False  # local persistence
    assert all(mcp.annotations[n]['readOnlyHint'] for n in mcp.tools if n != 'sync_purchase_history')
    original = tools.Runtime
    seen = []
    def capture(*args, **kwargs):
        seen.append(kwargs)
        return original(*args, **kwargs)
    monkeypatch.setattr(tools, 'Runtime', capture)
    configure(root)
    mcp.tools['account_history_status']('lavka')
    assert seen[-1]['mode'] == 'history' and seen[-1]['backend'] == 'live'
    rt = original(root / 'config', root / 'state', store='lavka', account='primary', mode='history')
    assert rt.policy(rt.configuration())['cart_write'] is False
    assert rt.policy(rt.configuration())['checkout'] is False


def test_missing_config_is_fixed_value_free_and_status_creates_nothing(registered, monkeypatch):
    mcp, root = registered
    monkeypatch.setattr(account_runtime, 'HTTP', no_http)
    status = mcp.tools['account_history_status']('lavka')
    assert status['error'] == 'ACCOUNT_NOT_CONFIGURED'
    assert status['configured'] is False and status['live_verified'] is False
    assert not (root / 'config').exists() and not (root / 'state').exists()
    with pytest.raises(ToolError, match='^ACCOUNT_NOT_CONFIGURED$'):
        mcp.tools['search_purchase_history']('lavka')


@pytest.mark.parametrize('store', sorted(tools.CONNECTED_STORES - {'ozon', 'lavka', 'lamoda'}))
def test_unsupported_live_history_never_uses_another_store(registered, monkeypatch, store):
    mcp, root = registered
    monkeypatch.setattr(account_runtime, 'HTTP', no_http)
    with pytest.raises(ToolError, match='^ACCOUNT_HISTORY_UNAVAILABLE$'):
        mcp.tools['sync_purchase_history'](store)
    status = mcp.tools['account_history_status'](store)
    assert status['store'] == store and not status['live_history_supported']
    assert status['local_history_supported'] == (store in {'wildberries', 'lamoda'})
    assert not (root / 'state').exists()


def test_catalog_cookies_never_become_an_account_session(registered, monkeypatch):
    mcp, root = registered
    configure(root)
    (root / 'config/accounts/lavka/primary/session.json').unlink()
    save_private(root / 'config/contexts/primary/lavka-cookies.json', {'private': 'catalog-only'})
    monkeypatch.setattr(account_runtime, 'HTTP', no_http)
    status = mcp.tools['account_history_status']('lavka')
    assert status['configured'] and not status['account_session_present']
    assert status['error'] == 'ACCOUNT_SESSION_REQUIRED'
    with pytest.raises(ToolError, match='^ACCOUNT_SESSION_REQUIRED$'):
        mcp.tools['search_purchase_history']('lavka')


def test_local_saved_history_is_store_account_and_session_scoped(registered, monkeypatch):
    mcp, root = registered
    primary = configure(root)
    other = configure(root, account='other')
    ozon = configure(root, store='ozon')
    primary.import_rows([row('order-1'), row('order-2')])
    other.import_rows([row('different-order', 'Other account')])
    ozon.import_rows([row('ozon-order', 'Other merchant')])
    monkeypatch.setattr(account_runtime, 'HTTP', no_http)
    search = mcp.tools['search_purchase_history']
    page = search('lavka', limit=1)
    assert len(page['items']) == 1 and page['next_cursor']
    assert page['store'] == 'lavka' and page['account'] == 'primary'
    assert search('lavka', cursor=page['next_cursor'])['items'][0]['order_id'] == 'order-1'
    for store, account in [('lavka', 'other'), ('ozon', 'primary')]:
        with pytest.raises(ToolError, match='^HISTORY_CURSOR_INVALID$'):
            search(store, account, cursor=page['next_cursor'])
    summary = mcp.tools['summarize_purchase_history']('lavka')
    assert summary['received_lines'] == 2 and summary['unknown_paid_lines'] == 2
    # A new account-cookie snapshot must not silently merge previous buyer history.
    configure(root)
    assert search('lavka')['items'] == []


def test_expired_session_keeps_local_partition_but_disallows_sync(registered, monkeypatch):
    mcp, root = registered
    rt = configure(root)
    rt.import_rows([row()])
    monkeypatch.setattr(account_runtime, 'HTTP', no_http)
    now = time.time()
    monkeypatch.setattr(tools.time, 'time', lambda: now + 4000)
    status = mcp.tools['account_history_status']('lavka')
    assert status['account_session_present'] and status['local_history_ready']
    assert not status['session_valid'] and not status['sync_ready']
    assert status['error'] == 'SESSION_EXPIRED'
    assert mcp.tools['search_purchase_history']('lavka')['items']
    with pytest.raises(ToolError, match='^SESSION_EXPIRED$'):
        mcp.tools['sync_purchase_history']('lavka')


def test_sync_is_live_only_and_cursors_bind_account_session(registered, monkeypatch):
    mcp, root = registered
    configure(root)
    configure(root, account='other')
    calls = []
    class HTTP:
        def __init__(self, store, snapshot, config, **kwargs):
            calls.append(('open', store))
        def close(self):
            calls.append(('close',))
    class Adapter:
        def history(self, limit, cursor):
            calls.append(('history', limit, cursor))
            return {'rows': [row()], 'next_cursor': 'next-order', 'complete': False}
    monkeypatch.setattr(account_runtime, 'HTTP', HTTP)
    monkeypatch.setattr(account_runtime, 'make_adapter', lambda *args: Adapter())
    sync = mcp.tools['sync_purchase_history']
    first = sync('lavka', limit=1)
    assert first['store'] == 'lavka' and first['account'] == 'primary'
    assert first['next_cursor'].startswith('h1.')
    sync('lavka', limit=1, cursor=first['next_cursor'])
    assert ('history', 1, 'next-order') in calls
    before = list(calls)
    with pytest.raises(ToolError, match='^HISTORY_CURSOR_INVALID$'):
        sync('lavka', 'other', cursor=first['next_cursor'])
    assert calls == before
    configure(root)
    with pytest.raises(ToolError, match='^HISTORY_CURSOR_INVALID$'):
        sync('lavka', cursor=first['next_cursor'])
    assert calls == before


def test_config_revocation_and_unexpected_errors_are_sanitized(registered, monkeypatch):
    mcp, root = registered
    configure(root, live=False)
    monkeypatch.setattr(account_runtime, 'HTTP', no_http)
    assert mcp.tools['account_history_status']('lavka')['sync_ready'] is False
    with pytest.raises(ToolError, match='^LIVE_ACCESS_DISABLED$'):
        mcp.tools['sync_purchase_history']('lavka')
    monkeypatch.setattr(tools.Runtime, 'history_page', lambda *args: (_ for _ in ()).throw(RuntimeError('/private/token')))
    with pytest.raises(ToolError, match='^ACCOUNT_OPERATION_FAILED$'):
        mcp.tools['search_purchase_history']('lavka')


def test_account_and_store_arguments_are_validated(registered):
    mcp, _ = registered
    for args in [('lavka', '../foreign'), ('unknown', 'primary')]:
        with pytest.raises(ToolError, match='^ACCOUNT_PROFILE_INVALID$'):
            mcp.tools['account_history_status'](*args)


def test_sync_cursor_is_rechecked_after_session_rotation_race(registered, monkeypatch):
    from contextlib import contextmanager
    mcp, root = registered
    rt = configure(root)
    from ozon_mcp.accounts.core import digest
    from ozon_mcp.accounts.runtime import load_session
    snapshot = load_session(rt.config_base / 'session.json', 'lavka', 'primary')
    cursor = tools._next_sync_cursor('next-order', digest(['lavka', 'primary', digest(snapshot)]))
    original_service = Runtime.service
    class HTTP:
        def __init__(self, *args, **kwargs):
            pass
        def close(self):
            pass
    class Adapter:
        def history(self, **kwargs):
            pytest.fail('A rotated session received a previous session history cursor')
    monkeypatch.setattr(account_runtime, 'HTTP', HTTP)
    monkeypatch.setattr(account_runtime, 'make_adapter', lambda *args: Adapter())
    @contextmanager
    def rotate_before_acquisition(self, **kwargs):
        configure(root)
        with original_service(self, **kwargs) as acquired:
            yield acquired
    monkeypatch.setattr(Runtime, 'service', rotate_before_acquisition)
    with pytest.raises(ToolError, match='^HISTORY_CURSOR_INVALID$'):
        mcp.tools['sync_purchase_history']('lavka', cursor=cursor)


@pytest.mark.parametrize('store', ['lavka', 'wildberries'])
@pytest.mark.parametrize('condition', ['ready', 'unbound', 'expired', 'disabled'])
def test_browser_history_readiness_matches_supported_buyer_bindings(registered, monkeypatch, store, condition):
    mcp, root = registered
    rt = configure(root, store=store, live=condition != 'disabled')
    config = rt.configuration()
    if condition != 'unbound':
        config['adapter'] = ({'history_transport':'order_log_bff','passport_uid':'1234567890'}
                             if store == 'lavka' else
                             {'history_transport':'browser_purchases','buyer_fingerprint':'a'*64})
        save_private(rt.config_base/'config.json',config)
    monkeypatch.setattr(account_runtime,'HTTP',no_http)
    if condition == 'expired':
        original_time = time.time()
        monkeypatch.setattr(tools.time,'time',lambda:original_time+3601)
    result = mcp.tools['account_history_status'](store)
    assert result['browser_history_ready'] is (condition == 'ready')
    assert result['live_verified'] is result['authenticated_verified'] is False
    assert result['sync_ready'] is (store == 'lavka' and condition not in ('expired','disabled'))
    assert not (root/'state').exists()
