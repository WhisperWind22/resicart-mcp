from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import socket
import sys

import anyio
from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client
from mcp.server.mcpserver.exceptions import ToolError
import pytest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'localcart-market-browser.py'
SPEC = importlib.util.spec_from_file_location('localcart_market_browser', SCRIPT)
assert SPEC is not None and SPEC.loader is not None
launcher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(launcher)


def test_stdio_without_relay_refuses_access_and_cannot_read_unknown_cards():
    # Reserve a port; do not listen or accidentally use another user's relay.
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]

        async def run():
            params = StdioServerParameters(command=sys.executable, args=['-I', str(SCRIPT), '--relay-port', str(port)])
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as client:
                    await client.initialize()
                    tools = (await client.list_tools()).tools
                    assert {tool.name for tool in tools} == {'search_browser_products', 'get_browser_product'}
                    assert all(tool.annotations.read_only_hint for tool in tools)
                    product = await client.call_tool('get_browser_product', {'url': 'https://www.ozon.ru/product/fixture-123/'})
                    assert product.is_error and 'PRODUCT_NOT_OBSERVED' in product.content[0].text
                    search = await client.call_tool('search_browser_products', {'query': 'fixture', 'max_price': 4000})
                    assert search.is_error and 'RELAY_UNAVAILABLE' in search.content[0].text

        anyio.run(run)


def test_product_reference_is_exact_and_only_from_a_recent_successful_search(monkeypatch):
    url = 'https://www.ozon.ru/product/beacon-123/'
    calls = []
    now = [10.0]

    def browser(node, port, params):
        calls.append(params['operation'])
        return {'items': [{'url': url}]} if params.get('query') != 'other' else {'items': []}

    monkeypatch.setattr(launcher, 'read_browser', browser)
    monkeypatch.setattr(launcher, 'monotonic', lambda: now[0])
    mcp = launcher.create_server('/unused', 123)

    async def run():
        async def refuses(candidate):
            with pytest.raises(ToolError, match='PRODUCT_NOT_OBSERVED'):
                await mcp.call_tool('get_browser_product', {'url': candidate})

        await mcp.call_tool('search_browser_products', {'query': 'beacon'})
        card = await mcp.call_tool('get_browser_product', {'url': url})
        assert json.loads(card.content[0].text)['items'][0]['url'] == url
        await refuses(url + '?sh=another')
        now[0] += 600
        await refuses(url)
        await mcp.call_tool('search_browser_products', {'query': 'beacon'})
        await mcp.call_tool('search_browser_products', {'query': 'other'})
        await refuses(url)

    anyio.run(run)
    assert calls == ['search', 'product', 'search', 'search']


URLS = {
    'ozon': 'https://www.ozon.ru/product/fixture-123/',
    'aliexpress': 'https://aliexpress.ru/item/1005001234567890.html',
    'wildberries': 'https://www.wildberries.ru/catalog/123/detail.aspx',
    'lamoda': 'https://www.lamoda.ru/p/mp002x/fixture/',
    'yandex_market': 'https://market.yandex.ru/card/fixture/123',
}


def market_fixture(monkeypatch):
    calls = []
    instances = ['original-selection']

    def browser(node, port, args):
        calls.append((port, args))
        current = instances[0]
        if args.get('expected_instance', current) != current:
            raise launcher.tool_error('RELAY_CHANGED')
        data = {'_relay_instance': current}
        if args['operation'] == 'search_many':
            return {**data, 'items': [{'url': URLS[store], 'store': store} for store in args['stores']],
                    'stores': [{'store': store} for store in args['stores']],
                    '_navigation': {URLS['aliexpress']: URLS['aliexpress'] + '?sku_id=123'}}
        if args['operation'] == 'product':
            return {**data, 'items': [{'url': args['url'], 'sku': '123', 'name': 'Same title',
                    'variant_evidence': {'conflicts': []}, 'rating': {'value': 4.7}, 'review_count': 12,
                    'comparison_price_rub': (90 if args['store'] == 'ozon' else 100)
                    if args.get('payment') == 'store_card' else None,
                    'identity_evidence': {'gtins': ['04006381333931'] if args['store'] != 'lamoda' else [],
                                          'brand': None, 'mpn': None}}]}
        if args['operation'] == 'photos':
            return {**data, 'images': [{'data': 'AA==', 'mimeType': 'image/png'}], 'returned': 1, 'complete': False}
        if args['operation'] == 'reviews':
            return {**data, 'reviews': [{'text': 'Public review', 'scope': 'unknown'}]}
        assert args['operation'] == 'status'
        return {**data, 'relay_available': True}

    monkeypatch.setattr(launcher, 'read_browser', browser)
    return calls, instances


def test_cross_store_cursor_is_idempotent_and_only_returned_items_become_readable(monkeypatch):
    calls, _ = market_fixture(monkeypatch)
    now = [10.0]
    monkeypatch.setattr(launcher, 'monotonic', lambda: now[0])
    mcp = launcher.create_server('/unused', 123, tuple(URLS))

    async def run():
        async def call(name, args):
            return json.loads((await mcp.call_tool(name, args)).content[0].text)

        ali = {'store': 'aliexpress', 'url': URLS['aliexpress']}
        first = await call('search_browser_products', {'query': 'beacon', 'limit': 1})
        assert first['items'] == [{'store': 'ozon', 'url': URLS['ozon']}]
        assert '_navigation' not in first and '_relay_instance' not in first
        with pytest.raises(ToolError, match='PRODUCT_NOT_OBSERVED'):
            await call('get_browser_product', ali)
        cursor = {'cursor': first['next_cursor']}
        second = await call('continue_browser_search', cursor)
        assert second == await call('continue_browser_search', cursor)
        assert second['items'] == [ali]
        assert (await call('get_browser_product', ali))['items'][0]['url'] == URLS['aliexpress']
        with pytest.raises(ToolError, match='PRODUCT_NOT_OBSERVED'):
            await call('get_browser_product', {**ali, 'store': 'wildberries'})
        now[0] += 600
        with pytest.raises(ToolError, match='SEARCH_CURSOR_EXPIRED'):
            await call('continue_browser_search', cursor)
        with pytest.raises(ToolError, match='PRODUCT_NOT_OBSERVED'):
            await call('get_browser_product', ali)

    anyio.run(run)
    assert [(call['operation'], call.get('expected_instance')) for _, call in calls] == [
        ('search_many', None), ('product', 'original-selection')]
    assert calls[1][1]['navigation_url'] == URLS['aliexpress'] + '?sku_id=123'


