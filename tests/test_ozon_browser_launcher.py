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

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'localcart-ozon-browser.py'
SPEC = importlib.util.spec_from_file_location('localcart_ozon_browser', SCRIPT)
assert SPEC is not None and SPEC.loader is not None
launcher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(launcher)


def test_stdio_without_relay_refuses_access_and_cannot_read_unknown_cards():
    # Reserve a port; do not listen or accidentally use another user's relay.
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]

        async def run():
            params = StdioServerParameters(command=sys.executable, args=[str(SCRIPT), '--relay-port', str(port)])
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


def test_market_mode_requires_an_enabled_store_and_keeps_separate_observations(monkeypatch):
    urls = {
        'aliexpress': 'https://aliexpress.ru/item/1005001234567890.html',
        'wildberries': 'https://www.wildberries.ru/catalog/123/detail.aspx',
    }
    calls = []

    def browser(node, port, args):
        store = args['store']
        calls.append((store, args['operation']))
        return {'items': [{'url': urls[store]}]}

    monkeypatch.setattr(launcher, 'read_browser', browser)
    mcp = launcher.create_server('/unused', 123, ('aliexpress', 'wildberries'))

    async def run():
        with pytest.raises(ToolError):
            await mcp.call_tool('search_browser_products', {'query': 'beacon'})
        with pytest.raises(ToolError, match='STORE_NOT_CONNECTED'):
            await mcp.call_tool('search_browser_products', {'store': 'lamoda', 'query': 'beacon'})
        await mcp.call_tool('search_browser_products', {'store': 'aliexpress', 'query': 'beacon'})
        await mcp.call_tool('search_browser_products', {'store': 'wildberries', 'query': 'beacon'})
        with pytest.raises(ToolError, match='PRODUCT_NOT_OBSERVED'):
            await mcp.call_tool('get_browser_product', {'store': 'wildberries', 'url': urls['aliexpress']})
        card = await mcp.call_tool('get_browser_product', {'store': 'aliexpress', 'url': urls['aliexpress']})
        assert json.loads(card.content[0].text)['items'][0]['url'] == urls['aliexpress']

    anyio.run(run)
    assert calls == [('aliexpress', 'search'), ('wildberries', 'search'), ('aliexpress', 'product')]
