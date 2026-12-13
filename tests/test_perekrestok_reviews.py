"""Observed public review/count shapes; offline transport and identity acceptance."""
import copy
from http.cookiejar import CookieJar
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest

from ozon_mcp import diagnostics, perekrestok_reviews as reviews, store_gate
from ozon_mcp.grocery import StoreError

SKU = '3645807'
IDS = ['eca168aa-9492-4094-9660-75b28f613140','8e701f0c-c7fc-40c6-8033-a2a29cb18b21',
       'bf20922a-da90-4512-97e2-5fca5ac9a028','5688f279-80fd-450f-a5ee-55e75baa2891',
       'd33cf7a4-2499-4530-b439-56244a468e26']


def data(page=1):
    dates=['2026-08-29T14:11:28Z','2026-10-05T11:11:24Z','2026-09-08T14:25:32Z',
           '2026-04-26T02:02:23.144000Z','2026-07-16T12:23:08Z']
    texts=['Вкусное молоко.','Жаль, что пропало молоко этой фирмы 2,5пр','Вкусное молоко','детям нравится','Вкусное молоко']
    return {'items':[{'id':identity,'plu_id':SKU,'rate':5.0,'text':texts[i],
                      'date':date,'likes':1 if i<4 else 0,'dislikes':0,'user_reaction':None}
                     for i,(identity,date) in enumerate(zip(IDS,dates))],
            'page':page,'page_size':5,'has_next_page':True}


def count():
    return {'content':{'plu_id':SKU,'reviews_count':585,'rating':4.97,'rating_count':964,
                       'one':0,'two':1,'three':4,'four':17,'five':942}}


class Fake:
    def __init__(self,responses=None):
        self.responses=list(responses if responses is not None else [data(),count()])
        self.calls=[];self.closed=False;self.cookies=SimpleNamespace(jar=CookieJar())
    def request(self,method,url,**kwargs):
        self.calls.append((method,url,kwargs))
        value=self.responses.pop(0);status,mime,headers=200,'application/json',{}
        if isinstance(value,tuple):status,value,mime,headers=value
        if isinstance(value,Exception):raise value
        body=value if isinstance(value,bytes) else json.dumps(value).encode()
        if kwargs['content_callback'](body)==0xFFFFFFFF:raise RuntimeError('overflow')
        return SimpleNamespace(status_code=status,headers={'content-type':mime,**headers})
    def close(self):self.closed=True


@pytest.fixture(autouse=True)
def isolated_state(monkeypatch,tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path));store_gate._STATE.clear()
    yield
    store_gate._STATE.clear()


def test_observed_public_two_get_contract_exact_plu_and_distinct_counts():
    fake=Fake();result=reviews.reviews(SKU,factory=lambda:fake)
    assert result['store']=='perekrestok' and result['product_id']==SKU and result['requested_sku']==SKU
    assert result['scope']=='sku' and result['product_identity_verified'] is True
    assert result['pdp_identity_verified'] is False and result['url'] is None
    assert result['returned']==result['matched_in_response']==5
    assert result['reported_total']==result['reviews_in_scope']==585
    assert result['rating']=={'rate':4.97,'votes':964}
    assert result['rating_counts']=={'1':0,'2':1,'3':4,'4':17,'5':942}
    assert result['complete'] is False and result['live_verified'] is True
    assert result['authenticated_verified'] is result['session_cookies_applied'] is False
    assert result['upstream_has_next_page'] is True and result['pages_fetched']==1
    assert (result['first_page'],result['first_offset'],result['next_page'],result['next_offset'])==(1,0,2,0)
    first=result['reviews'][0]
    assert first['sku']==SKU and first['product_identity_verified'] is True
    assert first['review_id']==IDS[0] and first['rating']==5.0
    assert first['date']=='2026-08-29T14:11:28+00:00' and first['date_timezone_verified'] is True
    assert result['reviews'][3]['date']=='2026-04-26T02:02:23.144000+00:00'
    assert first['photos'] is None and first['photo_urls']==[] and first['photos_verified'] is False
    assert fake.closed and len(fake.calls)==2
    first_call,last_call=fake.calls
    assert first_call[1]==reviews.SOURCE+'?plu_id=3645807&page=1&page_size=5&sort=useful'
    assert last_call[1]==reviews.SOURCE+'/count?plu_id=3645807'
    for method,url,options in fake.calls:
        assert method=='GET' and urlsplit(url).netloc=='gw-fb5.x5.ru'
        assert options['allow_redirects'] is False and options['verify'] is True
        assert 0<options['timeout']<=15 and options['headers']==reviews.HEADERS
        assert not any(k.lower() in ('authorization','cookie','x-device-id','x-auth') for k in options['headers'])
        assert 'cookies' not in options and 'json' not in options and 'data' not in options


