"""Exercise both real MCP dispatchers with public search and browser observations isolated."""
import asyncio
from copy import deepcopy
import json
from pathlib import Path
import subprocess

import pytest

from ozon_mcp import vkusvill_transport
from ozon_mcp.hybrid import HybridServer

EXT = Path(__file__).resolve().parents[1] / 'extensions/resicart-browser-mcp'
BROWSER = '''
import {MCP} from './protocol.mjs';
import {BrowserAdapter,validatePageResult} from './adapter.mjs';
import {readFileSync} from 'node:fs';
const {message,rows}=JSON.parse(readFileSync(0,'utf8'));
const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true}};
const adapter=new BrowserAdapter(api,['vkusvill','samokat'],{clock:()=>0});
for(const {url,name,price_text,brand} of rows){
 const store=url.startsWith('https://samokat.ru/')?'samokat':'vkusvill';
 const source='visible_dom';
 const item={url,name,brand,price_text,price_source:source,price_candidates:[{source,text:price_text}]};
 adapter.refs.set(store+'|'+url,600000);
 adapter.rememberGroceryOffers(store,validatePageResult(store,{page_url:url,items:[item]},url,1).items);
}
console.log(JSON.stringify(await new MCP(adapter).handle(message)));
'''


class Browser:
    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    async def call(self, message):
        self.calls.append(message)
        return json.loads(subprocess.check_output(
            ['node', '--input-type=module', '-e', BROWSER], cwd=EXT,
            input=json.dumps({'message': message, 'rows': self.rows}).encode()))


MILK = 'https://vkusvill.ru/goods/moloko-3-173/'
CHEAP = 'https://vkusvill.ru/goods/moloko-5-175/'
OTHER = 'https://samokat.ru/product/milk'
NAME = 'Молоко 3,2%, 1 л'
TERMS = {'minimum_minor': 0, 'delivery_minor': 0, 'fees_minor': 0}
ARGS = {'stores': [{'store': store, 'fixed_fees': True, 'terms': TERMS} for store in ('samokat', 'vkusvill')],
        'groups': [{'lines': [{'need': {'amount': 2000, 'unit': 'ml'}, 'preferred_brands': ['Ферма'],
                               'urls_by_store': [[OTHER], [CHEAP, MILK]]}]}],
        'crosscheck_vkusvill': True, 'preview': True, 'max_total_minor': 19000, 'max_premium_minor': 5000}


def compare(server, **kwargs):
    return asyncio.run(server.call_tool('compare_grocery_orders', {**ARGS, **kwargs}))


@pytest.fixture
def hybrid(monkeypatch):
    async def fetch(tool, arguments):
        assert tool == 'vkusvill_products_search'
        return {'meta': {'personalized': False, 'q': 'молоко', 'limit': 5, 'page': 1, 'has_more': False},
                'items': [{'url': url, 'name': NAME, 'id': sku, 'unit': 'шт',
                           'price': {'currency': 'RUB', 'current': amount, 'discount_info': condition}}
                          for url, sku, amount, condition in [(MILK, 173, 96, None), (CHEAP, 175, 50, 'По карте')]]}
    monkeypatch.setattr(vkusvill_transport, 'fetch', fetch)
    server = HybridServer()
    server.bridge = Browser([{'url': url, 'name': NAME, 'price_text': price, 'brand': brand}
                             for url, price, brand in [(MILK, '96 ₽', 'А'), (CHEAP, '50 ₽', 'Ферма'),
                                                       (OTHER, '93 ₽', 'Б')]])
    return server


def search(server):
    result = asyncio.run(server.call_tool('search_vkusvill_catalog', {'query': 'молоко'}))
    assert not result.is_error


def test_excludes_conditional_offer_before_ranking_and_budget(hybrid):
    search(hybrid)
    before = deepcopy(ARGS)
    result = compare(hybrid)
    assert not result.is_error
    data = result.structured_content
    assert json.loads(result.content[0].text) == data
    assert data['lowest_stores'] == ['samokat']
    assert data['cart_changed'] is False and data['stock_verified'] is False
    order = data['orders'][1]
    assert order['quote']['total_minor'] == 19200 and order['budget']['remaining_minor'] == -200
    assert order['preview'][0]['url'] == MILK
    assert order['lines'][0]['preferred'] is None and 'candidates' not in order['lines'][0]
    checks = data['vkusvill_crosscheck']['checks']
    assert checks[0]['public_price']['discount_info'] == 'По карте'
    assert checks[1] == {'url': MILK, 'issue': None}
    assert ARGS == before
    assert len(hybrid.bridge.calls) == 2
    for message in hybrid.bridge.calls:
        assert 'crosscheck_vkusvill' not in message['params']['arguments']
        assert 'По карте' not in json.dumps(message, ensure_ascii=False)
    assert hybrid.bridge.calls[1]['params']['arguments']['groups'][0]['lines'][0]['urls_by_store'] == [[OTHER], [MILK]]


