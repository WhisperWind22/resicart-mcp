#!/usr/bin/env python3
"""Optional real-DOM checks on synthetic pages; no live merchant requests or profile."""
import json
import unittest
from html import escape
from browser_test_support import ChromiumTestCase, extension_root, page_reader_script

PRODUCT = 'https://www.ozon.ru/product/fixture-shirt-123/'
SEARCH = 'https://www.ozon.ru/search/?text=shirt'
MARKET_PRODUCT = 'https://market.yandex.ru/card/fixture-lamp/103600000001'
MARKET_SEARCH = 'https://market.yandex.ru/search?text=lamp'
WB_PRODUCT = 'https://www.wildberries.ru/catalog/123/detail.aspx'
WB_SEARCH = 'https://www.wildberries.ru/catalog/0/search.aspx?search=shirt'
ALI_PRODUCT = 'https://aliexpress.ru/item/1005001234567890.html'
ALI_SEARCH = 'https://aliexpress.ru/wholesale?SearchText=cable'
SAMOKAT_PRODUCT = 'https://samokat.ru/product/test-milk'
SAMOKAT_CATALOG = 'https://samokat.ru/'


class ProductAccuracyDOMTests(ChromiumTestCase):
    reader = page_reader_script(extension_root())

    def observe(self, html, kind='product', store='ozon', **options):
        with self.fixture_context() as context:
            page = context.new_page()
            page.set_content('<html><body>' + html + '</body></html>')
            before = page.content()
            product, search = {
                'yandex_market': (MARKET_PRODUCT, MARKET_SEARCH),
                'wildberries': (WB_PRODUCT, WB_SEARCH),
                'aliexpress': (ALI_PRODUCT, ALI_SEARCH),
                'samokat': (SAMOKAT_PRODUCT, SAMOKAT_CATALOG),
            }.get(store, (PRODUCT, SEARCH))
            result = page.evaluate(
                self.reader,
                {'store': store, 'kind': kind, 'limit': 10,
                 'expectedURL': product if kind == 'product' else search, **options},
            )
            self.assertEqual(page.content(), before)
            return result

    def test_card_uses_title_and_visible_price_after_badge_rating_and_old_amount(self):
        result = self.observe(f'''<article>
          <a href="{PRODUCT}">Вау-цены</a><a href="{PRODUCT}">Fixture shirt</a>
          <a href="{PRODUCT}">4,9</a><del class="price">1 999 ₽</del>
          <div class="price">999 ₽ с картой</div>
        </article>''', kind='catalog')
        self.assertEqual(result['items'][0]['name'], 'Fixture shirt')
        self.assertEqual(result['items'][0]['price_text'], '999 ₽ с картой')

    def test_pdp_preserves_two_visible_conditions_without_the_struck_amount(self):
        result = self.observe('''<h1>Fixture shirt</h1><div data-widget="webPrice">
          <span style="text-decoration:line-through">1 999 ₽</span>
          <div>999 ₽ с картой</div><div>1 199 ₽ без карты</div>
        </div>''')
        self.assertEqual(result['items'][0]['price_text'], '999 ₽ с картой 1 199 ₽ без карты')
        self.assertFalse(result['items'][0]['price_verified'])
        self.assertFalse(result['address_verified'])

    def test_inline_number_fragments_keep_their_visible_decimal_amount(self):
        result = self.observe('''<h1>Fixture shirt</h1><div data-widget="webPrice"><span>1</span><!-- ignored --><span>999</span><span>,50 ₽ с картой</span></div>''')
        self.assertEqual(result['items'][0]['price_text'], '1999,50 ₽ с картой')

    def test_hidden_or_struck_ancestor_does_not_supply_the_current_amount(self):
        for old in [
            '<del><span class="price">1 999 ₽</span></del>',
            '<div style="text-decoration:line-through"><span class="price">1 999 ₽</span></div>',
            '<div hidden><span class="price">1 999 ₽</span></div>',
        ]:
            with self.subTest(old=old):
                result = self.observe(f'<article><a href="{PRODUCT}">Fixture shirt</a>{old}<span class="price">999 ₽ с картой</span></article>', kind='catalog')
                self.assertEqual(result['items'][0]['price_text'], '999 ₽ с картой')

    def test_old_only_or_two_unscoped_amounts_stay_unknown(self):
        for prices in ['<del>1 999 ₽</del>', '<span>999 ₽ с картой</span><span>1 199 ₽ без карты</span>']:
            with self.subTest(prices=prices):
                result = self.observe(f'<article><a href="{PRODUCT}">Fixture shirt</a>{prices}</article>', kind='catalog')
                self.assertIsNone(result['items'][0]['price_text'])

    def test_contradictory_structured_product_or_offer_does_not_supply_price(self):
        for fields in [
            dict(sku='456', offers=dict(price=5)),
            dict(sku='123', offers=dict(price=5, url='https://www.ozon.ru/product/other-456/')),
            dict(sku='123', offers=dict(price=5, url=PRODUCT + '?variant=456')),
        ]:
            with self.subTest(fields=fields):
                data = {'@type': 'Product', 'url': PRODUCT, 'name': 'Fixture shirt', **fields}
                result = self.observe('<h1>Fixture shirt</h1><script type="application/ld+json">' + json.dumps(data) + '</script>')
                self.assertIsNone(result['items'][0]['price_text'])

    def test_market_deep_catalog_uses_current_amount_and_its_pay_badge(self):
        html = f'''<div data-auto="searchOrganic"><article data-zone-name="productSnippet">
          <a data-auto="snippet-link" href="{MARKET_PRODUCT}"><span data-auto="snippet-title">Fixture lamp</span></a>
          <div data-auto="snippet-price" data-zone-name="price">
            <span class="ds-visuallyHidden">Цена с картой Яндекс Пэй 999 ₽ вместо </span>
            <div><span data-auto="snippet-price-current" aria-hidden="true"><span>1&#8239;210</span><span>&#8239;₽</span></span>
              <div class="ds-textLine"><span>Пэй</span></div></div>
            <span data-auto="snippet-price-old">2 144 ₽</span><span>−44%</span>
          </div></article></div>'''
        result = self.observe('<div>' * 44 + html + '</div>' * 44, kind='catalog', store='yandex_market')
        self.assertEqual(result['items'][0]['price_text'], '1 210 ₽ с Яндекс Пэй')

    def test_market_pdp_ignores_old_price_percent_and_unrelated_pay_badge(self):
        for pay in (True, False):
            with self.subTest(pay=pay):
                content = '<div class="ds-textLine"><span>Пэй</span></div>'
                badge = content if pay else ''
                other_badge = content if not pay else ''
                html = f'''<main data-auto="product-page"><h1 data-auto="productCardTitle">Fixture lamp</h1>
                  <div data-auto="main"><div data-zone-name="productSnippet"><div data-zone-name="price">
                    <div><button><span data-auto="snippet-price-current">1 210 ₽</span></button>{badge}</div>
                    <div><span data-auto="snippet-price-old">2 144 ₽</span><span>−44%</span>{other_badge}</div>
                  </div></div></div></main>'''
                result = self.observe(html, store='yandex_market')
                self.assertEqual(result['items'][0]['price_text'], '1 210 ₽' + (' с Яндекс Пэй' if pay else ''))
                self.assertFalse(result['items'][0]['price_verified'])

    def test_market_refuses_multiple_visible_or_hidden_prices(self):
        for prices in [
            '<span data-auto="snippet-price-current">1 210 ₽</span><span data-auto="snippet-price-current">1 199 ₽</span>',
            '<span data-auto="snippet-price-current" hidden>1 210 ₽</span><span data-auto="snippet-price-old">1 199 ₽</span>',
            '<del><span data-auto="snippet-price-current">1 210 ₽</span></del>',
        ]:
            with self.subTest(prices=prices):
                html = f'''<main data-auto="product-page"><h1 data-auto="productCardTitle">Fixture lamp</h1>
                  <div data-auto="main"><div data-zone-name="productSnippet"><div data-zone-name="price">
                    {prices}
                  </div></div></div></main>'''
                self.assertIsNone(self.observe(html, store='yandex_market')['items'][0]['price_text'])


    def test_wb_live_selection_changes_on_the_same_url_before_price_and_gallery(self):
        one = 'https://basket-01.wbbasket.ru/vol1/part1/123/images/big/1.webp'
        two = 'https://basket-01.wbbasket.ru/vol1/part1/123/images/big/2.webp'
        html = f'''<div class="product-page" data-testid="123"><h1>Fixture shirt</h1>
          <div id="variants" data-testid="product-variants" data-variant-id="size-m">
            <div data-variant-dimension="color"><button aria-pressed="true">Синий</button></div>
            <div data-variant-dimension="size">
              <label><input id="medium" type="radio" name="size" checked data-variant-id="size-m">M</label>
              <label><input id="large" type="radio" name="size" data-variant-id="size-l">L</label>
            </div>
          </div>
          <span id="price" class="price-block__final-price" data-variant-id="size-m">999 ₽</span>
          <div id="gallery" class="product-page__gallery" data-variant-id="size-m">
            <img width="20" height="20" src="{one}">
          </div>
        </div>'''
        with self.fixture_context() as context:
            page = context.new_page()
            page.set_content(html)
            args = dict(store='wildberries', kind='product', expectedURL=WB_PRODUCT)
            initial = page.evaluate(self.reader, args)['items'][0]
            self.assertEqual(initial['selected_variant'], {
                'id': 'size-m', 'size': 'M', 'color': 'Синий', 'label': 'Синий / M', 'source': 'visible_dom',
            })
            self.assertEqual((initial['price_variant_id'], initial['image_variant_id']), ('size-m', 'size-m'))
            self.assertEqual(initial['image_urls'], [one])

            # The old checked HTML attribute is deliberately left in place.
            page.evaluate('''() => {
                document.querySelector('#large').checked = true;
                document.querySelector('#variants').dataset.variantId = 'size-l';
            }''')
            switching = page.evaluate(self.reader, args)['items'][0]
            self.assertEqual(switching['url'], initial['url'])
            self.assertEqual(switching['selected_variant']['size'], 'L')
            self.assertIsNone(switching['price_text'])
            self.assertIsNone(switching['price_variant_id'])
            self.assertEqual(switching['image_urls'], [])
            self.assertIsNone(switching['image_variant_id'])

            page.evaluate('''src => {
                const price = document.querySelector('#price');
                price.dataset.variantId = 'size-l';
                price.textContent = '1 199 ₽';
                const gallery = document.querySelector('#gallery');
                gallery.dataset.variantId = 'size-l';
                gallery.querySelector('img').src = src;
            }''', two)
            changed = page.evaluate(self.reader, args)['items'][0]
            self.assertEqual(changed['price_text'], '1 199 ₽')
            self.assertEqual((changed['price_variant_id'], changed['image_variant_id']), ('size-l', 'size-l'))
            self.assertEqual(changed['image_urls'], [two])
            self.assertIsNone(changed['available'])

    def test_ozon_binds_only_active_aspects_of_this_sku_and_matching_widget_price(self):
        price = {'price': '1099 ₽', 'cardPrice': '999 ₽', 'link': '/modal/pdpListOfBanks?product_id=123'}
        for sku in ('123', '456'):
            with self.subTest(sku=sku):
                options = [{'sku': sku, 'link': f'/product/fixture-shirt-{sku}/', 'active': True,
                            'data': {'searchableText': 'Синий'}}]
                aspects = {'aspects': [{'aspectKey': 'Color', 'variants': options}]}
                html = f'''<h1>Fixture shirt</h1>
                  <div id="state-webAspects-fixture" data-state="{escape(json.dumps(aspects))}" data-widget="webAspects">Цвет: Синий</div>
                  <div id="state-webPrice-fixture" data-state="{escape(json.dumps(price))}" data-widget="webPrice">
                    <div>999 ₽ с картой</div><div>1099 ₽ без карты</div>
                  </div>'''
                row = self.observe(html)['items'][0]
                self.assertEqual(row['price_variant_id'], '123' if sku == '123' else None)
                self.assertEqual(row['selected_variant']['color'] if row['selected_variant'] else None,
                                 'Синий' if sku == '123' else None)

    def test_aliexpress_accepts_link_inside_bound_snippet_and_deep_native_price(self):
        wrapped = f'''<div data-type="UniversalSnippet" data-product-id="1005001234567890">
          <a href="{ALI_PRODUCT}">
            <span data-type="PartWrap-Text" title="Fixture cable" style="-webkit-line-clamp:2">Fixture cable</span>
          </a>
          <div data-type="LayoutArea"><span data-type="PartWrap-Text">133 ₽</span></div>
        </div>'''
        card = self.observe('<div>' * 40 + wrapped + '</div>' * 40, 'catalog', 'aliexpress')['items'][0]
        self.assertEqual((card['name'], card['price_text']), ('Fixture cable', '133 ₽'))
        for shipping in ('up to 14 days, from 250 ₽', 'до 14 дней, от 250 ₽'):
            extra = f'<div data-type="LayoutArea"><span data-type="PartWrap-Text">{shipping}</span></div>'
            with_shipping = wrapped.replace('</div>', '</div>' + extra, 1)
            self.assertEqual(self.observe(with_shipping, 'catalog', 'aliexpress')['items'][0]['price_text'], '133 ₽')
            only_shipping = with_shipping.replace('133 ₽', '')
            self.assertIsNone(self.observe(only_shipping, 'catalog', 'aliexpress')['items'][0]['price_text'])
        native = '''<h1>Fixture cable</h1><div data-testid="HazeProductPrice">
          <div class="HazeProductPrice_SnowPrice__blockMain__fixture">133 ₽</div>
        </div>'''
        self.assertEqual(self.observe('<div>' * 40 + native + '</div>' * 40,
                                      store='aliexpress')['items'][0]['price_text'], '133 ₽')
        self.assertEqual(self.observe('<h1>Fixture cable</h1><div data-testid="HazeProductPrice" aria-busy="true">Loading</div>',
                                      store='aliexpress')['error'], 'CATALOG_NOT_READY')

    def test_market_delivery_evidence_is_not_address_or_stock_proof(self):
        html = '''<header><span data-auto="regionName">Москва</span></header>
          <main data-auto="product-page"><h1 data-auto="productCardTitle">Fixture lamp</h1>
            <div data-auto="main"><div data-zone-name="productSnippet"><section data-auto="delivery">
              <p data-auto="minimum-order">Минимальная сумма заказа: 500 ₽</p>
              <div data-auto="delivery-option">
                <span data-auto="delivery-method">Курьером</span>
                <span data-auto="delivery-date">Завтра</span><span data-auto="delivery-price">199 ₽</span>
              </div>
              <div data-auto="delivery-option">
                <span data-auto="delivery-method">В пункт выдачи</span>
                <span data-auto="delivery-date">В пятницу</span><span data-auto="delivery-price">Бесплатно</span>
              </div>
            </section></div></div>
          </main>'''
        result = self.observe(html, store='yandex_market')
        row = result['items'][0]
        self.assertEqual(result['delivery_context']['label'], 'Москва')
        self.assertFalse(result['address_verified'])
        self.assertIsNone(row['available'])
        self.assertEqual(row['delivery']['minimum_order_text'], 'Минимальная сумма заказа: 500 ₽')
        self.assertEqual([(x['fulfillment_mode'], x['when_text'], x['cost_text']) for x in row['delivery']['options']],
                         [('courier', 'Завтра', '199 ₽'), ('pickup', 'В пятницу', 'Бесплатно')])

    def test_catalog_ratings_require_visible_card_bound_rating_slots(self):
        for store, url, attrs in (
            ('ozon', PRODUCT, 'data-testid="product-rating"'),
            ('wildberries', WB_PRODUCT, 'class="product-card__rating"'),
            ('yandex_market', MARKET_PRODUCT, 'data-auto="rating-value"'),
        ):
            with self.subTest(store=store):
                def html(rating):
                    return f'''<div data-auto="searchOrganic"><article data-zone-name="productSnippet">
                      <a data-auto="snippet-link" href="{url}"><span data-auto="snippet-title">Fixture item</span></a>
                      {rating} <span itemprop="reviewCount">2 034 отзыва</span><span>5,0</span>
                    </article></div>'''
                row = self.observe(html(f'<span {attrs}>4,8</span>'), 'catalog', store)['items'][0]
                self.assertEqual(row['rating'], {'value': 4.8, 'count': 2034, 'scope': 'unknown', 'source': 'visible_dom'})
                row = self.observe(html(f'<span hidden {attrs}>4,8</span>'), 'catalog', store)['items'][0]
                self.assertNotIn('rating', row)

    def test_samokat_grid_requires_echo_and_never_concatenates_the_old_price(self):
        url = SAMOKAT_CATALOG + 'search?value=milk'
        card = f'''<a href="{SAMOKAT_PRODUCT}"><div class="ProductCard_root__x">
          <div class="ProductCard_name__x">Milk</div>
          <div class="ProductCard_specification__x"><span>930&nbsp;мл</span></div>
          <div class="ProductCardActions_text__x"><span>
            <span class="ProductCardActions_oldPrice__x">194</span><span>169&nbsp;₽</span>
          </span></div></div></a>'''
        html = f'''<header><input placeholder="Искать в Самокате" value="milk"></header>
          <main>{card.replace("test-milk", "foreign")}
          <div class="InlineSearch_content__x"><div class="responsiveLayout_responsiveGrid__x">
          {card}</div></div></main>'''

        def search(body, target=url):
            return self.observe(body, 'catalog', 'samokat', expectedURL=target, expectedQuery='milk')

        result = search(html)
        self.assertEqual([(x['name'], x['price_text']) for x in result['items']], [('Milk, 930 мл', '169 ₽')])
        self.assertIsNone(search(html.replace('ProductCardActions_oldPrice__x', 'unknown'))['items'][0]['price_text'])
        self.assertEqual(search(html.replace('value="milk"', 'value="other"'))['error'], 'SEARCH_QUERY_UNVERIFIED')
        self.assertEqual(search(html, url + '&value=milk')['error'], 'SEARCH_QUERY_UNVERIFIED')
        self.assertEqual(search(html.replace('InlineSearch_content__x', 'related'))['error'], 'CATALOG_NOT_READY')

    def test_samokat_drawer_excludes_background_and_requires_explicit_nutrition_basis(self):
        html = f'''<link rel="canonical" href="{SAMOKAT_PRODUCT}"><main><h1>Other product</h1></main>
        <div class="ProductDetailsDrawer_content__x">
          <div class="ProductTitle_root__x"><h1>Milk</h1><span>930 мл</span></div>
          <div class="ProductAttribute_title__x">Состав</div><div class="AnimatedDropdownText_content__x">Молоко</div>
          <div class="ProductNutritionsV2_root__x">
            <div class="ProductNutritionsV2_item_active__x">В 100 граммах</div>
            <div class="ProductNutritionsV2_nutrition__x"><span>2.9 г</span><span>Белки</span></div>
          </div></div>'''

        def details(body):
            return self.observe(body, store='samokat', groceryDetails=True)

        result = details(html)
        self.assertEqual(result['items'][0]['name'], 'Milk, 930 мл')
        self.assertEqual(result['ingredients'], 'Молоко')
        self.assertEqual(result['nutrition'], {'basis': 'В 100 граммах', 'protein_g': '2.9'})
        self.assertNotIn('nutrition', details(html.replace('item_active', 'item')))
        self.assertEqual(details(html.replace('test-milk', 'foreign'))['error'], 'CATALOG_NOT_READY')

    def test_samokat_observes_scoped_names_and_prices_but_not_cart_or_cdn(self):
        card = f'''<article data-testid="product-card"><a href="{SAMOKAT_PRODUCT}">
          <span data-testid="product-name">Молоко Fixture</span>
          <span data-testid="product-price">129 ₽</span><del>149 ₽</del>
        </a></article>'''
        cart = '<aside data-testid="cart">' + card.replace('test-milk', 'cart-milk') + '</aside>'
        result = self.observe('<main>' + cart + card + '</main>', 'catalog', 'samokat')
        self.assertEqual([(x['url'], x['name'], x['price_text'], x['image_url']) for x in result['items']],
                         [(SAMOKAT_PRODUCT, 'Молоко Fixture', '129 ₽', None)])
        pdp = f'<main>{cart}<h1>Молоко Fixture</h1><p itemprop="price">129 ₽</p></main>'
        row = self.observe(pdp, store='samokat')['items'][0]
        self.assertEqual((row['sku'], row['price_text'], row['image_urls']), ('/product/test-milk', '129 ₽', []))

    def test_non_ozon_collection_returns_buffered_rows_and_tail_only(self):
        cards = ''.join(f'<article><a href="https://www.wildberries.ru/catalog/{n}/detail.aspx">Fixture shirt {n}</a></article>'
                        for n in range(101, 135))
        result = self.observe(cards, 'catalog', 'wildberries', limit=500, searchCollection=True)
        self.assertEqual(len(result['items']), 34)
        self.assertEqual(result['search_navigation']['tail_sku'], '134')
        self.assertFalse(result['search_navigation']['scan_limited'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
