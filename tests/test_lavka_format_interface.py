"""MCP selection of the provider-verified Lavka format."""
import asyncio
import importlib.util
import json
from pathlib import Path

import pytest
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

from ozon_mcp import addressed, grocery, server


@pytest.fixture
def mcp():
    return addressed.register_tools(MCPServer('lavka-format-interface'))


def call(mcp, **kwargs):
    return asyncio.run(mcp.call_tool('search_addressed_products', kwargs))


@pytest.mark.parametrize(('requested', 'expected'), [(None, 'large'), ('large', 'large'), ('nearby', 'nearby')])
def test_lavka_format_is_forwarded_and_defaults_to_large(mcp, monkeypatch, requested, expected):
    calls = []
    def search(query, context_id, limit, **kwargs):
        calls.append((query, context_id, limit, kwargs))
        return {'lavka_format': kwargs['lavka_format']}
    monkeypatch.setattr(addressed.lavka_results, 'search', search)
    args = {'store': 'lavka', 'query': 'молоко'}
    if requested is not None:
        args['lavka_format'] = requested
    result = call(mcp, **args)
    assert not result.is_error
    assert calls[0][3]['lavka_format'] == expected
    assert json.loads(result.content[0].text)['lavka_format'] == expected


@pytest.mark.parametrize('store,context', [('samokat', 'home'), ('ozon_fresh', 'home'), ('lavka', 'work')])
@pytest.mark.parametrize('requested', ['large', 'nearby'])
def test_explicit_format_rejected_for_non_native_lavka(mcp, monkeypatch, store, context, requested):
    monkeypatch.setattr(addressed.catalog, 'query_catalog', lambda *a, **k: pytest.fail('unexpected catalog call'))
    monkeypatch.setattr(addressed.fresh, 'search', lambda *a, **k: pytest.fail('unexpected Fresh call'))
    with pytest.raises(ToolError, match='lavka_format requires native Lavka home'):
        call(mcp, store=store, query='молоко', context_id=context, lavka_format=requested)


def test_omitted_format_preserves_other_store_routing(mcp, monkeypatch):
    monkeypatch.setattr(addressed.catalog, 'query_catalog', lambda *a, **k: {'store': a[0]})
    result = call(mcp, store='samokat', query='молоко')
    assert not result.is_error
    assert json.loads(result.content[0].text)['store'] == 'samokat'


def test_schema_rejects_unknown_format(mcp, monkeypatch):
    monkeypatch.setattr(addressed.lavka_results, 'search', lambda *a, **k: pytest.fail('unexpected search'))
    with pytest.raises(ToolError, match='lavka_format'):
        call(mcp, store='lavka', query='молоко', lavka_format='unknown')


@pytest.fixture
def shopping_mcp(monkeypatch):
    isolated = MCPServer('isolated-shopping-format')
    monkeypatch.setattr(server, 'mcp', isolated)
    path = Path(__file__).resolve().parents[1] / 'src/ozon_mcp/shopping.py'
    spec = importlib.util.spec_from_file_location('ozon_mcp._isolated_shopping_format', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return isolated


def test_shopping_tool_exposes_format_enum(shopping_mcp):
    tools = asyncio.run(shopping_mcp.list_tools())
    tool = next(t for t in tools if t.name == 'search_grocery_products')
    field = tool.input_schema['properties']['lavka_format']
    assert field['default'] is None
    assert {'enum': ['nearby', 'large'], 'type': 'string'} in field['anyOf']


@pytest.mark.parametrize(('requested', 'expected'), [(None, 'large'), ('large', 'large'), ('nearby', 'nearby')])
def test_shopping_tool_dispatches_format(shopping_mcp, monkeypatch, requested, expected):
    calls = []
    def search(query, **kwargs):
        calls.append((query, kwargs))
        return {'lavka_format': kwargs['lavka_format']}
    monkeypatch.setattr(addressed.lavka_results, 'search', search)
    args = {'store': 'lavka', 'query': 'молоко'}
    if requested is not None:
        args['lavka_format'] = requested
    result = asyncio.run(shopping_mcp.call_tool('search_grocery_products', args))
    assert not result.is_error
    assert calls[0][1]['lavka_format'] == expected
    assert json.loads(result.content[0].text)['lavka_format'] == expected


@pytest.mark.parametrize('requested', ['large', 'nearby'])
def test_shopping_tool_rejects_samokat_format(shopping_mcp, monkeypatch, requested):
    monkeypatch.setattr(grocery, 'search_catalog', lambda *a, **k: pytest.fail('unexpected Samokat call'))
    with pytest.raises(ToolError, match='lavka_format is Lavka-only'):
        asyncio.run(shopping_mcp.call_tool('search_grocery_products', {
            'store': 'samokat', 'query': 'молоко', 'lavka_format': requested,
        }))


def test_shopping_tool_rejects_unknown_format(shopping_mcp, monkeypatch):
    monkeypatch.setattr(addressed.lavka_results, 'search', lambda *a, **k: pytest.fail('unexpected search'))
    with pytest.raises(ToolError, match='lavka_format'):
        asyncio.run(shopping_mcp.call_tool('search_grocery_products', {
            'store': 'lavka', 'query': 'молоко', 'lavka_format': 'unknown',
        }))
