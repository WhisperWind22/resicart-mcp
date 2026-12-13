"""Synthetic fixtures shaped from the official Lamoda frontend; no live account calls."""
import copy
import json
import time

import pytest

from ozon_mcp.accounts import adapters, http, runtime
from ozon_mcp.accounts.core import AccountError, validate_history
from ozon_mcp.store_sessions import import_snapshot, save_private


def item(sku='MP002XW17G01', full_sku='MP002XW17G010001', quantity=2):
    return {'product': {'sku': sku, 'title': 'Футболка', 'brand': {'title': 'Example'}},
            'size': {'sku': full_sku, 'title': 'M'}, 'quantity': quantity,
            'total_price': '999.00', 'original_price': '1999.00'}


def detail(number, **values):
    return {'order_number': number, 'status_code': 'delivered',
            'status_date': '2026-10-01T12:00:00Z', 'cart_info': {'items': [item()]},
            'contact_data': {'phone': 'private contact must not escape'}, **values}


class FakeHTTP:
    def __init__(self, orders=None, total=None):
        self.orders = [{'order_number': f'ORDER-{i}'} for i in range(10)] if orders is None else orders
        self.total = len(self.orders) if total is None else total
        self.calls = []
        self.details = {}

    def request(self, operation, *, params=None, identifier=None):
        self.calls.append((operation, params, identifier))
        if operation == 'history':
            return {'orders': copy.deepcopy(self.orders), 'total': self.total}
        assert operation == 'order'
        return copy.deepcopy(self.details.get(identifier, detail(identifier)))


def test_history_preserves_actual_quantity_and_full_sku_without_inventing_paid_or_date():
    transport = FakeHTTP([{'order_number': 'ORDER-1'}])
    result = adapters.Lamoda(transport, {}).history(limit=1)
    [row] = result['rows']
    assert validate_history(row) == row
    assert row['order_id'] == 'ORDER-1' and row['product_id'] == 'MP002XW17G010001'
    assert row['title'] == 'Футболка' and row['quantity'] == '2'
    assert row['status'] == 'received' and row['currency'] == 'RUB'
    assert row['paid_minor'] is None and row['occurred_at'] is None and row['date_kind'] == 'unknown'
    assert 'private contact' not in str(result)
    assert transport.calls == [('history', {'offset': 0, 'limit': 10, 'is_active_only': False}, None),
                               ('order', None, 'ORDER-1')]
    assert result['next_cursor'] is None and result['complete'] is False


def test_live_raw_list_uses_order_number_not_frontend_model_camel_case():
    transport = FakeHTTP([{'order_number': 'ORDER-RAW-12345', 'status': 'success'}])
    result = adapters.Lamoda(transport, {}).history(limit=1)
    assert result['rows'][0]['order_id'] == 'ORDER-RAW-12345'
    assert transport.calls[-1] == ('order', None, 'ORDER-RAW-12345')


def test_unproven_camel_case_order_alias_is_not_accepted():
    transport = FakeHTTP([{'orderNumber': 'ORDER-OLD'}])
    with pytest.raises(AccountError, match='^INVALID_IDENTIFIER$'):
        adapters.Lamoda(transport, {}).history(limit=1)
    assert len(transport.calls) == 1 and transport.calls[0][0] == 'history'


def test_cursor_consumes_every_order_on_page_before_advancing_upstream_offset():
    transport = FakeHTTP(total=12)
    adapter = adapters.Lamoda(transport, {})
    first = adapter.history(limit=3)
    assert first['next_cursor'] == '0:3'
    second = adapter.history(limit=5, cursor=first['next_cursor'])
    assert [r['order_id'] for r in second['rows']] == [f'ORDER-{i}' for i in range(3, 8)]
    assert second['next_cursor'] == '0:8'
    third = adapter.history(limit=5, cursor=second['next_cursor'])
    assert [r['order_id'] for r in third['rows']] == ['ORDER-8', 'ORDER-9']
    assert third['next_cursor'] == '10:0'
    transport.orders = [{'order_number': 'ORDER-10'}, {'order_number': 'ORDER-11'}]
    last = adapter.history(limit=5, cursor=third['next_cursor'])
    assert [r['order_id'] for r in last['rows']] == ['ORDER-10', 'ORDER-11']
    assert last['next_cursor'] is None and last['complete'] is False
    assert transport.calls[-3] == ('history', {'offset': 10, 'limit': 10, 'is_active_only': False}, None)


