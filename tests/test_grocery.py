"""Synthetic, offline fixtures. These tests do not demonstrate live store compatibility."""
import importlib.util
from http.cookiejar import CookieJar
import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from ozon_mcp import grocery as g


def profile(store='samokat'):
    return {'catalog_pages':['https://samokat.ru/category/test/'] if store=='samokat' else ['https://lavka.yandex.ru/catalog/grocery'],
            'expected_location':'Тестовая улица, 10', 'location_selector':{'attribute':'data-testid','value':'delivery'}, 'price_unit':'rub'}


def samokat(address='Тестовая улица, 10', entities=None):
    data={'props':{'pageProps':{'initialState':{'products':{'entities': entities if entities is not None else {
        'sku-a':{'name':'Молоко тестовое','price':123},'sku-b':{'name':'Хлеб тестовый','price':89}}}}}}}
    return '<html><span data-testid="delivery">'+address+'</span><script id="__NEXT_DATA__" type="application/json">'+json.dumps(data)+'</script></html>'


def lavka(address='Тестовая улица, 10', price='62 ₽ вместо обычной цены 89 ₽'):
    return f'''<html><span data-testid="delivery">{address}</span><div data-item-id="synthetic">
    <a data-type="product-card-link" href="/213/good/synthetic"><span role="text">Молоко из Лавки</span></a>
    <div><span role="text">{price}</span><span aria-hidden="true">9999 ₽</span></div></div></html>'''


def write(root, store='samokat', p=None, expiry=None):
    for name,data in [(f'{store}-profile.json',p or profile(store)),(f'{store}-cookies.json',{
        'store':store,'valid_until':expiry or time.time()+1000,'cookies':[
            {'name':'session','value':'SYNTHETIC','domain':'.'+g.HOSTS[store][0], 'path':'/',
             'expires':time.time()+1000,'secure':True,'hostOnly':False,'httpOnly':True}]})]:
        file=root/name; file.write_text(json.dumps(data)); file.chmod(0o600)


