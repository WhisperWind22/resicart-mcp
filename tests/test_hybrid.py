"""Real stdio SDK discovery, disconnected routing and extension contract parity."""
import asyncio
import json
import os
import tempfile
from pathlib import Path
import subprocess
import sys

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

ROOT = Path(__file__).resolve().parents[1]


# Never use the machine's real per-user listener in tests, even when HOME is overridden.
ISOLATE = """
from pathlib import Path
import sys
from ozon_mcp import browser_bridge as b
runtime = Path(sys.argv[1])
b._runtime_dir = lambda: runtime
"""


def test_stdio_discovers_browser_without_borrowing_an_http_session(tmp_path):
    async def run(runtime):
        bootstrap = ISOLATE + '''
from ozon_mcp.hybrid import main
main()
'''
        params = StdioServerParameters(command=sys.executable, args=['-c', bootstrap, str(runtime)], env={
            'HOME': str(tmp_path), 'USERPROFILE': str(tmp_path), 'LOCALAPPDATA': str(tmp_path),
            'SHOPPING_CONFIG_DIR': str(tmp_path / 'config'), 'PYTHONPATH': str(ROOT / 'src'),
        })
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as client:
                await client.initialize()
                listed = (await client.list_tools()).tools
                tools = {tool.name: tool for tool in listed}
                assert len(tools) == len(listed)
                assert {'get_product', 'get_fashion_status', 'get_browser_product',
                        'search_vkusvill_catalog', 'get_vkusvill_product',
                        'compare_grocery_lists', 'search_marketplaces', 'compare_market_offers',
                        'search_grocery_list', 'select_grocery_list', 'compare_grocery_orders'} <= tools.keys()
                assert not {'prepare_browser_order', 'read_browser_cart', 'propose_browser_cart_edit',
                            'set_browser_delivery_address', 'set_lavka_format'} & tools.keys()
                assert 'delivery_address' in tools['search_products'].input_schema['properties']
                assert tools['compare_grocery_orders'].input_schema['properties']['crosscheck_vkusvill']['type'] == 'boolean'
                result = await client.call_tool('get_fashion_status', {'store': 'wildberries'})
                assert not result.is_error and not json.loads(result.content[0].text)['live_verified']
                for name, args in [('localcart_echo', {'text': 'offline'}),
                                   ('compare_grocery_orders', {'crosscheck_vkusvill': True,
                                        'stores': [{'store': 'vkusvill'}], 'groups': [{'lines': [{
                                            'need': {'amount': 1, 'unit': 'pcs'}, 'urls_by_store': [[]]}]}]}),
                                   ('search_grocery_list', {'store': 'samokat', 'guest_only': True,
                                                            'lines': [{'query': 'молоко', 'need': {'amount': 1000, 'unit': 'ml'}}]}),
                                   ('compare_grocery_orders', {
                                       'max_total_minor': 90000, 'max_premium_minor': 0, 'preview': True,
                                       'stores': [{'store': 'lavka'}, {'store': 'samokat'}],
                                       'groups': [{'lines': [{'need': {'amount': 1, 'unit': 'pcs'},
                                                              'urls_by_store': [[], []]}]}]}),
                                   ('compare_market_offers', {
                                       'target': {'model': 'A10', 'product_type': 'Смартфон'},
                                       'offers': [{'store': 'ozon', 'url': 'https://www.ozon.ru/product/123/'},
                                                  {'store': 'wildberries', 'url': 'https://www.wildberries.ru/catalog/456/detail.aspx'}]}),
                                   ('search_browser_products', {'store': 'ozon', 'query': 'rice'})]:
                    failed = await client.call_tool(name, args)
                    assert failed.is_error and failed.structured_content['error'] == 'BROWSER_NOT_CONNECTED'
                gallery = tools['get_browser_product'].meta['ui']['resourceUri']
                resource = await client.read_resource(gallery)
                assert resource.contents[0].mime_type == 'text/html;profile=mcp-app'
                assert '<html' in resource.contents[0].text

                if os.name == 'posix':
                    await _connected_browser(client, runtime)

    with tempfile.TemporaryDirectory(dir='/tmp' if os.name == 'posix' else None) as folder:
        asyncio.run(run(Path(folder).resolve() / 'run'))


def test_parallel_stdio_keeps_http_tools_without_taking_another_clients_browser():
    async def run(runtime):
        params = StdioServerParameters(
            command=sys.executable,
            args=['-c', ISOLATE + 'from ozon_mcp.hybrid import main; main()', str(runtime)],
            env={'PYTHONPATH': str(ROOT / 'src')})
        async with stdio_client(params) as streams, ClientSession(*streams) as owner:
            await owner.initialize()
            async with stdio_client(params) as second, ClientSession(*second) as guest:
                await guest.initialize()
                status = await guest.call_tool('browser_store_status', {})
                assert status.is_error and status.structured_content['error'] == 'BROWSER_BRIDGE_BUSY'
                local = await guest.call_tool('get_fashion_status', {'store': 'wildberries'})
                assert not local.is_error
                assert 'search_vkusvill_catalog' in {t.name for t in (await guest.list_tools()).tools}
            status = await owner.call_tool('browser_store_status', {})
            assert status.is_error and status.structured_content['error'] == 'BROWSER_NOT_CONNECTED'

    with tempfile.TemporaryDirectory(dir='/tmp' if os.name == 'posix' else None) as folder:
        asyncio.run(run(Path(folder).resolve() / 'run'))