def test_private_or_unverified_extra_fields_never_exported():
    raw=data();raw['items'][0].update(user_reaction='PRIVATE',author='PRIVATE',
        photos=['https://private.test/review.jpg'],account={'token':'PRIVATE'})
    raw['session']='PRIVATE';summary=count();summary['content']['device_id']='PRIVATE'
    result=reviews.reviews(SKU,factory=lambda:Fake([raw,summary]))
    assert 'PRIVATE' not in json.dumps(result) and 'private.test' not in json.dumps(result)
    assert result['reviews'][0]['photos_verified'] is False


def test_guest_response_cookies_cleared_before_each_request():
    class Jar:
        pending=False
        clears=0
        def clear(self):self.pending=False;self.clears+=1
    class ResponseCookies(Fake):
        def __init__(self):super().__init__();self.cookies=SimpleNamespace(jar=Jar())
        def request(self,*args,**kwargs):
            assert self.cookies.jar.pending is False
            result=super().request(*args,**kwargs);self.cookies.jar.pending=True;return result
    fake=ResponseCookies();reviews.reviews(SKU,factory=lambda:fake)
    assert fake.cookies.jar.clears==2 and fake.closed


def test_default_transport_is_fresh_guest_explicit_loopback_proxy_and_tls(monkeypatch):
    from curl_cffi import requests
    created=[];fakes=[Fake(),Fake()]
    def factory(**kwargs):created.append(kwargs);return fakes[len(created)-1]
    monkeypatch.setattr(requests,'Session',factory)
    monkeypatch.setenv('LOCALCART_PROXY','socks5h://127.0.0.1:19633')
    reviews.reviews(SKU);reviews.reviews(SKU)
    assert created==[{'impersonate':'chrome','trust_env':False,'verify':True,
                      'proxy':'socks5h://127.0.0.1:19633'}]*2
    assert all(f.closed for f in fakes)


@pytest.mark.parametrize('product',[None,True,3645807,'0','03645807','-1','1.2','1e7','1'*16,
    '../3645807','https://www.perekrestok.ru/product/milk--3645807'])
def test_only_exact_canonical_plu_opens_transport(product):
    with pytest.raises(StoreError,match='INVALID_PRODUCT'):
        reviews.reviews(product,factory=lambda:pytest.fail('local refusal must not open session'))


@pytest.mark.parametrize('kwargs',[{'context':'other'},{'page':True},{'page':0},{'page':501},
    {'offset':True},{'offset':-1},{'offset':6},{'limit':True},{'limit':0},{'limit':101}])
def test_unsupported_parameters_rejected_before_transport(kwargs):
    with pytest.raises(StoreError,match='REVIEWS_PARAMETERS_'):
        reviews.reviews(SKU,factory=lambda:pytest.fail('local refusal must not open session'),**kwargs)