class ParsingTests(unittest.TestCase):
    def test_samokat_known_state(self):
        items,loc=g.parse_page('samokat',samokat(),'https://samokat.ru/',profile())
        self.assertEqual(items[0]['price']['amount'],'123.00');self.assertIsNone(items[0]['available'])
        self.assertEqual(loc['scope'],'address_label');self.assertFalse(loc['warehouse_verified'])
        self.assertNotIn('Тестовая',json.dumps(loc,ensure_ascii=False))
    def test_minor_units_explicit(self):
        p=profile();p['price_unit']='minor'
        items,_=g.parse_page('samokat',samokat(),'https://samokat.ru/',p)
        self.assertEqual(items[0]['price']['amount'],'1.23')
    def test_missing_state_not_empty_search(self):
        with self.assertRaisesRegex(g.StoreError,'SCHEMA_CHANGED'):
            g.parse_page('samokat','<span data-testid="delivery">Тестовая улица, 10</span>','https://samokat.ru/',profile())
    def test_price_object_not_guessed(self):
        with self.assertRaisesRegex(g.StoreError,'PRICE_SCHEMA'):
            g.parse_page('samokat',samokat(entities={'a':{'name':'Тест','price':{'x':100}}}),'https://samokat.ru/',profile())
    def test_empty_samokat_entities_supported(self):
        self.assertEqual(g.parse_page('samokat',samokat(entities={}), 'https://samokat.ru/',profile())[0],[])
    def test_lavka_accessible_prices(self):
        items,_=g.parse_page('lavka',lavka(),'https://lavka.yandex.ru/catalog/grocery',profile('lavka'))
        self.assertEqual(items[0]['price']['amount'],'62.00');self.assertEqual(items[0]['price']['before_discount'],'89.00')
    def test_lavka_current_product_path(self):
        html=lavka().replace('/213/good/synthetic','/catalog/grocery/product/synthetic')
        self.assertEqual(g.parse_page('lavka',html,'https://lavka.yandex.ru/catalog/grocery',profile('lavka'))[0][0]['id'],'synthetic')
    def test_lavka_supermarket_product_path(self):
        html=lavka().replace('/213/good/synthetic','/supermarket/good/synthetic')
        items,_=g.parse_page('lavka',html,'https://lavka.yandex.ru/supermarket/catalog/grocery/category/milk_products',profile('lavka'))
        self.assertEqual(items[0]['id'],'synthetic')
        self.assertEqual(items[0]['price']['amount'],'62.00')
    def test_lavka_external_product_link_rejected(self):
        with self.assertRaisesRegex(g.StoreError,'DESTINATION_DENIED'):
            g.parse_page('lavka',lavka().replace('/213/good/synthetic','https://example.org/x'),'https://lavka.yandex.ru/catalog/grocery',profile('lavka'))
    def test_ambiguous_price_rejected(self):
        with self.assertRaisesRegex(g.StoreError,'PRICE_SCHEMA'):
            g.parse_page('lavka',lavka(price='62 ₽ или 89 ₽'),'https://lavka.yandex.ru/catalog/grocery',profile('lavka'))
    def test_captcha_rejected(self):
        with self.assertRaisesRegex(g.StoreError,'SESSION_BLOCKED'):
            g.parse_page('lavka','<title>Are you a robot?</title>','https://lavka.yandex.ru/catalog/grocery',profile('lavka'))
    def test_location_missing(self):
        with self.assertRaisesRegex(g.StoreError,'LOCATION_UNVERIFIED'):
            g.parse_page('samokat',samokat().replace('data-testid="delivery"','data-testid="other"'),'https://samokat.ru/',profile())
    def test_other_address_same_city_rejected(self):
        with self.assertRaisesRegex(g.StoreError,'LOCATION_MISMATCH'):
            g.parse_page('samokat',samokat('Тестовая улица, 11'),'https://samokat.ru/',profile())
    def test_location_duplicate_rejected(self):
        with self.assertRaisesRegex(g.StoreError,'LOCATION_UNVERIFIED'):
            g.parse_page('samokat',samokat()+'<span data-testid="delivery">Тестовая улица, 10</span>','https://samokat.ru/',profile())
    def test_address_in_product_text_is_not_confirmation(self):
        html=samokat().replace('data-testid="delivery"','data-testid="product-description"')
        with self.assertRaisesRegex(g.StoreError,'LOCATION_UNVERIFIED'):
            g.parse_page('samokat',html,'https://samokat.ru/',profile())
    def test_html_size_limit(self):
        with self.assertRaisesRegex(g.StoreError,'RESPONSE_TOO_LARGE'):
            g.parse_page('samokat','x'*(g.MAX_BYTES+1),'https://samokat.ru/',profile())
    def test_html_depth_limit(self):
        with self.assertRaisesRegex(g.StoreError,'HTML_LIMIT'):
            g.Document('<div>'*100)
    def test_money_invalid(self):
        for value in [True,{},None,-1,'NaN','Infinity','12.123']:
            with self.subTest(value=value): self.assertIsNone(g.amount(value,'rub'))
    def test_money_spaces_decimal(self):
        self.assertEqual(g.amount('1\u202f234,50','rub'),'1234.50')


