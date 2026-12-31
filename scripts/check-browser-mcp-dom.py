#!/usr/bin/env python3
"""Real DOM/Connection/adapter/protocol with simulated Chrome APIs and host status.
The UI origin is fulfilled locally; merchant pages use about:blank with a fixture
URL in the isolated world. No real extension, transport, permissions or sessions.
The separate check-browser-mcp-ui.py exercises the loaded extension and transport.
"""
import asyncio
from html import escape
import json
import os
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

from browser_test_support import (
    MODULE_LOADER, connection_html, extension_root, launch_options,
    manifest_version, module_sources, require_playwright,
)

require_playwright()
from playwright.async_api import async_playwright

EXT = extension_root()
FIXTURE_URL = 'https://localcart-fixture.test/'
CONTROLLER_FIXTURE = r'''async()=>{
  const {Connection}=await fixtureImport('connection.mjs');
  const {VERSION}=await fixtureImport('schema.mjs');
  let exists=false,host={active:false,code:'STOPPED'};
  const api=window.chrome={extension:{inIncognitoContext:false},
    permissions:{contains:async()=>true,request:async()=>true},
    storage:{local:{get:k=>__fixture('storage_get',k??null),set:v=>__fixture('storage_set',v),
      remove:k=>__fixture('storage_remove',k),setAccessLevel:async()=>{}}},
    tabs:{create:o=>__fixture('create',o),get:id=>__fixture('get',{id}),
      update:(id,options)=>__fixture('update',{id,options})},
    scripting:{executeScript:o=>__fixture('script',{name:o.func.name,target:o.target,args:o.args,source:o.func.toString()})},
    runtime:{id:'fixture-extension',getURL:p=>'chrome-extension://fixture-extension/'+p,
      getContexts:async()=>exists?[{contextType:'OFFSCREEN_DOCUMENT'}]:[],
      sendMessage:async m=>{
        try{
          // Only the offscreen transport is a stub; UI messages go through the
          // real Connection.receive, browser adapter and protocol modules.
          if(m.target==='localcart-host'){
            if(m.action==='start')host={active:true,code:'CONNECTED',stores:m.stores,tunnelId:m.config.tunnelId,session:m.session};
            else if(m.action==='stop')host={active:false,code:'STOPPED'};
            else if(m.action!=='status')throw Error('INVALID_ARGUMENTS');
            return {ok:true,data:structuredClone(host)};
          }
          if(m.target!=='localcart-control')throw Error('INVALID_ARGUMENTS');
          return {ok:true,version:VERSION,data:await controller.receive(structuredClone(m),sender('connect.html'))};
        }catch(e){return {ok:false,error:e.message};}
      }},
    offscreen:{createDocument:async()=>{exists=true;},closeDocument:async()=>{exists=false;host={active:false,code:'STOPPED'};}},
    alarms:{create:async()=>{},clear:async()=>{}}
  };
  const sender=page=>({id:api.runtime.id,url:api.runtime.getURL(page)});
  const controller=new Connection(api);
  window.fixtureCommand=message=>controller.receive({target:'localcart-adapter',action:'handle',session:controller.session,
    id:message.id,requestId:'fixture-request-'+message.id,message,timeout:30000,expiresAt:Date.now()+30000},sender('offscreen.html'));
  window.fixtureStatus=()=>controller.status();
}'''


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(**launch_options(p))
        context = await browser.new_context(viewport={'width': 1240, 'height': 920}, service_workers='block')
        blocked = []

        async def intercept(route):
            if route.request.url == FIXTURE_URL:
                await route.fulfill(content_type='text/html', body=connection_html(EXT))
            elif route.request.url == FIXTURE_URL + 'favicon.ico':
                await route.fulfill(status=204)
            else:
                blocked.append(route.request.url)
                await route.abort()

        await context.route('**/*', intercept)
        page = await context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        await page.goto(FIXTURE_URL)
        tabs = {1: {'page': page, 'url': FIXTURE_URL}}
        active_tab = 1
        prefs, replies, calls, challenge = {}, [], [], {'lamoda': False}

        async def load(target, url):
            host = urlsplit(url).hostname
            store = next(s for s, h in [('ozon', 'www.ozon.ru'), ('wildberries', 'www.wildberries.ru'),
                                        ('lamoda', 'www.lamoda.ru'), ('lavka', 'lavka.yandex.ru')] if h == host)
            product = {'ozon': '/product/fixture-shirt-123/', 'wildberries': '/catalog/456/detail.aspx',
                       'lamoda': '/p/fixture789/shirt/', 'lavka': '/good/fixture-milk'}[store]
            header = '<header><div data-widget="addressBookBar">Доставка: Тестовая улица, дом 1</div></header>'
            if challenge.get(store):
                body = '<title>Проверка браузера</title><h1>Подтвердите, что вы человек</h1>'
            elif product in url:
                body = header + '<h1>Fixture shirt</h1><script type="application/ld+json">' + json.dumps({
                    '@type': 'Product', 'name': 'Fixture shirt', 'url': url,
                    'offers': {'price': '1200', 'priceCurrency': 'RUB'},
                }) + '</script>'
            else:
                query = parse_qs(urlsplit(url).query).get('text', [''])[0]
                if store == 'lavka' and not query:
                    product = '/good/old-item'
                search = f'<input type="search" value="{escape(query, quote=True)}">' if store == 'lavka' else ''
                body = f'''<title>Fixture shop</title>{search}{header}
                  <input type="hidden" value="fixture-private-token"><p>private account address must not be exported</p>
                  <main><div data-testid="search-result">
                  <article class="product-card" data-testid="product-card"><a href="https://{host}{product}"><span itemprop="name">Fixture shirt</span></a><b class="price">1 200 ₽ с картой</b></article>
                  <article class="product-card" style="display:none"><a href="https://{host}{product}hidden">HIDDEN SECRET</a></article>
                  </div></main>'''
            await target.set_content(body)

        async def api_call(_source, method, args):
            nonlocal active_tab
            calls.append({'method': method, 'args': args})
            if method == 'storage_get':
                keys = list(prefs) if args is None else [args] if isinstance(args, str) else args
                return {key: prefs[key] for key in keys if key in prefs}
            if method == 'storage_set':
                prefs.update(args)
                return None
            if method == 'storage_remove':
                for key in [args] if isinstance(args, str) else args:
                    prefs.pop(key, None)
                return None
            if method == 'create':
                number = max(tabs) + 1
                target = await context.new_page()
                await load(target, args['url'])
                tabs[number] = {'page': target, 'url': args['url']}
                if args.get('active', True):
                    active_tab = number
            elif method in ('get', 'update'):
                number = args['id']
                tab = tabs[number]
                if tab['page'].is_closed():
                    raise RuntimeError(f'No tab with id: {number}.')
                if method == 'update' and args['options'].get('url'):
                    tab['url'] = args['options']['url']
                    await load(tab['page'], tab['url'])
                if method == 'update' and args['options'].get('active'):
                    active_tab = number
            if method in ('create', 'get', 'update'):
                return {'id': number, 'url': tabs[number]['url'], 'active': active_tab == number,
                        'incognito': False, 'status': 'complete'}
            if method == 'script':
                tab = tabs[args['target']['tabId']]
                cdp = await context.new_cdp_session(tab['page'])
                try:
                    frame = (await cdp.send('Page.getFrameTree'))['frameTree']['frame']['id']
                    world = await cdp.send('Page.createIsolatedWorld', {'frameId': frame, 'worldName': 'localcart-fixture'})
                    expression = '(()=>{const location=new URL(' + json.dumps(tab['url']) + ');return (' + args['source'] + ')(' + json.dumps(args['args'][0]) + ');})()'
                    result = await cdp.send('Runtime.evaluate', {'expression': expression, 'contextId': world['executionContextId'], 'returnByValue': True})
                    assert not result.get('exceptionDetails'), result
                    value = result['result'].get('value')
                finally:
                    await cdp.detach()
                if args['name'] == 'setLavkaQuery' and not value.get('error'):
                    # Simulate the site's route commit only after the real input
                    # function succeeds. The fresh result DOM is still real.
                    tab['url'] = 'https://lavka.yandex.ru/search?text=' + quote(args['args'][0]['query'])
                    await load(tab['page'], tab['url'])
                return [{'frameId': 0, 'result': value}]
            raise RuntimeError('Unknown fixture method')

        await page.expose_binding('__fixture', api_call)
        await page.add_style_tag(content=(EXT / 'style.css').read_text(encoding='utf-8'))
        await page.evaluate(MODULE_LOADER, module_sources(EXT))
        await page.evaluate(CONTROLLER_FIXTURE)
        await page.evaluate("() => fixtureImport('connect.mjs')")
        assert await page.locator('#parser-version').inner_text() == manifest_version(EXT)
        await page.select_option('#test-store', 'ozon')
        await page.locator('#test-query').fill('shirt')
        await page.locator('#test').click()
        await page.wait_for_function("document.querySelector('#test-result').textContent.includes('Fixture shirt')")
        await page.locator('#test-debug summary').click()
        data = json.loads(await page.locator('#test-result').inner_text())
        assert data['address_verified'] is False and data['items'][0]['name'] == 'Fixture shirt'
        assert 'private account' not in json.dumps(data) and 'HIDDEN' not in json.dumps(data)

        await page.select_option('#test-store', 'lavka')
        await page.fill('#test-query', 'milk')
        await page.click('#test')
        await page.wait_for_function("document.querySelector('#test-result').textContent.includes('search_query')")
        assert json.loads(await page.locator('#test-result').text_content())['search_query'] == 'milk'
        query_calls = lambda: sum(c['method'] == 'script' and c['args']['name'] == 'setLavkaQuery' for c in calls)
        assert query_calls() == 1
        await page.select_option('#test-mode', 'catalog')
        await page.click('#test')
        await page.wait_for_function("!document.querySelector('#test').disabled && !document.querySelector('#test-result').textContent.includes('search_query')")
        assert json.loads(await page.locator('#test-result').text_content())['items'][0]['name'] == 'Fixture shirt'
        assert query_calls() == 1  # Reading an open catalogue never changes input.

        key = 'fixture-personal-runtime-key-not-real'
        await page.fill('#tunnel-id', 'tunnel_' + 'a' * 32)
        await page.fill('#runtime-key', key)
        await page.check('#consent')
        await page.click('#connect')
        await page.wait_for_function("document.querySelector('#code').textContent==='CONNECTED'")

        async def command(number, name, args):
            message = {'jsonrpc': '2.0', 'id': number, 'method': 'tools/call', 'params': {'name': name, 'arguments': args}}
            reply = await page.evaluate('message=>fixtureCommand(message)', message)
            replies.append(reply)
            return reply['result']

        assert (await command(1, 'localcart_echo', {'text': 'connected'}))['structuredContent']['text'] == 'connected'
        for number, name, args in [
            (2, 'search_browser_products', {'store': 'ozon', 'query': 'shirt', 'limit': 2}),
            (3, 'get_browser_product', {'store': 'ozon', 'url': 'https://www.ozon.ru/product/fixture-shirt-123/'}),
            (4, 'search_browser_products', {'store': 'wildberries', 'query': 'shirt', 'limit': 1}),
        ]:
            result = await command(number, name, args)
            assert result['isError'] is False, result
            assert result['structuredContent']['items'][0]['name'] == 'Fixture shirt'
        assert key not in json.dumps(prefs)
        assert key not in json.dumps(calls)
        assert await page.locator('#runtime-key').input_value() == ''
        challenge['lamoda'] = True
        assert (await command(5, 'search_browser_products', {'store': 'lamoda', 'query': 'shirt'}))['structuredContent']['error'] == 'CHALLENGE_REQUIRED'
        count = sum(call['method'] == 'script' for call in calls)
        assert (await command(6, 'search_browser_products', {'store': 'lamoda', 'query': 'shirt'}))['structuredContent']['error'] == 'CHALLENGE_REQUIRED'
        assert sum(call['method'] == 'script' for call in calls) == count
        challenge['lamoda'] = False
        tab = next(tab for tab in tabs.values() if 'lamoda' in tab['url'])
        await load(tab['page'], tab['url'])
        lamoda = page.locator('#stores .store').filter(has=page.get_by_role('checkbox', name='Lamoda', exact=True))
        await lamoda.get_by_role('button', name='Проверка пройдена', exact=True).click()
        await page.wait_for_function("async()=>(await fixtureStatus()).stores_status.stores.find(s=>s.store==='lamoda').state==='READY'")
        assert (await command(7, 'search_browser_products', {'store': 'lamoda', 'query': 'shirt'}))['isError'] is False
        for width in [1240, 420]:
            await page.set_viewport_size({'width': width, 'height': 920})
            assert await page.evaluate('document.documentElement.scrollWidth<=innerWidth')
            if screenshot := os.environ.get('LOCALCART_SCREENSHOTS'):
                out = Path(screenshot)
                out.mkdir(parents=True, exist_ok=True)
                await page.screenshot(path=str(out / f'browser-mcp-mocked-{width}.png'), full_page=True)
        await page.click('#disconnect')
        await page.wait_for_function("!document.querySelector('#connect').disabled && document.querySelector('#code').textContent==='STOPPED'")
        assert (await page.evaluate('()=>fixtureStatus()'))['active'] is False
        assert not errors, errors
        assert not blocked, blocked
        await browser.close()
        print(json.dumps({'chromium_dom_ui': 'passed', 'runtime_commands': len(replies), 'live_requests': 0,
                          'real_extension': False, 'Chrome_API_and_URL': 'simulated', 'transport_host': 'simulated',
                          'checks': ['current_Connection_IPC', 'real_DOM', 'isolated_world', 'local_read', 'Lavka_search_and_catalog',
                                     'price_labels', 'key_isolation', 'read_only_protocol', 'CAPTCHA_pause_resume', 'responsive_UI', 'stop']}, ensure_ascii=False))


if __name__ == '__main__':
    asyncio.run(main())
