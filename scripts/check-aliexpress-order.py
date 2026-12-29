#!/usr/bin/env python3
"""Exercise the serialized AliExpress cart page in an isolated Chromium context."""
from __future__ import annotations

import re
import unittest

from browser_test_support import ChromiumTestCase, extension_root

ORIGIN = 'https://aliexpress.ru'
CART = ORIGIN + '/cart'
PDP = ORIGIN + '/item/1005000000001.html'
SKU = '1005000000001'
OFFER = '12000000000000001'
AVATAR = 'https://sc02.alicdn.com/synthetic/account.svg'
SOURCE = (extension_root() / 'aliexpress-order-page.mjs').read_text(encoding='utf-8')
CALL = SOURCE.replace('export async function aliexpressOrderPage', 'async function aliexpressOrderPage', 1)
RUN = f'async command=>{{{CALL}\nreturn aliexpressOrderPage({{notAfter:Date.now()+350,...command}});}}'
REFUSED = {'clicked': False, 'error': 'ORDER_PAGE_UNAVAILABLE'}
LIMIT = {'clicked': False, 'error': 'ORDER_LIMIT_EXCEEDED'}


def shell(body: str, count: int = 0, head: str = '') -> str:
    badge = f'<span class="RedHeaderNavigationItem_RedHeaderNavigationItem__amount__x">{count}</span>' if count else ''
    return f'''<!doctype html><html lang="en"><head><meta charset="utf-8">{head}</head><body>
      <header><a href="/account" class="RedHeaderProfileItem_RedHeaderProfileItem__link__x">
        <img class="RedHeaderProfileItem_RedHeaderProfileItem__image__x" src="{AVATAR}" width="12" height="12" alt="Synthetic account">
      </a><a class="RedHeaderNavigationItem_RedHeaderNavigationItem__link__x" href="/cart">Cart {badge}</a></header>
      {body}<script>
        window.actions = [];
        document.addEventListener('click', event => {{
          const button = event.target.closest('button');
          if (button) window.actions.push(button.dataset.action ?? 'unexpected');
        }});
      </script></body></html>'''


def row(sku: str = SKU, variant: str = OFFER, *, selected: bool = True, quantity: int = 1, price: str = '70,25 ₽') -> str:
    state = 'true' if selected else 'false'
    tick = 'checked' if selected else ''
    return f'''<div data-testid="productContainer">
      <button type="button" data-testid="productSelect" data-checkbox-checked="{state}" data-action="select:{sku}">
        <input type="checkbox" {tick}>
      </button>
      <a data-testid="productImageLink" href="/item/{sku}.html?sku_id={variant}">Product image</a>
      <div data-testid="product">
        <span class="SnowCartHotProductList_ProductDescription__title__x">Stationery {sku[-1]}</span>
        <span class="SnowCartHotProductList_ProductPrice__formattedPrice__x">{price}</span>
        <div class="SnowCartHotProductList_ProductNumAction__block__x">
          <span class="SnowCartHotProductList_ProductNumAction__quantity__x">{quantity}</span>
          <button type="button" data-testid="productIncrementButton" data-action="increment:{sku}">+</button>
        </div>
      </div>
    </div>'''


def cart(rows: str = '', count: int = 0, extra: str = '') -> str:
    body = f'<div class="SnowCartHotProductList_ProductList__container__x">{rows}</div>' if rows else (
        '<h1 class="SnowCartHotStates_EmptyPage__title__x">There is nothing in the cart</h1>'
        '<div class="SnowCartHotProductList_ProductList__container__x"></div>')
    return shell(f'''<main class="SnowCartHotWrapper_SnowCartHotWrapper__wrapper__x">
      {extra}{body}<button type="button" data-action="checkout">Check out</button>
    </main>''', count)


def product(*, count: int = 2, label: str = 'Add to Cart', extra: str = '', canonical: str = PDP) -> str:
    button = 'button type="button" data-testid="toCartBtn" class="HazeProductButtons_HazePriceButton__toCartButton__x"'
    base = 'HazeProductButtons_HazeProductButtons__wrap__x HazeProductButtons_HazeProductButtons__pc__x'
    return shell(f'''<main>
      <h1 class="HazeProductDescription_HazeProductDescription__name__x">Stationery 1</h1>
      <section data-testid="HazeProductPrice"><span class="HazeProductPrice_SnowPrice__mainS__x">70.25 ₽</span></section>
      <div class="{base} HazeProductButtons_HazeProductButtons__stickyOfferPlaced__x">
        <{button} data-action="sticky">Add to Cart</button>
      </div>
      <div class="{base}"><{button} data-action="add">{label}</button>
        <button type="button" data-action="checkout">Buy now</button></div>
      {extra}
    </main>''', count, f'<link rel="canonical" href="{canonical}">')


