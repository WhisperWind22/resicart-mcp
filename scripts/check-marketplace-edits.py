#!/usr/bin/env python3
"""Offline Chromium fixtures for targeted Wildberries and Market cart edits."""
import html
import json
import unittest

from browser_test_support import ChromiumTestCase, extension_root

WB = 'wildberries'
MARKET = 'yandex_market'
ORIGINS = {WB: 'https://www.wildberries.ru', MARKET: 'https://market.yandex.ru'}
PATHS = {WB: '/lk/basket', MARKET: '/my/cart'}
REFUSED = {'clicked': False, 'error': 'ORDER_PAGE_UNAVAILABLE'}
LIMIT = {'clicked': False, 'error': 'ORDER_LIMIT_EXCEEDED'}
SOURCE = (extension_root() / 'marketplace-order-page.mjs').read_text(encoding='utf-8')
EVALUATE = '(args)=>{' + SOURCE.replace('export async function', 'async function', 1) + '''
 const {fixtureTimeoutMs=3000,...command}=args;
 return marketplaceOrderPage({notAfter:Date.now()+fixtureTimeoutMs,...command});
}'''
TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.57 1h2.86q.39 0 .7.02"/></svg>'


def control(action, content, attrs=''):
    return f'<button type="button" data-action="{action}" {attrs}>{content}</button>'


def wb_row(sku, quantity):
    variant = int(sku) + 100
    return f'''<article class="j-b-basket-item" data-basket-item-id="{variant}" data-fixture-sku="{sku}">
      <a class="goodInfoTitle--fixture" href="/catalog/{sku}/detail.aspx?size={variant}">
        <span class="goodInfoName--fixture">Тестовая позиция {sku}</span>
      </a>
      <span class="goodInfoSize--fixture">Размер 50</span>
      <div class="mo-input-count">
        {control('minus', '−', 'class="mo-input-count__action_start"')}
        <input type="text" value="{quantity}">
        {control('plus', '+', 'class="mo-input-count__action_end"')}
      </div>
      <span class="listItemPriceFinal--fixture">{quantity * 83} ₽</span>
      <div class="basketItemControls--fixture">
        {control('wishlist', 'Сохранить')}
        {control('trash', TRASH)}
      </div>
    </article>'''


def market_row(sku, quantity):
    variant = f'offer_{sku}'
    data = html.escape(json.dumps({'wareId': variant, 'price': 101, 'currency': 'RUR', 'isAvailable': True}), quote=True)
    return f'''<article data-auto="cartItem-{sku}" data-fixture-sku="{sku}">
      <input type="checkbox" checked aria-label="Отметить товар">
      <div data-zone-name="productSnippet" data-zone-data="{data}">
        <a data-auto="galleryLink" href="/card/testovaya-pozitsiya/{sku}?do-waremd5={variant}">Товар</a>
        <span data-auto="snippet-title">Тестовая позиция {sku}</span>
        <span aria-hidden="true"><span data-auto="snippet-price-current">100 ₽</span></span>
      </div>
      <div data-zone-name="amountSelect">
        {control('minus', '−', 'title="Уменьшить"')}
        <input type="number" value="{quantity}">
        {control('plus', '+', 'title="Увеличить"')}
      </div>
    </article>'''


def cart(store, items, delivery='', displayed_shipping=0):
    count = sum(q for _, q in items)
    if store == WB:
        rows = ''.join(wb_row(*item) for item in items)
        return f'''<header>
          <a href="/lk" data-testid="profile">Профиль</a>
          <button type="button" data-testid="geo-delivery-points-popup-open">Тестовый пункт</button>
          <div id="profile-popup" hidden>
            <span data-testid="profileName">Тестовый профиль</span><span data-testid="logout">Выйти</span>
          </div>
          <div data-testid="basket-header"><b class="navbar-pc__notify">{count + 1}</b></div>
        </header>
        <main><div class="basket-page is-login">
          <div class="tabsMenu--fixture">
            <div data-testid="basket-tab-main" class="selected--fixture"><div class="tabHeader--fixture">
              <span class="tabTitle--fixture">Магазин</span> <b class="tabCounter--fixture" id="active">{count}</b>
            </div></div>
            <div data-testid="basket-tab-external" id="external"><div class="tabHeader--fixture">
              <span class="tabTitle--fixture">Другой магазин</span> <b class="tabCounter--fixture">1</b>
            </div></div>
          </div>
          <form class="basketForm--fixture"><div class="basketItemsInStockList--fixture">{rows}</div></form>
          {control('global-trash', TRASH)}
          <div class="basketSummary--fixture">{delivery}
            {control('checkout', f'К оформлению {count * 83 + displayed_shipping} ₽', 'data-testid="basket-checkout-button"')}
          </div>
        </div></main>'''
    rows = ''.join(market_row(*item) for item in items)
    return f'''<header><div data-zone-name="profile">
      <img src="https://avatars.mds.yandex.net/get-yapic/12345/test-profile/islands-middle" alt="">
    </div></header>
    <main>{rows}
      {control('global-trash', 'Удалить все')}
      <div id="summary-lines">
        <div data-auto="summaryLine" id="goods"><span>{count} товар</span> <span>{count * 101} ₽</span></div>
        {delivery}
      </div>
      <div data-auto="total-price">{count * 100 + displayed_shipping} ₽</div>
      <div data-auto="total-price-without-card">{count * 101 + displayed_shipping} ₽</div>
      <div data-zone-name="checkoutButton">{control('checkout', 'Перейти к оформлению')}</div>
    </main>'''


