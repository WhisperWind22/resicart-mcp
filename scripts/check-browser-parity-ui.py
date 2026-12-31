#!/usr/bin/env python3
"""Real Chromium connection UI with fixture runtime IPC; no loaded extension/network."""
import json
import os
import unittest

from browser_test_support import (
    ChromiumTestCase, MODULE_LOADER, connection_html, extension_root,
    manifest_version, module_sources,
)

EXT = extension_root()
MOCK = r'''(()=>{
  const remembered={saved:false,enabled:false,can_forget:false,storage:null,code:null,retry_at:null};
  const fixture=window.fixture={calls:[],status:{active:false,code:'STOPPED',remembered},
    defer(action){this.deferred=action;},release(){this.resolve();this.pending=false;}};
  const interval=window.setInterval.bind(window);
  window.setInterval=(fn,ms)=>{if(ms===2000)fixture.poll=fn;return interval(fn,ms);};
  window.chrome={storage:{local:{get:async()=>({})}},permissions:{request:async grant=>{
    fixture.requested=structuredClone(grant);return true;
  }},
    runtime:{sendMessage:async m=>{
      if(m.target!=='localcart-control')throw Error('Unexpected fixture target');
      fixture.calls.push(structuredClone(m));let data;
      if(m.action==='start')fixture.status={active:true,code:'CONNECTED',stores:m.stores,tunnelId:m.config.tunnelId,remembered};
      else if(m.action==='stop')fixture.status={active:false,code:'STOPPED',remembered};
      else if(m.action==='test'){
        if(fixture.denied)return {ok:false,error:'CHALLENGE_REQUIRED',version:(await fixtureImport('schema.mjs')).VERSION};
        if(m.method==='get_browser_delivery_context')data={store:m.args.store,visible_label_only:true,address_verified:false,delivery:{label:'Тестовая улица, дом 1'}};
        else if(['search_browser_products','read_browser_catalog'].includes(m.method))data={store:m.args.store,items:fixture.items??[{name:'Fixture product'}],address_verified:false,...(m.method==='search_browser_products'?{search_query:m.args.query}:{})};
        else throw Error('Unexpected fixture method');
      }else if(!['status','open','resume'].includes(m.action))throw Error('Unexpected fixture action');
      const response={ok:true,version:(await fixtureImport('schema.mjs')).VERSION,data:structuredClone(data??fixture.status)};
      if(m.action===fixture.deferred){fixture.deferred=null;fixture.pending=true;await new Promise(r=>fixture.resolve=r);}
      return response;
    }}
  };
})();'''