def test_market_compare_matches_declared_identifiers_not_titles_and_delivers_real_image_content(monkeypatch):
    calls, _ = market_fixture(monkeypatch)
    mcp = launcher.create_server('/unused', 123, ('ozon', 'aliexpress', 'lamoda'))

    async def run():
        with pytest.raises(ToolError, match='STORE_NOT_CONNECTED'):
            await mcp.call_tool('search_browser_products', {'query': 'beacon', 'store': 'wildberries'})
        await mcp.call_tool('search_browser_products', {'query': 'beacon'})
        refs = [{'store': store, 'url': URLS[store]} for store in ('ozon', 'aliexpress', 'lamoda')]
        result = await mcp.call_tool('compare_browser_products', {'products': refs})
        pairs = json.loads(result.content[0].text)['pairs']
        assert [pair['status'] for pair in pairs] == ['matching_declared_identifiers', 'not_established', 'not_established']
        assert pairs[0]['exact_variant_verified'] is False
        photos = await mcp.call_tool('view_browser_product_images', refs[1])
        assert photos.content[1].type == 'image'
        assert photos.structured_content == {'returned': 1, 'complete': False}
        reviews = await mcp.call_tool('get_browser_reviews', refs[0])
        assert json.loads(reviews.content[0].text)['reviews'][0]['text'] == 'Public review'

    anyio.run(run)
    assert [call['operation'] for _, call in calls] == ['search_many', 'product', 'product', 'product', 'photos', 'reviews']


def test_delivery_and_payment_compare_only_recent_refs(monkeypatch):
    calls, _ = market_fixture(monkeypatch)
    mcp = launcher.create_server('/unused', 123, ('ozon', 'aliexpress'))

    async def run():
        await mcp.call_tool('search_browser_products', {'query': 'beacon'})
        products = [{'store': s, 'url': URLS[s], 'delivery_minor': cost}
                    for s, cost in [('ozon', 1100), ('aliexpress', 0)]]
        args = {'products': products, 'payment': 'store_card', 'min_rating': 4.7, 'min_reviews': 12}
        with pytest.raises(ToolError, match='INVALID_ARGUMENTS'):
            await mcp.call_tool('compare_browser_products', args)
        assert len(calls) == 1
        result = await mcp.call_tool('compare_browser_products', {**args, 'fulfillment': 'delivery'})
        data = json.loads(result.content[0].text)
        assert data['lowest_items'] == [1]
        assert [row['total_minor'] for row in data['offers']] == [10100, 10000]
        assert data['fee_source'] == 'caller'
        assert not data['checkout_verified']
        assert all('delivery_minor' not in req for _, req in calls)

    anyio.run(run)


def test_reconnection_clears_references_and_never_returns_instance_or_local_port(monkeypatch, tmp_path):
    calls, instances = market_fixture(monkeypatch)
    path = tmp_path / 'relay-port'
    path.write_text('123\n')
    path.chmod(0o600)
    mcp = launcher.create_server('/unused', path, ('ozon',))
    ref = {'store': 'ozon', 'url': URLS['ozon']}

    async def run():
        await mcp.call_tool('search_browser_products', {'query': 'beacon'})
        instances[0] = 'replacement-selection'
        with pytest.raises(ToolError, match='RELAY_CHANGED'):
            await mcp.call_tool('get_browser_product', ref)
        with pytest.raises(ToolError, match='PRODUCT_NOT_OBSERVED'):
            await mcp.call_tool('get_browser_product', ref)
        await mcp.call_tool('search_browser_products', {'query': 'beacon'})
        path.write_text('124\n')
        with pytest.raises(ToolError, match='PRODUCT_NOT_OBSERVED'):
            await mcp.call_tool('get_browser_product', ref)
        status = await mcp.call_tool('browser_relay_status', {})
        assert json.loads(status.content[0].text) == {'relay_available': True, 'enabled_stores': ['ozon'],
                                                       'last_search': [], 'catalog_verified_by_probe': False}

    anyio.run(run)
    assert [(port, call['operation']) for port, call in calls] == [
        (123, 'search_many'), (123, 'product'), (123, 'search_many'), (124, 'status')]


def test_reconnect_port_file_refuses_symlinks_nonprivate_and_ambiguous_values(tmp_path):
    path = tmp_path / 'port'
    path.write_text('123')
    path.chmod(0o644)
    with pytest.raises(ToolError, match='RELAY_PORT_FILE_INVALID'):
        launcher.read_port_file(path)
    path.chmod(0o600)
    link = tmp_path / 'link'
    link.symlink_to(path)
    with pytest.raises(ToolError, match='RELAY_PORT_FILE_INVALID'):
        launcher.read_port_file(link)
    path.write_text('123\n456')
    with pytest.raises(ToolError, match='RELAY_PORT_FILE_INVALID'):
        launcher.read_port_file(path)
