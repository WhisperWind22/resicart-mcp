#!/usr/bin/env python3
"""Offline Chromium fixtures for the serializable Ozon cart page function."""
import html
import json
import unittest

from browser_test_support import ChromiumTestCase, extension_root

ORIGIN = 'https://www.ozon.ru'
CART = f'{ORIGIN}/cart/'
PRODUCT = f'{ORIGIN}/product/eraser-123/'
REFUSED = {'clicked': False, 'error': 'ORDER_PAGE_UNAVAILABLE'}
LIMIT = {'clicked': False, 'error': 'ORDER_LIMIT_EXCEEDED'}
SOURCE = (extension_root() / 'ozon-order-page.mjs').read_text(encoding='utf-8')
EVALUATE = '(args)=>{' + SOURCE.replace('export async function', 'async function', 1) + '''
return ozonOrderPage({store:'ozon',notAfter:Date.now()+4000, remaining_minor:20000,...args});
}'''
PLUS = ('M8 1.333c.69 0 1.25.56 1.25 1.25V6.75h4.166a1.25 1.25 0 0 1 0 2.5H9.25v4.166a1.25 1.25 '
        '0 0 1-2.5 0V9.25H2.583a1.25 1.25 0 0 1 0-2.5H6.75V2.583c0-.69.56-1.25 1.25-1.25')
MINUS = 'M13.416 6.75a1.25 1.25 0 0 1 0 2.5H2.583a1.25 1.25 0 1 1 0-2.5z'
TRASH = ('M13 6.333c.417 0 .833.235.833.834 0 6.666-.416 8.333-5.833 8.333s-5.834-1.667-5.834-8.333c0-.6.418-'
         '.834.834-.834zm-6.667 2.5a.834.834 0 0 0-.833.834v1.666a.834.834 0 1 0 1.666 0V9.667a.834.834 0 0 0-'
         '.833-.834m3.333 0a.834.834 0 0 0-.834.834v1.666a.834.834 0 1 0 1.667 0V9.667a.834.834 0 0 0-.833-.834M'
         '8.466.5a2.5 2.5 0 0 1 2.371 1.709l.276.826c2.266.09 3.553.406 3.553 1.527 0 .938-.416.938-1.25.938H'
         '2.583c-.833 0-1.25 0-1.25-.937 0-1.122 1.288-1.438 3.555-1.528l.274-.826A2.5 2.5 0 0 1 7.535.5zm-.'
         '931 1.667a.83.83 0 0 0-.79.57l-.09.265Q7.297 3 8 3q.706 0 1.345.002l-.089-.266a.83.83 0 0 0-.79-.569z')
REMOVAL_WARNING = 'Вы точно хотите удалить выбранный товар? Отменить данное действие будет невозможно'


def state(widget, value, index=1):
    raw = html.escape(json.dumps(value, ensure_ascii=False), quote=True)
    return f'<div id="state-{widget}-1-default-{index}" data-state="{raw}"></div>'


def header(count):
    badge = f' {count}' if count else ''
    profile = {'iconHeader': {'subtitle': {'text': 'Тестовый профиль'}, 'action': {'link': '/my/main'}}}
    return state('profileLogo', profile) + f'''
    <header data-widget="header">
      <div data-widget="profileLogo"><a href="/my/main"><span>Тестовый профиль</span></a></div>
      <div data-widget="orderInfo"><a href="/my/orders">Заказы</a></div>
      <div data-widget="addressBookBarWeb">Учебный пункт выдачи</div>
      <a data-widget="headerIcon" href="/cart">Корзина{badge}</a>
    </header>'''