def test_no_cache_does_not_fetch_or_borrow_another_sessions_prices(hybrid, monkeypatch):
    search(hybrid)
    other = HybridServer()
    other.bridge = hybrid.bridge
    monkeypatch.setattr(vkusvill_transport, 'fetch', lambda *_: pytest.fail('implicit public request'))
    data = compare(other, detail='full').structured_content
    assert data['orders'][1]['quote']['total_minor'] is None and not data['lowest_stores']
    assert data['orders'][1]['lines'][0]['candidates'] == []
    assert {c['issue'] for c in data['vkusvill_crosscheck']['checks']} == {'public_search_missing'}
    ordinary = compare(other, crosscheck_vkusvill=False).structured_content
    assert ordinary['lowest_stores'] == ['vkusvill'] and 'vkusvill_crosscheck' not in ordinary


def test_crosscheck_removes_false_split_and_keeps_mandatory_rules(hybrid):
    search(hybrid)
    tea = 'https://samokat.ru/product/tea'
    hybrid.bridge.rows.append({'url': tea, 'name': 'Чай 100 г', 'price_text': '75 ₽'})
    groups = deepcopy(ARGS['groups'])
    groups[0]['lines'].append({'need': {'amount': 1, 'unit': 'pcs'}, 'urls_by_store': [[tea], []]})
    ordinary = compare(hybrid, groups=groups, crosscheck_vkusvill=False).structured_content
    assert ordinary['split']['total_minor'] == 17500
    checked = compare(hybrid, groups=groups).structured_content
    assert checked['split'] is None
    groups[0]['lines'][0]['rules'] = {'labels': ['lactose_free']}
    strict = compare(hybrid, groups=groups).structured_content
    assert strict['orders'][1]['lines'][0]['cheapest'] is None
    assert strict['vkusvill_crosscheck']['checks'][1]['browser']['checks'][0]['field'] == 'labels'


@pytest.mark.parametrize('scope', ['list', 'group', 'line'])
def test_composition_can_veto_but_not_replace_browser_evidence(hybrid, monkeypatch, scope):
    name = 'Молоко безлактозное 1 л'
    hybrid.bridge.rows[0]['name'] = name
    row = {'url': MILK, 'id': 173, 'name': name, 'unit': 'шт',
           'price': {'current': 96, 'currency': 'RUB'},
           'properties': [{'name': 'Состав', 'value': 'молоко, лактоза'}]}

    async def fetch(tool, arguments):
        return {'meta': {'personalized': False, 'q': 'молоко', 'limit': 5, 'page': 1, 'has_more': False},
                'items': [row]}

    monkeypatch.setattr(vkusvill_transport, 'fetch', fetch)
    args = deepcopy(ARGS)
    group = args['groups'][0]
    line = group['lines'][0]
    line['urls_by_store'][1] = [MILK]
    {'list': args, 'group': group, 'line': line}[scope]['rules'] = {'labels': ['lactose_free']}

    def quote():
        data = compare(hybrid, **args).structured_content
        return data['orders'][1]['quote']['goods_minor'], data['vkusvill_crosscheck']['checks'][0]['issue']

    def refresh():
        asyncio.run(hybrid.call_tool('search_vkusvill_catalog', {'query': 'молоко', 'include_composition': True}))

    refresh()
    amount, conflict = quote()
    assert amount is None and conflict
    row['properties'][0]['value'] = 'молоко, лактаза'
    refresh()
    assert quote() == (19200, None)
    search(hybrid)
    amount, missing = quote()
    assert amount is None and missing and missing != conflict


def test_changed_browser_price_during_requote_never_escapes(hybrid):
    search(hybrid)
    call = hybrid.bridge.call

    async def changed(message):
        reply = await call(message)
        hybrid.bridge.rows[0]['price_text'] = '95 ₽'
        return reply
    hybrid.bridge.call = changed
    result = compare(hybrid)
    assert result.is_error and result.structured_content['error'] == 'VKUSVILL_EVIDENCE_CHANGED'
    assert len(hybrid.bridge.calls) == 2


@pytest.mark.parametrize('target', ['cheapest', 'preview', 'split'])
def test_inconsistent_bridge_selection_is_not_marked_as_checked(hybrid, target):
    search(hybrid)
    call = hybrid.bridge.call

    async def inconsistent(message):
        reply = await call(message)
        data = reply['result']['structuredContent']
        order = data['orders'][1]
        if target == 'cheapest':
            order['lines'][0]['cheapest']['url'] = OTHER
        elif target == 'preview':
            order['preview'][0]['url'] = OTHER
        else:
            data['split'] = {'orders': [{'store': 'vkusvill', 'positions': [1],
                                         'preview': [{**order['preview'][0], 'url': OTHER}]}]}
        return reply
    hybrid.bridge.call = inconsistent
    result = compare(hybrid)
    assert result.is_error and result.structured_content['error'] == 'BROWSER_PROTOCOL_ERROR'


def test_crosscheck_requires_explicit_boolean_and_vkusvill(hybrid):
    for args in [{'crosscheck_vkusvill': 1}, {'stores': [{'store': 'samokat'}]}, {'detail': 'invalid'}]:
        assert compare(hybrid, **args).structured_content['error'] == 'INVALID_ARGUMENTS'
    assert not hybrid.bridge.calls