class ConfigTests(unittest.TestCase):
    def setUp(self): self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name);write(self.root)
    def tearDown(self):self.tmp.cleanup()
    def test_valid_config(self):self.assertEqual(g.load_profile('samokat',self.root)['price_unit'],'rub')
    def test_domains_and_paths(self):
        for url in ['https://samokat.ru.evil.test/','http://samokat.ru/','https://user@samokat.ru/',
                    'https://samokat.ru:443/','https://samokat.ru/api/delete','https://samokat.ru/?url=evil',
                    'https://samokat.ru/%2e%2e/','https://samokat.ru/\n']:
            with self.subTest(url=url),self.assertRaises(g.StoreError):g.safe_url('samokat',url)
    def test_other_yandex_service_rejected(self):
        with self.assertRaises(g.StoreError):g.safe_url('lavka','https://passport.yandex.ru/')
    def test_lavka_supermarket_catalogue_paths(self):
        for path in ('/supermarket/catalog/grocery', '/supermarket/catalog/grocery/',
                     '/supermarket/catalog/grocery/category/milk_products',
                     '/supermarket/catalog/grocery/category/milk_products/milk/'):
            with self.subTest(path=path):
                url='https://lavka.yandex.ru'+path
                self.assertEqual(g.safe_url('lavka',url),url)
    def test_lavka_supermarket_unreviewed_paths_and_parameters_rejected(self):
        for path in ('/supermarket', '/supermarket/cart', '/supermarket/orders',
                     '/supermarket/catalog/orders', '/supermarket/catalog/grocery/category/',
                     '/supermarket/catalog/grocery/category/a/b/c',
                     '/supermarket/catalog/grocery?store_id=other',
                     '/supermarket/catalog/grocery#address',
                     '/supermarket/catalog/grocery/category/%2e%2e'):
            with self.subTest(path=path),self.assertRaises(g.StoreError):
                g.safe_url('lavka','https://lavka.yandex.ru'+path)
        for path in ('/supermarket/good/a/extra', '/supermarket/cart/a',
                     '/supermarket/good/a?store_id=other', '/supermarket/good/a#address'):
            with self.subTest(path=path),self.assertRaises(g.StoreError):
                g.safe_url('lavka','https://lavka.yandex.ru'+path,product=True)
    def test_read_only_endpoints(self):
        for store,url in [('samokat','https://samokat.ru/cart'),('lavka','https://lavka.yandex.ru/orders')]:
            with self.assertRaises(g.StoreError):g.safe_url(store,url)
    def test_private_file_required(self):
        (self.root/'samokat-profile.json').chmod(0o644)
        with self.assertRaisesRegex(g.StoreError,'PERMISSIONS'):g.load_profile('samokat',self.root)
    def test_symlink_rejected(self):
        f=self.root/'samokat-profile.json';f.rename(self.root/'other');f.symlink_to(self.root/'other')
        with self.assertRaisesRegex(g.StoreError,'SYMLINK'):g.load_profile('samokat',self.root)
    def test_bad_location_rule(self):
        p=profile();p['location_selector']=None;write(self.root,p=p)
        with self.assertRaisesRegex(g.StoreError,'LOCATION_RULE'):g.load_profile('samokat',self.root)
    def test_blank_address_not_accepted(self):
        p=profile();p['expected_location']='';write(self.root,p=p)
        with self.assertRaisesRegex(g.StoreError,'LOCATION_REQUIRED'):g.load_profile('samokat',self.root)
    def test_page_budget(self):
        p=profile();p['catalog_pages']*=4;write(self.root,p=p)
        with self.assertRaisesRegex(g.StoreError,'PAGE_LIMIT'):g.load_profile('samokat',self.root)
    def test_cookie_domains(self):
        f=self.root/'samokat-cookies.json';p=json.loads(f.read_text());p['cookies'][0]['domain']='.ozon.ru';f.write_text(json.dumps(p))
        with self.assertRaisesRegex(g.StoreError,'DOMAIN'):g.load_session('samokat',self.root)
    def test_no_common_yandex_cookies(self):
        write(self.root,'lavka');f=self.root/'lavka-cookies.json';p=json.loads(f.read_text());p['cookies'][0]['domain']='.yandex.ru';f.write_text(json.dumps(p))
        with self.assertRaisesRegex(g.StoreError,'DOMAIN'):g.load_session('lavka',self.root)
    def test_session_deadline_enforced(self):
        write(self.root,expiry=1)
        with self.assertRaisesRegex(g.StoreError,'EXPIRED'):g.load_session('samokat',self.root)
    def test_session_wrong_store(self):
        f=self.root/'samokat-cookies.json';p=json.loads(f.read_text());p['store']='lavka';f.write_text(json.dumps(p))
        with self.assertRaisesRegex(g.StoreError,'WRONG_STORE'):g.load_session('samokat',self.root)
    def test_unknown_store(self):
        with self.assertRaisesRegex(g.StoreError,'UNKNOWN_STORE'):g.store_status('../../other',root=self.root)
    def test_status_is_not_live(self):
        result=g.store_status('samokat',root=self.root)
        self.assertTrue(result['configured']);self.assertFalse(result['live_verified']);self.assertNotIn('SYNTHETIC',str(result))
    def test_chips_rejected(self):
        f=self.root/'samokat-cookies.json';p=json.loads(f.read_text());p['cookies'][0]['partitionKey']={};f.write_text(json.dumps(p))
        with self.assertRaises(g.StoreError):g.load_session('samokat',self.root)


class FakeSession:
    def __init__(self, pages, status=200, mime='text/html'):
        self.cookies=SimpleNamespace(jar=CookieJar());self.pages=list(pages);self.calls=[];self.status=status;self.mime=mime;self.closed=False
    def request(self,method,url,**kwargs):
        self.calls.append((method,url,kwargs))
        kwargs['content_callback'](self.pages.pop(0).encode())
        return SimpleNamespace(status_code=self.status,headers={'content-type':self.mime})
    def close(self): self.closed=True