class UITests(ChromiumTestCase):
    def setUp(self):
        context = self.fixture_context(viewport={'width': 1280, 'height': 960})
        self.addCleanup(context.close)
        self.page = context.new_page()
        self.errors = []
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.set_content(connection_html(EXT))
        self.page.add_style_tag(content=(EXT / 'style.css').read_text(encoding='utf-8'))
        self.page.evaluate(MOCK)
        self.page.evaluate(MODULE_LOADER, module_sources(EXT))
        self.page.evaluate("() => fixtureImport('connect.mjs')")
        self.assertCountEqual(
            self.page.locator('#stores .store label').all_text_contents(),
            ['Самокат', 'Ozon', 'Ozon Fresh', 'Wildberries', 'Lamoda', 'Яндекс Лавка', 'Яндекс Маркет', 'AliExpress RU',
             'ВкусВилл', 'Перекрёсток', 'Пятёрочка', 'Магнит', 'Купер', 'Лента', 'Ашан', 'METRO',
             'DNS', 'Ситилинк', 'М.Видео', 'Эльдорадо', 'Лемана ПРО', 'Петрович', 'ВсеИнструменты.ру',
             'ЕАПТЕКА', 'Apteka.ru', 'Здравсити'],
        )
        self.page.evaluate('fixture.calls=[]')

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def start(self):
        self.page.fill('#tunnel-id', 'tunnel_' + 'a' * 32)
        self.page.fill('#runtime-key', 'fixture-personal-runtime-key-not-real')
        self.page.check('#consent')
        self.page.click('#connect')

    def release(self):
        self.page.evaluate('async()=>{fixture.release();await new Promise(requestAnimationFrame);}')

    def assert_stopped(self):
        self.assertEqual(self.page.locator('#code').inner_text(), 'STOPPED')
        self.assertTrue(self.page.locator('#disconnect').is_disabled())
        self.assertTrue(self.page.locator('#connect').is_enabled())
        self.assertEqual(self.page.locator('#runtime-key').input_value(), '')

    def test_version_modes_and_privacy_are_visible(self):
        self.assertEqual(self.page.locator('#parser-version').inner_text(), manifest_version(EXT))
        self.assertEqual(self.page.locator('#test-mode option').count(), 3)
        self.assertIn('подпись доставки', self.page.locator('label.check').filter(has=self.page.locator('#consent')).inner_text())

    def test_lavka_search_and_manual_catalog_use_distinct_runtime_methods(self):
        self.page.select_option('#test-store', 'lavka')
        self.page.fill('#test-query', 'milk')
        self.page.select_option('#test-mode', 'search')
        self.page.click('#test')
        self.page.wait_for_function("document.querySelector('#test-result').textContent.includes('search_query')")
        call = self.page.evaluate("fixture.calls.find(m=>m.action==='test')")
        self.assertEqual(call['method'], 'search_browser_products')
        self.assertEqual(call['args'], {'store': 'lavka', 'limit': 3, 'query': 'milk'})
        self.page.evaluate('fixture.calls=[]')
        self.page.select_option('#test-mode', 'catalog')
        self.page.click('#test')
        self.page.wait_for_function("fixture.calls.some(m=>m.action==='test')")
        call = self.page.evaluate("fixture.calls.find(m=>m.action==='test')")
        self.assertEqual(call['method'], 'read_browser_catalog')
        self.assertEqual(call['args'], {'store': 'lavka', 'limit': 3})

    def test_filtering_never_grants_or_discards_store_consent(self):
        self.assertEqual(self.page.locator('#stores input:checked').count(), 7)
        self.page.fill('#store-filter', 'перекресток')
        self.assertEqual(self.page.locator('.store:visible label').all_text_contents(), ['Перекрёсток'])
        self.page.get_by_role('checkbox', name='Перекрёсток').check()
        self.page.fill('#store-filter', 'zdravcity')
        self.assertFalse(self.page.get_by_role('checkbox', name='Здравсити').is_checked())
        self.page.select_option('#test-store', 'zdravcity')
        self.page.click('#test')
        self.assertIn('STORE_NOT_CONNECTED', self.page.inner_text('#test-status'))
        self.assertEqual(json.loads(self.page.text_content('#test-result'))['error'], 'STORE_NOT_CONNECTED')
        self.page.select_option('#test-store', 'perekrestok')
        self.page.fill('#test-query', 'молоко')
        self.page.click('#test')
        self.page.wait_for_function("fixture.calls.some(m=>m.action==='test')")
        call = self.page.evaluate("fixture.calls.find(m=>m.action==='test')")
        self.assertEqual(call['args'], {'store': 'perekrestok', 'limit': 3, 'query': 'молоко'})
        self.assertNotIn('zdravcity', call['stores'])
        self.assertIn('ozon', call['stores'])

    def test_failed_search_links_to_store_without_granting_access_or_resuming(self):
        page = self.page
        page.select_option('#test-store', 'vkusvill')
        page.fill('#store-filter', 'ozon')
        page.click('#test')
        help_button = page.locator('#test-store-help')
        help_button.click(timeout=3000)
        checkbox = page.get_by_role('checkbox', name='ВкусВилл', exact=True)
        self.assertTrue(checkbox.is_visible())
        self.assertFalse(checkbox.is_checked())
        self.assertTrue(checkbox.evaluate('el=>el===document.activeElement'))
        checkbox.check()
        self.assertTrue(help_button.is_hidden())
        page.evaluate('fixture.denied=true')
        page.click('#test')
        help_button.click(timeout=3000)
        self.assertIn('403', page.inner_text('#test-status'))
        self.assertEqual(page.evaluate('document.activeElement.textContent'), 'Открыть')
        self.assertEqual(page.evaluate("fixture.calls.filter(m=>m.action!=='status').map(m=>m.action)"), ['test'])
        page.select_option('#test-store', 'magnit')
        self.assertTrue(help_button.is_hidden())

    def test_samokat_opt_in_site_search_and_manual_catalog(self):
        consent = self.page.get_by_role('checkbox', name='Самокат', exact=True)
        self.assertFalse(consent.is_checked())
        self.page.select_option('#test-store', 'samokat')
        self.assertTrue(self.page.locator('#test-mode option[value=delivery]').is_disabled())
        self.assertEqual(self.page.input_value('#test-mode'), 'search')
        self.page.fill('#test-query', 'кефир')
        consent.check()
        self.page.click('#test')
        self.page.wait_for_function("fixture.calls.some(m=>m.action==='test')")
        call = self.page.evaluate("fixture.calls.find(m=>m.action==='test')")
        self.assertEqual(call['method'], 'search_browser_products')
        self.assertEqual(call['args'], {'store': 'samokat', 'limit': 3, 'query': 'кефир'})
        self.assertEqual(self.page.evaluate('fixture.requested'), {
            'origins': ['https://samokat.ru/*', 'https://damcdn.samokat.ru/*']
        })
        self.page.select_option('#test-mode', 'catalog')
        self.assertTrue(self.page.locator('#test-query').is_disabled())
        self.page.click('#test')
        self.page.wait_for_function("fixture.calls.filter(m=>m.action==='test').length===2")
        call = self.page.evaluate("fixture.calls.filter(m=>m.action==='test').at(-1)")
        self.assertEqual(call['method'], 'read_browser_catalog')
        self.assertEqual(call['args'], {'store': 'samokat', 'limit': 3})

    def test_changing_query_discards_inflight_result_and_diagnostics(self):
        self.page.evaluate("fixture.defer('test')")
        self.page.fill('#test-query', 'старый запрос')
        self.page.press('#test-query', 'Enter')
        self.page.wait_for_function('fixture.pending===true')
        self.page.fill('#test-query', 'новый запрос')
        self.release()
        self.page.wait_for_function("!document.querySelector('#test').disabled")
        self.assertEqual(self.page.locator('#test-results article').count(), 0)
        self.assertEqual(self.page.text_content('#test-result'), '')
        self.assertTrue(self.page.locator('#test-debug').is_hidden())

    def test_shop_markup_is_text_and_foreign_product_has_no_actions(self):
        self.page.evaluate("""fixture.items=[{
            name:'<img src=x>',url:'https://www.ozon.ru.example.org/product/shirt-123/',
            price_text:'999 ₽ с картой',price_source:'visible_dom',
            price_candidates:[{text:'1200 ₽ без карты',source:'visible_dom'},{text:'799 RUB',source:'json_ld'}]
        }]""")
        self.page.click('#test')
        card = self.page.locator('#test-results article')
        self.assertIn('<img src=x>', card.inner_text())
        self.assertIn('999 ₽ с картой', card.inner_text())
        self.assertIn('1200 ₽ без карты', card.inner_text())
        self.assertIn('Из разметки сайта (JSON-LD): 799 RUB', card.inner_text())
        self.assertEqual(card.locator('img, a, button').count(), 0)
        self.page.click('#enable-all-stores')
        self.assertEqual(card.count(), 0)

    def test_delivery_mode_is_read_only_and_unknown(self):
        self.page.select_option('#test-store', 'ozon')
        ozon = self.page.locator('#stores .store').filter(has=self.page.get_by_role('checkbox', name='Ozon', exact=True))
        ozon.get_by_role('button', name='Открыть', exact=True).click()
        self.page.select_option('#test-mode', 'delivery')
        self.page.click('#test')
        self.page.wait_for_function("document.querySelector('#test-result').textContent.includes('visible_label_only')")
        data = json.loads(self.page.locator('#test-result').inner_text())
        self.assertFalse(data['address_verified'])
        call = self.page.evaluate("fixture.calls.find(m=>m.action==='test')")
        self.assertEqual(call['method'], 'get_browser_delivery_context')
        self.assertEqual(call['args'], {'store': 'ozon'})

    def test_connect_and_stop_use_current_control_ipc_and_clear_ui_key(self):
        self.start()
        self.page.wait_for_function("document.querySelector('#code').textContent==='CONNECTED'")
        self.assertEqual(self.page.locator('#runtime-key').input_value(), '')
        call = self.page.evaluate("fixture.calls.find(m=>m.action==='start')")
        self.assertEqual(call['target'], 'localcart-control')
        self.assertFalse(call['remember'])
        self.assertEqual(call['storage'], 'browser')
        self.assertTrue(call['consent'])
        self.page.click('#disconnect')
        self.page.wait_for_function("document.querySelector('#code').textContent==='STOPPED'")
        self.assert_stopped()

    def test_late_poll_reply_after_stop_cannot_restore_active_ui(self):
        self.start()
        self.page.wait_for_function("document.querySelector('#code').textContent==='CONNECTED'")
        self.page.evaluate("()=>{fixture.defer('status');void fixture.poll();}")
        self.page.wait_for_function('fixture.pending===true')
        self.page.click('#disconnect')
        self.page.wait_for_function("document.querySelector('#code').textContent==='STOPPED'")
        self.release()
        self.assert_stopped()

    def test_late_start_reply_after_stop_cannot_restore_active_ui(self):
        self.page.evaluate("fixture.defer('start')")
        self.start()
        self.page.wait_for_function('fixture.pending===true')
        self.page.click('#disconnect')
        self.page.wait_for_function("document.querySelector('#code').textContent==='STOPPED'")
        self.release()
        self.assert_stopped()

    def test_settings_pagehide_only_clears_its_key_without_sending_stop(self):
        self.start()
        self.page.wait_for_function("document.querySelector('#code').textContent==='CONNECTED'")
        self.page.evaluate("()=>{document.querySelector('#runtime-key').value='fixture-transient-key';window.dispatchEvent(new PageTransitionEvent('pagehide'));}")
        self.assertEqual(self.page.locator('#runtime-key').input_value(), '')
        self.assertTrue(self.page.evaluate('fixture.status.active'))
        self.assertFalse(self.page.evaluate("fixture.calls.some(m=>m.action==='stop')"))

    def test_diagnostics_fallback_is_readonly_and_excludes_private_fields(self):
        self.page.evaluate("""()=>{
          fixture.status.tunnelId='fixture-private-tunnel';fixture.status.apiKey='fixture-private-key';
          Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('fixture-private-clipboard-error');}}});
        }""")
        self.page.click('#copy-diagnostics')
        self.page.wait_for_function("!document.querySelector('#diagnostic-output').hidden")
        value = self.page.locator('#diagnostic-output').input_value()
        self.assertEqual(json.loads(value)['version'], manifest_version(EXT))
        self.assertNotIn('fixture-private-', value)
        self.assertEqual(self.page.locator('#diagnostic-output').get_attribute('readonly'), '')
        self.assertIn('вручную', self.page.locator('#diagnostic-status').inner_text())
        self.assertEqual(self.page.evaluate('fixture.calls.map(m=>m.action)'), ['status'])

    def test_page_layout_has_no_horizontal_overflow(self):
        for width in [1280, 390]:
            self.page.set_viewport_size({'width': width, 'height': 960})
            self.assertTrue(self.page.evaluate('document.documentElement.scrollWidth<=innerWidth'))
        self.page.set_viewport_size({'width': 1280, 'height': 960})
        if preview := os.environ.get('LOCALCART_UI_PREVIEW'):
            self.page.screenshot(path=preview, full_page=True)


if __name__ == '__main__':
    unittest.main(verbosity=2)