WB_PRODUCT = '/catalog/123/detail.aspx'
MARKET_PRODUCT = '/card/testovaya-pozitsiya/123'
MARKET_OFFER = 'fixture_0123456789-xYZ'


def wb_product(selected=None, *, sizes=True):
    query = f'?size={selected}' if selected else ''
    buttons = ''
    if sizes:
        buttons = '<div class="sizesWrap--fixture">'
        for variant, label in (('222', '48'), ('223', '50')):
            active = ' sizeActive--fixture' if variant == selected else ''
            buttons += (f'<button type="button" class="sizesListButton--fixture{active}" data-action="size">'
                        f'<span class="sizesListSize--fixture">{label}</span></button>')
        buttons += '</div>'
    color = ('<div class="product-colors-container"><a data-action="color" '
             'href="/catalog/456/detail.aspx">Красный</a></div>') if sizes else ''
    return f'''<main><article class="product-page" data-testid="123">
      <a data-testid="product-header-reviews" href="/catalog/123/feedbacks{query}">Отзывы</a>
      <a data-testid="product-header-questions" href="/catalog/123/questions{query}">Вопросы</a>
      <span data-testid="cardId">123</span><div class="productHeaderWrap--fixture"><h2>Тестовый товар</h2></div>
      <div class="sizesAndColors--fixture" style="min-height:8px">{color}{buttons}</div>
      <span data-testid="product-price-final">83 ₽</span>
      {control('add', 'В корзину', 'data-testid="add-to-basket-button" aria-label="Добавить в корзину"')}
    </article></main>'''


def market_product(offer=MARKET_OFFER):
    data = html.escape(json.dumps({'wareId': offer, 'price': 101, 'isAvailable': True}), quote=True)
    return f'''<link rel="canonical" href="{MARKET_PRODUCT}"><main data-auto="product-page">
      <h1 data-auto="productCardTitle">Тестовый товар</h1>
      <div data-zone-name="productSnippet" data-zone-data="{data}">
        <span data-auto="snippet-price-current">100 ₽</span>
        <div data-auto="default-offer-actions">
          {control('checkout', 'Купить сейчас')}
          {control('add', 'В корзину', 'data-auto="cartButton"')}
        </div>
        <div data-auto="sticky-offer"><div data-auto="default-offer-actions">
          {control('sticky-add', 'В корзину', 'data-auto="cartButton"')}
        </div></div>
      </div>
    </main>'''


FIXTURE_SCRIPT = '''
const wb = location.hostname === 'www.wildberries.ru';
const profile = document.querySelector('[data-testid=profile]');
if (profile) {
  const popup = document.querySelector('#profile-popup');
  profile.addEventListener('mouseover', () => {popup.hidden=false});
  profile.addEventListener('mouseout', () => {popup.hidden=true});
}
window.actions = [];
document.addEventListener('click', e => {
  const button=e.target.closest('[data-action]');
  if (!button) return;
  const action=button.dataset.action,row=button.closest('[data-fixture-sku]');
  window.actions.push([row?.dataset.fixtureSku??null,action]);
  if (!row) return;
  const input=row.querySelector('.mo-input-count input,[data-zone-name=amountSelect] input');
  const qty=Number(input.value);
  if (action==='trash'||action==='minus'&&qty===1) row.remove();
  else if (action==='plus'||action==='minus') {
    const next=qty+(action==='plus'?1:-1);
    input.value=String(next); input.setAttribute('value',String(next));
    if (wb) row.querySelector('[class*="listItemPriceFinal--"]').innerText=`${83*next} ₽`;
  }
  const count=[...document.querySelectorAll('[data-fixture-sku] input[value]')].reduce((sum,n)=>sum+Number(n.value),0);
  if (wb) {
    document.querySelector('#active').innerText=String(count);
    document.querySelector('.navbar-pc__notify').innerText=String(count+1);
    document.querySelector('[data-action=checkout]').innerText=`К оформлению ${83*count} ₽`;
  } else {
    document.querySelector('#goods').innerText=`${count} товар ${101*count} ₽`;
    document.querySelector('[data-auto=total-price]').innerText=`${100*count} ₽`;
    document.querySelector('[data-auto=total-price-without-card]').innerText=`${101*count} ₽`;
  }
});
'''