def cart(items=(('123', 1),), booking=False, delivery=None):
    count = sum(quantity for _, quantity in items)
    if not items:
        return header(0) + '<div data-widget="empty">Корзина пока пуста</div>'
    records, rows = [], []
    for sku, quantity in items:
        title = 'Ластик ' + sku
        amount = f'{81 * quantity} ₽'
        link = f'/product/{sku}?is_apparel_size_selected=true'
        image = f'https://ir.ozone.ru/s3/multimedia-demo/{sku}.jpg'
        action = {'behavior': 'BEHAVIOR_TYPE_REDIRECT', 'link': link}
        post = {'name': 'changeItemQuantity', 'params': json.dumps({'item': int(sku), 'quantity': '{qty}'})}
        delete = {'name': 'deleteItems', 'params': json.dumps({'items': [sku]})}
        records.append({
            'product': {'id': sku, 'common': {'action': action},
                        'image': {'common': {'action': action}, 'image': {'url': image}},
                        'titleColumn': [{'text': {'text': title}}],
                        'priceColumn': [{'prices': {'elements': [{'price': [{'text': amount}]}]}}]},
            'checkbox': {'isChecked': True},
            'controls': {
                'deleteButton': {'icon': 'ic_s_trash_bin_filled', 'common': {'action': {
                    'id': 'removeCartSplit', 'behavior': 'BEHAVIOR_TYPE_REFRESH', 'link': '/cart',
                    'params': {'actionTitle': 'Удалить товар', 'warningMessage': REMOVAL_WARNING,
                               'postBody': json.dumps(delete)},
                }}},
                'quantity': {'current': quantity, 'minimum': 1, 'maximum': 20, 'multiplicity': 1,
                             'isCountPickerStyle': True, 'common': {'action': {
                                 'id': 'changeQuantity', 'behavior': 'BEHAVIOR_TYPE_REFRESH',
                                 'link': '/cart?tab=active', 'params': {'postBody': json.dumps(post)},
                             }}},
            },
        })
        rows.append(f'''<div class="checkout_w0">
          <div class="checkout_w7"><img src="{image.replace(f'/{sku}.jpg', f'/wc80/{sku}.jpg')}"></div>
          <input type="checkbox" checked><div class="checkout_s5">{title}</div>
          <div class="checkout_s2"><span class="c36_0_2-a1">{amount}</span></div>
           <div iscountpickerstyle><button data-mutation="minus-{sku}"><svg><path d="{MINUS}"/></svg></button>
            <input type="text" value="{quantity}">
            <button data-mutation="plus-{sku}"><svg><path d="{PLUS}"/></svg></button>
           </div><button data-mutation="remove-{sku}"><svg><path d="{TRASH}"/></svg></button>
        </div>''')
    total_amount = f'{count * 81} ₽'
    footer = f'{count * 81 + (delivery or 0)} ₽'
    delivery_html = ''
    sub = f'Товары ({count})'
    checkout = 'Перейти к бронированию' if booking else 'Перейти к оформлению'
    group = 'Доступны для бронирования' if booking else 'Товары в корзине'
    total = {'interactiveActions': {'buttonWeb': {'title': checkout}},
             'summary': {'header': {'title': 'Ваша корзина'},
                         'prices': [{'left': {'title': sub}, 'right': {'price': total_amount}}],
                         'footer': {'title': 'Итого', 'price': footer}}}
    if delivery is not None:
        value = f'{delivery} ₽' if delivery else 'Бесплатно'
        total['summary']['prices'].append({'left': {'title': 'Доставка'}, 'right': {'price': value}})
        delivery_html = f'<span class="checkout_a2g">Доставка</span><span class="checkout_g2a">{value}</span>'
    return header(count) + state('total', total) + state('cartSplit', {
        'header': {'title': {'text': group}}, 'cartItems': records,
    }) + f'''
      <div class="checkout_n6">{'Бронирование товаров' if booking else 'Корзина'}</div>
      <div data-widget="controls"><label><input checked type="checkbox">Выбрать все</label>
        <button data-mutation="remove-selected">Удалить выбранные</button></div>
      <div data-widget="cartSplit"><div class="checkout_w3">{''.join(rows)}</div></div>
      <div data-widget="total"><button data-mutation="checkout">{checkout}</button>
        <span class="checkout_a2g">{sub}</span><span class="checkout_g2a">{total_amount}</span>
         {delivery_html}<span class="checkout_a8g">{footer}</span>
      </div>'''


