"""Synthetic guest catalogue evidence only; no real accounts or store calls."""
import copy
from http.cookiejar import CookieJar
import json
from pathlib import Path
from types import SimpleNamespace
import time
from urllib.parse import parse_qs, urlsplit

import pytest

from ozon_mcp import dixy_native as dixy, delivery_context as dc, store_gate
from ozon_mcp.grocery import StoreError

ADDRESS = 'Санкт-Петербург, Тестовая улица, 10 корпус 2'
DEPOT = 'Санкт-Петербург, Тестовая улица, 12'


def private(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data)); path.chmod(0o600)


@pytest.fixture(autouse=True)
def isolate_gate():
    store_gate._STATE.clear()
    yield
    store_gate._STATE.clear()


@pytest.fixture
def configured(tmp_path):
    now = time.time()
    session = {'version':2,'store':'dixy','context_id':'home','captured_at':now,'valid_until':now+3600,
               'cookies':[{'name':'guest','value':'private-fixture','domain':'dixy.ru','path':'/',
                           'hostOnly':True,'secure':True,'httpOnly':True,'session':True,'expires':None}]}
    profile = {'version':1,'store':'dixy','context_id':'home','address':ADDRESS,'mode':'delivery',
               'depot_address':DEPOT,'depot_id':'12345','session_revision':dc.session_revision(session),
               'source':'guest_catalog_selection'}
    private(tmp_path/'contexts/home/dixy-cookies.json',session)
    private(tmp_path/'contexts/home/dixy-native.json',profile)
    return tmp_path,profile,session


def address_html(address=ADDRESS, mode='delivery'):
    return f'<html><title>Каталог Дикси</title><div class="address desktop {mode}"><span class="address__text">{address}</span></div></html>'


def product(**changes):
    row = {'id':'123','xml_id':'2000271385','title':'Молоко Тестовое 1л','url':'/product/moloko-testovoe-2000271385/',
           'src':'/upload/iblock/abc/test.webp','priceSimple':'94.99','price':"94.<span>99</span><span class='rub'>руб.</span>",
           'canBuy':True,'hidePrice':False,'store':{'storeAddress':DEPOT}}
    return {**row,**changes}


def response(rows=None, query='молоко'):
    rows = [product()] if rows is None else rows
    return {'products':rows,'hasProducts':bool(rows),'query':query,'redirect':None,'redirectMobile':None,
            'template':'untrusted template ignored','lastQueries':False,'categories':[]}


class Fake:
    def __init__(self, pages=None, hook=None):
        self.pages = list(pages if pages is not None else [address_html(),json.dumps(response()),address_html()])
        self.cookies=SimpleNamespace(jar=CookieJar());self.calls=[];self.closed=False;self.hook=hook
    def request(self, method, url, **kwargs):
        self.calls.append((method,url,kwargs))
        assert method=='GET' and kwargs['allow_redirects'] is False and kwargs['verify'] is True
        assert kwargs['timeout']<=20
        if self.hook:self.hook(len(self.calls))
        page=self.pages.pop(0)
        code,text = page if isinstance(page,tuple) else (200,page)
        kwargs['content_callback'](text.encode())
        return SimpleNamespace(status_code=code,headers={'content-type':'text/html; charset=UTF-8'})
    def close(self):self.closed=True


def test_real_schema_search_brackets_address_and_never_promotes_canbuy(configured):
    root,_,_=configured;fake=Fake()
    result=dixy.search('молоко',root=root,session_factory=lambda:fake)
    assert result['returned']==1 and result['complete'] is False
    assert result['location']['address_verified'] is True and result['location']['courier_mode_verified'] is True
    assert result['location']['serviceability_verified'] is False and result['location']['serviceable'] is None
    assert result['location']['catalogue_store_address_verified'] is True
    item=result['items'][0]
    assert item['price']['amount']=='94.99' and item['availability']['catalog_can_buy'] is True
    assert item['availability']['for_delivery'] is None
    assert item['images']==['https://dixy.ru/upload/iblock/abc/test.webp']
    assert item['url']=='https://dixy.ru/product/moloko-testovoe-2000271385/'
    assert result['authenticated_verified'] is False
    assert len(fake.calls)==3 and fake.closed
    assert fake.calls[0][1]==fake.calls[2][1]==dixy.CATALOG
    assert parse_qs(urlsplit(fake.calls[1][1]).query)=={'block':['quickSearch'],'searchQuery':['молоко']}
    assert 'private-fixture' not in json.dumps(result)