class MarketplaceEditsTest(ChromiumTestCase):
    def setUp(self):
        self.context = self.fixture_context()
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()

    def load(self, store, items=(('123', 1), ('456', 1)), delivery='', displayed_shipping=0):
        self.load_page(store, PATHS[store], cart(store, items, delivery, displayed_shipping))

    def load_product(self, store, body, *, query='', signed_in=False):
        path = WB_PRODUCT if store == WB else MARKET_PRODUCT
        header = cart(store, (('123', 1),)).split('<main>', 1)[0] if signed_in else ''
        self.load_page(store, path + query, header + body)
        return {'sku': '123', 'url': ORIGINS[store] + path}

    def load_page(self, store, path, content):
        self.store = store
        address = ORIGINS[store] + path
        body = f'''<!doctype html><meta charset="utf-8"><style>
        img, svg {{ width:18px; height:18px; }} input:not([type=checkbox]) {{ width:3em; }}
        article {{ margin:10px; }} header {{ display:flex; gap:1em; }}
        </style>{content}<script>{FIXTURE_SCRIPT}</script>'''
        self.context.unroute(address)
        self.context.route(address, lambda route: route.fulfill(content_type='text/html', body=body))
        self.page.goto(address, wait_until='load')

    def execute(self, op='inspect', **options):
        return self.page.evaluate(EVALUATE, {'store': self.store, 'op': op, **options})

    def inspect_quantities(self, expected):
        result = self.execute()
        self.assertEqual({line['sku']: line['quantity'] for line in result['lines']}, expected)
        return {'account': result['account'], 'fingerprint': result['fingerprint'], 'sku': '123'}

    def test_wb_variants_read_exact_size_without_touching_color_or_size_controls(self):
        item = self.load_product(WB, wb_product())
        self.assertEqual(self.execute('variants', **item), {'variants': [], 'selected_id': None})
        self.assertEqual(self.page.evaluate('window.actions'), [])

        item = self.load_product(WB, wb_product('223'), query='?size=223')
        self.assertEqual(self.execute('variants', **item, variant_id='223'), {
            'variants': [{'id': '223', 'label': '50'}], 'selected_id': '223',
        })
        for changes in ({'variant_id': '222'}, {'sku': '456'}, {'notAfter': 0},
                        {'url': item['url'] + '?size=223'}):
            self.assertEqual(self.execute('variants', **(item | changes)), REFUSED)
        self.page.locator('.sizeActive--fixture').evaluate('(n) => n.classList.remove("sizeActive--fixture")')
        self.assertEqual(self.execute('variants', **item, variant_id='223', fixtureTimeoutMs=150), REFUSED)
        self.assertEqual(self.page.evaluate('window.actions'), [])

        only = '9999999999999999'
        item = self.load_product(WB, wb_product(only, sizes=False))
        self.assertEqual(self.execute('variants', **item), {
            'variants': [{'id': only, 'label': 'Единственный вариант'}], 'selected_id': only,
        })

    def test_wb_add_requires_explicit_size_and_fresh_selection(self):
        self.load(WB, (('123', 1),))
        account = self.execute()['account']
        args = {'account': account, 'previousQuantity': 1, 'external_count': 1,
                'quantity': 1, 'remaining_minor': 8300, 'fixtureTimeoutMs': 150}
        item = self.load_product(WB, wb_product('222'), query='?size=223', signed_in=True)
        self.assertEqual(self.execute('add', **item, **args, variant_id='223'), REFUSED)
        self.assertEqual(self.page.evaluate('window.actions'), [])

        item = self.load_product(WB, wb_product('223'), query='?size=223', signed_in=True)
        for changes in ({}, {'variant_id': '222'}, {'variant_id': '223', 'account': 'wrong'},
                        {'variant_id': '223', 'notAfter': 0}):
            self.assertEqual(self.execute('add', **item, **(args | changes)), REFUSED)
        self.assertEqual(self.execute('add', **item, **(args | {'remaining_minor': 8299}),
                                      variant_id='223'), LIMIT)
        size = self.page.locator('.sizeActive--fixture')
        size.evaluate('(n) => {n.disabled=true}')
        self.assertEqual(self.execute('add', **item, **args, variant_id='223'), REFUSED)
        self.assertEqual(self.page.evaluate('window.actions'), [])
        size.evaluate('(n) => {n.disabled=false}')
        result = self.execute('add', **item, **(args | {'fixtureTimeoutMs': 3000}), variant_id='223')
        self.assertEqual(result, {'clicked': True, 'variant': '223', 'title': 'Тестовый товар', 'unit_minor': 8300})
        self.assertEqual(self.page.evaluate('window.actions'), [[None, 'add']])

    def test_market_uses_only_current_exact_offer_and_refuses_a_stale_offer(self):
        query = '?do-waremd5=' + MARKET_OFFER
        item = self.load_product(MARKET, market_product(), query=query)
        self.assertEqual(self.execute('variants', **item, variant_id=MARKET_OFFER), {
            'variants': [{'id': MARKET_OFFER, 'label': 'Текущее предложение'}], 'selected_id': MARKET_OFFER,
        })
        self.assertEqual(self.page.evaluate('window.actions'), [])

        self.load(MARKET, (('123', 1),))
        account = self.execute()['account']
        args = {'account': account, 'quantity': 1, 'remaining_minor': 10100, 'variant_id': MARKET_OFFER}
        for body, search in ((market_product('Z' * 22), query),
                             (market_product(), query + '&do-waremd5=' + MARKET_OFFER)):
            item = self.load_product(MARKET, body, query=search, signed_in=True)
            self.assertEqual(self.execute('variants', **item, fixtureTimeoutMs=150), REFUSED)
            self.assertEqual(self.execute('add', **item, **args, fixtureTimeoutMs=150), REFUSED)
            self.assertEqual(self.page.evaluate('window.actions'), [])

        item = self.load_product(MARKET, market_product(), query=query, signed_in=True)
        result = self.execute('add', **item, **args)
        self.assertEqual(result, {'clicked': True, 'variant': MARKET_OFFER, 'title': 'Тестовый товар', 'unit_minor': 10100})
        self.assertEqual(self.page.evaluate('window.actions'), [[None, 'add']])

    def test_cart_rejects_a_mismatching_or_duplicate_variant_in_product_link(self):
        for store, selector, query in (
            (WB, 'a.goodInfoTitle--fixture', '?size=222'),
            (MARKET, 'a[data-auto=galleryLink]', '?do-waremd5=offer_123&do-waremd5=other'),
        ):
            with self.subTest(store=store):
                self.load(store, (('123', 1),))
                expected = '223' if store == WB else 'offer_123'
                self.assertEqual(self.execute()['lines'][0]['variant'], expected)
                self.page.locator(selector).evaluate('(n, search) => {n.search=search}', query)
                self.assertEqual(self.execute(), REFUSED)

    def test_wb_row_controls_do_not_touch_another_row_or_seller(self):
        self.load(WB)
        initial_state = self.execute()
        external = {key: initial_state[key] for key in ('external', 'external_count')}
        initial = self.inspect_quantities({'123': 1, '456': 1})
        self.assertEqual(self.execute('decrement', **initial), REFUSED)
        self.assertEqual(self.execute('increment', remaining_minor=8299, **initial), LIMIT)
        self.assertEqual(self.execute('increment', remaining_minor=8300, **initial), {'clicked': True})
        two = self.inspect_quantities({'123': 2, '456': 1})
        self.assertEqual(self.execute('remove', **initial), REFUSED)
        self.assertEqual(self.execute('decrement', **two), {'clicked': True})
        one = self.inspect_quantities({'123': 1, '456': 1})
        self.assertEqual(self.execute('increment', remaining_minor=8300, **one), {'clicked': True})
        two = self.inspect_quantities({'123': 2, '456': 1})
        self.assertEqual(self.execute('remove', **two), {'clicked': True})
        self.inspect_quantities({'456': 1})
        result = self.execute()
        self.assertEqual({key: result[key] for key in external}, external)
        self.assertEqual(self.page.evaluate('window.actions'), [['123', op] for op in ('plus', 'minus', 'plus', 'trash')])

    def test_market_remove_uses_only_last_unit_control(self):
        self.load(MARKET)
        initial = self.inspect_quantities({'123': 1, '456': 1})
        self.assertEqual(self.execute('decrement', **initial), REFUSED)
        self.assertEqual(self.execute('increment', remaining_minor=10100, **initial), {'clicked': True})
        two = self.inspect_quantities({'123': 2, '456': 1})
        self.assertEqual(self.execute('remove', **two), REFUSED)
        self.assertEqual(self.execute('decrement', **two), {'clicked': True})
        one = self.inspect_quantities({'123': 1, '456': 1})
        self.assertEqual(self.execute('remove', **one), {'clicked': True})
        self.inspect_quantities({'456': 1})
        self.assertEqual(self.page.evaluate('window.actions'), [['123', op] for op in ('plus', 'minus', 'minus')])

    def test_expired_mismatched_hidden_or_ambiguous_controls_refuse(self):
        for store in (WB, MARKET):
            with self.subTest(store=store):
                self.load(store)
                proof = self.inspect_quantities({'123': 1, '456': 1})
                op = 'remove'
                for mismatch in ({'account': 'wrong'}, {'fingerprint': 'stale'}, {'sku': '789'}, {'notAfter': 0}):
                    self.assertEqual(self.execute(op, **(proof | mismatch)), REFUSED)
                selector = '[data-fixture-sku="123"] button[data-action=' + ('trash' if store == WB else 'minus') + ']'
                self.page.locator(selector).evaluate('(node) => {node.hidden=true}')
                self.assertEqual(self.execute(op, **proof), REFUSED)
                self.page.locator(selector).evaluate('(node) => {node.hidden=false; node.type="submit"}')
                self.assertEqual(self.execute(op, **proof), REFUSED)
                self.page.locator(selector).evaluate('(node) => {node.type="button"; node.after(node.cloneNode(true))}')
                self.assertEqual(self.execute(op, **proof), REFUSED)
                self.assertEqual(self.page.evaluate('window.actions'), [])

    def test_only_explicit_summary_delivery_is_quoted_and_bound_to_edit(self):
        for store, price, marker in ((WB, 83, 'class="basketSummaryRow--fixture"'),
                                     (MARKET, 101, 'data-auto="summaryLine"')):
            for label, value, minor, displayed in (('Доставка', '129 ₽', 12900, 129),
                                                   ('Доставка', 'Бесплатно', 0, 0),
                                                   ('Доставка', '0 ₽', 0, 0),
                                                   ('Доставка', 'От 99 ₽', None, 0),
                                                   ('Доставка от 300 ₽', 'Бесплатно', None, 0)):
                with self.subTest(store=store, label=label, value=value):
                    delivery = f'<div {marker} id="shipping"><span>{label}</span> <span>{value}</span></div>'
                    self.load(store, (('123', 2),), delivery, displayed)
                    state = self.execute()
                    quote = {'total_minor': 200 * price, 'products_minor': 200 * price}
                    if minor is not None:
                        quote['delivery_minor'] = minor
                    self.assertEqual(state['quote'], quote)
                    if minor in (0, 12900):
                        self.page.locator('#shipping').evaluate('(node) => {node.lastElementChild.innerText="58 ₽"}')
                        if displayed:
                            selectors = ('[data-action=checkout]',) if store == WB else (
                                '[data-auto=total-price]', '[data-auto=total-price-without-card]')
                            for index, selector in enumerate(selectors):
                                goods = 200 if store == MARKET and index == 0 else 2 * price
                                label_prefix = 'К оформлению ' if store == WB else ''
                                self.page.locator(selector).evaluate('(node, text) => {node.innerText=text}',
                                                                    f'{label_prefix}{goods + 58} ₽')
                        updated = self.execute()
                        self.assertEqual(updated['quote']['delivery_minor'], 5800)
                        self.assertEqual(self.execute('decrement', account=state['account'],
                                                      fingerprint=state['fingerprint'], sku='123'), REFUSED)
                        self.assertEqual(self.page.evaluate('window.actions'), [])


    def test_split_or_non_summary_delivery_is_not_an_entire_cart_quote(self):
        for store, marker in ((WB, 'class="basketSummaryRow--fixture"'), (MARKET, 'data-auto="summaryLine"')):
            with self.subTest(store=store):
                delivery = f'<div {marker} data-fixture-delivery><span>Доставка</span> <span>99 ₽</span></div>'
                self.load(store, delivery=delivery + delivery)
                self.assertNotIn('delivery_minor', self.execute()['quote'])
                self.page.locator('[data-fixture-delivery]').evaluate_all(
                    '(nodes) => nodes.forEach((node, i) => document.querySelectorAll("article")[i].append(node))'
                )
                self.assertNotIn('delivery_minor', self.execute()['quote'])


if __name__ == '__main__':
    unittest.main()