def product(count=1):
    offer = {'firstButton': {'sku': '123', 'isInCart': False, 'inCartQuantity': 0, 'minAddToCartQuantity': 1,
                            'freeRest': 3, 'toCart': {'backgroundColor': 'bgActionPrimary',
                                                    'title': {'text': 'В корзину'}, 'action': {
                                                        'behavior': 'BEHAVIOR_TYPE_CUSTOM', 'id': 'addToCart',
                                                        'params': {'sku': '123'},
                                                    }}}}
    return header(count) + state('webDetailSKU', {'copyText': '123'}) + state('webPrice', {
        'isAvailable': True, 'price': '81\u2009₽', 'cardPrice': '78 ₽', 'originalPrice': '190 ₽',
    }) + state('webAddToCart', offer) + state('webAddToCart', offer, 2) + f'''
      <link rel="canonical" href="{PRODUCT}">
      <div data-widget="webProductHeading"><h1>Ластик 123</h1></div>
      <div data-widget="webDetailSKU">Артикул: 123</div>
      <div data-widget="webPrice"><span>78 ₽</span><span class="pdp_bi3">81 ₽</span><s>190 ₽</s></div>
      <div data-widget="webAddToCart"><button data-mutation="normal-add">
        <span class="tsBodyControl500Medium">В корзину</span><span>Доставим завтра</span></button></div>
      <div data-widget="webStickyProducts" hidden><div data-widget="webAddToCart">
        <button data-mutation="sticky-add"><span class="tsBodyControl500Medium">В корзину</span></button></div></div>'''


def aspects():
    def option(sku, path, label, active=False):
        return {'sku': sku, 'link': f'/product/{path}/?from_sku=123&oos_search=false', 'active': active,
                'availability': 'inStock', 'data': {'searchableText': label, 'price': '81 ₽'}}
    return {'aspects': [
        {'aspectKey': 'Color', 'variants': [
            option('123', 'eraser-123', 'Синий', True),
            option('456', 'eraser-white-456', 'Белый'),
        ]},
        {'aspectKey': 'size', 'variants': [
            option('789', 'eraser-small-789', 'Малый'),
            option('123', 'eraser-123', 'Большой', True),
        ]},
    ]}


def product_with_aspects(choices):
    return product() + state('webAspects', choices) + '''
      <div data-widget="webAspects">Цвет: Синий; размер: Большой
        <button data-mutation="select-other">Белый</button>
        <button data-mutation="select-size">Малый</button>
      </div>'''


