#!/usr/bin/env python3
"""Offline Chromium fixture smoke-test. Requires optional Playwright and a Chromium binary.
No credentials or real merchant/control-plane requests are used. Fixture host permissions
are pre-granted in a temporary manifest; Chrome's permission dialog is not tested.
"""
import asyncio
import json
import os
from pathlib import Path
import shutil
import tempfile

from browser_test_support import extension_root, launch_options, manifest_version, require_playwright

require_playwright()


async def main():
    from playwright.async_api import async_playwright
    source = extension_root()
    version = manifest_version(source)
    with tempfile.TemporaryDirectory(prefix='localcart-browser-fixture-') as temp:
        extension = Path(temp) / 'extension'
        shutil.copytree(source, extension)
        manifest = json.loads((extension / 'manifest.json').read_text())
        manifest['host_permissions'] += manifest.pop('optional_host_permissions')
        (extension / 'manifest.json').write_text(json.dumps(manifest))
        async with async_playwright() as p:
            options = launch_options(p)
            options['args'] += [f'--disable-extensions-except={extension}', f'--load-extension={extension}']
            context = await p.chromium.launch_persistent_context(
                str(Path(temp)/'profile'), **options,
                ignore_default_args=['--disable-extensions'],
                viewport={'width': 1240, 'height': 920})
            replies, requests, queue, unexpected = [], [], [], []
            challenge = {'lamoda': False}
            async def intercept(route):
                request = route.request
                url = request.url
                requests.append((url, request.headers))
                if url.startswith('https://api.openai.com/v1/tunnels/'):
                    if '/poll?' in url:
                        if queue:
                            cmd = queue.pop(0)
                            await route.fulfill(json={'commands': [cmd]})
                        else:
                            await asyncio.sleep(.05)
                            await route.fulfill(status=204)
                    elif url.endswith('/response'):
                        replies.append(json.loads(request.post_data))
                        await route.fulfill(json={'status':'ok'})
                    else:
                        unexpected.append(url);await route.abort()
                    return
                store = next((s for s,h in [('ozon','www.ozon.ru'),('wildberries','www.wildberries.ru'),('lamoda','www.lamoda.ru'),('lavka','lavka.yandex.ru')] if url.startswith('https://'+h+'/')), None)
                if store:
                    if store == 'lamoda' and challenge['lamoda']:
                        await route.fulfill(content_type='text/html',body='<title>Проверка браузера</title><h1>Подтвердите, что вы человек</h1>');return
                    product = {'ozon':'/product/fixture-shirt-123/','wildberries':'/catalog/456/detail.aspx','lamoda':'/p/fixture789/shirt/','lavka':'/product/milk123/'}[store]
                    if product in url:
                        data = {'@type':'Product','name':'Fixture shirt','url':url.split('?')[0],'offers':{'price':'1200','priceCurrency':'RUB'}}
                        body = '<h1>Fixture shirt</h1><script type="application/ld+json">'+json.dumps(data)+'</script>'
                    else:
                        body = f'''<title>Fixture shop</title><style>article{{display:block;margin:10px}}</style>
                        <input type="hidden" value="fixture-private-token"><p>private account address must not be exported</p>
                        <article class="product-card"><a href="{product}"><span itemprop="name">Fixture shirt</span></a><b class="price">1 200 ₽ с картой</b></article>
                        <article class="product-card" style="display:none"><a href="{product}hidden"><span itemprop="name">HIDDEN SECRET</span></a></article>'''
                    await route.fulfill(content_type='text/html',body=body);return
                if url.startswith('chrome-extension://'):
                    await route.continue_();return
                if url.startswith('data:'):
                    await route.continue_();return
                unexpected.append(url);await route.abort()
            await context.route('**/*', intercept)
            print('fixture: Chromium started', flush=True)
            workers = context.service_workers
            worker = workers[0] if workers else await context.wait_for_event('serviceworker', timeout=10000)
            extension_id = worker.url.split('/')[2]
            page = await context.new_page()
            errors=[]
            page.on('pageerror',lambda e: errors.append(str(e)))
            settings_url = f'chrome-extension://{extension_id}/connect.html'
            await page.goto(settings_url)
            await page.wait_for_selector('#stores .store',timeout=8000)
            assert await page.locator('#parser-version').inner_text() == version
            print('fixture: extension UI loaded',flush=True)
            # Exercise actual chrome.tabs / scripting in the extension's isolated world.
            await page.locator('#test-query').fill('shirt')
            await page.locator('#test').click()
            print('fixture: local read started',flush=True)
            await page.wait_for_function("document.querySelector('#test-result').textContent.includes('Fixture shirt')",timeout=10000)
            local_result=json.loads(await page.locator('#test-result').inner_text())
            assert local_result['items'][0]['name']=='Fixture shirt'
            assert local_result['address_verified'] is False
            assert 'private account' not in json.dumps(local_result)
            assert 'HIDDEN' not in json.dumps(local_result)
            key='fixture-personal-runtime-key-not-real'
            await page.locator('#tunnel-id').fill('tunnel_'+'a'*32)
            await page.locator('#runtime-key').fill(key)
            await page.locator('#consent').check()
            def command(n,method,params=None):
                return {'request_id':f'req_{n}','shard_token':f'fixture_shard_{n}','command_type':'jsonrpc','channel':'main','response_timeout':'30s','jsonrpc':{'jsonrpc':'2.0','id':n,'method':method,'params':params or {}}}
            queue.extend([
                command(1,'initialize',{'protocolVersion':'2025-11-25'}),
                command(2,'tools/list'),
                command(3,'tools/call',{'name':'localcart_echo','arguments':{'text':'connected'}}),
                command(4,'tools/call',{'name':'search_browser_products','arguments':{'store':'ozon','query':'shirt','limit':2}}),
                command(5,'tools/call',{'name':'get_browser_product','arguments':{'store':'ozon','url':'https://www.ozon.ru/product/fixture-shirt-123/'}}),
                command(6,'tools/call',{'name':'search_browser_products','arguments':{'store':'wildberries','query':'shirt','limit':1}}),
            ])
            await page.locator('#connect').click()
            print('fixture: tunnel started',flush=True)
            async def wait_replies(count):
                for _ in range(100):
                    if len(replies)>=count:return
                    await asyncio.sleep(.1)
                state='settings page closed' if page.is_closed() else await page.locator('#status').inner_text()
                raise AssertionError(f'Expected {count} fixture replies, got {len(replies)}; UI: '+state)
            await wait_replies(6)
            assert replies[2]['resp_json']['result']['structuredContent']['text']=='connected'
            for r in replies[3:6]:
                assert r['resp_json']['result']['isError'] is False, r
                assert r['resp_json']['result']['structuredContent']['items'][0]['name']=='Fixture shirt'
            assert await page.locator('#runtime-key').input_value()==''
            prefs = await page.evaluate('chrome.storage.local.get(null)')
            assert key not in json.dumps(prefs)
            assert all(key not in json.dumps(h) for u,h in requests if not u.startswith('https://api.openai.com/'))
            # A real settings tab may close while the offscreen transport keeps
            # processing commands. A new settings page must recover status,
            # without asking for or retrieving the runtime key.
            await page.close()
            queue.append(command(7,'tools/call',{'name':'localcart_echo','arguments':{'text':'settings-closed'}}))
            await wait_replies(7)
            assert replies[6]['resp_json']['result']['structuredContent']['text']=='settings-closed'
            page = await context.new_page()
            page.on('pageerror',lambda e: errors.append(str(e)))
            await page.goto(settings_url)
            await page.wait_for_function("document.querySelector('#code').textContent==='CONNECTED'")
            assert await page.locator('#parser-version').inner_text() == version
            assert await page.locator('#runtime-key').input_value()==''
            assert await page.locator('#connect').is_disabled()
            await page.locator('#copy-diagnostics').click()
            await page.wait_for_function("document.querySelector('#diagnostic-output').value.length>0")
            diagnostic_text=await page.locator('#diagnostic-output').input_value()
            diagnostic=json.loads(diagnostic_text)
            assert diagnostic['version']==version and diagnostic['active'] is True
            assert diagnostic['storage_mode']=='memory'
            assert key not in diagnostic_text and ('tunnel_'+'a'*32) not in diagnostic_text
            # An actual challenge page is not returned as an empty successful catalog.
            challenge['lamoda']=True
            queue.append(command(8,'tools/call',{'name':'search_browser_products','arguments':{'store':'lamoda','query':'shirt'}}))
            await wait_replies(8)
            assert replies[7]['resp_json']['result']['structuredContent']['error']=='CHALLENGE_REQUIRED'
            before=sum(1 for u,h in requests if 'www.lamoda.ru' in u)
            queue.append(command(9,'tools/call',{'name':'search_browser_products','arguments':{'store':'lamoda','query':'shirt'}}))
            await wait_replies(9)
            assert replies[8]['resp_json']['result']['structuredContent']['error']=='CHALLENGE_REQUIRED'
            assert sum(1 for u,h in requests if 'www.lamoda.ru' in u)==before
            # Local explicit action, not a model-supplied consent flag, clears the pause.
            challenge['lamoda']=False
            shop=next(p for p in context.pages if p.url.startswith('https://www.lamoda.ru/'))
            await shop.reload()
            await page.locator('#stores .store').nth(2).get_by_text('Проверка пройдена',exact=True).click()
            await page.wait_for_function("async()=>(await chrome.runtime.sendMessage({target:'localcart-control',action:'status'})).data.stores_status.stores.find(s=>s.store==='lamoda').state==='READY'")
            queue.append(command(10,'tools/call',{'name':'search_browser_products','arguments':{'store':'lamoda','query':'shirt'}}))
            await wait_replies(10)
            assert replies[9]['resp_json']['result']['isError'] is False
            screenshot = os.environ.get('LOCALCART_SCREENSHOTS')
            for width in [1240,420]:
                await page.set_viewport_size({'width':width,'height':920})
                assert await page.evaluate('document.documentElement.scrollWidth<=innerWidth')
                if screenshot:
                    out=Path(screenshot);out.mkdir(parents=True,exist_ok=True)
                    await page.screenshot(path=str(out/f'browser-mcp-extension-{width}.png'),full_page=True)
            await page.locator('#disconnect').click()
            await page.wait_for_function("!document.querySelector('#connect').disabled && document.querySelector('#code').textContent==='STOPPED'")
            assert await page.locator('#runtime-key').input_value()==''
            status=await page.evaluate("chrome.runtime.sendMessage({target:'localcart-control',action:'status'})")
            assert status['ok'] is True and status['data']['active'] is False
            await page.close()
            page=await context.new_page()
            page.on('pageerror',lambda e: errors.append(str(e)))
            await page.goto(settings_url)
            await page.wait_for_function("document.querySelector('#code').textContent==='STOPPED'")
            assert await page.locator('#connect').is_enabled()
            assert await page.locator('#runtime-key').input_value()==''
            assert not errors, errors
            assert not unexpected, unexpected
            await context.close()
            print(json.dumps({'chromium_fixture_smoke':'passed','tunnel_commands':len(replies),
                'live_requests':0,'real_extension':True,'permission_dialog_tested':False,
                'checks':['real_DOM','isolated_world','current_runtime_IPC','local_read','initialize','tools_list','echo','Ozon_search_and_product','WB_search','settings_close_and_reopen','diagnostics','challenge_pause','manual_resume','key_isolation','disconnect_and_reopen','responsive_layout']},ensure_ascii=False))

if __name__ == '__main__':
    asyncio.run(main())