@pytest.mark.parametrize('change',[
    lambda x:x.update(page=True),lambda x:x.update(page=2),lambda x:x.update(page_size=6),
    lambda x:x.update(page_size=True),lambda x:x.update(has_next_page=1),
    lambda x:x['items'][0].update(id=IDS[0].upper()),lambda x:x['items'][0].update(id='bad'),
    lambda x:x['items'][1].update(id=IDS[0]),lambda x:x['items'][0].update(rate=True),
    lambda x:x['items'][0].update(rate=float('inf')),lambda x:x['items'][0].update(rate=6),
    lambda x:x['items'][0].update(rate=0),lambda x:x['items'][0].update(likes=True),
    lambda x:x['items'][0].update(dislikes=-1),lambda x:x['items'][0].update(text='x'*8001),
    lambda x:x['items'][0].update(text='bad\x00'),lambda x:x['items'][0].update(text=None),
    lambda x:x['items'][0].update(date='2026-02-30T12:00:00Z'),
    lambda x:x['items'][0].update(date='2026-11-13T12:00:00'),
    lambda x:x['items'][0].update(date='2026-11-13T12:00:00+03:00'),
    lambda x:x['items'].append(copy.deepcopy(x['items'][0])),lambda x:x.update(items=[]),
])
def test_list_schema_failure_stops_before_count(change):
    value=data();change(value);fake=Fake([value])
    with pytest.raises(StoreError,match='REVIEWS_SCHEMA_CHANGED'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed


@pytest.mark.parametrize('plu',['3645808',3645807,None,True])
def test_row_cross_product_identity_stops_before_count(plu):
    value=data();value['items'][0]['plu_id']=plu;fake=Fake([value])
    with pytest.raises(StoreError,match='REVIEWS_PRODUCT_IDENTITY_UNVERIFIED'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed


@pytest.mark.parametrize('change',[
    lambda x:x['content'].update(reviews_count=True),lambda x:x['content'].update(reviews_count=4),
    lambda x:x['content'].update(rating_count=585),lambda x:x['content'].update(rating_count=-1),
    lambda x:x['content'].update(one=True),lambda x:x['content'].update(two=-1),
    lambda x:x['content'].update(rating=float('nan')),lambda x:x['content'].update(rating=True),
    lambda x:x['content'].update(rating=5.01),
])
def test_count_schema_is_independent_of_written_review_total(change):
    value=count();change(value);fake=Fake([data(),value])
    with pytest.raises(StoreError,match='REVIEWS_SCHEMA_CHANGED'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==2 and fake.closed


@pytest.mark.parametrize('plu',['3645808',3645807,None,True])
def test_count_exact_product_identity(plu):
    value=count();value['content']['plu_id']=plu;fake=Fake([data(),value])
    with pytest.raises(StoreError,match='REVIEWS_PRODUCT_IDENTITY_UNVERIFIED'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==2 and fake.closed


def test_normalized_text_empty_text_and_local_offset():
    value=data();value['items'][0]['text']=' \n  Молоко\tвкусное!  '
    value['items'][1]['text']=' \n '
    result=reviews.reviews(SKU,limit=2,factory=lambda:Fake([value,count()]))
    assert result['reviews'][0]['text']=='Молоко вкусное!' and result['reviews'][1]['text'] is None
    assert (result['next_page'],result['next_offset'])==(1,2)
    result2=reviews.reviews(SKU,limit=2,offset=2,factory=lambda:Fake())
    assert result2['reviews'][0]['review_id']==IDS[2]
    assert (result2['next_page'],result2['next_offset'])==(1,4)
    result3=reviews.reviews(SKU,limit=2,offset=4,factory=lambda:Fake())
    assert result3['returned']==1 and (result3['next_page'],result3['next_offset'])==(2,0)


def test_page_two_uses_exact_observed_pagination_and_never_walks_automatically():
    fake=Fake([data(page=2),count()]);result=reviews.reviews(SKU,page=2,limit=1,factory=lambda:fake)
    assert result['first_page']==2 and result['returned']==1 and len(fake.calls)==2
    assert parse_qs(urlsplit(fake.calls[0][1]).query)=={'plu_id':[SKU],'page':['2'],'page_size':['5'],'sort':['useful']}
    assert (result['next_page'],result['next_offset'])==(2,1)
    with pytest.raises(StoreError,match='REVIEWS_SCHEMA_CHANGED'):
        reviews.reviews(SKU,page=2,factory=lambda:Fake())


def test_last_page_bound_and_empty_final_page_are_explicit_partial_results():
    value=data(page=500);result=reviews.reviews(SKU,page=500,factory=lambda:Fake([value,count()]))
    assert result['next_page'] is result['next_offset'] is None
    assert result['pagination_limit_reached'] is True and result['upstream_has_next_page'] is True
    value=data(page=2);value.update(items=[],has_next_page=False)
    result=reviews.reviews(SKU,page=2,factory=lambda:Fake([value,count()]))
    assert result['returned']==0 and result['complete'] is False
    assert result['next_page'] is result['next_offset'] is None
    with pytest.raises(StoreError,match='REVIEWS_CURSOR_INVALID'):
        reviews.reviews(SKU,page=2,offset=1,factory=lambda:Fake([value,count()]))


@pytest.mark.parametrize('status',[301,302,307,401,403,429])
@pytest.mark.parametrize('failure_index',[0,1])
def test_refusal_stops_without_retry_redirect_or_fallback(status,failure_index):
    rejected=(status,b'PRIVATE ERROR','text/html',{'location':'https://private.test/PRIVATE','retry-after':'1200'})
    fake=Fake(([data()] if failure_index else [])+[rejected])
    with pytest.raises(StoreError,match='REVIEWS_(REDIRECT_DENIED|HTTP_BLOCKED)'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==failure_index+1 and fake.closed
    assert store_gate.status('perekrestok')['blocked'] is True
    with pytest.raises(StoreError,match='STORE_COOLDOWN'):
        reviews.reviews(SKU,factory=lambda:pytest.fail('refusal must prevent session creation'))


@pytest.mark.parametrize('value,code',[
    ((200,b'<title>SmartCaptcha</title>','text/html',{}),'CHALLENGE_REQUIRED'),
    ((200,b'{}','text/html',{}),'REVIEWS_CONTENT_TYPE_UNSUPPORTED'),
    ((500,b'PRIVATE ERROR','application/json',{}),'REVIEWS_HTTP_UNAVAILABLE'),
    (b'not-json','REVIEWS_SCHEMA_CHANGED'),(b'[]','REVIEWS_SCHEMA_CHANGED'),
    (b'{"items":[],"items":[]}','REVIEWS_SCHEMA_CHANGED'),
    (b'{"rate":NaN}','REVIEWS_SCHEMA_CHANGED'),(b'\xff','REVIEWS_SCHEMA_CHANGED'),
    (RuntimeError('PRIVATE TOKEN'),'REVIEWS_HTTP_FAILED'),
])
def test_unverified_response_never_becomes_empty_success(value,code):
    fake=Fake([value])
    with pytest.raises(StoreError,match='^'+code+'$'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed
    assert store_gate.status('perekrestok')['blocked']==(code=='CHALLENGE_REQUIRED')


def test_response_size_deadline_and_session_cleanup_are_bounded(monkeypatch):
    fake=Fake([b'x'*(reviews.MAX_BODY+1)])
    with pytest.raises(StoreError,match='RESPONSE_TOO_LARGE'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed
    clock=[0.0];monkeypatch.setattr(reviews.time,'monotonic',lambda:clock[0])
    class Slow(Fake):
        def request(self,*args,**kwargs):
            result=super().request(*args,**kwargs);clock[0]=40.0;return result
    fake=Slow([data()])
    with pytest.raises(StoreError,match='REQUEST_BUDGET_EXCEEDED'):
        reviews.reviews(SKU,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed


def test_busy_reader_never_opens_session():
    assert reviews._LOCK.acquire(timeout=0)
    try:
        with pytest.raises(StoreError,match='STORE_BUSY'):
            reviews.reviews(SKU,factory=lambda:pytest.fail('busy must not open session'))
    finally:reviews._LOCK.release()


def test_diagnostics_are_metadata_only_with_guest_auth_status(tmp_path):
    reviews.reviews(SKU,factory=Fake)
    events=diagnostics.read_log(tmp_path)['events']
    assert len(events)==2
    assert all(e['store']=='perekrestok' and e['operation']=='reviews' and e['status']==200
               and e['auth_context_present'] is False for e in events)
    logged=json.dumps(events)
    for excluded in [SKU,*IDS,'Вкусное молоко','gw-fb5.x5.ru','x-capabilities','plu_id']:
        assert excluded not in logged


def test_generic_dispatcher_uses_actual_guest_projection_not_imported_session(monkeypatch):
    from ozon_mcp import store_reviews
    monkeypatch.setattr(store_reviews.fashion,'reader',lambda *a,**k:pytest.fail('imported session reader'))
    fake=Fake([data(page=2),count()])
    result=store_reviews.reviews('perekrestok',SKU,page=2,offset=1,limit=2,factory=lambda:fake)
    assert result['store']=='perekrestok' and result['product_identity_verified'] is True
    assert [r['review_id'] for r in result['reviews']]==IDS[1:3]
    assert (result['next_page'],result['next_offset'])==(2,3)
    assert result['rating']['votes']==964 and result['reviews_in_scope']==585
    assert len(fake.calls)==2 and fake.closed


def test_registered_mcp_tool_uses_actual_guest_receiver_with_fake_transport(monkeypatch):
    from curl_cffi import requests
    from ozon_mcp import store_reviews
    class Registry:
        def __init__(self):self.tools={}
        def tool(self,**kwargs):
            def bind(fn):self.tools[fn.__name__]=fn;return fn
            return bind
    fake=Fake();created=[]
    def factory(**kwargs):created.append(kwargs);return fake
    monkeypatch.setattr(requests,'Session',factory)
    monkeypatch.setattr(store_reviews.fashion,'reader',lambda *a,**k:pytest.fail('imported session reader'))
    m=Registry();store_reviews.register_tools(m)
    result=m.tools['get_store_reviews']('perekrestok',SKU,limit=1,page=1,offset=4)
    assert result['returned']==1 and result['reviews'][0]['review_id']==IDS[4]
    assert result['product_identity_verified'] is True and result['reviews'][0]['sku']==SKU
    assert (result['next_page'],result['next_offset'])==(2,0)
    assert created and len(fake.calls)==2 and fake.closed


def test_untrusted_review_html_title_does_not_set_challenge_gate():
    value=data();value['items'][0]['text']='Текст <title>Captcha</title> отзыва'
    result=reviews.reviews(SKU,factory=lambda:Fake([value,count()]))
    assert result['reviews'][0]['text']==value['items'][0]['text']
    assert store_gate.status('perekrestok')['blocked'] is False
