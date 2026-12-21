#!/usr/bin/env python3
"""Optional real-DOM checks on synthetic pages; no live merchant requests or profile."""
import json
import unittest
from browser_test_support import extension_root, launch_options, require_playwright

require_playwright()
from playwright.sync_api import sync_playwright


EXT = extension_root()
PRODUCT = 'https://www.ozon.ru/product/fixture-shirt-123/'
SEARCH = 'https://www.ozon.ru/search/?text=shirt'
MARKET_PRODUCT = 'https://market.yandex.ru/card/fixture-lamp/103600000001'
MARKET_SEARCH = 'https://market.yandex.ru/search?text=lamp'


class ProductAccuracyDOMTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(**launch_options(cls.pw))
        cls.reader = (EXT / 'page-reader.mjs').read_text(encoding='utf-8').replace(
            'export function readPage', 'function readPage', 1,
        )

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def observe(self, html, kind='product', store='ozon'):
        context = self.browser.new_context(service_workers='block')
        context.route('**/*', lambda route: route.abort())
        try:
            page = context.new_page()
            page.route('**/*', lambda route: route.abort())
            page.set_content('<html><body>' + html + '</body></html>')
            before = page.content()
            product, search = (MARKET_PRODUCT, MARKET_SEARCH) if store == 'yandex_market' else (PRODUCT, SEARCH)
            result = page.evaluate(
                '(args)=>{const location={href:args.expectedURL};' + self.reader + ';return readPage(args)}',
                dict(store=store, kind=kind, limit=10, expectedURL=product if kind == 'product' else search),
            )
            self.assertEqual(page.content(), before)
            return result
        finally:
            context.close()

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


if __name__ == '__main__':
    unittest.main(verbosity=2)