class OzonOrderPageTest(ChromiumTestCase):
    def setUp(self):
        self.context = self.fixture_context()
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()

    def load(self, address, content):
        body = f'''<!doctype html><meta charset="utf-8"><style>
        img, svg {{ width:16px;height:16px }} header {{ display:flex;gap:10px }}
        .checkout_w0 input[type=text] {{ width:2em }}
        </style>{content}<script>
        window.mutations=[];
        document.addEventListener('click', e=>{{const name=e.target.closest('[data-mutation]')?.dataset.mutation;
          if(name)window.mutations.push(name);}});
        </script>'''
        self.context.route(address, lambda route: route.fulfill(content_type='text/html', body=body))
        self.page.goto(address, wait_until='load')

    def run_page(self, op='inspect', **options):
        return self.page.evaluate(EVALUATE, {'op': op, **options})

    def report_clicks(self):
        return self.page.evaluate('window.mutations')

    def assert_refused(self, op='inspect', **options):
        self.assertEqual(self.run_page(op, **options), REFUSED)
        self.assertEqual(self.report_clicks(), [])

    def test_exact_snapshot_and_targeted_increment(self):
        self.load(CART, cart((('123', 1), ('456', 2))))
        snapshot = self.run_page()
        self.assertEqual(snapshot['quote'], {'total_minor': 24300, 'products_minor': 24300})
        self.assertEqual(snapshot['lines'], [
            {'sku': '123', 'variant': '123', 'title': 'Ластик 123', 'quantity': 1,
             'unit_minor': 8100, 'line_minor': 8100},
            {'sku': '456', 'variant': '456', 'title': 'Ластик 456', 'quantity': 2,
             'unit_minor': 8100, 'line_minor': 16200},
        ])
        args = {'sku': '456', 'account': snapshot['account'], 'fingerprint': snapshot['fingerprint']}
        self.assertEqual(self.run_page('increment', **args, remaining_minor=8099), LIMIT)
        self.assert_refused('increment', **{**args, 'fingerprint': '0' * 64})
        self.assertEqual(self.run_page('increment', **args, remaining_minor=8100), {'clicked': True})
        self.assertEqual(self.report_clicks(), ['plus-456'])

    def install_removal_prompt(self, sku, prompt='Удалить товар', extra='', change_cart=False):
        self.page.locator(f'[data-mutation=remove-{sku}]').evaluate("""(button, data)=>{
          const {sku, prompt, warning, extra, changeCart} = data;
          button.addEventListener('click', ()=>{
            document.body.insertAdjacentHTML('beforeend',
              `<div class="vue-portal-target"><div class="b66_0_4-a">
                 <section class="b3q4_2_1-a"><div>${prompt}</div><div>${warning}</div>
                   <button data-mutation="confirm-${sku}">Удалить</button>${extra}</section>
               </div></div>`);
            if(changeCart)document.querySelectorAll('[iscountpickerstyle] input')[0].value='3';
          }, {once:true});
        }""", {'sku': sku, 'prompt': prompt, 'warning': REMOVAL_WARNING, 'extra': extra, 'changeCart': change_cart})

    def test_decrement_uses_exact_row_and_refuses_minimum_without_a_price_budget(self):
        self.load(CART.rstrip('/'), cart((('123', 1), ('456', 9))))
        snapshot = self.run_page()
        proof = {'account': snapshot['account'], 'fingerprint': snapshot['fingerprint'], 'remaining_minor': 0}
        self.assert_refused('decrement', sku='123', **proof)
        self.assert_refused('decrement', sku='456', **{**proof, 'account': '0' * 64})
        self.assert_refused('decrement', sku='456', **proof, notAfter=0)
        self.assertEqual(self.run_page('decrement', sku='456', **proof), {'clicked': True})
        self.assertEqual(self.report_clicks(), ['minus-456'])

    def test_remove_confirms_only_the_target_line_even_with_multiple_units(self):
        self.load(CART, cart((('123', 1), ('456', 2))))
        snapshot = self.run_page()
        self.install_removal_prompt('456')
        proof = {'sku': '456', 'account': snapshot['account'], 'fingerprint': snapshot['fingerprint']}
        self.assert_refused('remove', **{**proof, 'fingerprint': '0' * 64}, remaining_minor=0)
        self.assertEqual(self.run_page('remove', **proof, remaining_minor=0), {'clicked': True})
        self.assertEqual(self.report_clicks(), ['remove-456', 'confirm-456'])

    def test_remove_does_not_open_a_multi_item_action(self):
        self.load(CART, cart((('123', 1), ('456', 2))))
        snapshot = self.run_page()
        self.page.evaluate("""()=>{
          const node=document.querySelector('[id^=state-cartSplit-]');
          const state=JSON.parse(node.dataset.state);
          const params=state.cartItems[1].controls.deleteButton.common.action.params;
          const body=JSON.parse(params.postBody);
          body.params=JSON.stringify({items:['456','123']});
          params.postBody=JSON.stringify(body);
          node.dataset.state=JSON.stringify(state);
        }""")
        self.assert_refused('remove', sku='456', account=snapshot['account'], fingerprint=snapshot['fingerprint'])

    def test_remove_does_not_confirm_ambiguous_or_stale_prompts(self):
        for options in ({'prompt': 'Удалить выбранные товары'},
                        {'extra': '<button data-mutation="ambiguous">Удалить</button>'},
                        {'change_cart': True}):
            with self.subTest(options=options):
                self.load(CART, cart((('123', 1), ('456', 2))))
                snapshot = self.run_page()
                self.install_removal_prompt('456', **options)
                self.assertEqual(self.run_page('remove', sku='456', account=snapshot['account'],
                                               fingerprint=snapshot['fingerprint']),
                                 {'error': 'ORDER_PAGE_UNAVAILABLE'})
                self.assertEqual(self.report_clicks(), ['remove-456'])

    def test_delivery_is_separate_only_when_the_entire_cart_summary_proves_it(self):
        for amount in (0, 50):
            with self.subTest(amount=amount):
                self.load(CART, cart((('123', 1), ('456', 2)), delivery=amount))
                self.assertEqual(self.run_page()['quote'], {
                    'total_minor': 24300, 'products_minor': 24300, 'delivery_minor': amount * 100,
                })
                self.page.locator('.checkout_g2a').last.evaluate("n=>n.innerText='от 50 ₽'")
                self.assert_refused()
        self.load(CART, cart(delivery=50))
        self.page.locator('.checkout_a8g').evaluate("n=>n.innerText='81 ₽'")
        self.assert_refused()

    def test_ordinary_price_is_bound_to_discount_and_non_card_total(self):
        self.load(CART, cart())
        self.page.evaluate("""()=>{
          const widget=name=>document.querySelector(`[id^="state-${name}-"]`);
          const split=JSON.parse(widget('cartSplit').dataset.state);
          const columns=split.cartItems[0].product.priceColumn;
          columns[0].prices.elements[0].priceStyle={styleType:'SECOND_LVL'};
          columns.unshift({prices:{elements:[{priceStyle:{styleType:'CARD_PRICE'},price:[{text:'78 ₽'},{icon:'card'}]}]}});
          widget('cartSplit').dataset.state=JSON.stringify(split);
          document.querySelector('.checkout_s2').insertAdjacentHTML('beforebegin',
            '<div class="checkout_s2"><span class="c36_0_2-a1">78 ₽</span></div>');
          const total=JSON.parse(widget('total').dataset.state);
          total.summary.prices[0].right.price='190 ₽';
          total.summary.prices.push({left:{title:'Скидка'}});
          total.summary.footer.price='78 ₽';
          total.summary.footerPrices=[{left:{title:{text:'Другие способы оплаты'}},right:{price:{text:'81 ₽'}}}];
          widget('total').dataset.state=JSON.stringify(total);
          document.querySelector('.checkout_g2a').textContent='190 ₽';
          document.querySelector('.checkout_a8g').textContent='78 ₽';
          document.querySelector('[data-widget=total]').insertAdjacentHTML('beforeend',
            '<span class="checkout_a2g">Скидка</span><span class="checkout_g2a">- 109 ₽</span>'+
            '<span class="tsBodyControl400Small">81 ₽</span><button>Информация</button>');
        }""")
        snapshot = self.run_page()
        self.assertEqual(snapshot['quote']['total_minor'], 8100)
        self.assertEqual(snapshot['lines'][0]['unit_minor'], 8100)
        self.page.locator('.checkout_g2a').last.evaluate("n=>n.textContent='- 110 ₽'")
        self.assert_refused()

    def test_booking_cannot_be_mistaken_for_an_empty_or_regular_cart(self):
        self.load(CART, cart(booking=True))
        self.assert_refused()
        self.load(CART, cart(()))
        inspected = self.run_page()
        self.assertTrue(inspected['empty'])
        self.assertEqual(inspected['lines'], [])
        self.assertIsNone(inspected['quote'])
        self.page.locator('a[data-widget=headerIcon]').evaluate("n=>n.innerText='Корзина 1'")
        self.assert_refused()

    def test_cart_requires_matching_selection_identity_totals_and_bounds(self):
        for change in (
            """document.querySelector('.checkout_w0').insertAdjacentHTML('beforeend','<a href="/product/999/">Другое</a>')""",
            "document.querySelector('.checkout_w0 input[type=checkbox]').checked=false",
            "document.querySelector('.checkout_w0 input[type=checkbox]').indeterminate=true",
            "document.querySelector('.checkout_w0 input[type=text]').value='2'",
            "document.querySelector('.checkout_w7 img').src='https://ir.ozone.ru/other.jpg'",
            "document.querySelector('.checkout_a8g').textContent='79 ₽'",
            "document.querySelector('.checkout_a2g').textContent='Товары (0)'",
        ):
            with self.subTest(change=change):
                self.load(CART, cart())
                self.page.evaluate(change)
                self.assert_refused()
        self.load(CART, cart(tuple((str(100 + index), 1) for index in range(6))))
        self.assert_refused()
        self.load(CART, cart((('123', 6), ('456', 5))))
        self.assert_refused()

    def test_increment_cannot_click_unproven_or_covered_controls(self):
        for change in (
            "document.querySelector('[data-mutation=plus-123] path').setAttribute('d','M1 2H4')",
            "document.querySelector('[data-mutation=plus-123]').disabled=true",
            "document.querySelector('[data-mutation=plus-123]').setAttribute('form','elsewhere')",
            "document.body.insertAdjacentHTML('beforeend','<div style=\"position:fixed;inset:0;z-index:999\"></div>')",
        ):
            with self.subTest(change=change):
                self.load(CART, cart())
                snapshot = self.run_page()
                self.page.evaluate(change)
                self.assert_refused('increment', sku='123', account=snapshot['account'],
                                    fingerprint=snapshot['fingerprint'])

    def test_canonical_pdp_add_uses_ordinary_price_and_exact_sku(self):
        self.load(CART, cart())
        account = self.run_page()['account']
        self.load(PRODUCT + '?sh=01234567_-', product())
        args = {'url': PRODUCT, 'sku': '123', 'account': account, 'quantity': 1, 'previousQuantity': 1}
        self.assertEqual(self.run_page('add', **args, remaining_minor=8000), LIMIT)
        self.assert_refused('add', **{**args, 'previousQuantity': 0})
        self.assert_refused('add', **{**args, 'account': '0' * 64})
        self.assert_refused('add', **args, notAfter=0)
        self.assertEqual(self.run_page('add', **args, remaining_minor=8100), {
            'clicked': True, 'variant': '123', 'title': 'Ластик 123', 'unit_minor': 8100,
        })
        self.assertEqual(self.report_clicks(), ['normal-add'])

    def test_variants_reads_exact_public_skus_without_account_or_cart(self):
        self.load(PRODUCT, product_with_aspects(aspects()))
        # No logged-in header or usable add offer is needed to list public options.
        self.page.locator('header,[id^=state-profileLogo-],[data-widget=webAddToCart]').evaluate_all(
            'nodes=>nodes.forEach(node=>node.remove())')
        self.assertEqual(self.run_page('variants', url=PRODUCT, sku='123'), {
            'selected_id': '123',
            'variants': [
                {'id': '123', 'label': 'Синий / Большой', 'url': PRODUCT},
                {'id': '456', 'label': 'Белый', 'url': f'{ORIGIN}/product/eraser-white-456/'},
                {'id': '789', 'label': 'Малый', 'url': f'{ORIGIN}/product/eraser-small-789/'},
            ],
        })
        self.assertEqual(self.page.url, PRODUCT)
        self.assertEqual(self.report_clicks(), [])
        self.assert_refused('variants', url=PRODUCT, sku='123', notAfter=0)
        self.assert_refused('variants', url=PRODUCT, sku='456')
        self.assert_refused('variants', url=PRODUCT + '?offer=456', sku='123')
        self.load(PRODUCT, product())
        self.assertEqual(self.run_page('variants', url=PRODUCT, sku='123'), {
            'selected_id': '123', 'variants': [{'id': '123', 'label': 'Единственный вариант'}],
        })

    def test_variant_add_never_selects_other_skus_and_keeps_cart_proof(self):
        self.load(CART, cart())
        account = self.run_page()['account']
        self.load(PRODUCT, product_with_aspects(aspects()))
        args = {'url': PRODUCT, 'sku': '123', 'account': account, 'quantity': 1, 'previousQuantity': 1}
        self.assert_refused('add', **args)
        self.assert_refused('add', **args, variant_id='456')
        self.assert_refused('add', **args, variant_id='123', notAfter=0)
        self.assertEqual(self.run_page('add', **args, variant_id='123', remaining_minor=8099), LIMIT)
        self.assertEqual(self.run_page('add', **args, variant_id='123', remaining_minor=8100), {
            'clicked': True, 'variant': '123', 'title': 'Ластик 123', 'unit_minor': 8100,
        })
        self.assertEqual(self.report_clicks(), ['normal-add'])
        self.load(CART, cart((('123', 1), ('456', 1))))
        self.assertEqual([(line['sku'], line['variant']) for line in self.run_page()['lines']],
                         [('123', '123'), ('456', '456')])

    def test_variants_and_add_fail_closed_on_unbound_selection(self):
        self.load(CART, cart())
        args = {'url': PRODUCT, 'sku': '123', 'account': self.run_page()['account'],
                'quantity': 1, 'previousQuantity': 1, 'variant_id': '123'}
        for wrong in (
            {'active': False},
            {'link': '/product/eraser-white-456/'},
            {'link': '/product/eraser-123/?offer=456'},
            {'link': 'https://www.ozon.ru.evil.test/product/eraser-123/'},
            {'data': {'searchableText': '81 ₽'}},
        ):
            with self.subTest(wrong=wrong):
                choices = aspects()
                choices['aspects'][0]['variants'][0].update(wrong)
                self.load(PRODUCT, product_with_aspects(choices))
                self.assert_refused('variants', url=PRODUCT, sku='123')
                self.assert_refused('add', **args)
        self.load(PRODUCT, product_with_aspects(aspects()).replace('Артикул: 123', 'Артикул: 456'))
        self.assert_refused('variants', url=PRODUCT, sku='123')
        self.assert_refused('add', **args)

    def test_add_rechecks_the_selected_variant_after_scrolling(self):
        self.load(CART, cart())
        account = self.run_page()['account']
        self.load(PRODUCT, product_with_aspects(aspects()))
        self.page.locator('[data-mutation=normal-add]').evaluate("""button=>{
          button.scrollIntoView=()=>{
            const widget=document.querySelector('[id^=state-webAspects-]');
            const data=JSON.parse(widget.dataset.state);
            data.aspects[0].variants[0].active=false;
            data.aspects[0].variants[1].active=true;
            widget.dataset.state=JSON.stringify(data);
          };
        }""")
        self.assert_refused('add', url=PRODUCT, sku='123', account=account, quantity=1,
                            previousQuantity=1, variant_id='123')

    def test_pdp_refuses_other_redirect_modes_variants_and_stale_offer(self):
        self.load(CART, cart())
        args = {'url': PRODUCT, 'sku': '123', 'account': self.run_page()['account'],
                'quantity': 1, 'previousQuantity': 1}
        for query in ('?miniapp=supermarket', '?sh=01234567_-&sh=abcdefghij'):
            self.load(PRODUCT + query, product())
            self.assert_refused('add', **args)
        for content in (
            product() + '<div data-widget="webAspects">Цвет</div>',
            product().replace('Артикул: 123', 'Артикул: 345'),
            product().replace('class="pdp_bi3">81', 'class="pdp_bi3">78'),
            product().replace('Учебный пункт выдачи', 'Другой учебный пункт выдачи'),
            product().replace('eraser-123/', 'another-123/'),
        ):
            self.load(PRODUCT, content)
            self.assert_refused('add', **args)


if __name__ == '__main__':
    unittest.main()
