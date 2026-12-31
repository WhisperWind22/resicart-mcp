#!/usr/bin/env python3
"""Offline Chromium fixture smoke-test. Requires optional Playwright and a Chromium binary.
No credentials or real merchant/control-plane requests are used. Fixture host permissions
are pre-granted in a temporary manifest; Chrome's permission dialog is not tested.
"""
import asyncio
import base64
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from browser_test_support import extension_root, launch_options, manifest_version, require_playwright

require_playwright()


async def main():
    from playwright.async_api import Error, async_playwright, expect
    source = extension_root()
    version = manifest_version(source)
    with tempfile.TemporaryDirectory(prefix='localcart-browser-fixture-') as temp:
        extension = Path(temp) / 'extension'
        shutil.copytree(source, extension)
        manifest = json.loads((extension / 'manifest.json').read_text(encoding='utf-8'))
        manifest['host_permissions'] += manifest.pop('optional_host_permissions')
        (extension / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
        async with async_playwright() as p:
            options = launch_options(p)
            options['args'] += [f'--disable-extensions-except={extension}', f'--load-extension={extension}']
            context = await p.chromium.launch_persistent_context(
                str(Path(temp)/'profile'), **options,
                ignore_default_args=['--disable-extensions'],
                viewport={'width': 1240, 'height': 920})
            replies, requests, queue, unexpected = [], [], [], []
            challenge = {'lamoda': False}
            cart_events = []
            lavka_events = []
            marketplace_events = []
            ozon_product_path = '/product/fixture-shirt-123/'
            ozon_product_url = 'https://www.ozon.ru' + ozon_product_path
            ozon_photo_url = 'https://ir.ozone.ru/s3/multimedia/fixture-shirt-123.png'
            ozon_description = 'Fixture shirt product details'
            # A decodable 2×2 PNG; signature-only media fixtures cannot test an <img>.
            ozon_photo_png = ('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNQCKwC'
                              'IgYIBQAYWgOtl3r3HQAAAABJRU5ErkJggg==')
            market_header = '''<header><div data-zone-name="profile"><img width="24" height="24"
                src="https://avatars.mds.yandex.net/get-yapic/111/fixture/normal"></div></header>'''
            wb_header = '''<header><a data-testid="profile" href="/lk" onmouseover="document.querySelector('aside').hidden=false"
                onmouseout="document.querySelector('aside').hidden=true">Профиль</a>
                <aside hidden><span data-testid="profileName">Fixture</span><a data-testid="logout">Выйти</a></aside>
                <span data-testid="geo-delivery-points-popup-open">Fixture street</span>
                <a data-testid="basket-header">Корзина{badge}</a></header>'''
            lavka_sku = 'ab' * 22
            lavka_header = '''<header><button data-testid="profile-button"><img width="24" height="24" src="https://avatars.mds.yandex.net/get-yapic/111/fixture/normal"></button>
                <span data-testid="address-placeholder-street">Fixture Street</span>
                <span data-testid="address-placeholder-house">50</span></header>'''
            product_path = '/goods/fixture-salt-125/'
            member = '<header><a class="HeaderSubMenuPersonalAuth__Link">Profile</a><span class="js-clipboard-copy-usermenu" data-copy-text="ABC1234"></span></header>'
            marketplace_mode = False
            wb_other_seller = False
            disconnect_poll = None
            disconnected = asyncio.Event()
            # tabs.create can start navigation before Playwright attaches to the page.
            # Intercept at browser scope, including the offscreen transport worker.
            cdp = await context.browser.new_browser_cdp_session()

            async def intercept(event):
                request = event['request']
                url = request['url']
                requests.append((url, request['headers']))

                async def respond(body=None, *, html=False):
                    response = {'requestId': event['requestId'], 'responseCode': 204 if body is None else 200}
                    if body is not None:
                        content = body if html else json.dumps(body)
                        mime = 'text/html' if html else 'application/json'
                        response['responseHeaders'] = [{'name': 'Content-Type', 'value': mime + '; charset=utf-8'}]
                        response['body'] = base64.b64encode(content.encode()).decode()
                    await cdp.send('Fetch.fulfillRequest', response)

                if url.startswith('https://api.openai.com/v1/tunnels/'):
                    if '/poll?' in url:
                        if queue:
                            cmd = queue.pop(0)
                            await respond({'commands': [cmd]})
                        else:
                            if disconnect_poll is not None and not disconnect_poll.done():
                                disconnect_poll.set_result(asyncio.current_task())
                                await disconnected.wait()
                            else:
                                await asyncio.sleep(.05)
                            try:
                                await respond()
                            except Error as error:
                                # Stopping the extension can abort an empty poll
                                # before CDP receives the fixture's 204 response.
                                if disconnect_poll is None or not error.message.endswith('Invalid InterceptionId.'):
                                    raise
                    elif url.endswith('/response'):
                        replies.append(json.loads(request['postData']))
                        await respond({'status':'ok'})
                    else:
                        unexpected.append(url)
                        await cdp.send('Fetch.failRequest', {'requestId': event['requestId'], 'errorReason': 'BlockedByClient'})
                    return
                if url == ozon_photo_url:
                    await cdp.send('Fetch.fulfillRequest', {
                        'requestId': event['requestId'], 'responseCode': 200,
                        'responseHeaders': [{'name': 'Content-Type', 'value': 'image/png'}],
                        'body': ozon_photo_png,
                    })
                    return
                if url == 'https://avatars.mds.yandex.net/get-yapic/111/fixture/normal':
                    return await respond()
                if url.startswith('https://lavka.yandex.ru/'):
                    path = url.removeprefix('https://lavka.yandex.ru')
                    if path == '/':
                        return await respond('''<main><input type="search" oninput="location.href='/search?text='+this.value"></main>''', html=True)
                    if path == '/search?text=salt':
                        return await respond('''<input type="search" value="salt"><main><div data-testid="search-result">
                            <article data-testid="product-card"><a href="/good/fixture-salt"><span itemprop="name">Fixture salt</span></a>
                            <b class="price">116 ₽</b></article></div></main>''', html=True)
                    if path == '/good/ambiguous':
                        return await respond(lavka_header + '''<h1 data-testid="product-title">Fixture salt</h1>
                            <span data-testid="product-amount">500 г</span><div data-testid="add-to-cart-bar">
                            <span data-testid="price-text">116 ₽</span>
                            <button type="button" data-testid="snippet-control" onclick="fetch('/fixture-add')">В корзину</button>
                            <input data-testid="keyboard-input" value="1"><input data-testid="keyboard-input" value="1"></div>''', html=True)
                    if path == '/good/fixture-salt':
                        return await respond(lavka_header + '''<h1 data-testid="product-title">Fixture salt fine</h1>
                            <span data-testid="product-amount">500 г</span><div data-testid="add-to-cart-bar">
                            <span data-testid="price-text">116 ₽</span>
                            <button type="button" data-testid="snippet-control" onclick="fetch('/fixture-add').then(()=>this.nextElementSibling.hidden=false)">В корзину</button>
                            <input hidden data-testid="keyboard-input" value="1"></div>''', html=True)
                    if path in ('/fixture-add', '/fixture-pay'):
                        lavka_events.append(path)
                        return await respond()
                    if path == '/cart':
                        body = '''<section data-testid="empty-cart">В вашей корзине пока пусто<a data-testid="back-to-main">В каталог</a></section>'''
                        if lavka_events:
                            body = f'''<article data-testid="cart_item_{lavka_sku}"><a href="/good/{lavka_sku}">Fixture salt</a>
                                <div data-testid="price-text">116 ₽</div><div>500 г</div><input data-testid="keyboard-input" value="1"></article>
                                <section data-testid="summary-cart">
                                <div data-testid="detailed-prices-products"><span data-testid="price-text">116 ₽</span></div>
                                <div data-testid="detailed-prices-delivery"><span data-testid="price-text">249 ₽</span></div>
                                <div data-testid="detailed-prices-total"><span data-testid="price-text">365 ₽</span></div>
                                <button type="button" data-testid="cart-button-desktop">Перейти к оплате</button></section>'''
                        return await respond(lavka_header + '<main data-testid="cart-page-desktop">' + body + '</main>', html=True)
                    if path == '/check':
                        lavka_events.append(path)
                        return await respond('''<main data-testid="check-page-desktop"><button data-testid="submit-button"
                           onclick="fetch('/fixture-pay')">Оплатить</button></main>''', html=True)
                if url.startswith('https://vkusvill.ru/'):
                    path = url.removeprefix('https://vkusvill.ru')
                    if path in ('/fixture-add', '/fixture-submit'):
                        cart_events.append(path)
                        return await respond()
                    if path == '/favicon.ico':
                        return await respond()
                    if path == '/search?q=oats':
                        return await respond('''<div class="ProductCard">
                            <a class="ProductCard__link" href="/goods/oats-501/">Хлопья 500 г</a>
                            <div class="ProductCard__priceBlock"><span class="Price--label">110 ₽ /шт</span>
                            <del>140 ₽</del><div class="ProductCard__notice">По&nbsp;карте лояльности по&nbsp;10.01 только онлайн</div></div>
                            </div>''', html=True)
                    if path == '/search?q=salt':
                        return await respond(f'''<div class="ProductCard"><a class="ProductCard__link" href="{product_path}">Fixture salt 500&amp;nbsp;г</a><span itemprop="brand">Brand</span><span class="Price--label">50 ₽ /шт</span><div class="ProductCard__Rest">В наличии 3 шт</div></div>''', html=True)
                    if path == product_path:
                        return await respond(member + '''<header><span class="_cart-empty">Empty</span></header>
                            <script type="application/ld+json">{"@type":"Product","sku":125,"offers":{"url":"https://vkusvill.ru/goods/fixture-salt-125/","seller":{"@type":"Organization","name":"ВкусВилл"}}}</script>
                            <div class="VV23_CartButtonContainer"><button class="js-delivery__basket--add"
                            data-product-id="125" data-id="125" data-step="1" data-koef="1" data-max="10"
                            onclick="fetch('/fixture-add').then(()=>{document.querySelector('._cart-empty').remove();this.nextElementSibling.hidden=false})">В корзину</button>
                            <span hidden class="CartButton__quantityInputFake">1</span></div>''', html=True)
                    if path == '/cart/' and not cart_events:
                        return await respond(member + '<header><span class="_cart-empty">Empty</span></header><p class="VV22_Empty_Basket__Title">Empty</p>', html=True)
                    if path == '/cart/':
                        return await respond(member + '''<div class="js-delivery__basket--row" data-product-id="125">
                            <span class="HProductCard__Title">Fixture salt</span>
                            <span class="CartButton__quantityInputLineVal"><span class="CartButton__quantityInputFake">1</span> шт</span>
                            <span class="js-delivery__basket--row__price-sale-value">50</span>
                            <span class="js-delivery__product__totalprice">50₽</span></div>
                            <p class="VV23_Order_Delivery_Address__Address">Fixture Private House</p>
                            <p class="Delivery__Order__OrderBody-BlockTitle _test-b">Через 30 минут за 149 ₽</p>
                            <p class="VV_PaymentChoiceCurrent__BtnText">Карта •••• 1234</p>
                            <div class="Delivery__Order__OrderFooterLine"><span class="Delivery__Order__OrderFooterTitle">Вес заказа</span>1 кг</div>
                            <div class="Delivery__Order__OrderFooterLine"><span class="Delivery__Order__OrderFooterTitle">Доставка</span>149₽</div>
                            <div class="Delivery__Order__OrderFooterLine"><span class="Delivery__Order__OrderFooterTitle">Упаковка</span>8₽</div>
                            <div class="Delivery__Order__OrderFooterLine"><span class="Delivery__Order__OrderFooterTitle">Общая сумма заказа</span>207₽</div>
                            <div class="Delivery__Order__OrderFooterBtnPay"><button class="VV23_Order_Submit_Button js-order-btn-submit"
                            onclick="fetch('/fixture-submit')">Заказать за 207 ₽</button></div>''', html=True)
                market_card = '/card/fixture-kettle/1000000001'
                market_product_url = 'https://market.yandex.ru' + market_card
                market_offer_url = market_product_url + '?do-waremd5=fixture_0123456789-xYZ'
                if url in ('https://market.yandex.ru/favicon.ico', 'https://magnit.ru/favicon.ico','https://lenta.com/favicon.ico','https://online.metro-cc.ru/favicon.ico'):
                    await respond()
                    return
                market_search_url = 'https://market.yandex.ru/search?text=kettle'
                market_redirect = market_search_url + '&rs=eJx-fixture%2C%2C'
                if url == market_search_url:
                    await cdp.send('Fetch.fulfillRequest', {
                        'requestId': event['requestId'], 'responseCode': 302,
                        'responseHeaders': [{'name': 'Location', 'value': market_redirect}],
                    })
                    return
                if url == market_redirect:
                    await respond(f'''<div data-auto="searchOrganic"><div data-zone-name="productSnippet">
                        <a data-auto="snippet-link" href="{market_card}?cpc=fixture"><span data-auto="snippet-title">Fixture kettle</span></a>
                        <div data-zone-name="price"><div><span data-auto="snippet-price-current">2 100 ₽</span>
                        <div class="ds-textLine"><span>Пэй</span></div></div>
                        <span data-auto="snippet-price-old">2 900 ₽</span></div></div></div>''', html=True)
                    return
                market_origin = 'https://market.yandex.ru'
                wb_origin = 'https://www.wildberries.ru'
                if url in (market_origin+'/fixture-add', wb_origin+'/fixture-add', market_origin+'/fixture-remove', market_origin+'/buy', wb_origin+'/buy'):
                    marketplace_events.append(url)
                    return await respond()
                if url == market_origin+'/my/cart':
                    body = '''<div data-auto="cartItem-2">
                      <div data-zone-name="productSnippet" data-zone-data='{"price":150,"wareId":"initial-offer"}'>
                      <a data-auto="galleryLink" href="/card/fixture-cup/1000000002?do-waremd5=initial-offer">Photo</a>
                      <span data-auto="snippet-title">Fixture cup</span><input type="checkbox" aria-label="Отметить товар" checked>
                      <span data-auto="snippet-price-current">150 ₽</span>
                      <div data-zone-name="amountSelect"><input type="number" value="1"></div></div></div>'''
                    qty, regular, discounted = 1, 150, 150
                    if market_origin+'/fixture-add' in marketplace_events and market_origin+'/fixture-remove' not in marketplace_events:
                        qty, regular, discounted = 2, 2350, 2250
                        body += '''<div data-auto="cartItem-1">
                          <div data-zone-name="productSnippet" data-zone-data='{"price":2200,"wareId":"fixture_0123456789-xYZ"}'>
                          <a data-auto="galleryLink" href="/card/fixture-kettle/1000000001?do-waremd5=fixture_0123456789-xYZ">Photo</a>
                          <span data-auto="snippet-title">Fixture kettle</span><input type="checkbox" aria-label="Отметить товар" checked>
                          <span data-auto="snippet-price-current">2 100 ₽</span>
                          <div data-zone-name="amountSelect"><button type="button" title="Уменьшить" onclick="fetch('/fixture-remove')">−</button>
                          <input type="number" value="1"></div></div></div>
                          '''
                    body += f'''<span data-auto="summaryLine">{qty} {'товар' if qty==1 else 'товара'} {regular} ₽</span>
                          <div data-auto="summaryLine"><span>Доставка</span> <span>129 ₽</span></div>
                          <span data-auto="total-price">{discounted} ₽</span><span data-auto="total-price-without-card">{regular} ₽</span>
                          <button data-auto="checkoutButton" onclick="fetch('/buy')">К оформлению</button>'''
                    return await respond(market_header+'<main>'+body+'</main>',html=True)
                if url == wb_origin+'/lk/basket':
                    filled = wb_origin+'/fixture-add' in marketplace_events
                    body = '<div class="emptyBasket"><div class="basket-page__basket-empty basket-empty"><h1>В корзине пока пусто</h1></div></div>'
                    if filled:
                        body = '''<div class="basketItemsInStockList--x"><article class="j-b-basket-item" data-basket-item-id="789">
                          <a class="goodInfoTitle--x" href="/catalog/456/detail.aspx?size=789"><span class="goodInfoName--x">Fixture shirt</span></a>
                          <span class="mo-input-count"><input value="1"></span>
                          <span class="listItemPriceWallet--x">1200 ₽</span></article></div>
                          <div class="basketSummary--x"><button data-testid="basket-checkout-button"
                          onclick="fetch('/buy')">К оформлению 1 200 ₽</button></div>'''
                    if wb_other_seller:
                        primary = '<div class="tabCounter--x">1</div>' if filled else ''
                        body = f'''<div class="tabsMenu--fixture">
                            <div data-testid="basket-tab-main" class="selected--fixture"><div class="tabHeader--x">
                            <span class="tabTitle--x">Магазин</span>{primary}</div></div>
                            <div data-testid="basket-tab-shop"><div class="tabHeader--x"><span class="tabTitle--x">Другой продавец</span>
                            <div class="tabCounter--x">1</div></div></div></div>''' + body
                    count = int(filled)+int(wb_other_seller)
                    return await respond(wb_header.format(badge=f'<span class="navbar-pc__notify">{count}</span>' if count else '')+
                        '<main><div class="basket-page is-login">'+body+'</div></main>',html=True)
                if url == wb_origin+'/catalog/456/detail.aspx':
                    return await respond(wb_header.format(badge='<span class="navbar-pc__notify">1</span>')+'''<main><article class="product-page" data-testid="456">
                        <a data-testid="product-header-reviews" href="/catalog/456/feedbacks?size=789">Отзывы</a>
                        <a data-testid="product-header-questions" href="/catalog/456/questions?size=789">Вопросы</a>
                        <span data-testid="cardId">456</span><div class="productHeaderWrap--x"><h2>Fixture shirt</h2></div>
                        <div class="sizesAndColors--x" style="height:8px"></div><span data-testid="product-price-wallet">1 200 ₽</span>
                        <button type="button" data-testid="add-to-basket-button" aria-label="Добавить в корзину"
                        onclick="fetch('/fixture-add')">В корзину</button></article></main>''',html=True)
                if url == market_offer_url and marketplace_mode:
                    return await respond(market_header+'''<link rel="canonical" href="/card/fixture-kettle/1000000001">
                        <main data-auto="product-page"><h1 data-auto="productCardTitle">Fixture kettle</h1>
                        <div data-zone-name="productSnippet" data-zone-data='{"price":2200,"wareId":"fixture_0123456789-xYZ"}'>
                        <span data-auto="snippet-price-current">2 100 ₽</span><div data-auto="default-offer-actions">
                        <button type="button" onclick="fetch('/buy')">Купить сейчас</button>
                        <button data-auto="cartButton" onclick="fetch('/fixture-add')">В корзину</button></div>
                        </div></main>''',html=True)
                if url == market_product_url:
                    await cdp.send('Fetch.fulfillRequest', {
                        'requestId': event['requestId'], 'responseCode': 302,
                        'responseHeaders': [{'name': 'Location', 'value': market_offer_url}],
                    })
                    return
                if url == market_offer_url:
                    await respond('''<main data-auto="product-page"><h1 data-auto="productCardTitle">Fixture kettle</h1>
                        <div data-auto="main"><div data-zone-name="productSnippet"><div data-zone-name="price">
                        <span data-auto="snippet-price-current">2 100 ₽</span></div></div></div></main>''', html=True)
                    return
                if url == 'https://lenta.com/search/milk/':
                    await respond(''.join(f'''<article class="product-card">
                        <a href="/product/milk-{i}/" class="lu-product-card-name">Milk {i}</a>
                        <lu-product-card-footer><span class="product-with-card">{label}</span>
                        <div class="product-price"><div class="main-price"><div class="view-price-main">
                        <span class="view-price-rubles">99</span><span class="view-price-kopecks">{decimal}</span><span class="view-price-currency">₽</span>
                        </div></div><s>149 ₽</s></div></lu-product-card-footer></article>'''
                        for i,label,decimal in [(123,'С Картой №1','09'),(124,'По подписке','09'),(125,'С Картой №1','9')]), html=True)
                    return
                if url == 'https://online.metro-cc.ru/search?q=milk':
                    await respond('''<article class="product-card"><a href="/products/milk-1" class="product-card-name__text">Milk</a>
                        <div class="product-unit-prices__actual"><span class="product-price__sum">150 <span class="currency-symbol ruble-PT">д</span></span>
                        <span class="product-price__unit">/кг</span></div></article>''',html=True)
                    return
                if url == 'https://magnit.ru/search?term=milk':
                    await respond('''<article class="unit-catalog-product-preview">
                        <a href="/product/123-milk?tracking=fixture" class="unit-catalog-product-preview-title">Fixture milk</a>
                        <span class="unit-catalog-product-preview-prices__regular">79,99 ₽</span></article>''', html=True)
                    return
                store = next((s for s,h in [('ozon','www.ozon.ru'),('wildberries','www.wildberries.ru'),('lamoda','www.lamoda.ru'),('lavka','lavka.yandex.ru')] if url.startswith('https://'+h+'/')), None)
                if store:
                    if store == 'lamoda' and challenge['lamoda']:
                        await respond('<title>Проверка браузера</title><h1>Подтвердите, что вы человек</h1>', html=True);return
                    product = {'ozon':ozon_product_path,'wildberries':'/catalog/456/detail.aspx','lamoda':'/p/fixture789/shirt/','lavka':'/product/milk123/'}[store]
                    if product in url:
                        data = {'@type':'Product','name':'Fixture shirt','url':url.split('?')[0],'offers':{'price':'1200','priceCurrency':'RUB'}}
                        body = '<h1>Fixture shirt</h1>'
                        if store == 'ozon':
                            # Advertise the photo without loading it from the merchant page.
                            data.update(url=ozon_product_url, sku='123', image=[ozon_photo_url])
                            body += f'''<p itemprop="description">{ozon_description}</p>
                                <dl data-widget="webCharacteristics"><dt>Материал</dt><dd>Хлопок</dd></dl>'''
                        body += '<script type="application/ld+json">'+json.dumps(data)+'</script>'
                    else:
                        body = f'''<title>Fixture shop</title><style>article{{display:block;margin:10px}}</style>
                        <input type="hidden" value="fixture-private-token"><p>private account address must not be exported</p>
                        <article class="product-card"><a href="{product}"><span itemprop="name">Fixture shirt</span></a><b class="price">1 200 ₽ с картой</b></article>
                        <article class="product-card" style="display:none"><a href="{product}hidden"><span itemprop="name">HIDDEN SECRET</span></a></article>'''
                    await respond(body, html=True);return
                unexpected.append(url)
                await cdp.send('Fetch.failRequest', {'requestId': event['requestId'], 'errorReason': 'BlockedByClient'})

            cdp.on('Fetch.requestPaused', intercept)
            await cdp.send('Fetch.enable', {'patterns': [{'urlPattern': 'http://*'}, {'urlPattern': 'https://*'}]})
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
            # Observe the real local IPC without supplying or changing any reply.
            await worker.evaluate("""url => {
                globalThis.fixtureLocalReads = [];
                chrome.runtime.onMessage.addListener((message, sender) => {
                    if (sender.url === url && message?.target === 'localcart-control' &&
                            message.action === 'test') {
                        const {method, args} = message;
                        globalThis.fixtureLocalReads.push({method, store: args?.store, url: args?.url ?? null});
                    }
                });
            }""", settings_url)
            await page.select_option('#test-store', 'ozon')
            await page.locator('#test-query').fill('shirt')
            await page.locator('#test').click()
            print('fixture: local read started',flush=True)
            local_json = page.locator('details #test-result')
            await expect(local_json).to_contain_text('Fixture shirt', timeout=10000)
            local_result=json.loads(await local_json.text_content())
            assert local_result['items'][0]['name']=='Fixture shirt'
            assert local_result['address_verified'] is False
            assert 'private account' not in json.dumps(local_result)
            assert 'HIDDEN' not in json.dumps(local_result)
            idle_ms = await worker.evaluate("""async () => {
                const alarm = await chrome.alarms.get('localcartIdleTab:ozon');
                return alarm.scheduledTime - Date.now();
            }""")
            assert 0 < idle_ms <= 60000, idle_ms
            results = page.locator('#test-results')
            card = results.locator('article')
            await expect(card).to_have_count(1)
            await expect(card).to_be_visible()
            await expect(card).to_contain_text('Fixture shirt')
            link = card.get_by_role('link')
            await expect(link).to_be_visible()
            await expect(link).to_have_attribute('href', ozon_product_url)
            assert await link.evaluate("""a => !a.target || a.target === '_self' ||
                (a.target === '_blank' && a.relList.contains('noreferrer'))""")
            assert not any(url in (ozon_product_url, ozon_photo_url) for url, _ in requests)
            original_card = await card.element_handle()
            await card.get_by_role('button', name='Подробнее', exact=True).click()
            await expect(card).to_contain_text(ozon_description, timeout=10000)
            assert any(url == ozon_product_url for url, _ in requests)
            assert await card.evaluate('(node, original) => node === original', original_card)
            assert not any(url == ozon_photo_url for url, _ in requests)

            # The MV3 worker may have started before browser-wide Fetch.enable.
            # Route its existing network session as well as future CDP targets.
            async def worker_photo(route):
                requests.append((route.request.url, route.request.headers))
                await route.fulfill(content_type='image/png', body=base64.b64decode(ozon_photo_png))

            await context.route(ozon_photo_url, worker_photo)
            await card.get_by_role('button', name='Показать фото', exact=True).click()
            photo = card.locator('img')
            photo_error = card.get_by_role('status').filter(has_text=re.compile(r' · [A-Z_]+$'))
            await expect(photo.or_(photo_error)).to_be_visible(timeout=10000)
            if await photo_error.is_visible():
                code = (await photo_error.inner_text()).rsplit(' · ', 1)[-1]
                count = sum(url == ozon_photo_url for url, _ in requests)
                raise AssertionError(f'Local photo failed: {code}; intercepted CDN requests: {count}')
            await expect(photo).to_be_visible()
            await expect(photo).to_have_attribute(
                'src', re.compile(rf'^blob:chrome-extension://{re.escape(extension_id)}/'))
            await expect(photo).to_have_js_property('naturalWidth', 2)
            await expect(photo).to_have_js_property('naturalHeight', 2)
            assert await card.evaluate('(node, original) => node === original', original_card)
            await original_card.dispose()
            await context.unroute(ozon_photo_url, worker_photo)
            assert sum(url == ozon_photo_url for url, _ in requests) == 1
            assert await worker.evaluate('globalThis.fixtureLocalReads') == [
                {'method': 'search_browser_products', 'store': 'ozon', 'url': None},
                {'method': 'get_browser_product', 'store': 'ozon', 'url': ozon_product_url},
                {'method': 'view_browser_product_image', 'store': 'ozon', 'url': ozon_product_url},
            ]
            assert not any(url.startswith('https://api.openai.com/') for url, _ in requests)

            await page.select_option('#test-store', 'wildberries')
            await expect(card).to_have_count(0)
            await expect(results.locator('img')).to_have_count(0)
            await expect(results).not_to_contain_text('Fixture shirt')
            await expect(local_json).not_to_contain_text('Fixture shirt')
            new_store = page.get_by_role('checkbox', name='Магнит', exact=True)
            await new_store.check()
            await page.select_option('#test-store', 'magnit')
            await page.locator('#test-query').fill('milk')
            await page.locator('#test').click()
            await expect(local_json).to_contain_text('Fixture milk', timeout=10000)
            milk = json.loads(await local_json.text_content())['items'][0]
            assert milk['url'] == 'https://magnit.ru/product/123-milk'
            assert milk['prices'][0]['amount'] == 79.99
            for title in ('Лента','METRO'):
                await page.get_by_role('checkbox', name=title, exact=True).check()
            await page.get_by_role('checkbox', name='ВкусВилл', exact=True).check()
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
                command(5,'tools/call',{'name':'get_browser_product','arguments':{'store':'ozon','url':ozon_product_url}}),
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
            await expect(page.locator('#code')).to_have_text('CONNECTED')
            assert await page.locator('#parser-version').inner_text() == version
            assert await page.locator('#runtime-key').input_value()==''
            assert await page.locator('#connect').is_disabled()
            await page.locator('#copy-diagnostics').click()
            await expect(page.locator('#diagnostic-output')).not_to_have_value('')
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
            lamoda = page.locator('#stores .store').filter(has=page.get_by_role('checkbox', name='Lamoda', exact=True))
            await expect(lamoda.locator('.store-state')).to_contain_text('Нужна проверка в магазине')
            await lamoda.get_by_role('button', name='Проверка пройдена', exact=True).click()
            await expect(lamoda.locator('.store-state')).to_have_text('Готов к чтению')
            status = await page.evaluate("chrome.runtime.sendMessage({target:'localcart-control',action:'status'})")
            assert next(s for s in status['data']['stores_status']['stores'] if s['store']=='lamoda')['state']=='READY'
            queue.append(command(10,'tools/call',{'name':'search_browser_products','arguments':{'store':'lamoda','query':'shirt'}}))
            await wait_replies(10)
            assert replies[9]['resp_json']['result']['isError'] is False
            await expect(page.get_by_role('checkbox', name='Яндекс Маркет', exact=True)).to_be_checked()
            queue.append(command(11,'tools/call',{'name':'search_browser_products','arguments':{'store':'yandex_market','query':'kettle','detail':'full'}}))
            await wait_replies(11)
            market_search=replies[10]['resp_json']['result']['structuredContent']
            market_item=market_search['items'][0]
            assert market_item['name']=='Fixture kettle' and market_item['price_text']=='2 100 ₽ с Яндекс Пэй'
            assert market_item['url']=='https://market.yandex.ru/card/fixture-kettle/1000000001'
            assert any(url.endswith('search?text=kettle&rs=eJx-fixture%2C%2C') for url, _ in requests)
            queue.append(command(12,'tools/call',{'name':'get_browser_product','arguments':{'store':'yandex_market','url':market_item['url'],'detail':'full'}}))
            await wait_replies(12)
            market_pdp=replies[11]['resp_json']['result']['structuredContent']
            assert market_pdp['items'][0]['sku']=='1000000001' and market_pdp['address_verified'] is False
            assert market_pdp['items'][0]['price_text']=='2 100 ₽'
            assert market_pdp['items'][0]['url']==market_item['url']
            assert any(url.endswith('?do-waremd5=fixture_0123456789-xYZ') for url, _ in requests)
            await page.bring_to_front()
            await page.fill('#order-cap', '250')
            await page.click('#order-enable', timeout=5000)
            await expect(page.locator('#order-revoke')).to_be_enabled(timeout=6000)
            queue.append(command(13,'tools/call',{'name':'search_browser_products','arguments':{'store':'vkusvill','query':'salt'}}))
            await wait_replies(13)
            salt = replies[-1]['resp_json']['result']['structuredContent']['items'][0]
            queue.append(command(14,'tools/call',{'name':'prepare_browser_order','arguments':{'store':'vkusvill','items':[{'url':salt['url'],'quantity':1}]}}))
            await wait_replies(14)
            assert replies[-1]['resp_json']['result']['structuredContent']=={'state':'review_required','store':'vkusvill'}, replies[-1]
            await expect(page.locator('#order-details')).to_contain_text('Fixture Private House', timeout=6000)
            assert 'Fixture Private House' not in json.dumps([replies,await page.evaluate('chrome.storage.local.get(null)')])
            async def share_grocery(store,goods,delivery,total):
                await page.click('#order-preview')
                await expect(page.locator('#order-basket')).to_contain_text('Fixture salt')
                await page.fill('#order-budget',str(total//100-1))
                await expect(page.locator('#order-balance')).to_contain_text('Сверх бюджета: 1,00')
                if os.environ.get('LOCALCART_SCREENSHOTS'):
                    folder=Path(os.environ['LOCALCART_SCREENSHOTS'])
                    folder.mkdir(parents=True,exist_ok=True)
                    await page.locator('#order-sharing').screenshot(path=str(folder/f'{store}-budget.png'))
                await page.locator('#order-grant button').click()
                await expect(page.locator('#order-privacy')).to_contain_text('Следующий запрос')
                seq=len(replies)+1
                queue.append(command(seq,'tools/call',{'name':'read_browser_cart','arguments':{'store':store,'max_total_minor':total}}))
                await wait_replies(seq)
                shared=replies[-1]['resp_json']['result']['structuredContent']
                assert shared['goods_minor']==goods and shared['delivery_minor']==delivery
                assert shared['total_with_delivery_minor']==total and shared['within_budget'] is True
                assert all(key not in shared for key in ('address','payment','account','slot','seller','nonce','fingerprint'))
                assert 'Fixture Private House' not in json.dumps(replies)
                return shared
            vv=await share_grocery('vkusvill',5000,14900,20700)
            assert vv['packaging_minor']==800
            assert cart_events == ['/fixture-add']
            await page.fill('#order-amount', '50')
            await expect(page.locator('#order-submit')).to_be_disabled()
            await page.fill('#order-amount', '207')
            await expect(page.locator('#order-submit')).to_be_enabled()
            screenshot = os.environ.get('LOCALCART_SCREENSHOTS')
            for width in [1240,420]:
                await page.set_viewport_size({'width':width,'height':920})
                assert await page.evaluate('document.documentElement.scrollWidth<=innerWidth')
                if screenshot:
                    out=Path(screenshot);out.mkdir(parents=True,exist_ok=True)
                    await page.screenshot(path=str(out/f'browser-mcp-extension-{width}.png'),full_page=True)
            await page.click('#order-submit', timeout=5000)
            await expect(page.locator('#order-unknown')).to_be_visible(timeout=5000)
            assert cart_events == ['/fixture-add', '/fixture-submit']
            await expect(page.locator('#order-submit')).to_be_hidden()
            # A pending VkusVill reconciliation must neither grant nor block Lavka.
            await page.set_viewport_size({'width':1240,'height':920})
            await page.select_option('#order-store', 'lavka')
            await expect(page.locator('#order-cap')).to_be_enabled()
            await page.fill('#order-cap', '400')
            await page.click('#order-enable', timeout=5000)
            await expect(page.locator('#order-revoke')).to_be_enabled(timeout=9000)
            # Real isolated page reader must reject conflicting quantity widgets before the click.
            conflict = await context.new_page()
            await conflict.goto('https://lavka.yandex.ru/good/ambiguous')
            rejected = await page.evaluate("""async()=>{
                const {lavkaOrderPage}=await import('./lavka-order-page.mjs');
                const url='https://lavka.yandex.ru/good/ambiguous';
                const [tab]=await chrome.tabs.query({url});
                const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(['111/fixture','Fixture Street','50'])));
                const account=Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
                const [result]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:lavkaOrderPage,
                  args:[{op:'add',url,sku:'ambiguous',account,quantity:1,previousQuantity:0,notAfter:Date.now()+5000}]});
                return result.result;
            }""")
            assert rejected['clicked'] is False and not lavka_events
            await conflict.close()
            await page.bring_to_front()
            seq=len(replies)+1
            queue.append(command(seq,'tools/call',{'name':'search_browser_products','arguments':{'store':'lavka','query':'salt'}}))
            await wait_replies(seq)
            result = replies[-1]['resp_json']['result']
            assert not result['isError'], result
            lavka_item = result['structuredContent']['items'][0]
            seq=len(replies)+1
            queue.append(command(seq,'tools/call',{'name':'prepare_browser_order','arguments':{'store':'lavka','items':[{'url':lavka_item['url'],'quantity':1}]}}))
            await wait_replies(seq)
            assert replies[-1]['resp_json']['result']['structuredContent']=={'state':'review_required','store':'lavka'}, replies[-1]
            await expect(page.locator('#order-details')).to_contain_text('365,00', timeout=6000)
            await expect(page.locator('#order-details')).to_contain_text('500 г')
            await expect(page.locator('#order-amount-label')).to_be_hidden()
            await expect(page.locator('#order-amount')).to_be_hidden()
            await expect(page.locator('#order-submit')).to_be_hidden()
            shared_lavka=await share_grocery('lavka',11600,24900,36500)
            assert shared_lavka['items'][0]['amount']=='500 г'
            assert lavka_events == ['/fixture-add']
            if screenshot:
                await page.locator('#order-panel').screenshot(path=str(out/'lavka-handoff.png'))
            checkout = next(p for p in context.pages if p.url == 'https://lavka.yandex.ru/cart')
            await page.click('#order-handoff', timeout=5000)
            await checkout.wait_for_url('https://lavka.yandex.ru/check', timeout=10000)
            await expect(page.locator('#order-handoff')).to_be_hidden()
            await expect(checkout.get_by_role('button', name='Оплатить')).to_be_visible()
            assert lavka_events == ['/fixture-add', '/check']
            marketplace_mode = True
            async def inspect_wb():
                return await page.evaluate("""async()=>{
                    const {marketplaceOrderPage}=await import('./marketplace-order-page.mjs');
                    const [tab]=await chrome.tabs.query({url:'https://www.wildberries.ru/lk/basket'});
                    const [r]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:marketplaceOrderPage,
                        args:[{op:'inspect',store:'wildberries'}]});
                    return r.result;
                }""")
            wb_probe = await context.new_page()
            await wb_probe.goto('https://www.wildberries.ru/lk/basket')
            assert (await inspect_wb())['empty']
            await wb_probe.locator('.basket-page').evaluate("""el=>el.insertAdjacentHTML('beforeend',
                '<div class="tabsMenu--x"><span class="tabTitle--x">Магазин</span><span class="tabTitle--x">Продавец 1</span></div>')""")
            assert (await inspect_wb())['error']=='ORDER_PAGE_UNAVAILABLE'
            await wb_probe.close()
            wb_other_seller = True
            for shop, item, cart_url, subtotal in [
                ('yandex_market', market_item, 'https://market.yandex.ru/my/cart', '2 350,00'),
                ('wildberries', replies[5]['resp_json']['result']['structuredContent']['items'][0],
                 'https://www.wildberries.ru/lk/basket', '1 200,00'),
            ]:
                await page.bring_to_front()
                await page.select_option('#order-store', shop)
                await expect(page.locator('#order-existing')).not_to_be_checked()
                if shop=='yandex_market':
                    async def tool_call(name,**args):
                        seq=len(replies)+1
                        queue.append(command(seq,'tools/call',{'name':name,'arguments':{'store':shop,**args}}))
                        await wait_replies(seq)
                        return replies[-1]['resp_json']['result']['structuredContent']
                    await page.click('#order-preview')
                    await expect(page.locator('#order-basket')).to_contain_text('Fixture cup')
                    assert (await tool_call('read_browser_cart'))['error']=='CART_SHARE_REQUIRED'
                    await page.locator('#order-grant button').click()
                    await expect(page.locator('#order-privacy')).to_contain_text('Следующий запрос')
                    if screenshot:
                        await page.locator('#order-sharing').screenshot(path=str(out/'read-cart.png'))
                    shared=await tool_call('read_browser_cart',max_total_minor=27900)
                    assert shared['within_budget'] and shared['total_with_delivery_minor']==27900
                    assert shared['items'][0]['sku']=='1000000002' and 'variant' not in shared['items'][0]
                    assert (await tool_call('read_browser_cart'))['error']=='CART_SHARE_REQUIRED'
                    options=await tool_call('list_browser_order_variants',url=item['url'])
                    assert options.get('selected_id')=='fixture_0123456789-xYZ',options
                await page.check('#order-existing')
                await page.fill('#order-cap', '2500')
                await page.click('#order-enable',timeout=5000)
                await expect(page.locator('#order-revoke')).to_be_enabled(timeout=9000)
                seq = len(replies)+1
                queue.append(command(seq,'tools/call',{'name':'prepare_browser_order','arguments':{
                    'store':shop,'items':[{'url':item['url'],'quantity':1,
                        **({'variant_id':options['selected_id']} if shop=='yandex_market' else {})}]}}))
                await wait_replies(seq)
                assert replies[-1]['resp_json']['result']['structuredContent']=={'state':'review_required','store':shop}, replies[-1]
                await expect(page.locator('#order-details')).to_contain_text(item['name'],timeout=6000)
                await expect(page.locator('#order-quote')).to_contain_text(subtotal)
                if shop=='yandex_market':
                    await expect(page.locator('#order-lines')).to_contain_text('Уже в корзине: Fixture cup')
                else:
                    await expect(page.locator('#order-lines')).not_to_contain_text('Другой продавец')
                await expect(page.locator('#order-submit')).to_be_hidden()
                await expect(page.locator('#order-amount')).to_be_hidden()
                await expect(page.locator('#order-handoff')).to_have_text('Открыть корзину')
                if screenshot:
                    await page.locator('#order-panel').screenshot(path=str(out/(shop+'-review.png')))
                if shop=='yandex_market':
                    await expect(page.locator('#order-quote')).to_contain_text('2 479,00')
                    row=page.locator('#order-lines tr').filter(has_text='Fixture kettle')
                    await row.get_by_role('button',name='Удалить',exact=True).click()
                    await expect(page.locator('#order-change')).to_contain_text('1000000001')
                    await expect(page.locator('#order-handoff')).to_be_hidden()
                    assert marketplace_events==['https://market.yandex.ru/fixture-add']
                    if screenshot:
                        await page.locator('#order-panel').screenshot(path=str(out/'confirm-edit.png'))
                    await page.click('#order-apply')
                    await expect(page.locator('#order-state')).to_contain_text('Изменение проверено',timeout=15000)
                    await expect(page.locator('#order-quote')).to_contain_text('279,00')
                    await expect(page.locator('#order-lines')).not_to_contain_text('Fixture kettle')
                    await expect(page.locator('#order-lines')).to_contain_text('Fixture cup')
                target = next(p for p in context.pages if p.url==cart_url)
                await page.click('#order-handoff',timeout=5000)
                await target.wait_for_function('document.visibilityState==="visible"',timeout=10000)
                assert target.url==cart_url
                if shop=='wildberries':
                    # Activation precedes acknowledgement. Do not navigate the
                    # target while the service is verifying the handoff.
                    await page.wait_for_function("""async()=>{
                        const r=await chrome.runtime.sendMessage({target:'localcart-control',
                            action:'order-view',store:'wildberries',uiVersion:chrome.runtime.getManifest().version});
                        return r.data?.state==='idle';
                    }""",polling=200,timeout=10000)
                    await target.reload()
                    assert (await inspect_wb())['external_count']==1
                    await target.locator('.j-b-basket-item a').evaluate("a=>a.search='?size=234'")
                    assert (await inspect_wb())['error']=='ORDER_PAGE_UNAVAILABLE'
            await page.bring_to_front()
            # Chrome can deliver the completion of the previous handoff
            # after the tab is visible again. Wait for the UI interlock.
            await expect(page.locator('#order-revoke')).to_be_enabled(timeout=12000)
            await page.select_option('#order-store','yandex_market')
            await expect(page.locator('#order-cart')).to_be_enabled()
            seq=len(replies)+1
            queue.append(command(seq,'tools/call',{'name':'propose_browser_cart_edit','arguments':{
                'store':'yandex_market','sku':'1000000002','quantity':2}}))
            await wait_replies(seq)
            assert replies[-1]['resp_json']['result']['structuredContent']=={'state':'confirmation_required','store':'yandex_market'}
            await page.click('#order-check',timeout=7000)
            await expect(page.locator('#order-change')).to_contain_text('Будет: 2 шт.')
            await page.click('#order-cancel')
            await expect(page.locator('#order-cart')).to_be_enabled()
            assert marketplace_events==['https://market.yandex.ru/fixture-add','https://market.yandex.ru/fixture-remove','https://www.wildberries.ru/fixture-add']
            await page.bring_to_front()
            await page.select_option('#order-store', 'vkusvill')
            await expect(page.locator('#order-unknown')).to_be_visible()
            async def grocery_call(name,store,**fields):
                n=len(replies)+1
                queue.append(command(n,'tools/call',{'name':name,'arguments':{'store':store,**fields}}))
                await wait_replies(n)
                return replies[-1]['resp_json']['result']['structuredContent']
            local_only=await grocery_call('plan_grocery_list','magnit',items=[{'url':milk['url'],'quantity':1}])
            assert local_only['error']=='PRODUCT_REFERENCE_EXPIRED'
            vv=await grocery_call('search_browser_products','vkusvill',query='salt')
            offer=vv['items'][0]
            assert offer['price_per_base_minor']==10000 and offer['storefront']['units']==3
            assert offer['brand']=='Brand'
            estimate=await grocery_call('plan_grocery_list','vkusvill',items=[{'url':offer['url'],'quantity':4}])
            assert estimate['goods_minor']==20000 and estimate['items'][0]['stock_warning']=='insufficient_displayed'
            oats=(await grocery_call('search_browser_products','vkusvill',query='oats'))['items'][0]
            assert oats['price_text']=='110 ₽ По карте лояльности по 10.01 только онлайн'
            assert oats.get('price_per_base_minor') is None
            conditional=await grocery_call('plan_grocery_list','vkusvill',items=[{'url':oats['url'],'quantity':1}])
            assert conditional['goods_minor'] is None
            for shop,expected in [('magnit',15998),('lenta',None),('metro',None)]:
                found=await grocery_call('search_browser_products',shop,query='milk')
                lines=[{'url':found['items'][0]['url'],'quantity':2}]
                draft=await grocery_call('plan_grocery_list',shop,items=lines,max_goods_minor=20000)
                assert draft['goods_minor']==expected and draft['cart_changed'] is False
                assert draft['within_budget'] is (True if expected else None)
                if shop=='lenta':
                    assert [i['price_text'] for i in found['items']]==['99,09 ₽ С Картой №1',None,None]
                    card=await grocery_call('plan_grocery_list',shop,items=lines,payment='store_card',max_goods_minor=19817)
                    assert card['goods_minor']==19818 and card['within_budget'] is False
                if shop=='metro':
                    assert found['items'][0]['prices'][0]['unit']=='кг'
            # Hold an empty poll across disconnect to exercise cancellation.
            disconnect_poll = asyncio.get_running_loop().create_future()
            pending_poll = await asyncio.wait_for(disconnect_poll, timeout=5)
            await page.locator('#disconnect').click()
            await expect(page.locator('#code')).to_have_text('STOPPED')
            disconnected.set()
            await asyncio.wait_for(pending_poll, timeout=5)
            await expect(page.locator('#connect')).to_be_enabled()
            assert await page.locator('#runtime-key').input_value()==''
            status=await page.evaluate("chrome.runtime.sendMessage({target:'localcart-control',action:'status'})")
            assert status['ok'] is True and status['data']['active'] is False
            await page.close()
            page=await context.new_page()
            page.on('pageerror',lambda e: errors.append(str(e)))
            await page.goto(settings_url)
            await expect(page.locator('#code')).to_have_text('STOPPED')
            assert await page.locator('#connect').is_enabled()
            assert await page.locator('#runtime-key').input_value()==''
            assert not errors, errors
            assert not unexpected, unexpected
            await cdp.detach()
            await context.close()
            print(json.dumps({'chromium_fixture_smoke':'passed','tunnel_commands':len(replies),
                'live_requests':0,'real_extension':True,'permission_dialog_tested':False,
                'checks':['real_DOM','isolated_world','current_runtime_IPC','local_read','local_product_card_and_photo','initialize','tools_list','echo','Ozon_search_and_product','WB_search','Yandex_Market_search_and_product','marketplace_cart_review_and_manual_handoff','settings_close_and_reopen','diagnostics','challenge_pause','manual_resume','key_isolation','disconnect_and_reopen','responsive_layout']},ensure_ascii=False))

if __name__ == '__main__':
    asyncio.run(main())