class AliExpressOrderTest(ChromiumTestCase):
    def setUp(self):
        self.context = self.fixture_context()
        self.addCleanup(self.context.close)
        self.context.route(AVATAR, lambda route: route.fulfill(
            content_type='image/svg+xml', body='<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"/>'))
        self.page = self.context.new_page()

    def load(self, body: str, url: str = CART):
        self.page.goto('about:blank')
        path = re.compile(r'^' + re.escape(url.split('#', 1)[0]) + r'$')
        self.page.route(path, lambda route: route.fulfill(content_type='text/html', body=body), times=1)
        self.page.goto(url)

    def call(self, op: str, **data):
        return self.page.evaluate(RUN, {'store': 'aliexpress', 'op': op, **data})

    def actions(self):
        return self.page.evaluate('window.actions')

    def test_complete_cart_budget_and_selected_state(self):
        self.load(cart(row(quantity=2) + row('1005000000002', '12000000000000002', selected=False, price='1\u202f234,50 ₽'), 3))
        before = self.call('inspect')
        self.assertEqual(before['quote'], {'products_minor': 137500, 'total_minor': 137500})
        self.assertEqual([line['variant'] for line in before['lines']], [f'{OFFER}:selected', '12000000000000002:unselected'])
        self.assertEqual(before['lines'][0]['quantity'], 2)
        self.page.evaluate('''()=>{
          const control = document.querySelector('[data-checkbox-checked=false]');
          control.dataset.checkboxChecked = 'true';
          control.querySelector('input').checked = true;
        }''')
        after = self.call('inspect')
        self.assertEqual(after['quote'], before['quote'])
        self.assertNotEqual(after['fingerprint'], before['fingerprint'])
        self.assertEqual(self.call('increment', sku=SKU, account=before['account'], fingerprint=before['fingerprint'],
                                   remaining_minor=7025), REFUSED)
        self.assertEqual(self.actions(), [])

    def test_empty_requires_authenticated_account_and_zero_badge(self):
        self.load(cart())
        empty = self.call('inspect')
        self.assertTrue(empty['empty'])
        self.assertIsNone(empty['quote'])
        self.assertRegex(empty['account'], r'^[a-f0-9]{64}$')
        self.load(cart(count=1))
        self.assertEqual(self.call('inspect'), REFUSED)
        self.load(cart().replace('src="' + AVATAR + '"', 'src="/broken"'))
        self.assertEqual(self.call('inspect'), REFUSED)

    def test_refuses_incomplete_ambiguous_or_oversize_cart(self):
        cases = (
            cart(row(), 2),
            cart(row(), 1, '<button class="SnowCartOtherCartsLinks_CartInformer__wrapper__x">You have 1 product</button>'),
            cart(row() + row(variant='999'), 2),
            cart(row(quantity=10) + row('2'), 11),
            cart(''.join(row(str(i)) for i in range(1, 7)), 6),
            cart(row(price='70–90 ₽'), 1),
            cart(row().replace('data-checkbox-checked="true"', 'data-checkbox-checked="false"'), 1),
        )
        for index, body in enumerate(cases):
            with self.subTest(index=index):
                self.load(body)
                self.assertEqual(self.call('inspect'), REFUSED)
                self.assertEqual(self.actions(), [])

    def test_increment_exact_fingerprint_budget_and_control(self):
        self.load(cart(row() + row('1005000000002', '888', selected=False), 2))
        before = self.call('inspect')
        command = {'sku': SKU, 'account': before['account'], 'fingerprint': before['fingerprint']}
        self.assertEqual(self.call('increment', **command, remaining_minor=7024), LIMIT)
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.call('increment', **command, remaining_minor=7025), {'clicked': True})
        self.assertEqual(self.actions(), [f'increment:{SKU}'])

    def test_increment_does_not_click_covered_or_duplicate_control(self):
        style = '<div style="position:fixed;inset:0;z-index:999"></div>'
        for body in (cart(row(), 1, style), cart(row().replace('</button>\n        </div>',
                     '</button><button type="button" data-testid="productIncrementButton">+</button></div>'), 1)):
            self.load(body)
            before = self.call('inspect')
            self.assertEqual(self.call('increment', sku=SKU, account=before['account'], fingerprint=before['fingerprint'],
                                       remaining_minor=7025), REFUSED)
            self.assertEqual(self.actions(), [])

    def test_add_proves_canonical_offer_and_never_clicks_sticky_or_buy_now(self):
        self.load(cart(row(quantity=2), 2))
        account = self.call('inspect')['account']
        params = {'sku': SKU, 'account': account, 'url': PDP, 'quantity': 1, 'previousQuantity': 2}
        self.load(product(), PDP + '?sku_id=' + OFFER)
        self.assertEqual(self.call('add', **params, remaining_minor=7024), LIMIT)
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.call('add', **params, remaining_minor=7025), {
            'clicked': True, 'title': 'Stationery 1', 'variant': OFFER, 'unit_minor': 7025})
        self.assertEqual(self.actions(), ['add'])

    def test_add_rejects_ambiguous_product_or_changed_context(self):
        self.load(cart())
        params = {'sku': SKU, 'account': self.call('inspect')['account'], 'url': PDP,
                  'quantity': 1, 'previousQuantity': 2, 'remaining_minor': 7025}
        url = PDP + '?sku_id=' + OFFER
        cases = [
            (product(count=3), url),
            (product(label='Add to Combo cart'), url),
            (product(extra='<button data-testid="skuProp">Another size</button>'), url),
            (product(canonical=ORIGIN + '/item/2.html'), url),
            (product(), url + '&sku_id=999'),
            (product(), url + '#offer'),
            (product().replace('Synthetic account', 'Another account'), url),
        ]
        for index, (body, path) in enumerate(cases):
            with self.subTest(index=index):
                self.load(body, path)
                self.assertEqual(self.call('add', **params), REFUSED)
                self.assertEqual(self.actions(), [])


if __name__ == '__main__':
    unittest.main()
