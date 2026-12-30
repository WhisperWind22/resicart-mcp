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
ALT_OFFER = '12000000000000000002'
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


def row(sku: str = SKU, variant: str = OFFER, *, selected: bool = True, quantity: int = 1,
        price: str = '70,25 ₽', delivery: str = '', removable: bool | None = None) -> str:
    state = 'true' if selected else 'false'
    tick = 'checked' if selected else ''
    if removable is None:
        removable = quantity == 1
    minus = (f'<button type="button" data-testid="productDecrementButton" data-action="decrement:{sku}">−</button>'
             if quantity > 1 else '')
    trash = (f'<button type="button" data-testid="productRemoveButton" data-action="remove:{sku}">×</button>'
             if removable else '')
    shipping = f'''<div class="SnowCartHotProductList_ProductShippingInfo__delivery__x">
      <div class="SnowCartHotProductList_ProductShipping__container__x">{delivery}</div>
    </div>''' if delivery else ''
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
          {minus}{trash}
          <button type="button" data-testid="productIncrementButton" data-action="increment:{sku}">+</button>
        </div>
        {shipping}
      </div>
    </div>'''


FREE = '<span class="SnowCartHotProductList_ProductShipping__greenText__x">free</span>'


def remove_dialog(title: str = 'Remove 1&nbsp;item', *, conflicting: bool = False, mutate: bool = False) -> str:
    return f'''<template id="remove-dialog">
       <div class="red-ali-kit_Modal__overlay__x red-ali-kit_Modal__opened__x"
            style="position:fixed;inset:0;background:white;z-index:99">
         <div class="red-ali-kit_Modal__content__x">
           <h3 class="red-ali-kit_ModalHeader__title__x">{title}</h3>
           <div class="SnowCartContextWidget_RemoveModal__buttonsWrap__x">
             <button type="button" data-action="cancel">Cancel</button>
             <button type="button" data-testid="popupRemove" data-action="confirm">Delete</button>
           </div>
         </div>
       </div>
       {'<div role="dialog">Conflicting dialog</div>' if conflicting else ''}
     </template><script>
       document.addEventListener('click', event => {{
         const button = event.target.closest('button[data-testid=productRemoveButton]');
         if (!button) return;
         const row = button.closest('[data-testid=productContainer]');
         const dialog = document.querySelector('#remove-dialog').content.cloneNode(true);
         dialog.querySelector('[data-testid=popupRemove]').addEventListener('click', () => row.remove());
         {'row.querySelector("[class*=ProductNumAction__quantity]").innerText = "3";' if mutate else ''}
         document.body.append(dialog);
       }});
    </script>'''


def cart(rows: str = '', count: int = 0, extra: str = '') -> str:
    body = f'<div class="SnowCartHotProductList_ProductList__container__x">{rows}</div>' if rows else (
        '<h1 class="SnowCartHotStates_EmptyPage__title__x">There is nothing in the cart</h1>'
        '<div class="SnowCartHotProductList_ProductList__container__x"></div>')
    return shell(f'''<main class="SnowCartHotWrapper_SnowCartHotWrapper__wrapper__x">
      {extra}{body}<button type="button" data-action="checkout">Check out</button>
    </main>''', count)


def product(*, count: int = 1, label: str = 'Add to Cart', extra: str = '', canonical: str = PDP) -> str:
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


def sku_group(name: str, value: str, *choices: str, active_id: str = '', image: bool = False,
              disabled: bool = False, alternates: tuple[tuple[str, str], ...] = ()) -> str:
    base = 'SnowSku_SkuPropertyItem__'
    offers = ((value, active_id), *((label, '') for label in choices), *alternates)
    buttons = []
    for index, (label, variant) in enumerate(offers):
        active = f' {base}optionActive__x' if index == 0 else ''
        attributes = f' data-sku-id="{variant}"' if variant else ''
        if index == 0 and disabled:
            attributes += ' disabled'
        content = f'<span class="{base}optionText__x">{label}</span>'
        if index == 0 and image:
            active += f' {base}optionImage__x'
            content = '<span aria-hidden="true">■</span>'
        buttons.append(f'''<li><button id="SkuPropertyValue-{index}" type="button" data-testid="skuProp"
                         class="{base}option__x{active}"{attributes}>{content}</button></li>''')
    return f'''<div class="{base}skuProp__x">
      <div class="{base}propNameWrap__x">
        <span class="{base}propName__x">{name}:</span><span class="{base}propName__x">{value}</span>
      </div><ul class="{base}optionList__x">{''.join(buttons)}</ul>
    </div>'''


def sku_options(*groups: str) -> str:
    return '<div class="SnowSku_SnowSku__propertyListContainer__x">' + ''.join(groups) + '</div>'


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
        self.load(cart(row(quantity=2) + row('1005000000002', '12000000000000002', selected=False, price='1\u202f234,50 ₽'), 2))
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

    def test_delivery_requires_explicit_free_fee_on_every_row_of_the_basket(self):
        self.load(cart(row(delivery=FREE) + row('2', delivery=FREE), 2))
        before = self.call('inspect')
        self.assertEqual(before['quote'], {'products_minor': 14050, 'total_minor': 14050, 'delivery_minor': 0})
        for second in (row('2'), row('2', selected=False, delivery=FREE), row('2', delivery='from ' + FREE),
                       row('2', delivery=FREE + '<span>75 ₽</span>'),
                       row('2', delivery=FREE.replace('<span ', '<span hidden '))):
            with self.subTest(second=second):
                self.load(cart(row(delivery=FREE) + second, 2))
                after = self.call('inspect')
                self.assertEqual(after['quote'], {'products_minor': 14050, 'total_minor': 14050})
                self.assertNotEqual(after['fingerprint'], before['fingerprint'])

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
            cart(row(quantity=10) + row('2'), 2),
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

    def test_decrement_requires_matching_context_and_quantity_above_one(self):
        self.load(cart(row(quantity=2) + row('2'), 2))
        before = self.call('inspect')
        command = {'sku': SKU, 'account': before['account'], 'fingerprint': before['fingerprint']}
        self.assertEqual(self.call('decrement', **{**command, 'account': 'other'}), REFUSED)
        self.assertEqual(self.call('decrement', **command, notAfter=0), REFUSED)
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.call('decrement', **command, remaining_minor=0), {'clicked': True})
        self.assertEqual(self.actions(), [f'decrement:{SKU}'])

        self.load(cart(row().replace('productRemoveButton', 'productDecrementButton'), 1))
        floor = self.call('inspect')
        self.assertEqual(self.call('decrement', sku=SKU, account=floor['account'],
                                   fingerprint=floor['fingerprint']), REFUSED)
        self.assertEqual(self.actions(), [])

    def test_remove_confirms_one_row_and_leaves_other_rows(self):
        self.load(cart(row(quantity=3, removable=True) + row('2'), 2, remove_dialog()))
        before = self.call('inspect')
        self.assertEqual(self.call('remove', sku=SKU, account=before['account'],
                                   fingerprint=before['fingerprint'], remaining_minor=0), {'clicked': True})
        self.assertEqual(self.actions(), [f'remove:{SKU}', 'confirm'])
        self.assertEqual(self.page.locator('[data-testid=productImageLink]').get_attribute('href'),
                         f'/item/2.html?sku_id={OFFER}')

    def test_remove_never_confirms_ambiguous_or_changed_cart(self):
        cases = (
            (row(), remove_dialog('Remove 2 items'), [f'remove:{SKU}']),
            (row(), remove_dialog(conflicting=True), [f'remove:{SKU}']),
            (row(), remove_dialog(mutate=True), [f'remove:{SKU}']),
            (row(), '', [f'remove:{SKU}']),
            (row(quantity=2), '<button type="button" data-testid="productRemoveButton">Global delete</button>', []),
        )
        for rows, extra, actions in cases:
            with self.subTest(extra=extra):
                self.load(cart(rows, 1, extra))
                before = self.call('inspect')
                self.assertEqual(self.call('remove', sku=SKU, account=before['account'],
                                           fingerprint='stale'), REFUSED)
                self.assertEqual(self.actions(), [])
                self.assertEqual(self.call('remove', sku=SKU, account=before['account'],
                                           fingerprint=before['fingerprint']), REFUSED)
                self.assertEqual(self.actions(), actions)
                self.assertEqual(self.page.locator('[data-testid=productContainer]').count(), 1)

    def test_add_proves_canonical_offer_and_never_clicks_sticky_or_buy_now(self):
        self.load(cart(row(quantity=2), 1))
        account = self.call('inspect')['account']
        params = {'sku': SKU, 'account': account, 'url': PDP, 'quantity': 1, 'previousQuantity': 2, 'previousLines': 1}
        self.load(product(), PDP + '?sku_id=' + OFFER)
        self.assertEqual(self.call('add', **params, remaining_minor=7024), LIMIT)
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.call('add', **params, remaining_minor=7025), {
            'clicked': True, 'title': 'Stationery 1', 'variant': OFFER, 'unit_minor': 7025})
        self.assertEqual(self.actions(), ['add'])

    def test_variants_read_only_after_canonical_offer_hydrates(self):
        options = sku_options(sku_group('Color', 'White', image=True), sku_group('Size', 'Large', 'Small'))
        self.load(product(extra=options).replace('alt="Synthetic account"', 'alt=""'), PDP)
        result = self.page.evaluate(f'''async command=>{{
          setTimeout(()=>history.replaceState(null, '', '?sku_id={OFFER}'), 30);
          return ({RUN})(command);
        }}''', {'op': 'variants', 'store': 'aliexpress', 'sku': SKU, 'url': PDP})
        self.assertEqual(result, {
            'variants': [{'id': OFFER, 'label': 'White / Large'}], 'selected_id': OFFER})
        self.assertEqual(self.actions(), [])
        self.load(product(), PDP + '?sku_id=' + OFFER)
        self.assertEqual(self.call('variants', sku=SKU, url=PDP), {
            'variants': [{'id': OFFER, 'label': 'Единственный вариант'}], 'selected_id': OFFER})
        self.assertEqual(self.actions(), [])

    def test_variants_only_returns_proven_complete_native_ids(self):
        options = sku_options(sku_group('Size', 'Large', 'Medium', active_id=OFFER,
                                        alternates=(('Small', ALT_OFFER),)))
        other_product = f'<div data-sku-id="92">Recommended item with {7025} ₽</div>'
        self.load(product(extra=options + other_product), PDP + '?sku_id=' + OFFER)
        self.assertEqual(self.call('variants', sku=SKU, url=PDP, variant_id=OFFER), {
            'variants': [{'id': OFFER, 'label': 'Large'}, {'id': ALT_OFFER, 'label': 'Small'}], 'selected_id': OFFER})
        for wrong in (ALT_OFFER, 42, '0', '9' * 21):
            with self.subTest(wrong=wrong):
                self.assertEqual(self.call('variants', sku=SKU, url=PDP, variant_id=wrong), REFUSED)
        self.assertEqual(self.call('variants', sku=SKU, url=PDP, notAfter=0), REFUSED)
        self.assertEqual(self.actions(), [])

    def test_explicit_add_uses_only_verified_selected_variant(self):
        self.load(cart(row(), 1))
        params = {'sku': SKU, 'account': self.call('inspect')['account'], 'url': PDP,
                  'quantity': 1, 'previousQuantity': 1, 'previousLines': 1, 'remaining_minor': 7025}
        path = PDP + '?sku_id=' + ALT_OFFER
        self.load(product(extra=sku_options(sku_group('Size', 'Small', 'Large', active_id=ALT_OFFER))), path)
        self.assertEqual(self.call('add', **params), REFUSED)
        self.assertEqual(self.call('add', **params, variant_id=OFFER), REFUSED)
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.call('add', **params, variant_id=ALT_OFFER), {
            'clicked': True, 'title': 'Stationery 1', 'variant': ALT_OFFER, 'unit_minor': 7025})
        self.assertEqual(self.actions(), ['add'])

    def test_add_refuses_mismatched_unavailable_or_stale_native_selection(self):
        self.load(cart(row(), 1))
        params = {'sku': SKU, 'account': self.call('inspect')['account'], 'url': PDP, 'variant_id': OFFER,
                  'quantity': 1, 'previousQuantity': 1, 'previousLines': 1, 'remaining_minor': 7025}
        path = PDP + '?sku_id=' + OFFER
        group = sku_group('Size', 'Large', 'Small', active_id=OFFER)
        for bad in (group.replace(f'data-sku-id="{OFFER}"', f'data-sku-id="{ALT_OFFER}"'),
                    group.replace('>Large</span>', '>Stale label</span>', 1),
                    group.replace('option__x"', 'option__x SnowSku_SkuPropertyItem__optionActive__x"'),
                    sku_group('Size', 'Large', 'Small', active_id=OFFER, disabled=True)):
            self.load(product(extra=sku_options(bad)), path)
            self.assertEqual(self.call('add', **params), REFUSED)
            self.assertEqual(self.actions(), [])
        for change in (f"history.replaceState(null, '', '?sku_id={ALT_OFFER}')",
                       "document.querySelector('[data-testid=skuProp]').setAttribute('aria-disabled','true')",
                       "document.querySelector('[data-testid=HazeProductPrice] span').innerText = '80 ₽'"):
            with self.subTest(change=change):
                self.load(product(extra=sku_options(group)), path)
                result = self.page.evaluate(f'''async command=>{{
                  setTimeout(()=>{{{change};}}, 30);
                  return ({RUN})(command);
                }}''', {'op': 'add', 'store': 'aliexpress', **params})
                self.assertEqual(result, REFUSED)
                self.assertEqual(self.actions(), [])

    def test_add_rejects_ambiguous_product_or_changed_context(self):
        self.load(cart())
        params = {'sku': SKU, 'account': self.call('inspect')['account'], 'url': PDP,
                 'quantity': 1, 'previousQuantity': 2, 'previousLines': 1, 'remaining_minor': 7025}
        url = PDP + '?sku_id=' + OFFER
        cases = [
            (product(count=2), url),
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