async def _connected_browser(client, runtime):
    from ozon_mcp import browser_bridge as wire
    version = json.loads((ROOT / 'extensions/resicart-browser-mcp/manifest.json').read_bytes())['version']
    process = await asyncio.create_subprocess_exec(
        sys.executable, '-c', ISOLATE + '''
import asyncio
try:
    asyncio.run(b._relay(0, 1))
except EOFError:
    pass
''', str(runtime),
        env={**os.environ, 'PYTHONPATH': str(ROOT / 'src')},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)

    async def receive():
        return await asyncio.wait_for(wire._read_frame(process.stdout, wire.MAX_REQUEST), 5)

    try:
        process.stdin.write(wire._encode_frame({'type': 'ready', 'version': version}, wire.MAX_REQUEST))
        assert await receive() == {'type': 'connected', 'version': version}

        async def dispatch():
            busy = await receive()
            process.stdin.write(wire._encode_frame({
                'type': 'response', 'id': busy['id'], 'response': {
                    'jsonrpc': '2.0', 'id': busy['message']['id'],
                    'error': {'code': -32000, 'message': 'A local browser action is in progress'}
                }
            }, wire.MAX_RESPONSE))
            for _ in range(3):
                request = await receive()
                # Run the real JS protocol, including store consent and schema validation.
                result = subprocess.check_output(['node', '--input-type=module', '-e', '''
                    import {MCP} from './protocol.mjs';
                    import {BrowserAdapter} from './adapter.mjs';
                    import {bridgeAllows} from './bridge-tools.mjs';
                    const m = JSON.parse(process.argv[1]);
                    if (!bridgeAllows(m.params.name)) process.exit(1);
                    const adapter = new BrowserAdapter({
                        extension:{inIncognitoContext:false},permissions:{contains:async()=>true}
                    }, ['ozon','vkusvill']);
                    if (m.params.name==='compare_grocery_orders') {
                        const url='https://vkusvill.ru/goods/milk-123/';
                        const price_text='100 ₽',source='visible_dom';
                        const row={url,name:'Молоко 930 мл',price_text,price_source:source,
                            price_candidates:[{source,text:price_text}]};
                        const {validatePageResult}=await import('./adapter.mjs');
                        adapter.refs.set('vkusvill|'+url,performance.now()+600000);
                        adapter.rememberGroceryOffers('vkusvill',
                            validatePageResult('vkusvill',{page_url:url,items:[row]},url,1).items);
                    }
                    console.log(JSON.stringify(await new MCP(adapter).handle(m)));
                ''', json.dumps(request['message'])], cwd=ROOT / 'extensions/resicart-browser-mcp')
                process.stdin.write(wire._encode_frame({
                    'type': 'response', 'id': request['id'], 'response': json.loads(result)
                }, wire.MAX_RESPONSE))

        async def use():
            busy = await client.call_tool('browser_store_status', {})
            assert busy.is_error and busy.structured_content['error'] == 'BROWSER_BRIDGE_BUSY'
            echo = await client.call_tool('localcart_echo', {'text': 'чай'})
            assert echo.structured_content == {'transport': 'chrome-extension', 'version': version, 'text': 'чай'}
            blocked = await client.call_tool('search_browser_products', {'store': 'lamoda', 'query': 'shirt'})
            assert blocked.is_error and blocked.structured_content['error'] == 'STORE_NOT_CONNECTED'
            estimate = await client.call_tool('compare_grocery_orders', {
                'stores': [{'store': 'vkusvill', 'terms': {
                    'minimum_minor': 0, 'delivery_minor': 4900, 'fees_minor': 100}}],
                'groups': [{'lines': [{'need': {'amount': 1000, 'unit': 'ml'},
                                       'urls_by_store': [['https://vkusvill.ru/goods/milk-123/']]}]}],
                'max_total_minor': 24999, 'preview': True,
            })
            assert not estimate.is_error
            order = estimate.structured_content['orders'][0]
            assert order['budget']['within_budget'] is False
            assert order['budget']['remaining_minor'] == -1
            assert order['preview'][0]['quantity'] == 2
            assert order['preview'][0]['excess'] == 860
            assert estimate.structured_content['cart_changed'] is False

        await asyncio.wait_for(asyncio.gather(dispatch(), use()), 10)
    finally:
        process.stdin.close()
        await asyncio.wait_for(process.wait(), 5)


def test_wheel_contract_tracks_browser_schemas_and_gallery():
    # A stale enum can hide newly supported stores or invite a rejected operation.
    actual = subprocess.check_output(['node', '--input-type=module', '-e', '''
        import {bridgeTools as tools} from './bridge-tools.mjs';
        import {gallery, galleryHTML} from './product-gallery.mjs';
        import {VERSION as version} from './schema.mjs';
        console.log(JSON.stringify({version, tools, gallery, galleryHTML}));
    '''], cwd=ROOT / 'extensions/resicart-browser-mcp')
    contract = json.loads((ROOT / 'src/ozon_mcp/browser_tools.json').read_bytes())
    assert contract == json.loads(actual), 'Run node scripts/export-browser-tools.mjs'
