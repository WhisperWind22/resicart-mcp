#!/usr/bin/env python3
"""Optional offline Chromium DOM regressions. All pages are synthetic; no shop requests."""
import unittest
from browser_test_support import ChromiumTestCase, MODULE_LOADER, extension_root, module_sources, page_reader_script

EXT = extension_root()
URLS = {
    'ozon': 'https://www.ozon.ru/product/fixture-123/',
    'wildberries': 'https://www.wildberries.ru/catalog/123/detail.aspx',
    'lavka': 'https://lavka.yandex.ru/good/fixture-milk',
}


class DOMTests(ChromiumTestCase):
    reader = page_reader_script(EXT)

    def read(self, store, html, kind='product'):
        with self.fixture_context() as context:
            page = context.new_page()
            page.set_content('<html><body>' + html + '</body></html>')
            return page.evaluate(self.reader, dict(store=store, kind=kind, limit=10, expectedURL=URLS[store]))

    def test_samokat_gate_stops_list_until_explicit_resume(self):
        url = 'https://samokat.ru/search?value=milk'
        html = '''<div id="gate">Мы хотим убедиться, что имеем дело именно с вами, а не с ботом.
          Пожалуйста, пройдите проверку, чтобы получить доступ к сайту.
          Разверните картинку горизонтально</div>
          <header hidden><input placeholder="Искать в Самокате" value="milk"></header>
          <main hidden><div class="InlineSearch_content__x"><div class="responsiveLayout_responsiveGrid__x">
          <a href="/product/milk"><div class="ProductCard_root__x">
            <div class="ProductCard_name__x">Milk</div>
            <div class="ProductCard_specification__x"><span>930 мл</span></div>
            <div class="ProductCardActions_text__x"><span><span>100 ₽</span></span></div>
          </div></a></div></div></main>'''
        with self.fixture_context() as context:
            page = context.new_page()
            page.route(url, lambda route: route.fulfill(content_type='text/html; charset=utf-8', body=html))
            page.goto(url)
            page.evaluate(MODULE_LOADER, module_sources(EXT))
            result = page.evaluate("""async ()=>{
              const {BrowserAdapter}=await fixtureImport('adapter.mjs');
              const {MCP}=await fixtureImport('protocol.mjs');
              const store='samokat',tab={id:1,url:location.href,status:'complete',incognito:false};
              let reads=0,now=0;
              const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},
                tabs:{create:async()=>tab,get:async()=>tab},
                scripting:{executeScript:async({func,args})=>{
                  reads++;
                  return [{frameId:0,documentId:'milk',result:func(...structuredClone(args))}];
                }}};
              const adapter=new BrowserAdapter(api,[store],{clock:()=>now,sleep:async ms=>{now+=ms;}});
              const mcp=new MCP(adapter);
              const search=async(id,queries)=>{
                const lines=queries.map(query=>({query,need:{amount:1,unit:'pcs'}}));
                const r=await mcp.handle({id,jsonrpc:'2.0',method:'tools/call',
                  params:{name:'search_grocery_list',arguments:{store,lines}}});
                return r.result.structuredContent;
              };
              const first=await search(1,['milk','eggs']);
              document.querySelector('#gate').hidden=true;
              document.querySelector('main').hidden=document.querySelector('header').hidden=false;
              const paused=await search(2,['milk']);
              const beforeResume=reads;
              await adapter.resume(store);
              const resumed=await search(3,['milk']);
              return [first.error,paused.error,beforeResume,resumed.lines?.[0].cheapest?.goods_minor];
            }""")
            self.assertEqual(result, ['CHALLENGE_REQUIRED', 'CHALLENGE_REQUIRED', 1, 10000])

    def test_loose_weight_does_not_become_an_order_price_or_use_a_threshold_discount(self):
        from urllib.parse import quote_plus
        url = 'https://vkusvill.ru/search?q=' + quote_plus('лук репчатый')
        html = '''<main>
          <div class="ProductCard"><a class="ProductCard__link" href="/goods/onion-100/">Лук репчатый 500 г</a>
            <span class="Price--label">10 ₽</span><span class="ProductCard__Rest">В наличии 0 шт.</span></div>
          <div class="ProductCard"><a class="ProductCard__link" href="/goods/onion-101/">Лук репчатый</a>
            <span class="Price--label">78 ₽ /кг</span></div>
          <div class="ProductCard"><a class="ProductCard__link" href="/goods/onion-102/">Лук репчатый, вес</a>
            <span class="Price--label">45 ₽ /кг</span>
            <div class="ProductCard__notice">При покупке от 2 кг</div></div>
          <div class="ProductCard"><a class="ProductCard__link" href="/goods/onion-103/">Лук репчатый быстрозамороженный, 250 г</a>
            <span class="Price--label">35 ₽ /шт</span></div>
          </main>'''
        with self.fixture_context() as context:
            page = context.new_page()
            page.route(url, lambda route: route.fulfill(content_type='text/html; charset=utf-8', body=html))
            page.goto(url)
            page.evaluate(MODULE_LOADER, module_sources(EXT))
            line = page.evaluate("""async ()=>{
              const {BrowserAdapter}=await fixtureImport('adapter.mjs');
              const {MCP}=await fixtureImport('protocol.mjs');
              let now=0;
              const store='vkusvill',tab={id:1,url:location.href,status:'complete',incognito:false};
              const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},
                tabs:{create:async()=>tab,get:async()=>tab,update:async()=>tab},
                scripting:{executeScript:async({func,args})=>[{
                  frameId:0,documentId:'onion',result:func(...structuredClone(args))
                }]}};
              const adapter=new BrowserAdapter(api,[store],{clock:()=>now,sleep:async ms=>{now+=ms;}});
              const lines=[{query:'лук репчатый',need:{amount:500,unit:'g'}}];
              const result=await new MCP(adapter).handle({id:1,jsonrpc:'2.0',method:'tools/call',
                params:{name:'search_grocery_list',arguments:{store,lines}}});
              return result.result.structuredContent.lines[0];
            }""")
            self.assertIsNone(line['cheapest'])
            self.assertEqual(line['candidates'][0]['issue'], 'insufficient_displayed')
            self.assertEqual(line['weight_estimate']['estimated_minor'], 3900)
            self.assertFalse(line['weight_estimate']['applied'])

    def test_http_403_pauses_guest_search_and_details_without_exposing_diagnostics(self):
        for store, path, product in [
            ('vkusvill', 'https://vkusvill.ru/search/?q=milk', 'https://vkusvill.ru/goods/milk-123/'),
            ('lenta', 'https://lenta.com/search/milk/', 'https://lenta.com/product/milk-123/'),
        ]:
            with self.subTest(store=store), self.fixture_context() as context:
                page = context.new_page()
                html = '<title>HTTP 403</title><main>403 Error Forbidden IP: 192.0.2.1 Request: private-fixture</main>'
                page.route('**/*', lambda route: route.fulfill(status=401, content_type='text/html', body=html))
                page.goto(path)
                page.evaluate(MODULE_LOADER, module_sources(EXT))
                results = page.evaluate("""async store=>{
                  const {pageScript}=await fixtureImport('catalog-reader.mjs');
                  const {func,args}=pageScript({store,expectedURL:location.href,kind:'catalog',limit:3});
                  const denied=func(...args);
                  document.title='HTTP 403 — book';
                  return [denied,func(...args)];
                }""", store)
                self.assertEqual(results, [{'error': 'CHALLENGE_REQUIRED'}, {'error': 'CATALOG_NOT_READY'}])
                page.goto(product)
                page.evaluate(MODULE_LOADER, module_sources(EXT))
                details = page.evaluate("""async store=>{
                  const {groceryScript}=await fixtureImport('grocery-details.mjs');
                  return ['details','reviews','images'].map(kind=>{
                    const {func,args}=groceryScript(store,kind,location.href,3);
                    return func(...args);
                  });
                }""", store)
                self.assertEqual(details, [{'error': 'CHALLENGE_REQUIRED'}] * 3)

    def test_public_product_requires_evidence_and_excludes_recommendations(self):
        url = 'https://5ka.ru/product/fixture-milk--123/'
        with self.fixture_context() as context:
            page = context.new_page()
            page.route(url, lambda route: route.fulfill(content_type='text/html', body='<main></main>'))
            page.goto(url)
            page.evaluate(MODULE_LOADER, module_sources(EXT))

            def observe(html):
                return page.evaluate("""async html=>{
                  document.querySelector('main').innerHTML=html;
                  const {pageScript}=await fixtureImport('catalog-reader.mjs');
                  const {func,args}=pageScript({store:'pyaterochka',expectedURL:location.href,kind:'product',limit:1});
                  return func(...JSON.parse(JSON.stringify(args)));
                }""", html)

            self.assertEqual(observe('<h1>Войдите в аккаунт</h1>')['error'], 'LOGIN_REQUIRED')
            self.assertEqual(observe('<h1>Товар не найден</h1>')['error'], 'WRONG_PAGE')
            self.assertEqual(observe('<h1>Личный профиль</h1>')['error'], 'CATALOG_NOT_READY')
            product = '''<article itemtype="https://schema.org/Product"><h1 itemprop="name">Молоко</h1>
              <div itemprop="offers"><s itemprop="price">130 ₽</s><span itemprop="price">99 ₽</span></div>
              <aside itemtype="https://schema.org/Product"><div itemprop="offers"><b itemprop="price">15 ₽</b></div></aside></article>'''
            self.assertEqual(observe(product)['items'][0]['price_text'], '99 ₽')
            self.assertIsNone(observe(product.replace('99 ₽', ''))['items'][0]['price_text'])

    def test_ozon_options_recheck_the_catalog_before_toggling(self):
        url = 'https://www.ozon.ru/search/?text=cable'
        source = (EXT / 'ozon-controls.mjs').read_text(encoding='utf-8')
        control = source[source.index('export function ozonControls'):source.index('async function inspect')]
        evaluate = '(args)=>{const location={href:args.expectedURL};' + control.removeprefix('export ') + ';return ozonControls(args)}'
        with self.fixture_context() as context:
            page = context.new_page()
            page.set_content('''<aside data-testid="filters"><fieldset><legend>Марка</legend>
                <label><input type="checkbox" value="1">А</label>
                <label><input type="checkbox" disabled>Недоступно</label>
                <label hidden><input type="checkbox">Скрыто</label></fieldset></aside>
                <div id="paginator" data-widget="infiniteVirtualPaginator">
                  <div id="contentScrollPaginator"><a href="https://www.ozon.ru/product/cable-123/">Кабель</a></div>
                </div>''')
            snapshot = page.evaluate(evaluate, {'expectedURL': url})
            self.assertEqual([row['label'] for row in snapshot['rows']], ['А'])
            self.assertEqual(snapshot['catalog'], ['123'])
            action = dict(expectedURL=url, expected=snapshot, action={'index': 0})
            page.locator('#paginator').evaluate("node=>node.removeAttribute('data-widget')")
            self.assertEqual(page.evaluate(evaluate, action)['error'], 'SEARCH_REFERENCE_EXPIRED')
            self.assertFalse(page.locator('input').first.is_checked())
            page.locator('#paginator').evaluate("node=>node.dataset.widget='infiniteVirtualPaginator'")
            self.assertTrue(page.evaluate(evaluate, action)['attempted'])
            self.assertTrue(page.locator('input').first.is_checked())
            self.assertEqual(page.evaluate(evaluate, action)['error'], 'SEARCH_REFERENCE_EXPIRED')
            self.assertTrue(page.locator('input').first.is_checked())

    def test_market_scroll_is_limited_to_the_observed_link(self):
        url = 'https://www.wildberries.ru/catalog/0/search.aspx?search=milk'
        product = 'https://www.wildberries.ru/catalog/111/detail.aspx'
        source = (EXT / 'search-navigation.mjs').read_text(encoding='utf-8')
        script = source[source.index('export function scrollMarketSearch'):source.index('export function scrollOzonSearch')]
        evaluate = '(args)=>{const location={href:args.expectedURL};' + script.removeprefix('export ') + ';return scrollMarketSearch(args)}'
        with self.fixture_context() as context:
            page = context.new_page()
            page.set_content(f'<main style="padding-top:2500px"><a href="{product}">Молоко</a></main>')
            args = dict(store='wildberries', expectedURL=url, tailURL=product)
            self.assertFalse(page.evaluate(evaluate, dict(args, tailURL=product.replace('111', '222')))['attempted'])
            self.assertEqual(page.evaluate('scrollY'), 0)
            self.assertTrue(page.evaluate(evaluate, args)['attempted'])
            self.assertGreater(page.evaluate('scrollY'), 0)

    def test_lavka_sidebar_is_never_a_search_result_or_freshness_signal(self):
        with self.fixture_context() as context:
            page=context.new_page()
            base='https://lavka.yandex.ru/'
            page.set_content(f'''<input type="search" value="milk">
              <aside data-testid="mini-cart"><a href="{base}good/cart-only">Private cart</a></aside>
              <main><div data-testid="search-result"></div></main>''')
            def results():
                return page.evaluate(self.reader,
                    dict(store='lavka',expectedQuery='milk',expectedURL=base+'search?text=milk'))
            self.assertEqual(results(),{'error':'CATALOG_NOT_READY'})
            url=base+'supermarket/good/milk'
            page.locator('[data-testid="search-result"]').evaluate(
                """(e,url)=>e.innerHTML=`<article data-testid="product-card"><a href="${url}">Milk</a></article>`""",url)
            data=results()
            self.assertEqual([item['url'] for item in data['items']],[url])
            self.assertEqual(data['catalog_signature'],url)
            setter=(EXT/'lavka-search.mjs').read_text(encoding='utf-8').replace('export function','function',1)
            old=page.evaluate('(url)=>{const location={href:url};'+setter+';return setLavkaQuery({expectedURL:url,query:"coffee"})}',base)
            self.assertEqual(old['before_signature'],url)
    def test_lavka_switch_only_uses_the_unique_native_header_radio(self):
        with self.fixture_context() as context:
            page=context.new_page()
            switch='''<div data-testid="depot-switcher">
              <label data-testid="segmented-control-option-regular"><input type="radio" name="depot" checked>Лавка у дома</label>
              <label data-testid="segmented-control-option-supermarket"><input type="radio" name="depot">Большая Лавка</label></div>'''
            def select(value):
                return page.evaluate(self.reader,
                    dict(store='lavka',kind='lavka_format',expectedURL='https://lavka.yandex.ru/',requestedFormat=value))
            def load(body):
                page.set_content('<header data-testid="headerArea">'+body+'</header><button onclick="window.cart=true">Большая Лавка</button>')
            load(switch)
            self.assertTrue(select('large')['attempted'])
            self.assertEqual(select('large')['lavka_format'],'large')
            self.assertFalse(select('large')['attempted'])
            self.assertTrue(select('nearby')['attempted'])
            self.assertEqual(select('nearby')['lavka_format'],'nearby')
            self.assertFalse(page.evaluate('!!window.cart'))
            for body in [switch+switch,'<form>'+switch+'</form>',switch.replace('Большая Лавка','Купить')]:
                load(body)
                self.assertEqual(select('large')['error'],'LAVKA_FORMAT_UNVERIFIED')
            load(switch+'<div role="dialog">Подтверждение</div>')
            self.assertEqual(select('large')['error'],'LAVKA_FORMAT_BLOCKED')
            self.assertTrue(page.locator('input').first.is_checked())
    def test_visible_price_precedes_conflicting_jsonld(self):
        r=self.read('lavka','''<script type="application/ld+json">{"@type":"Product","url":"https://lavka.yandex.ru/good/fixture-milk","name":"Milk","offers":{"price":159,"priceCurrency":"RUB"}}</script><h1>Milk</h1><div data-testid="product-price">142 ₽ вместо 169 ₽</div>''')
        x=r['items'][0]
        self.assertEqual(x['price_text'],'142 ₽ вместо 169 ₽'); self.assertEqual(x['price_source'],'visible_dom')
        self.assertEqual(len(x['price_candidates']),2)
        self.assertEqual(x['price_candidates'][1]['source'],'json_ld')
    def test_rating_heading_does_not_become_wb_product_name(self):
        r=self.read('wildberries','<h1>4,9</h1><h2 class="product-page__title">Кабель HOCO 1 м</h2><div class="price-block__final-price">294 ₽</div>')
        self.assertEqual(r['items'][0]['name'],'Кабель HOCO 1 м');self.assertEqual(r['items'][0]['price_text'],'294 ₽')
    def test_unbound_product_jsonld_is_not_current_product(self):
        r=self.read('ozon','<script type="application/ld+json">{"@type":"Product","name":"Recommended product","offers":{"price":5}}</script>')
        self.assertEqual(r.get('error'),'CATALOG_NOT_READY')
    def test_gallery_excludes_recommendations_and_external_hosts(self):
        r=self.read('ozon','<h1>Cable</h1><div data-widget="webGallery"><img src="https://ir.ozone.ru/a.jpg"><img src="https://ir.ozone.ru/b.jpg"><img src="https://evil.test/a.jpg"></div><aside><img src="https://ir.ozone.ru/other.jpg"></aside>')
        self.assertEqual(r['items'][0]['image_urls'],['https://ir.ozone.ru/a.jpg','https://ir.ozone.ru/b.jpg'])
    def test_ozon_originals_precede_thumbnail_rail_and_stay_bound_to_sku(self):
        rail = '<h1>Cable</h1><div data-widget="webGallery">' + ''.join(
            f'<img src="https://ir.ozone.ru/wc50/{i}.jpg">' for i in range(12)
        ) + '<img src="https://ir.ozone.ru/wc1000/main.jpg"></div>'
        state = '''<div id="state-webGallery-1" data-state='{"sku":123,"images":[
            {"src":"https://ir.ozone.ru/1.jpg"},{"src":"https://evil.test/other.jpg"},
            {"src":"https://ir.ozone.ru/2.jpg"}]}'></div>'''
        ld = '''<script type="application/ld+json">{"@type":"Product","name":"Cable",
            "sku":"123","image":["https://ir.ozone.ru/full.jpg"]}</script>'''
        def photos(markup):
            return self.read('ozon', rail + markup)['items'][0]['image_urls']
        self.assertEqual(photos(state + ld), ['https://ir.ozone.ru/1.jpg', 'https://ir.ozone.ru/2.jpg'])
        self.assertEqual(photos(state.replace('123', '456') + ld), ['https://ir.ozone.ru/full.jpg'])
        for unavailable in (state + state, state.replace('123', '456'), state.replace('123', 'broken')):
            self.assertEqual(photos(unavailable), ['https://ir.ozone.ru/wc1000/main.jpg'])
    def test_description_and_characteristics_are_product_scoped(self):
        r=self.read('ozon','<h1>Cable</h1><div data-widget="webDescription">Public cable description</div><div data-widget="webCharacteristics"><dl><dt>Длина</dt><dd>1 м</dd></dl></div><aside><dl><dt>Private</dt><dd>SECRET</dd></dl></aside>')
        self.assertEqual(r['items'][0]['characteristics'],[dict(name='Длина',value='1 м')])
        self.assertNotIn('SECRET',str(r))
    def test_loaded_reviews_preserve_variant_uncertainty(self):
        r=self.read('wildberries','<h1>Cable</h1><div class="feedback__item" data-feedback-id="fixture-review"><div class="feedback__text">Нормальный кабель</div><time datetime="2026-11-01">1 ноября</time><div class="feedback__rating" aria-label="5 из 5"></div></div>',kind='reviews')
        self.assertEqual(r['reviews'][0]['text'],'Нормальный кабель')
        self.assertEqual(r['reviews'][0]['rating'],5)
        self.assertEqual(r['reviews'][0]['scope'],'unknown')
        self.assertFalse(r['complete'])
    def test_no_reviews_is_not_verified_empty(self):
        r=self.read('ozon','<h1>Cable</h1>',kind='reviews')
        self.assertEqual(r.get('error'),'REVIEWS_NOT_OBSERVED')
    def test_delivery_reads_only_dedicated_header_not_body_addresses(self):
        r=self.read('ozon','<header><div data-widget="addressBookBar">Доставка: Тестовая улица, дом 1</div></header><p>Другой адрес SECRET</p>',kind='delivery')
        self.assertIn('Тестовая',r['delivery']['label']);self.assertNotIn('SECRET',str(r))
        self.assertFalse(r['delivery']['address_verified'])
    def test_filters_read_only_observed_control_labels(self):
        r=self.read('ozon','<aside data-widget="searchResultsFilters"><fieldset><legend>Бренд</legend><label><input type="checkbox" name="brand" value="10" checked>Fixture</label></fieldset></aside>',kind='filters')
        self.assertEqual(r['filters'][0]['options'][0]['label'],'Fixture')
        self.assertTrue(r['filters'][0]['options'][0]['selected'])

    def test_recommendation_price_is_not_product_price(self):
        r=self.read('ozon','<h1>Cable</h1><aside><div itemprop="price">99 ₽</div></aside>')
        self.assertIsNone(r['items'][0]['price_text'])
    def test_jsonld_null_rating_is_unknown_not_zero(self):
        r=self.read('ozon','<h1>Cable</h1><script type="application/ld+json">{"@type":"Product","sku":"123","name":"Cable","aggregateRating":{"ratingValue":null,"reviewCount":null}}</script>')
        self.assertIsNone(r['items'][0]['rating'])
    def test_ambiguous_visible_price_is_not_chosen_arbitrarily(self):
        r=self.read('lavka','<h1>Milk</h1><div data-testid="product-price">100 ₽</div><div data-testid="product-price">200 ₽</div>')
        self.assertIsNone(r['items'][0]['price_text'])
    def lavka_query(self,html,query='milk'):
        source=(EXT/'lavka-search.mjs').read_text(encoding='utf-8').replace('export function setLavkaQuery','function setLavkaQuery',1)
        with self.fixture_context() as context:
            page = context.new_page()
            page.set_content(html)
            return page.evaluate('(args)=>{const location={href:args.expectedURL};'+source+";let submitted=false,events=0;document.querySelector('form')?.addEventListener('submit',e=>{e.preventDefault();submitted=true});document.querySelector('input')?.addEventListener('input',()=>events++);const result=setLavkaQuery(args);return {result,submitted,events,value:document.querySelector('input')?.value};}",dict(expectedURL='https://lavka.yandex.ru/search',query=query))

    def test_lavka_uses_native_input_event_without_form_submission(self):
        r=self.lavka_query('''<form><input type="search" value="old"><button>Submit</button></form>
            <main><div data-testid="search-result"><article data-testid="product-card">
            <a href="https://lavka.yandex.ru/good/old">Old product</a></article></div></main>''')
        self.assertEqual(r['value'],'milk');self.assertEqual(r['events'],1);self.assertFalse(r['submitted'])
        self.assertEqual(r['result']['previous_query'],'old');self.assertIn('/good/old',r['result']['before_signature'])
    def test_lavka_refuses_ambiguous_search_inputs(self):
        r=self.lavka_query('<input type="search"><input type="search">')
        self.assertEqual(r['result'].get('error'),'SEARCH_UI_REQUIRED');self.assertEqual(r['events'],0)
    def test_lavka_refuses_login_and_checkout_controls(self):
        for html,error in [('<input type="password"><input type="search">','LOGIN_REQUIRED'),('<form action="/checkout"><input type="search"></form>','SEARCH_UI_REQUIRED')]:
            r=self.lavka_query(html);self.assertEqual(r['result'].get('error'),error);self.assertEqual(r['events'],0)

if __name__=='__main__': unittest.main(verbosity=2)
