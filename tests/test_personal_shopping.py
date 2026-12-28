import asyncio
import json
import os
import stat

import pytest
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

from ozon_mcp import personal_tools
from ozon_mcp.accounts import runtime as account_runtime
from ozon_mcp.store_sessions import save_private
from test_account_history_tools import configure, no_http, row
from test_account_catalog import ozon_card


def make_client(root):
    mcp = MCPServer('test-personal-shopping')
    personal_tools.register_tools(mcp, config_root=root / 'config', account_state_root=root / 'state',
                                  personal_root=root / 'personal')

    def call(tool, **arguments):
        result = asyncio.run(mcp.call_tool(tool, arguments))
        assert not result.is_error, result.content
        return json.loads(result.content[0].text)
    return call


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    root = tmp_path.resolve()
    monkeypatch.delenv('LOCALCART_ACCOUNT_LOCK_ROOT', raising=False)
    monkeypatch.delenv('LOCALCART_PROXY', raising=False)
    monkeypatch.setattr(account_runtime, 'HTTP', no_http)
    return root, make_client(root)


def fixture_wire(monkeypatch, reply):
    class FixtureHTTP:
        def __init__(self, store, snapshot, *_args, **_kwargs):
            self.store = store
            self.account = snapshot['context_id']

        def request(self, op, **kwargs):
            return reply(self.store, self.account, op, kwargs)

        def close(self):
            pass

    monkeypatch.setattr(account_runtime, 'HTTP', FixtureHTTP)


def test_lists_are_private_durable_and_quantities_are_absolute(workspace):
    root, call = workspace
    call('edit_shopping_list', name='На неделю', item='Хлеб', quantity=3)
    call('edit_shopping_list', name='На неделю', item='Хлеб', quantity=2)
    call('edit_shopping_list', name='На неделю', item='Молоко', quantity=1)
    call('edit_shopping_list', name='На выходные', item='Хлеб', quantity=5)
    call('edit_shopping_list', name='На неделю', item='Молоко', quantity=0)
    other_process = make_client(root)
    assert other_process('view_shopping_lists', name='На неделю')['items'] == [{'item': 'Хлеб', 'quantity': 2}]
    assert other_process('delete_shopping_list', name='На неделю')['deleted_items'] == 1
    assert call('view_shopping_lists')['lists'] == [{'name': 'На выходные', 'item_count': 1}]
    assert call('view_shopping_lists', name='На выходные')['items'] == [{'item': 'Хлеб', 'quantity': 5}]
    assert stat.S_IMODE((root / 'personal').stat().st_mode) == 0o700
    assert stat.S_IMODE((root / 'personal/shopping.sqlite3').stat().st_mode) == 0o600


@pytest.mark.parametrize('unsafe', ['symlink', 'hardlink', 'fifo', 'journal', 'mode', 'git'])
def test_state_rejects_unsafe_paths_without_touching_target(workspace, unsafe):
    root, call = workspace
    data = root / 'personal'
    data.mkdir(mode=0o700)
    state = data / 'shopping.sqlite3'
    foreign = root / 'foreign'
    foreign.write_text('foreign data')
    foreign.chmod(0o600)
    if unsafe == 'mode':
        data.chmod(0o755)
    elif unsafe == 'symlink':
        state.symlink_to(foreign)
    elif unsafe == 'hardlink':
        os.link(foreign, state)
    elif unsafe == 'fifo':
        os.mkfifo(state, mode=0o600)
    elif unsafe == 'journal':
        state.with_name(state.name + '-journal').symlink_to(foreign)
    else:
        (root / '.git').mkdir()
    with pytest.raises(ToolError, match='PRIVATE_'):
        call('edit_shopping_list', name='private', item='private', quantity=1)
    assert foreign.read_text() == 'foreign data'


def test_repeat_search_only_sends_selected_received_line_to_its_store(workspace, monkeypatch):
    root, call = workspace
    primary = configure(root)
    other = configure(root, account='other')
    configure(root, account='disabled', live=False)
    config = primary.configuration()
    config['adapter'] = {'position': [30, 59], 'depot_type': 'regular'}
    save_private(primary.config_base / 'config.json', config)
    primary.import_rows([row('received-order', 'Молоко  3%'),
                         {**row('cancelled-order', 'Не куплено'), 'status': 'cancelled'}])
    other.import_rows([row('other-order', 'Чужой товар')])
    calls = []

    def reply(store, account, op, payload):
        calls.append((store, account, op, payload['body']['text']))
        assert payload['body']['position'] == {'location': [30, 59]}
        return {'cacheProducts': [{'id': 'sku-new', 'title': 'Молоко 3%', 'currentPrice': '12.50'}]}

    fixture_wire(monkeypatch, reply)
    for order_id, account in [('received-order', 'other'), ('cancelled-order', 'primary'), ('other-order', 'primary')]:
        with pytest.raises(ToolError, match='RECEIVED_PURCHASE_LINE_NOT_FOUND'):
            call('repeat_purchase_search', store='lavka', order_id=order_id, line_id='line-1', account=account)
    with pytest.raises(ToolError, match='LIVE_ACCESS_DISABLED'):
        call('repeat_purchase_search', store='lavka', order_id='received-order', line_id='line-1', account='disabled')
    result = call('repeat_purchase_search', store='lavka', order_id='received-order', line_id='line-1')
    assert calls == [('lavka', 'primary', 'search', 'Молоко 3%')]
    assert result['items'][0]['unit_minor'] == 1250 and result['variant_match_verified'] is False
    configure(root)
    with pytest.raises(ToolError, match='RECEIVED_PURCHASE_LINE_NOT_FOUND'):
        call('repeat_purchase_search', store='lavka', order_id='received-order', line_id='line-1')
    assert len(calls) == 1


