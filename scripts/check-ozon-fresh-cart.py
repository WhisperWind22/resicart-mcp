#!/usr/bin/env python3
"""Exercise Fresh cart controls and settings in isolated, network-blocked Chromium."""
from pathlib import Path
import runpy
import unittest

from browser_test_support import ChromiumTestCase, connection_html, extension_root

# Share the ordinary Ozon DOM fixture: Fresh uses the same physical route and
# cart layout; only the offer and channel evidence is different in these cases.
OZON = runpy.run_path(str(Path(__file__).with_name('check-ozon-order.py')))
CART, PRODUCT, EVALUATE = (OZON[key] for key in ('CART', 'PRODUCT', 'EVALUATE'))
FRESH_PRODUCT = PRODUCT + '?miniapp=supermarket'
STATE = OZON['state']
REFUSED = OZON['REFUSED']
ACCOUNT_REFUSED = {'clicked': False, 'error': 'ORDER_ACCOUNT_CHANGED'}
PROFILE_ID = '12345678901234567890'


class FreshCartTest(ChromiumTestCase):
    def setUp(self):
        self.context = self.fixture_context()
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()

    def load(self, address, content):
        OZON['OzonOrderPageTest'].load(self, address, content)

    def run_page(self, op='inspect', **options):
        return self.page.evaluate(EVALUATE, {'store': 'ozon_fresh', 'op': op, **options})

    def clicks(self):
        return OZON['OzonOrderPageTest'].report_clicks(self)

    def set_profile_id(self, user_id):
        self.page.locator('[id^=state-profileLogo-]').evaluate('''(node, userId)=>{
          node.dataset.state=JSON.stringify({...JSON.parse(node.dataset.state),userId});
        }''', user_id)

    def load_product(self, form='wrapped', marker=True, url=FRESH_PRODUCT):
        content = OZON['product'](count=0).replace('<span>Доставим завтра</span>', '<div>Доставим завтра</div>')
        if marker:
            content += STATE('searchBarDesktop', {'context': {'contextTitle': 'Ozon fresh',
                'link': '/category/supermarket-25000/?miniapp=supermarket&text={value}'}})
        self.load(url, content)
        self.set_profile_id(PROFILE_ID)
        self.page.evaluate('''form=>{
          for(const node of document.querySelectorAll('[id^=state-webAddToCart-]')){
            const {firstButton:item}=JSON.parse(node.dataset.state);
            item.deliverySchema='131';item.toCart.backgroundColor='bgFreshPrimary';
            item.toCart.action.params.selectedDeliverySchema='131';
            if(form==='flat'){item.firstButton=item.toCart;delete item.toCart;}
            node.dataset.state=JSON.stringify(form==='flat'?item:{firstButton:item});
          }
        }''', form)

    def load_cart(self, *, schema='131', mixed=False, empty=False):
        self.load(CART, OZON['cart'](() if empty else (('123', 1), ('456', 1)) if mixed else (('123', 1),)))
        self.set_profile_id(PROFILE_ID)
        if empty:
            return
        self.page.evaluate('''schema=>{
          const node=document.querySelector('[id^=state-cartSplit-]');
          const state=JSON.parse(node.dataset.state),item=state.cartItems[0];
          if(schema!==null)item.product.deliverySchema=schema;
          const url='/product/eraser-123/?miniapp=supermarket';
          item.product.common.action.link=url;item.product.image.common.action.link=url;
          const action=item.controls.quantity.common.action,body=JSON.parse(action.params.postBody);
          body.params=JSON.stringify({...JSON.parse(body.params),selectedDeliverySchema:'131'});
          action.params.postBody=JSON.stringify(body);node.dataset.state=JSON.stringify(state);
          const link=document.createElement('a');link.href=url;
          const title=document.querySelector('.checkout_s5');title.replaceWith(link);link.append(title);
        }''', schema)

    def test_only_native_fresh_button_on_bound_pdp_in_both_observed_widget_forms(self):
        self.load_cart(empty=True)
        fresh = self.run_page()
        regular = self.run_page(store='ozon')
        self.assertTrue(fresh['empty'])
        self.assertNotEqual(fresh['account'], regular['account'])
        proof = dict(account=fresh['account'], sku='123', delivery_schema='131', quantity=1,
                     requestedQuantity=1, url=FRESH_PRODUCT, previousQuantity=0)
        for form in ('wrapped', 'flat'):
            with self.subTest(form=form):
                self.load_product(form)
                for patch in ({'delivery_schema': '132'}, {'sku': '456'},
                              {'requestedQuantity': 4}, {'previousQuantity': 1}, {'notAfter': 0}):
                    self.assertEqual(self.run_page('add', **(proof | patch)), REFUSED)
                self.assertEqual(self.run_page('add', **(proof | {'account': regular['account']})),
                                 ACCOUNT_REFUSED)
                self.assertEqual(self.run_page('add', **proof, remaining_minor=8099), OZON['LIMIT'])
                self.assertEqual(self.run_page('add', **(proof | {'requestedQuantity': 2}), remaining_minor=16199),
                                 OZON['LIMIT'])
                self.assertFalse(self.clicks())
                self.assertEqual(self.run_page('add', **proof),
                                 {'clicked': True, 'title': 'Ластик 123', 'variant': '131', 'unit_minor': 8100})
                self.assertEqual(self.clicks(), ['normal-add'])
        self.load_product(marker=False)
        self.assertEqual(self.run_page('add', **proof), REFUSED)
        self.assertFalse(self.clicks())
        self.load_product(url=PRODUCT)
        self.assertEqual(self.run_page('add', **(proof | {'url': PRODUCT})), REFUSED)
        self.assertFalse(self.clicks())
        self.load_product()
        self.page.locator('span.pdp_bi3').evaluate("node=>node.textContent='80 ₽'")
        self.assertEqual(self.run_page('add', **proof), REFUSED)
        self.assertFalse(self.clicks())

    def test_shared_cart_refuses_mixed_or_unproven_rows_and_only_increments_exact_fresh_row(self):
        self.load(CART, OZON['cart']())
        self.set_profile_id(PROFILE_ID)
        self.assertEqual(self.run_page(), REFUSED)
        self.assertEqual(self.run_page(store='ozon')['lines'][0]['sku'], '123')
        for options in ({'mixed': True}, {'schema': None}):
            self.load_cart(**options)
            self.assertEqual(self.run_page(), REFUSED)
            self.assertEqual(self.run_page(store='ozon'), REFUSED)
            self.assertFalse(self.clicks())
        self.load_cart()
        snapshot = self.run_page()
        self.assertEqual(snapshot['lines'], [{'sku': '123', 'variant': '131', 'title': 'Ластик 123',
                                             'quantity': 1, 'unit_minor': 8100, 'line_minor': 8100}])
        self.assertEqual(self.run_page(store='ozon'), REFUSED)
        proof = {key: snapshot[key] for key in ('account', 'fingerprint')} | {'sku': '123', 'delivery_schema': '131'}
        self.assertEqual(self.run_page('remove', **proof), REFUSED)
        self.assertEqual(self.run_page('submit', **proof), REFUSED)
        self.assertEqual(self.run_page('increment', **(proof | {'delivery_schema': '132'})), REFUSED)
        self.assertEqual(self.run_page('increment', **(proof | {'fingerprint': '0' * 64})), REFUSED)
        self.assertEqual(self.run_page('increment', **proof, remaining_minor=8099), OZON['LIMIT'])
        self.assertFalse(self.clicks())
        self.assertEqual(self.run_page('increment', **proof), {'clicked': True})
        self.assertEqual(self.clicks(), ['plus-123'])

    def test_fresh_account_uses_only_unique_native_profile_id_and_rechecks_it_before_click(self):
        self.load(CART, OZON['cart'](()))
        self.assertEqual(self.run_page(), ACCOUNT_REFUSED)
        self.assertTrue(self.run_page(store='ozon')['empty'])
        self.set_profile_id(PROFILE_ID)
        original = self.run_page()
        self.assertRegex(original['account'], r'^[a-f0-9]{64}$')
        self.assertNotIn(PROFILE_ID, str(original))
        self.set_profile_id('987654321')
        self.assertNotEqual(self.run_page()['account'], original['account'])

        self.load_product()
        proof = dict(account=original['account'], sku='123', delivery_schema='131', quantity=1,
                     requestedQuantity=1, url=FRESH_PRODUCT, previousQuantity=0)
        for malformed in (None, '', '0', '0001', '1e6', {'id': PROFILE_ID}, 2**53):
            with self.subTest(malformed=malformed):
                self.set_profile_id(malformed)
                self.assertEqual(self.run_page('add', **proof), ACCOUNT_REFUSED)
                self.assertFalse(self.clicks())
        self.set_profile_id('987654321')
        self.assertEqual(self.run_page('add', **proof), ACCOUNT_REFUSED)
        self.assertFalse(self.clicks())
        self.set_profile_id(PROFILE_ID)
        self.page.evaluate('''()=>{
          const original=document.querySelector('[id^=state-profileLogo-]');
          const duplicate=original.cloneNode();
          duplicate.id+='-duplicate';
          original.after(duplicate);
        }''')
        self.assertEqual(self.run_page('add', **proof), ACCOUNT_REFUSED)
        self.assertFalse(self.clicks())
        self.page.locator('[id$=-duplicate]').evaluate('node=>node.remove()')
        self.page.locator('[data-mutation=normal-add]').evaluate('''button=>{
          button.scrollIntoView=()=>{
            const node=document.querySelector('[id^=state-profileLogo-]');
            node.dataset.state=JSON.stringify({...JSON.parse(node.dataset.state),userId:'987654321'});
          };
        }''')
        self.assertEqual(self.run_page('add', **proof), REFUSED)
        self.assertFalse(self.clicks())

    def test_fresh_settings_keep_local_limit_and_handoff_but_hide_other_writes(self):
        self.page.set_content(connection_html(extension_root()))
        code = (extension_root() / 'order-ui.mjs').read_text().replace('export function mountOrderUI', 'function mountOrderUI', 1)
        self.page.evaluate('()=>{' + code + '''
          window.requests=[];mountOrderUI(document,async(action,data)=>{
            window.requests.push({action,...data});
            return {state:'idle',limit_minor:data?.limit_minor??0};
          });
        }''')
        self.page.select_option('#order-store', 'ozon_fresh')
        self.page.locator('#order-cap').fill('100,50')
        self.page.locator('#order-enable').click()
        self.assertIn({'action': 'order-limit', 'store': 'ozon_fresh', 'limit_minor': 10050},
                      self.page.evaluate('window.requests'))
        self.assertTrue(self.page.locator('#order-fresh-help').is_visible())
        for control in ('sharing', 'submit', 'existing-options', 'cart', 'edit-help'):
            self.assertFalse(self.page.locator('#order-' + control).is_visible(), control)


if __name__ == '__main__':
    unittest.main()