def test_size_variants_and_repeated_base_product_rows_are_not_collapsed():
    transport = FakeHTTP([{'order_number': 'ORDER-1'}])
    transport.details['ORDER-1'] = detail('ORDER-1', cart_info={'items': [
        item(full_sku='MP002XW17G010001', quantity=1),
        item(full_sku='MP002XW17G010002', quantity=3),
    ]})
    rows = adapters.Lamoda(transport, {}).history(1)['rows']
    assert len(rows) == 2 and len({r['line_id'] for r in rows}) == 2
    assert [r['quantity'] for r in rows] == ['1', '3']
    assert rows[0]['product_id'] != rows[1]['product_id']


@pytest.mark.parametrize('code, expected', [('delivered', 'received'), ('canceled', 'cancelled'),
    ('cancelling', 'unknown'), ('rejected', 'unknown'), ('on_shelf', 'unknown'),
    ('new_to_be_confirmed', 'unknown'), ('failed', 'unknown'), (None, 'unknown')])
def test_only_confirmed_status_codes_are_normalized(code, expected):
    transport = FakeHTTP([{'order_number': 'ORDER-1'}])
    transport.details['ORDER-1'] = detail('ORDER-1', status_code=code)
    assert adapters.Lamoda(transport, {}).history(1)['rows'][0]['status'] == expected


def test_product_sku_fallback_is_only_used_when_size_sku_is_absent():
    transport = FakeHTTP([{'order_number': 'ORDER-1'}])
    product = item();product.pop('size')
    transport.details['ORDER-1'] = detail('ORDER-1', cart_info={'items': [product]})
    assert adapters.Lamoda(transport, {}).history(1)['rows'][0]['product_id'] == 'MP002XW17G01'


def test_detail_must_echo_order_number_before_importing_lines():
    transport = FakeHTTP([{'order_number': 'ORDER-1'}])
    transport.details['ORDER-1'] = detail('ORDER-OTHER')
    with pytest.raises(AccountError, match='^ORDER_ID_MISMATCH$'):
        adapters.Lamoda(transport, {}).history(1)


@pytest.mark.parametrize('orders,total', [
    ([{'order_number': 'ORDER-1'}, {'order_number': 'ORDER-1'}], 2),
    ([{'order_number': 'ORDER-1'}], 10), ([], 1),
    ([{'order_number': 'ORDER-1'}], 0), ([], True), ([], None),
    ([{'order_number': '../private'}], 1),
])
def test_incomplete_ambiguous_or_invalid_order_list_is_not_empty_success(orders, total):
    transport = FakeHTTP(orders, total)
    transport.total = total
    with pytest.raises(AccountError):
        adapters.Lamoda(transport, {}).history(1)
    assert all(call[0] != 'order' for call in transport.calls)


@pytest.mark.parametrize('broken', [
    {'cart_info': {}}, {'cart_info': {'items': [None]}},
    {'cart_info': {'items': [item(quantity=True)]}},
    {'cart_info': {'items': [item(quantity=0)]}},
    {'cart_info': {'items': [item(quantity=1.5)]}},
    {'cart_info': {'items': [item(full_sku='https://evil.test/')]}},
    {'cart_info': {'items': [{'product': {'sku': 'MP002XW17G01'}, 'quantity': 1}]}},
    {'status_code': {}},
])
def test_unknown_detail_schema_fails_closed(broken):
    transport = FakeHTTP([{'order_number': 'ORDER-1'}])
    transport.details['ORDER-1'] = detail('ORDER-1', **broken)
    with pytest.raises(AccountError):
        adapters.Lamoda(transport, {}).history(1)


@pytest.mark.parametrize('cursor', ['', '1:0', '0:10', '../x', '0:-1', '1000010:0', True])
def test_cursor_validation_happens_before_request(cursor):
    transport = FakeHTTP()
    with pytest.raises(AccountError, match='CURSOR_INVALID'):
        adapters.Lamoda(transport, {}).history(1, cursor)
    assert transport.calls == []


@pytest.mark.parametrize('limit', [0, 6, True])
def test_history_limit_bounds_detail_requests(limit):
    transport = FakeHTTP()
    with pytest.raises(AccountError, match='HISTORY_LIMIT_INVALID'):
        adapters.Lamoda(transport, {}).history(limit)
    assert transport.calls == []


def test_routes_are_fixed_gets_with_exact_parameter_contract():
    assert http.route('lamoda', 'history', params={'offset': 10, 'limit': 10, 'is_active_only': False}) == (
        'GET', '/api/v1/orders/list', {'offset': 10, 'limit': 10, 'is_active_only': 'false'})
    assert http.route('lamoda', 'order', identifier='ORDER-1') == (
        'GET', '/api/v1/orders/details', {'order_number': 'ORDER-1'})
    for operation in ('cart', 'cart_write', 'submit', 'checkout', 'https://evil.test'):
        with pytest.raises(AccountError, match='CAPABILITY_UNAVAILABLE'):
            http.route('lamoda', operation)
    for params in ({'offset': 0, 'limit': 10, 'is_active_only': True},
                   {'offset': True, 'limit': 10, 'is_active_only': False},
                   {'offset': 0, 'limit': 5, 'is_active_only': False}):
        with pytest.raises(AccountError):http.route('lamoda', 'history', params=params)
    with pytest.raises(AccountError):http.route('lamoda', 'order', identifier='../private')
    with pytest.raises(AccountError):http.route('lamoda', 'order', identifier='ORDER-1', params={'url': 'x'})


