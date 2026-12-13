"""Synthetic responses only. These tests do NOT prove live retailer compatibility."""
from copy import deepcopy
from http.cookiejar import CookieJar
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from ozon_mcp import delivery_context as d, addressed_catalog as a
from ozon_mcp.grocery import StoreError

spec = importlib.util.spec_from_file_location('address_receiver', ROOT / 'scripts/ozon-session-import.py')
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)


def response():
    return {'location': {'address': 'Тестовая улица, 10 корпус 2', 'fulfillment_id': 'test-shop-a',
                         'mode': 'delivery', 'serviceable': True, 'channel': 'fresh', 'retailer_id': 'chain-a'},
            'items': [{'id': 'test-milk', 'name': 'Молоко тестовое', 'price': '123.45', 'available': True},
                      {'id': 'test-bread', 'name': 'Хлеб тестовый', 'price': 99, 'available': False}]}


def write(path, value):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')
    path.chmod(0o600)


def setup(root, store='samokat', context='home'):
    session = {'store':store, 'context_id':context, 'valid_until':int(time.time()+3600), 'cookies':[
        {'name':'test', 'value':'SYNTHETIC-NOT-A-SECRET', 'domain':d.STORES[store][0],
         'path':'/', 'secure':True, 'hostOnly':True, 'expires':int(time.time()+1800)}]}
    expected = {'address':response()['location']['address'], 'mode':'delivery', 'fulfillment_id':'test-shop-a'}
    if store=='kuper': expected['retailer_id']='chain-a'
    if store=='ozon_fresh': expected['channel']='fresh'
    profile = {'version':1,'store':store,'context_id':context,'session_revision':d.session_revision(session),
               'expected':expected, 'evidence':{k:{'pointer':'/location/'+k} for k in (*expected, 'serviceable')},
               'pages':[{'url':'https://'+d.STORES[store][0]+'/', 'params':{},'format':'json'}],
               'parser':'mapped_json','price_unit':'rub',
               'products':{'items':'/items','id':'/id','name':'/name','price':'/price','available':'/available'}}
    folder=root/'contexts'/context
    write(folder/f'{store}-cookies.json',session);write(folder/f'{store}.json',profile)
    return profile,session


class FakeSession:
    def __init__(self, payloads, hook=None, code=200, content_type='application/json'):
        self.payloads=list(payloads);self.hook=hook;self.calls=[];self.closed=False
        self.cookies=SimpleNamespace(jar=CookieJar());self.code=code;self.content_type=content_type
    def request(self, method, url, **kwargs):
        self.calls.append((method,url,kwargs))
        if self.hook: self.hook()
        value=self.payloads.pop(0)
        kwargs['content_callback'](value if isinstance(value,bytes) else json.dumps(value).encode())
        return SimpleNamespace(status_code=self.code,headers={'content-type':self.content_type})
    def close(self):self.closed=True


class ContextTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
        self.p,self.s=setup(self.root)
    def tearDown(self):self.tmp.cleanup()
    def save(self):write(self.root/'contexts/home/samokat.json',self.p)
    def ctx(self):return d.load_context(self.root,'samokat','home')
    def run_query(self,payloads=None,**kw):
        session=FakeSession(payloads or [response()]);result=a.query_catalog('samokat','молоко',root=self.root,session_factory=lambda:session,**kw)
        self.assertTrue(session.closed);return result
    def test_fractional_import_time_respects_session_expiry(self):
        now = int(time.time()) + 0.75
        envelope = {'version': 2, 'store': 'samokat', 'context_id': 'home',
                    'incognito': True, 'cookies': [{'name': 'synthetic', 'value': 'test',
                    'domain': 'samokat.ru', 'path': '/'}]}
        session = receiver.normalize_payload(envelope, now=now, context_id='home', expected_store='samokat')
        self.assertLessEqual(session['cookies'][0]['expires'], session['valid_until'])
        write(self.root / 'contexts/home/samokat-cookies.json', session)
        self.p['session_revision'] = d.session_revision(session)
        self.save()
        a.cookie_jar(self.ctx(), CookieJar())
    def test_delivery_evidence_and_stock_required(self):
        r=self.run_query(available_only=True)
        self.assertEqual(r['returned'],1);self.assertTrue(r['items'][0]['availability']['for_delivery'])
        self.assertFalse(r['complete']);self.assertFalse(r['location']['reservation'])
    def test_no_address_or_cookie_values_in_result(self):
        r=json.dumps(self.run_query(),ensure_ascii=False)
        for value in ['Тестовая','SYNTHETIC-NOT-A-SECRET',self.p['session_revision'],'test-shop-a']:
            self.assertNotIn(value,r)
    def test_two_addresses_same_city_are_different(self):
        raw=response();raw['location']['address']='Тестовая улица, 10 корпус 3'
        with self.assertRaisesRegex(StoreError,'LOCATION_MISMATCH:address'):self.run_query([raw])
    def test_case_spaces_yo_normalized(self):
        self.p['expected']['address']='  ТЕСТОВАЯ улица, 10 корпус 2  ';self.save()
        self.assertTrue(self.run_query()['location']['address_verified'])
    def test_city_only_rejected(self):
        self.p['expected']['address']='Санкт-Петербург';self.save()
        with self.assertRaisesRegex(StoreError,'ADDRESS_AND_MODE'):self.ctx()
    def test_missing_address_after_good_request_does_not_use_cache(self):
        self.run_query();raw=response();del raw['location']['address']
        with self.assertRaisesRegex(StoreError,'LOCATION_UNVERIFIED:address'):self.run_query([raw])
    def test_missing_fulfillment_cannot_confirm_delivery(self):
        self.p['expected'].pop('fulfillment_id');self.save()
        r=self.run_query(available_only=True)
        self.assertFalse(r['location']['delivery_verified']);self.assertEqual(r['returned'],0)
        self.assertEqual(r['unverified_matches'],1)
    def test_serviceable_false_not_delivery(self):
        raw=response();raw['location']['serviceable']=False
        r=self.run_query([raw]);self.assertIs(r['items'][0]['availability']['for_delivery'],False)
    def test_serviceability_missing_is_unknown(self):
        raw=response();del raw['location']['serviceable']
        self.assertIsNone(self.run_query([raw])['items'][0]['availability']['for_delivery'])
    def test_serviceability_string_is_not_truthy(self):
        raw=response();raw['location']['serviceable']='false'
        with self.assertRaisesRegex(StoreError,'SERVICEABILITY_SCHEMA'):self.run_query([raw])
    def test_catalog_unknown_not_converted_to_available(self):
        raw=response();raw['items'][0].pop('available')
        self.assertIsNone(self.run_query([raw])['items'][0]['availability']['for_delivery'])
    def test_quantity_zero_is_out_of_stock(self):
        self.p['products'].pop('available');self.p['products']['quantity']='/qty';self.save()
        raw=response();raw['items'][0]['qty']=0
        self.assertIs(self.run_query([raw])['items'][0]['availability']['for_delivery'],False)
    def test_bool_quantity_rejected(self):
        self.p['products'].pop('available');self.p['products']['quantity']='/qty';self.save()
        raw=response();raw['items'][0]['qty']=True
        with self.assertRaisesRegex(StoreError,'AVAILABILITY_SCHEMA'):self.run_query([raw])
    def test_quantity_available_conflict(self):
        self.p['products']['quantity']='/qty';self.save();raw=response();raw['items'][0]['qty']=0
        with self.assertRaisesRegex(StoreError,'AVAILABILITY_CONFLICT'):self.run_query([raw])
    def test_session_rotation_before_request(self):
        self.s['cookies'][0]['value']='NEW-SYNTHETIC';write(self.root/'contexts/home/samokat-cookies.json',self.s)
        with self.assertRaisesRegex(StoreError,'SESSION_CHANGED'):self.run_query()
    def test_session_rotation_during_request(self):
        def change():
            self.s['cookies'][0]['value']='CHANGED';write(self.root/'contexts/home/samokat-cookies.json',self.s)
        fake=FakeSession([response()],hook=change)
        with self.assertRaisesRegex(StoreError,'SESSION_CHANGED'):
            a.query_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
        self.assertTrue(fake.closed)
    def test_profile_change_during_request(self):
        def change():self.p['expected']['fulfillment_id']='new';self.save()
        fake=FakeSession([response()],hook=change)
        with self.assertRaisesRegex(StoreError,'CONTEXT_CHANGED'):
            a.query_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
    def test_cross_page_fulfillment_change(self):
        self.p['pages']*=2;self.p['expected'].pop('fulfillment_id');self.p['evidence']['fulfillment_id']={'pointer':'/location/fulfillment_id'};self.save()
        second=response();second['location']['fulfillment_id']='test-shop-b'
        with self.assertRaisesRegex(StoreError,'CONTEXT_CHANGED_BETWEEN_PAGES'):self.run_query([response(),second])
    def test_wrong_session_context(self):
        self.s['context_id']='work';write(self.root/'contexts/home/samokat-cookies.json',self.s)
        with self.assertRaisesRegex(StoreError,'WRONG_CONTEXT'):self.ctx()
    def test_profile_traversal(self):
        for value in ['../home','home/x','HOME','', 'a'*33]:
            with self.subTest(value=value),self.assertRaises(StoreError):d.load_context(self.root,'samokat',value)
    def test_session_expired(self):
        self.s['valid_until']=time.time()-1;write(self.root/'contexts/home/samokat-cookies.json',self.s)
        with self.assertRaisesRegex(StoreError,'SESSION_EXPIRED'):self.ctx()
    def test_file_permissions(self):
        (self.root/'contexts/home/samokat.json').chmod(0o644)
        with self.assertRaisesRegex(StoreError,'CONFIG_PERMISSIONS'):self.ctx()
    def test_cookie_domain_cannot_cross_store(self):
        self.s['cookies'][0]['domain']='lavka.yandex.ru';self.p['session_revision']=d.session_revision(self.s);self.save();write(self.root/'contexts/home/samokat-cookies.json',self.s)
        with self.assertRaisesRegex(StoreError,'COOKIE_DOMAIN_DENIED'):self.run_query()
    def test_symlink_context_rejected(self):
        (self.root/'contexts/work').symlink_to(self.root/'contexts/home',target_is_directory=True)
        with self.assertRaisesRegex(StoreError,'CONFIG_SYMLINK'):d.load_context(self.root,'samokat','work')
    def test_slot_changes_fail(self):
        self.p['expected']['slot_id']='slot-a';self.p['evidence']['slot_id']={'pointer':'/location/slot_id'};self.save()
        raw=response();raw['location']['slot_id']='slot-b'
        with self.assertRaisesRegex(StoreError,'LOCATION_MISMATCH:slot_id'):self.run_query([raw])
    def test_pickup_not_delivery(self):
        self.p['expected']['mode']='pickup';self.save();raw=response();raw['location']['mode']='pickup'
        self.assertIsNone(self.run_query([raw])['items'][0]['availability']['for_delivery'])
    def test_per_item_fulfillment_mismatch(self):
        self.p['products']['fulfillment_id']='/store_id';self.save();raw=response();raw['items'][0]['store_id']='other'
        with self.assertRaisesRegex(StoreError,'PRODUCT_FULFILLMENT'):self.run_query([raw])
    def test_per_item_fulfillment_accepts_matching_numeric_or_string_id(self):
        self.p['products']['fulfillment_id']='/store_id'
        self.p['expected']['fulfillment_id']='99';self.save()
        for value in (99, '99'):
            with self.subTest(value=value):
                raw=response();raw['location']['fulfillment_id']=99
                for item in raw['items']:item['store_id']=value
                self.assertTrue(self.run_query([raw])['location']['delivery_verified'])
    def test_per_item_fulfillment_rejects_mismatch_and_invalid_types(self):
        self.p['products']['fulfillment_id']='/store_id'
        self.p['expected']['fulfillment_id']='99';self.save()
        for value in (100, '100', True, False, 99.0, None, [], {}):
            with self.subTest(value=value):
                raw=response();raw['location']['fulfillment_id']=99
                for item in raw['items']:item['store_id']=value
                with self.assertRaisesRegex(StoreError,'PRODUCT_FULFILLMENT_MISMATCH'):
                    self.run_query([raw])
    def test_unknown_http_endpoint_before_network(self):
        self.p['pages'][0]['url']='https://samokat.ru/api/order/create';self.save()
        with self.assertRaisesRegex(StoreError,'ENDPOINT_NOT_REVIEWED'):self.run_query()
    def test_block_is_not_empty_result(self):
        fake=FakeSession([{}],code=403)
        with self.assertRaisesRegex(StoreError,'SESSION_BLOCKED'):
            a.query_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
        self.assertEqual(len(fake.calls),1)
    def test_new_store_refusal_blocks_next_request_before_network(self):
        from ozon_mcp import store_gate
        original = dict(store_gate._STATE)
        try:
            for store in ('kuper', 'lenta', 'perekrestok', 'pyaterochka', 'magnit', 'dixy'):
                with self.subTest(store=store):
                    store_gate._STATE.clear()
                    setup(self.root, store)
                    refused = FakeSession([{}], code=403)
                    with self.assertRaisesRegex(StoreError, 'SESSION_BLOCKED'):
                        a.query_catalog(store, 'молоко', root=self.root, session_factory=lambda: refused)
                    following = FakeSession([response()])
                    with self.assertRaisesRegex(StoreError, 'STORE_COOLDOWN'):
                        a.query_catalog(store, 'молоко', root=self.root, session_factory=lambda: following)
                    self.assertEqual(len(refused.calls), 1)
                    self.assertEqual(len(following.calls), 0)
        finally:
            store_gate._STATE.clear()
            store_gate._STATE.update(original)

    def test_redirect_not_followed(self):
        fake=FakeSession([{}],code=302)
        with self.assertRaises(StoreError):a.query_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
        self.assertFalse(fake.calls[0][2]['allow_redirects'])
    def test_max_response_bytes(self):
        fake=FakeSession([b'x'*(a.MAX_BYTES+1)])
        with self.assertRaisesRegex(StoreError,'RESPONSE_TOO_LARGE'):
            a.query_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
    def test_numeric_fulfillment_id(self):
        self.p['expected']['fulfillment_id']='99';self.save();raw=response();raw['location']['fulfillment_id']=99
        self.assertTrue(self.run_query([raw])['location']['delivery_verified'])
    def test_explicit_native_mode_map(self):
        self.p['evidence']['mode']['map']={'courier':'delivery'};self.save();raw=response();raw['location']['mode']='courier'
        self.assertTrue(self.run_query([raw])['location']['delivery_verified'])
    def test_native_mode_map_no_default(self):
        self.p['evidence']['mode']['map']={'courier':'delivery'};self.save()
        with self.assertRaisesRegex(StoreError,'LOCATION_UNVERIFIED:mode'):self.run_query()
    def test_status_does_not_claim_live_verification(self):
        result = a.status('samokat', root=self.root)
        self.assertEqual(result.pop('gate'), {'blocked':False, 'retry_after_seconds':0,
                         'reason':None, 'scope':'current_process'})
        self.assertEqual(result, {'store':'samokat','context_id':'home','configured':True,'live_verified':False})
    def test_missing_rules_prevents_readiness(self):
        self.p['evidence']['mode']=None;self.save();self.assertFalse(a.status('samokat',root=self.root)['configured'])