def test_available_only_excludes_unknown_without_claiming_empty_store(configured):
    root,_,_=configured;fake=Fake()
    result=dixy.search('молоко',root=root,available_only=True,session_factory=lambda:fake)
    assert result['items']==[] and result['returned']==0 and result['unverified_matches']==1
    assert result['matches_on_first_page']==1 and result['complete'] is False


@pytest.mark.parametrize('pages,code',[
    ([address_html('Санкт-Петербург, Другая улица, 77')],'DIXY_SELECTED_ADDRESS_UNVERIFIED'),
    ([address_html(mode='pickup')],'DIXY_DELIVERY_MODE_UNVERIFIED'),
    ([address_html(),json.dumps(response()),address_html('Санкт-Петербург, Другая улица, 77')],'DIXY_SELECTED_ADDRESS_UNVERIFIED'),
    ([address_html(),json.dumps(response(query='другой запрос'))],'DIXY_SEARCH_SCHEMA_CHANGED'),
    ([address_html(),json.dumps(response([product(store={'storeAddress':'Санкт-Петербург, Другая улица, 77'})]))],'DIXY_CATALOG_DEPOT_MISMATCH'),
    ([address_html(),json.dumps(response([product(url='https://evil.test/product/moloko-testovoe-2000271385/')]))],'DIXY_PRODUCT_SCHEMA_CHANGED'),
    ([address_html(),json.dumps(response([product(priceSimple='NaN')]))],'DIXY_PRICE_SCHEMA_CHANGED'),
])
def test_mismatch_or_schema_error_never_returns_partial_success(configured,pages,code):
    root,_,_=configured;fake=Fake(pages)
    with pytest.raises(StoreError,match=code):dixy.search('молоко',root=root,session_factory=lambda:fake)
    assert fake.closed