def test_repeat_purchase_rejects_a_rotated_lavka_buyer_before_sending_title(workspace, monkeypatch):
    from test_lavka_order_log import CONFIG, Response, bootstrap_props, reader

    root, call = workspace
    account = configure(root)
    config = account.configuration()
    config['adapter'] = {**CONFIG, 'position': [30, 59], 'depot_type': 'regular'}
    save_private(account.config_base / 'config.json', config)
    account.import_rows([row('order-1', 'Private product')])
    html = bootstrap_props('{"pageData":{"passportInfo":{"uid":"987654321"}}}')
    transport, wire = reader([Response(html)], config['adapter'])
    monkeypatch.setattr(account_runtime, 'HTTP', lambda *args, **kwargs: transport)
    with pytest.raises(ToolError, match='LAVKA_HISTORY_IDENTITY_MISMATCH'):
        call('repeat_purchase_search', store='lavka', order_id='order-1', line_id='line-1')
    assert len(wire.calls) == 1 and wire.calls[0][0] == 'GET'
    assert 'Private product' not in str(wire.calls)


def test_watch_compares_regular_price_and_delivers_a_durable_threshold_notification(workspace, monkeypatch):
    root, call = workspace
    watch = {'store': 'ozon', 'product_id': '12345'}
    call('set_price_watch', **watch, target_minor=90000)
    configure(root, store='ozon', live=False)
    with pytest.raises(ToolError, match='LIVE_ACCESS_DISABLED'):
        call('check_price_watch', **watch)
    configure(root, store='ozon')
    quotes = iter([
        {'price': '1000 ₽', 'cardPrice': '770 ₽', 'isAvailable': True},
        {'price': '500 ₽', 'isAvailable': False},
        {'cardPrice': '600 ₽', 'isAvailable': True},
        {'price': '900 ₽', 'cardPrice': '750 ₽', 'isAvailable': True},
        {'price': '850 ₽', 'isAvailable': True},
        {'price': '890 ₽', 'isAvailable': True},
        {'price': '840 ₽', 'isAvailable': True},
        {'price': '1000 ₽', 'isAvailable': True},
        {'price': '800 ₽', 'isAvailable': True},
    ])

    def reply(store, account, op, payload):
        assert (store, account, op, payload) == ('ozon', 'primary', 'product', {'identifier': '12345'})
        raw = ozon_card()
        raw['widgetStates']['webPrice-1'] = json.dumps(next(quotes))
        return raw

    fixture_wire(monkeypatch, reply)
    assert call('check_price_watch', **watch)['current_minor'] == 100000
    for _ in range(2):
        assert call('check_price_watch', **watch)['status'] == 'price_unavailable'
    observed = call('check_price_watch', **watch)
    assert observed['previous_minor'] == 100000 and observed['current_minor'] == 90000
    first_id = observed['notification_id']
    assert first_id
    for _ in range(4):
        assert call('check_price_watch', **watch)['notification_id'] is None
    second_id = call('check_price_watch', **watch)['notification_id']
    restarted = make_client(root)
    assert [a['id'] for a in restarted('get_price_drop_notifications')['notifications']] == [second_id, first_id]
    restarted('acknowledge_price_drop_notification', notification_id=first_id)
    assert [a['id'] for a in call('get_price_drop_notifications')['notifications']] == [second_id]
    assert len(call('get_price_drop_notifications', include_acknowledged=True)['notifications']) == 2
    call('set_price_watch', **watch, enabled=False)
    assert call('get_price_drop_notifications', include_acknowledged=True)['notifications'] == []


def test_watch_never_commits_a_rotated_session_or_superseded_check(workspace, monkeypatch):
    root, call = workspace
    watch = {'store': 'ozon', 'product_id': '12345'}
    configure(root, store='ozon')
    call('set_price_watch', **watch)
    fixture_wire(monkeypatch, lambda *_: ozon_card())
    call('check_price_watch', **watch)
    change = 'session'

    def reply(*_args):
        if change == 'session':
            configure(root, store='ozon')
        elif change == 'watch':
            call('set_price_watch', **watch, enabled=False)
            call('set_price_watch', **watch)
        raw = ozon_card()
        raw['widgetStates']['webPrice-1'] = json.dumps({'price': '800 ₽', 'isAvailable': True})
        return raw

    fixture_wire(monkeypatch, reply)
    with pytest.raises(ToolError, match='SESSION_CHANGED'):
        call('check_price_watch', **watch)
    change = None
    assert call('check_price_watch', **watch)['previous_minor'] is None
    change = 'watch'
    with pytest.raises(ToolError, match='PRICE_WATCH_CHANGED'):
        call('check_price_watch', **watch)
    assert call('view_price_watches')['watches'][0]['last_minor'] is None
    assert call('get_price_drop_notifications')['notifications'] == []
    fixture_wire(monkeypatch, lambda *_: ozon_card())
    call('check_price_watch', **watch)
    change = None
    fixture_wire(monkeypatch, reply)
    drop = call('check_price_watch', **watch)
    assert drop['previous_minor'] == 100000 and drop['current_minor'] == 80000 and drop['notification_id']
    assert call('check_price_watch', **watch)['notification_id'] is None
