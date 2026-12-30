#!/usr/bin/env python3
"""Full Chromium restarts with a disposable profile and an offline tunnel."""
import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import shutil
import tempfile

from browser_test_support import extension_root, launch_options, manifest_version, require_playwright

require_playwright()

TUNNEL = 'tunnel_' + 'b' * 32
KEY = 'fixture-restart-key-not-real'


@asynccontextmanager
async def launch(playwright, root, version, previous_id=None):
    extension = root / 'extension'
    options = launch_options(playwright)
    # Startup can poll before CDP attaches. Never resolve or route to a live server.
    options['args'] += [f'--disable-extensions-except={extension}', f'--load-extension={extension}',
                        '--proxy-server=http://127.0.0.1:0']
    context = await playwright.chromium.launch_persistent_context(
        str(root / 'profile'), ignore_default_args=['--disable-extensions'], **options)
    try:
        cdp = await context.browser.new_browser_cdp_session()
        polls = asyncio.Event()
        unexpected = []

        async def intercept(event):
            request = event['request']
            headers = {k.lower(): v for k, v in request['headers'].items()}
            if (request['url'].startswith(f'https://api.openai.com/v1/tunnels/{TUNNEL}/poll?')
                    and headers.get('authorization') == 'Bearer ' + KEY):
                polls.set()
                await cdp.send('Fetch.fulfillRequest', {'requestId': event['requestId'], 'responseCode': 204})
            else:
                unexpected.append(request['method'])
                await cdp.send('Fetch.failRequest', {'requestId': event['requestId'], 'errorReason': 'BlockedByClient'})

        cdp.on('Fetch.requestPaused', intercept)
        await cdp.send('Fetch.enable', {'patterns': [{'urlPattern': 'http://*'}, {'urlPattern': 'https://*'}]})
        workers = context.service_workers
        worker = workers[0] if workers else await context.wait_for_event('serviceworker', timeout=10000)
        extension_id = worker.url.split('/')[2]
        if previous_id is not None:
            assert extension_id == previous_id, 'Extension identity changed across restart'
        page = await context.new_page()
        await page.goto(f'chrome-extension://{extension_id}/connect.html')
        await page.wait_for_selector('#stores .store')
        assert await page.locator('#parser-version').inner_text() == version
        yield page, extension_id, polls
        assert not unexpected, 'Unexpected request or wrong tunnel credentials'
    finally:
        await context.close()


async def status(page, *, active, enabled, saved=True):
    reply = await page.evaluate("chrome.runtime.sendMessage({target:'localcart-control', action:'status'})")
    assert reply['ok']
    data = reply['data']
    assert data['active'] is active
    record = data['remembered']
    assert record['saved'] is saved and record['enabled'] is enabled
    if saved:
        assert record['storage'] == 'browser' and record['stores'] == ['ozon']
        assert record['tunnelId'] == TUNNEL
    if active:
        assert data['stores'] == ['ozon'] and data['code'] == 'CONNECTED'
    assert await page.locator('#runtime-key').input_value() == ''


async def main():
    from playwright.async_api import async_playwright, expect

    source = extension_root()
    version = manifest_version(source)
    with tempfile.TemporaryDirectory(prefix='resicart-restart-') as temp:
        root = Path(temp)
        extension = root / 'extension'
        shutil.copytree(source, extension)
        manifest_path = extension / 'manifest.json'
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        manifest['host_permissions'] += manifest.pop('optional_host_permissions')
        manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
        async with async_playwright() as playwright:
            async with launch(playwright, root, version) as (page, extension_id, polls):
                await expect(page.locator('#code')).to_have_text('STOPPED')
                for box in await page.locator('#stores input').all():
                    await box.uncheck()
                await page.get_by_role('checkbox', name='Ozon', exact=True).check()
                await page.fill('#tunnel-id', TUNNEL)
                await page.fill('#runtime-key', KEY)
                await page.check('#remember-connection')
                await page.check('#consent')
                await page.click('#connect')
                await expect(page.locator('#code')).to_have_text('CONNECTED', timeout=10000)
                assert polls.is_set()
                await status(page, active=True, enabled=True)

            async with launch(playwright, root, version, extension_id) as (page, _, polls):
                await expect(page.locator('#code')).to_have_text('CONNECTED', timeout=15000)
                assert polls.is_set()
                await status(page, active=True, enabled=True)
                await page.click('#disconnect')
                await expect(page.locator('#code')).to_have_text('STOPPED')
                await status(page, active=False, enabled=False)

            async with launch(playwright, root, version, extension_id) as (page, _, polls):
                await expect(page.locator('#reconnect-saved')).to_be_enabled()
                await status(page, active=False, enabled=False)
                assert not polls.is_set()
                await page.click('#reconnect-saved')
                await expect(page.locator('#code')).to_have_text('CONNECTED', timeout=10000)
                await status(page, active=True, enabled=True)

            # Chromium can retain previously required hosts as optional grants.
            shutil.copyfile(source / 'manifest.json', manifest_path)
            origins = {'origins': ['https://ozon.ru/*', 'https://www.ozon.ru/*']}
            async with launch(playwright, root, version, extension_id) as (page, _, polls):
                if await page.evaluate('p => chrome.permissions.contains(p)', origins):
                    await expect(page.locator('#code')).to_have_text('CONNECTED', timeout=15000)
                    assert await page.evaluate('p => chrome.permissions.remove(p)', origins)
                assert not await page.evaluate('p => chrome.permissions.contains(p)', origins)

            async with launch(playwright, root, version, extension_id) as (page, _, polls):
                assert not await page.evaluate('p => chrome.permissions.contains(p)', origins)
                await expect(page.locator('#code')).to_have_text('STORE_PERMISSION_REQUIRED', timeout=10000)
                await status(page, active=False, enabled=False)
                assert not polls.is_set()
                await page.click('#forget-connection')
                await expect(page.locator('#saved-status')).to_have_text('Сохранённого подключения нет.')
                await status(page, active=False, enabled=False, saved=False)
                assert await page.evaluate('key => chrome.storage.local.get(null).then(v => !JSON.stringify(v).includes(key))', KEY)
        print(f'Chromium {version}: restart, stop, reconnect, missing shop permission and forget passed')


if __name__ == '__main__':
    asyncio.run(main())