def test_session_change_during_request_stops_before_search(configured):
    root,_,session=configured
    def mutate(n):
        if n==1:
            revised=copy.deepcopy(session);revised['cookies'][0]['value']='changed'
            private(root/'contexts/home/dixy-cookies.json',revised)
    fake=Fake(hook=mutate)
    with pytest.raises(StoreError,match='SESSION_CHANGED'):dixy.search('молоко',root=root,session_factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed


def test_http_refusal_retains_gate_and_no_automatic_retry(configured):
    root,_,_=configured;fake=Fake([(403,'private refusal')])
    with pytest.raises(StoreError,match='HTTP_ONLY_BLOCKED'):dixy.search('молоко',root=root,session_factory=lambda:fake)
    with pytest.raises(StoreError,match='DIXY_CONTROL_RECOVERY_REQUIRED'):
        dixy.search('молоко',root=root,session_factory=lambda:pytest.fail('must not open another session'))
    assert len(fake.calls)==1


def test_html_challenge_stops_before_products(configured):
    root,_,_=configured;fake=Fake(['<html><title>Пройдите проверку</title></html>'])
    with pytest.raises(StoreError,match='CHALLENGE_REQUIRED'):dixy.search('молоко',root=root,session_factory=lambda:fake)
    assert len(fake.calls)==1 and store_gate.status('dixy')['blocked']


def test_status_is_local_and_expiry_or_mismatched_revision_is_not_ready(configured):
    root,_,session=configured
    assert dixy.enabled(root=root) and dixy.status(root=root)['configured']
    report=dixy.status(root=root)
    assert ADDRESS not in json.dumps(report) and 'private-fixture' not in json.dumps(report)
    revised=copy.deepcopy(session);revised['captured_at']-=3601;revised['valid_until']-=3601
    private(root/'contexts/home/dixy-cookies.json',revised)
    assert dixy.status(root=root)['configured'] is False


def test_check_reads_only_selected_address_and_no_products(configured):
    root,_,_=configured;fake=Fake([address_html()])
    result=dixy.check(root=root,session_factory=lambda:fake)
    assert result['live_verified'] is True and result['stock_verified'] is False
    assert result['location']['serviceability_verified'] is False and len(fake.calls)==1


def test_unknown_images_omitted_hidden_price_stays_unknown_and_recommendations_filtered(configured):
    root,_,_=configured
    rows=[product(src='https://evil.test/x.webp',hidePrice=True,priceSimple='unavailable'),
          product(xml_id='2000271386',title='Хлеб',url='/product/hleb-2000271386/')]
    fake=Fake([address_html(),json.dumps(response(rows)),address_html()])
    result=dixy.search('молоко',root=root,session_factory=lambda:fake)
    assert result['returned']==1 and result['items'][0]['price'] is None and result['items'][0]['images']==[]


def test_foreign_cookie_domain_is_rejected_before_transport(configured):
    root,profile,session=configured
    session['cookies'][0]['domain']='other.example'
    profile['session_revision']=dc.session_revision(session)
    private(root/'contexts/home/dixy-cookies.json',session)
    private(root/'contexts/home/dixy-native.json',profile)
    assert dixy.status(root=root)['configured'] is False
    with pytest.raises(StoreError,match='COOKIE_DOMAIN_DENIED'):
        dixy.search('молоко',root=root,session_factory=lambda:pytest.fail('must not open transport'))


def test_query_cannot_change_fixed_operation_or_endpoint(configured):
    root,_,_=configured;query='молоко&block=cart'
    fake=Fake([address_html(),json.dumps(response(query=query)),address_html()])
    dixy.search(query,root=root,session_factory=lambda:fake)
    parsed=urlsplit(fake.calls[1][1])
    assert parsed.path=='/ajax/json.php'
    assert parse_qs(parsed.query)=={'block':['quickSearch'],'searchQuery':[query]}
    assert all(method=='GET' for method,_,_ in fake.calls)


def test_explicit_address_mismatch_fails_before_transport(configured):
    root, _, _ = configured
    with pytest.raises(StoreError, match='DIXY_ADDRESS_MISMATCH'):
        dixy.search('молоко', root=root, delivery_address='Санкт-Петербург, Другая улица, 77',
                    session_factory=lambda: pytest.fail('no transport for wrong house'))
    result = dixy.search('молоко', root=root, delivery_address=ADDRESS, session_factory=Fake)
    assert result['location']['address_verified'] is True


def test_registered_mcp_dispatch_uses_native_dixy_without_generic_fallback(monkeypatch):
    from ozon_mcp import addressed
    class Capture:
        def __init__(self): self.tools = {}
        def tool(self, **kwargs):
            def register(fn): self.tools[fn.__name__] = fn; return fn
            return register
    app = Capture(); addressed.register_tools(app)
    monkeypatch.setattr(dixy, 'enabled', lambda context: True)
    calls = []
    monkeypatch.setattr(dixy, 'search', lambda *args, **kwargs: calls.append((args, kwargs)) or {'source':'native'})
    monkeypatch.setattr(addressed.catalog, 'query_catalog', lambda *a, **k: pytest.fail('no generic fallback'))
    result = app.tools['search_addressed_products']('dixy', 'молоко', available_only=False, delivery_address=ADDRESS)
    assert result == {'source':'native'}
    assert calls == [(('молоко', 'home', 20), {'available_only':False, 'delivery_address':ADDRESS})]
    with pytest.raises(Exception, match='UNSUPPORTED_STORE_PARAMETERS'):
        app.tools['search_addressed_products']('dixy', 'молоко', page=2)
    assert len(calls) == 1