def account_snapshot():
    return {'version': 1, 'store': 'lamoda', 'context_id': 'primary', 'scope': 'account',
            'incognito': True, 'captured_at': time.time(), 'account_consent': True,
            'yandex_sso_consent': False, 'user_agent': 'Synthetic Browser',
            'cookies': [{'name': 'test_cookie', 'value': 'synthetic-secret', 'domain': '.lamoda.ru',
                         'path': '/', 'secure': True, 'hostOnly': False, 'httpOnly': True,
                         'sameSite': 'lax', 'session': True, 'expires': None}]}


def test_runtime_exposes_history_only_even_in_checkout_mode_with_write_flags(tmp_path):
    root = tmp_path/'config'
    import_snapshot(account_snapshot(), root)
    save_private(root/'accounts/lamoda/primary/config.json', {
        'version': 1, 'store': 'lamoda', 'account': 'primary', 'live_access': True,
        'permissions': {'cart_write': True, 'checkout': True}, 'adapter': {}})
    rt = runtime.Runtime(root, tmp_path/'state', store='lamoda', account='primary', mode='checkout')
    assert rt.tool_capabilities() == {'history_local', 'history'}
    assert adapters.make_adapter('lamoda', FakeHTTP(), {}).supports == frozenset({'history'})
    for call in (rt.get_cart, lambda: rt.set_quantity('MP002XW17G01', 1, 'x'), rt.prepare):
        with pytest.raises(AccountError, match='CAPABILITY_UNAVAILABLE'):call()


def test_account_http_sends_no_body_or_csrf_bootstrap_for_lamoda():
    from ozon_mcp.store_sessions import normalize_snapshot
    class Session:
        def __init__(self, **kwargs):self.options=kwargs;self.calls=[]
        def request(self, method, url, **kwargs):
            self.calls.append((method, url, kwargs))
            class Response:
                status_code=200
                headers={'content-type':'application/json'}
                def iter_content(self):yield b'{"orders":[],"total":0}'
                def close(self):pass
            return Response()
        def close(self):pass
    client = http.HTTP('lamoda', normalize_snapshot(account_snapshot()), {}, session_factory=Session)
    try:
        client.request('history', params={'offset': 0, 'limit': 10, 'is_active_only': False})
        assert len(client.session.calls) == 1
        method, url, kwargs = client.session.calls[0]
        assert method == 'GET' and url == 'https://www.lamoda.ru/api/v1/orders/list'
        assert kwargs['json'] is None and kwargs['params']['is_active_only'] == 'false'
        assert kwargs['allow_redirects'] is False and kwargs['verify'] is True
        assert kwargs['headers']['User-Agent'] == 'Synthetic Browser'
        assert 'CSRF' not in str(kwargs['headers'])
        with pytest.raises(AccountError, match='REQUEST_BODY_DENIED'):
            client.request('history', params={'offset': 0, 'limit': 10, 'is_active_only': False}, body={'x': 1})
        assert len(client.session.calls) == 1
    finally:
        client.close()


def test_lamoda_html_js_challenge_stops_and_latches_without_retries():
    from ozon_mcp.store_sessions import normalize_snapshot
    class Session:
        def __init__(self, **kwargs):self.calls=[]
        def request(self, *args, **kwargs):
            self.calls.append((args, kwargs))
            class Response:
                status_code=200
                headers={'content-type':'text/html'}
                def iter_content(self):
                    yield (b'<title>Lamoda</title><js-challenge-loader></js-challenge-loader>'
                           b'<script src="https://synthetic.servicepipe.tech/static/checkjs/version/check.js"></script>')
                def close(self):pass
            return Response()
        def close(self):pass
    http.BLOCKED.clear()
    client = http.HTTP('lamoda', normalize_snapshot(account_snapshot()), {}, session_factory=Session)
    try:
        with pytest.raises(AccountError, match='ACCOUNT_ACCESS_BLOCKED'):
            client.request('history', params={'offset': 0, 'limit': 10, 'is_active_only': False})
        with pytest.raises(AccountError, match='ACCOUNT_COOLDOWN'):
            client.request('history', params={'offset': 0, 'limit': 10, 'is_active_only': False})
        assert len(client.session.calls) == 1
    finally:
        client.close();http.BLOCKED.clear()