class RegistryTests(unittest.TestCase):
    def test_observed_kuper_web_root_is_reviewed_exact_host(self):
        page={'url':'https://web.kuper.ru/','params':{},'format':'json'}
        self.assertEqual(a.build_url('kuper',page,'молоко',20),'https://web.kuper.ru/')

    def test_kuper_web_context_keeps_exact_cookie_and_redirect_boundaries(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);profile,session=setup(root,'kuper')
            profile['pages'][0]['url']='https://web.kuper.ru/'
            session['cookies'][0]['domain']='.web.kuper.ru'
            session['cookies'][0]['hostOnly']=False
            profile['session_revision']=d.session_revision(session)
            write(root/'contexts/home/kuper.json',profile)
            write(root/'contexts/home/kuper-cookies.json',session)
            fake=FakeSession([{}],code=302)
            with self.assertRaises(StoreError):
                a.query_catalog('kuper','молоко',root=root,session_factory=lambda:fake)
            self.assertEqual(len(fake.calls),1)
            self.assertFalse(fake.calls[0][2]['allow_redirects'])
            self.assertEqual([c.domain for c in fake.cookies.jar],['.web.kuper.ru'])

    def test_kuper_legacy_receiver_only_accepts_exact_observed_web_domain(self):
        for domain in ('.web.kuper.ru','web.kuper.ru'):
            payload={'version':2,'store':'kuper','context_id':'home','incognito':True,
                     'cookies':[{'name':'fixture','value':'synthetic','domain':domain,'path':'/'}]}
            normalized=receiver.normalize_payload(payload,now=time.time(),max_age=3600,
                                                 expected_store='kuper',context_id='home')
            self.assertEqual(normalized['cookies'][0]['domain'],domain)
            for foreign in ('.api.kuper.ru','.web.kuper.ru.evil.test','.other.web.kuper.ru'):
                payload['cookies'][0]['domain']=foreign
                with self.assertRaisesRegex(receiver.ImportRejected,'COOKIE_DOMAIN_DENIED'):
                    receiver.normalize_payload(payload,now=time.time(),expected_store='kuper',context_id='home')

    def test_kuper_web_does_not_allow_unobserved_page_hosts(self):
        for host in ('web.kuper.ru.evil.test','other.web.kuper.ru','api.kuper.ru'):
            with self.assertRaises(StoreError):
                a.build_url('kuper',{'url':'https://'+host+'/','params':{},'format':'json'},'молоко',20)

    def test_nine_explicit_stores(self):self.assertEqual(len(d.STORES),9)
    def test_registry_matches_receiver(self):
        for store,hosts in d.STORES.items():self.assertEqual(hosts,receiver.STORE_HOSTS[store])
    def test_all_nine_synthetic_contexts(self):
        for store in d.STORES:
            with self.subTest(store=store),tempfile.TemporaryDirectory() as td:
                root=Path(td);setup(root,store)
                fake=FakeSession([response()])
                result=a.query_catalog(store,'молоко',root=root,session_factory=lambda:fake)
                self.assertTrue(result['location']['delivery_verified'])
    def test_fresh_requires_observed_channel_not_ozon_ip(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);setup(root,'ozon_fresh');raw=response();raw['location']['channel']='marketplace'
            with self.assertRaisesRegex(StoreError,'LOCATION_MISMATCH:channel'):
                a.query_catalog('ozon_fresh','молоко',root=root,session_factory=lambda:FakeSession([raw]))
    def test_kuper_requires_selected_retailer(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);setup(root,'kuper');raw=response();raw['location']['retailer_id']='another-chain'
            with self.assertRaisesRegex(StoreError,'LOCATION_MISMATCH:retailer_id'):
                a.query_catalog('kuper','молоко',root=root,session_factory=lambda:FakeSession([raw]))
    def test_json_pointer_escaping(self):self.assertEqual(d.pointer({'a/b':{'x~y':3}},'/a~1b/x~0y'),3)
    def test_missing_pointer(self):self.assertIs(d.pointer({},'/absent'),d.MISSING)
    def test_json_duplicate_rejected(self):
        with self.assertRaises(StoreError):d.strict_json('{"a":1,"a":2}')
    def test_json_nan_rejected(self):
        with self.assertRaises(StoreError):d.strict_json('{"a":NaN}')
    def test_offsite_rejected(self):
        for url in ['http://samokat.ru/','https://evil.test/','https://samokat.ru.evil.test/','https://127.0.0.1/','https://samokat.ru:443/']:
            with self.subTest(url=url),self.assertRaises(StoreError):a.build_url('samokat',{'url':url,'params':{},'format':'html'},'x',1)
    def test_query_is_encoded(self):
        url=a.build_url('samokat',{'url':'https://samokat.ru/search/','params':{'q':'{query}'},'format':'html'},'a&store_id=other',5)
        self.assertIn('a%26store_id%3Dother',url)
    def test_lavka_supermarket_catalogue_paths(self):
        for path in ('/supermarket/catalog/grocery', '/supermarket/catalog/grocery/',
                     '/supermarket/catalog/grocery/category/milk_products',
                     '/supermarket/catalog/grocery/category/milk_products/milk/'):
            with self.subTest(path=path):
                url='https://lavka.yandex.ru'+path
                self.assertEqual(a.build_url('lavka',{'url':url,'params':{},'format':'html'},'молоко',5),url)
    def test_lavka_supermarket_private_paths_and_parameters_rejected(self):
        for path in ('/supermarket/cart', '/supermarket/orders', '/supermarket/good/a',
                     '/supermarket/catalog/orders', '/supermarket/catalog/grocery/category/',
                     '/supermarket/catalog/grocery/category/a/b/c',
                     '/supermarket/catalog/grocery?store_id=other',
                     '/supermarket/catalog/grocery#address',
                     '/supermarket/catalog/grocery/category/%2e%2e'):
            with self.subTest(path=path),self.assertRaises(StoreError):
                a.build_url('lavka',{'url':'https://lavka.yandex.ru'+path,'params':{},'format':'html'},'молоко',5)
        with self.assertRaises(StoreError):
            a.build_url('lavka',{'url':'https://lavka.yandex.ru/supermarket/catalog/grocery',
                               'params':{'store_id':'other'},'format':'html'},'молоко',5)
    def test_lenta_known_read_path(self):
        u=a.build_url('lenta',{'url':'https://integration.api.lenta.com/catalog/v1/items','params':{'stores':'99','channel':'lo','query':'{query}'},'format':'json'},'молоко',1)
        self.assertIn('stores=99',u)
    def test_lenta_store_id_alone_is_not_address_evidence(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);setup(root,'lenta');raw=response();del raw['location']
            with self.assertRaisesRegex(StoreError,'LOCATION_UNVERIFIED'):
                a.query_catalog('lenta','молоко',root=root,session_factory=lambda:FakeSession([raw]))
    def test_import_v2_bound_to_store_and_profile(self):
        now=time.time()
        for store in d.STORES:
            data={'version':2,'store':store,'context_id':'home','incognito':True,
                  'cookies':[{'name':'x','value':'SYNTHETIC','domain':d.STORES[store][0]}]}
            out=receiver.normalize_payload(data,now=now,expected_store=store,context_id='home')
            self.assertEqual(out['context_id'],'home')
            with self.assertRaises(receiver.ImportRejected):receiver.normalize_payload(data,now=now,expected_store=store,context_id='work')
    def test_shared_yandex_cookies_stay_denied(self):
        data={'version':2,'store':'lavka','context_id':'home','incognito':True,'cookies':[{'name':'x','value':'SYNTHETIC','domain':'.yandex.ru'}]}
        with self.assertRaises(receiver.ImportRejected):receiver.normalize_payload(data,now=time.time(),expected_store='lavka',context_id='home')

if __name__=='__main__':unittest.main()