class TransportTests(unittest.TestCase):
    def setUp(self): self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name);write(self.root)
    def tearDown(self):self.tmp.cleanup()
    def test_search_partial_and_values(self):
        fake=FakeSession([samokat()]);res=g.search_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
        self.assertEqual(res['returned'],1);self.assertFalse(res['complete']);self.assertTrue(fake.closed)
        self.assertEqual(fake.calls[0][0],'GET');self.assertFalse(fake.calls[0][2]['allow_redirects']);self.assertTrue(fake.calls[0][2]['verify'])
        self.assertLessEqual(fake.calls[0][2]['timeout'],20);self.assertNotIn('SYNTHETIC',json.dumps(res))
    def test_403_no_retry(self):
        fake=FakeSession(['blocked'],403)
        with self.assertRaisesRegex(g.StoreError,'SESSION_BLOCKED'):
            g.search_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
        self.assertEqual(len(fake.calls),1);self.assertTrue(fake.closed)
    def test_redirect_never_followed(self):
        fake=FakeSession([''],302)
        with self.assertRaisesRegex(g.StoreError,'REDIRECTED'):
            g.search_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
        self.assertEqual(len(fake.calls),1)
    def test_network_error_redacted(self):
        fake=FakeSession([])
        def bad(*args,**kwargs):raise RuntimeError('SYNTHETIC SECRET')
        fake.request=bad
        with self.assertRaisesRegex(g.StoreError,'^HTTP_REQUEST_FAILED$'):
            g.search_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
    def test_second_page_address_change_fails_entire_result(self):
        p=profile();p['catalog_pages'].append('https://samokat.ru/category/second/');write(self.root,p=p)
        fake=FakeSession([samokat(),samokat('Другая улица, 1')])
        with self.assertRaisesRegex(g.StoreError,'LOCATION_MISMATCH'):
            g.search_catalog('samokat','молоко',root=self.root,session_factory=lambda:fake)
        self.assertTrue(fake.closed)
    def test_no_matches_does_not_mean_full_coverage(self):
        fake=FakeSession([samokat()]);res=g.search_catalog('samokat','absent',root=self.root,session_factory=lambda:fake)
        self.assertEqual(res['returned'],0);self.assertFalse(res['complete'])
    def test_invalid_limit_no_request(self):
        with self.assertRaisesRegex(g.StoreError,'LIMIT'):g.search_catalog('samokat','milk',True,root=self.root)
    def test_lavka_pipeline(self):
        write(self.root,'lavka');fake=FakeSession([lavka()]);res=g.search_catalog('lavka','Молоко',root=self.root,session_factory=lambda:fake)
        self.assertEqual(res['items'][0]['price']['amount'],'62.00');self.assertEqual(res['store'],'lavka')
    def test_lavka_soft_hyphen_name_matches_query(self):
        write(self.root,'lavka')
        fake=FakeSession([lavka().replace('Молоко','Моло\u00adко')])
        result=g.search_catalog('lavka','молоко',root=self.root,session_factory=lambda:fake)
        self.assertEqual(result['returned'],1)
        self.assertEqual(result['items'][0]['name'],'Молоко из Лавки')
    def test_lavka_address_soft_hyphen_is_not_ignored(self):
        write(self.root,'lavka');fake=FakeSession([lavka(address='Тестовая улица, 1\u00ad0')])
        with self.assertRaisesRegex(g.StoreError,'LOCATION_MISMATCH'):
            g.search_catalog('lavka','молоко',root=self.root,session_factory=lambda:fake)
    def test_session_expired_no_request(self):
        write(self.root,expiry=1)
        def factory():raise AssertionError('MUST NOT CREATE A CLIENT')
        with self.assertRaisesRegex(g.StoreError,'EXPIRED'):g.search_catalog('samokat','milk',root=self.root,session_factory=factory)
    def test_non_html_failure(self):
        fake=FakeSession(['{}'],mime='application/json')
        with self.assertRaisesRegex(g.StoreError,'CONTENT_TYPE'):
            g.search_catalog('samokat','milk',root=self.root,session_factory=lambda:fake)
    def test_overflow_aborted(self):
        fake=FakeSession(['x'*(g.MAX_BYTES+1)])
        with self.assertRaisesRegex(g.StoreError,'RESPONSE_TOO_LARGE'):
            g.search_catalog('samokat','milk',root=self.root,session_factory=lambda:fake)


if __name__=='__main__':unittest.main()
