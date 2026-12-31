"""Real Python MCP dispatch; the external catalogue is isolated at the transport boundary."""
import asyncio
import json

import pytest
from mcp.server.mcpserver.exceptions import ToolError

from ozon_mcp import server, vkusvill_transport
from ozon_mcp.hybrid import HybridServer

SEARCH = 'search_vkusvill_catalog'
DETAIL = 'get_vkusvill_product'
ROW = {'id': 88424, 'name': 'Сыр 100&nbsp;г', 'unit': 'шт',
       'url': 'https://vkusvill.ru/goods/syr-88424/',
       'price': {'current': 165, 'old': 185, 'currency': 'RUB', 'discount_percent': 11,
                 'discount_info': 'Скидка по карте лояльности по 10.01'}}


def catalog(**meta):
    return {'meta': {'q': 'сыр', 'limit': 5, 'page': 1, 'has_more': False,
                     'personalized': False, **meta}, 'items': [ROW]}


@pytest.fixture
def remote(monkeypatch):
    calls = []

    def respond(data):
        async def fetch(tool, arguments):
            calls.append((tool, arguments))
            if isinstance(data, Exception):
                raise data
            return data
        monkeypatch.setattr(vkusvill_transport, 'fetch', fetch)
        return calls
    return respond


def call(tool=SEARCH, *, mcp=server.mcp, **kwargs):
    result = asyncio.run(mcp.call_tool(tool, kwargs))
    assert not result.is_error
    return json.loads(result.content[0].text)


def test_guest_search_via_disconnected_hybrid_preserves_conditions_and_pagination(remote):
    data = catalog(limit=2, page=3, has_more=True, availability_context={'address': 'private-test'})
    calls = remote(data)
    result = call(mcp=HybridServer(), query=' сыр ', limit=2, page=3)
    assert calls == [('vkusvill_products_search', {'q': 'сыр', 'mode': 'full', 'page': 3, 'limit': 2})]
    assert result['source'] == 'vkusvill_public_mcp' and result['personalized'] is False
    assert result['has_more'] and result['page'] == 3
    assert 'private-test' not in str(result)
    assert result['items'][0]['price']['discount_info'] == ROW['price']['discount_info']
    assert result['items'][0]['name'] == 'Сыр 100 г'


def test_opt_in_search_adds_composition_without_extra_store_requests(remote):
    remote_properties = [
        {'name': ' Состав ', 'value': 'Молоко<br>Закваска', 'private': 'not public'},
        {'name': 'КБЖУ', 'value': '22 г белка'},
        {'name': 'Аллергены', 'value': {'private': 'not public'}},
        {'name': 'Срок годности', 'value': '10 дней'},
    ]
    calls = remote({**catalog(), 'items': [{**ROW, 'properties': remote_properties}]})
    compact = call(query='сыр')['items'][0]
    assert 'properties' not in compact and 'properties_incomplete' not in compact

    enriched = call(query='сыр', include_composition=True)['items'][0]
    assert enriched == {
        **compact,
        'properties': [{'name': 'Состав', 'value': 'Молоко\nЗакваска'},
                       {'name': 'КБЖУ', 'value': '22 г белка'}],
        'properties_incomplete': True,
    }
    assert calls == [('vkusvill_products_search', {'q': 'сыр', 'mode': 'full', 'page': 1, 'limit': 5})] * 2


def test_empty_is_not_transport_failure(remote):
    remote({**catalog(), 'items': []})
    result = call(query='сыр')
    assert result['items'] == [] and result['has_more'] is False
    calls = remote(vkusvill_transport.VkusvillError('VKUSVILL_UNAVAILABLE'))
    with pytest.raises(ToolError, match='VKUSVILL_UNAVAILABLE'):
        call(query='сыр')
    assert len(calls) == 2


def test_detail_only_returns_requested_sku_and_selected_fields(remote):
    data = {**ROW, 'meta': {'personalized': False}, 'session': 'private-test',
            'properties': [{'name': 'Состав', 'value': 'молоко пастеризованное'}]}
    data['price'] = {k: v for k, v in ROW['price'].items() if k != 'discount_info'}
    calls = remote(data)
    result = call(DETAIL, product_id=88424)
    assert result['product']['price']['discount_info'] is None
    assert result['product']['price']['discount_percent'] == 11
    assert 'карту' in result['note']
    assert calls == [('vkusvill_product_details', {'id': 88424})]
    assert result['product']['id'] == 88424
    assert 'молоко пастеризованное' in str(result) and 'private-test' not in str(result)
    with pytest.raises(ToolError, match='VKUSVILL_INVALID_RESPONSE'):
        call(DETAIL, product_id=123)


@pytest.mark.parametrize('data', [catalog(personalized=True), catalog(personalized=None),
    catalog(personalized=0), catalog(q='масло'), catalog(page=2), catalog(limit=6),
    catalog(has_more='false'), {**catalog(), 'items': [ROW] * 6}, {**catalog(), 'items': [None]},
    {**catalog(), 'items': [{'id': 0, 'name': 'private-test'}]}, {}])
def test_rejects_wrong_context_or_broken_page_without_leaking_it(remote, data):
    remote(data)
    with pytest.raises(ToolError, match='VKUSVILL_') as exc:
        call(query='сыр')
    assert 'private-test' not in str(exc.value)


@pytest.mark.parametrize('args', [{'query': ' '}, {'query': 'сыр\nадрес'}, {'query': 'я' * 256},
                                  {'query': 'сыр', 'page': 0}, {'query': 'сыр', 'limit': 11},
                                  {'query': 'сыр', 'include_composition': 'true'},
                                  {'query': 'сыр', 'include_composition': 1},
                                  {'query': 'сыр', 'include_composition': None},
                                  {'product_id': True}, {'product_id': 0}])
def test_bad_input_never_contacts_store(remote, args):
    calls = remote({})
    with pytest.raises(ToolError):
        call(DETAIL if 'product_id' in args else SEARCH, **args)
    assert not calls
