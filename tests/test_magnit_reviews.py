"""Magnit public SSR only; all data synthetic, no retailer requests."""
import copy
import json
from http.cookiejar import CookieJar
from types import SimpleNamespace

import pytest

from ozon_mcp import magnit_reviews as reviews, store_gate, store_reviews
from ozon_mcp.grocery import StoreError

SKU='1899800733'
URL='https://magnit.ru/product/'+SKU+'-synthetic_milk?shopCode=477502&shopType=express'


def source():
    return {'data':{
        'magnit-personal:goods-detail:0:'+SKU+':992301:dostavka:3':{'id':SKU,'name':'Synthetic milk'},
        'magnit-personal:reviews:0:summary:'+SKU+':dostavka':{
            'reviews':[{'reviewId':'synthetic-review','comment':'Synthetic review','description':'',
                'dateCreated':'2026-11-13T12:00:00+03:00','rating':5,'media':[],
                'isExternal':False,'nameUser':'PRIVATE_REVIEWER','userId':'PRIVATE_USER'}],
            'objectInfo':{'id':SKU,'count_reviews':3,'count_ratings':50}}},
        'state':{'private':'PRIVATE_STATE'}}


def html(value=None):
    flat=[]
    def pack(value):
        index=len(flat);flat.append(None)
        if isinstance(value,dict):flat[index]={k:pack(v) for k,v in value.items()}
        elif isinstance(value,list):flat[index]=[pack(v) for v in value]
        else:flat[index]=value
        return index
    pack(source() if value is None else value)
    return '<html><title>Magnit product</title><script id="__NUXT_DATA__" type="application/json">'+json.dumps(flat)+'</script></html>'


def group(value):
    return value['data']['magnit-personal:reviews:0:summary:'+SKU+':dostavka']


class Session:
    def __init__(self,body=None,status=200,mime='text/html'):
        self.body=html().encode() if body is None else body.encode() if isinstance(body,str) else body
        self.status=status;self.mime=mime;self.calls=[];self.closed=False
        jar=CookieJar();self.cookies=SimpleNamespace(jar=jar)
    def request(self,method,url,**kwargs):
        self.calls.append((method,url,kwargs))
        result=kwargs['content_callback'](self.body)
        if result==0xFFFFFFFF:raise RuntimeError('PRIVATE overflow')
        return SimpleNamespace(status_code=self.status,headers={'content-type':self.mime})
    def close(self):self.closed=True


@pytest.fixture(autouse=True)
def isolated(monkeypatch,tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))
    store_gate._STATE.clear()
    yield
    store_gate._STATE.clear()


def run(fake,**kwargs):
    return store_reviews.reviews('magnit',kwargs.pop('product',URL),factory=lambda:fake,**kwargs)


def test_one_public_get_first_ssr_rows_identity_scope_no_author_or_photos():
    fake=Session();result=run(fake)
    assert len(fake.calls)==1 and fake.closed
    method,url,kwargs=fake.calls[0]
    assert method=='GET' and url==URL and kwargs['allow_redirects'] is False and kwargs['verify'] is True
    assert 0<kwargs['timeout']<=15 and not list(fake.cookies.jar)
    assert not set(k.lower() for k in kwargs['headers'])&{'cookie','authorization','x-permissions-jwt'}
    assert result['product_id']==SKU and result['parent_product_identity_verified'] is True
    assert result['product_identity_verified'] is False and result['scope']=='request_scoped'
    assert result['reviews_in_scope'] is None and result['reported_group_reviews']==3
    assert result['returned']==1 and result['complete'] is False and result['next_page'] is None
    assert result['review_photos_supported'] is False and result['authenticated_verified'] is False
    row=result['reviews'][0]
    assert row['text']=='Synthetic review' and row['date']=='2026-11-13T12:00:00+03:00'
    assert row['date_timezone_verified'] is True and row['sku'] is None
    assert row['photos'] is None and row['photo_urls']==[] and row['photos_verified'] is False
    assert 'PRIVATE' not in json.dumps(result)


@pytest.mark.parametrize('url',[SKU,'https://evil.test/product/'+SKU+'-milk',
    'http://magnit.ru/product/'+SKU+'-milk','https://magnit.ru:443/product/'+SKU+'-milk',
    URL+'&token=private',URL+'&shopCode=1',URL.replace('express','unknown'),URL+'#fragment',
    'https://user@magnit.ru/product/'+SKU+'-milk',URL.replace('/product/','/product/../'),
    URL.replace('477502','%34%37%37%35%30%32'),URL.replace('477502',''),
    URL+'\n','https://magnit.ru/product/'+SKU+'-milk?shopType=express'])
def test_only_exact_canonical_magnit_product_route_and_query(url):
    fake=Session()
    with pytest.raises(StoreError):run(fake,product=url)
    assert not fake.calls


@pytest.mark.parametrize('params',[{'page':2},{'page':True},{'context':'other'},{'offset':11},{'offset':True},{'limit':0}])
def test_unsupported_parameters_are_rejected_without_transport(params):
    fake=Session()
    with pytest.raises(StoreError):run(fake,**params)
    assert not fake.calls


def test_local_offset_never_fetches_later_pages():
    value=source();group(value)['reviews']*=3
    for i,row in enumerate(group(value)['reviews']):
        group(value)['reviews'][i]={**row,'reviewId':'review-'+str(i)}
    fake=Session(html(value));result=run(fake,offset=1,limit=1)
    assert [r['review_id'] for r in result['reviews']]==['review-1']
    assert result['first_offset']==1 and result['next_offset']==2 and len(fake.calls)==1


@pytest.mark.parametrize('change',[
    lambda v:group(v)['objectInfo'].update(id='999999'),
    lambda v:v['data']['magnit-personal:goods-detail:0:'+SKU+':992301:dostavka:3'].update(id='999999'),
    lambda v:v['data'].update({'magnit-personal:reviews:1:summary:'+SKU+':dostavka':copy.deepcopy(group(v))}),
])
def test_exact_pdp_and_single_review_group_are_required(change):
    value=source();change(value)
    with pytest.raises(StoreError,match='REVIEWS_PRODUCT_IDENTITY_UNVERIFIED'):run(Session(html(value)))


@pytest.mark.parametrize('field,value',[('reviewId',''),('rating',True),('rating',6),('dateCreated','yesterday'),
    ('dateCreated','2026-11-13T12:00:00'),('dateCreated','2026-02-30T12:00:00Z'),('comment',None),
    ('isExternal',1),('media',None)])
def test_changed_row_schema_never_invents_values(field,value):
    data=source();group(data)['reviews'][0][field]=value
    with pytest.raises(StoreError):run(Session(html(data)))


def test_duplicates_oversized_rows_and_invalid_group_counts_refused():
    for change in [lambda v:group(v)['reviews'].append(copy.deepcopy(group(v)['reviews'][0])),
        lambda v:group(v).update(reviews=[{**group(v)['reviews'][0],'reviewId':str(i)}for i in range(11)]),
        lambda v:group(v)['objectInfo'].update(count_reviews=True),
        lambda v:group(v)['objectInfo'].update(count_ratings=0)]:
        data=source();change(data)
        with pytest.raises(StoreError):run(Session(html(data)))


def test_unknown_media_stays_explicitly_unsupported():
    data=source();group(data)['reviews'][0]['media']=[{'url':'https://evil.test/private'}]
    result=run(Session(html(data)))
    assert result['review_photos_supported'] is False and result['reviews'][0]['photos'] is None
    assert 'evil.test' not in json.dumps(result)


@pytest.mark.parametrize('body',[
    '<html></html>',html()+html(),html().replace('type="application/json"','type="application/json" type="text/javascript"'),
    html().replace('id="__NUXT_DATA__"','id="__NUXT_DATA__" id="other"'),
    '<script id="__NUXT_DATA__" type="application/json">[{"data":1,"data":2}]</script>',
    '<script id="__NUXT_DATA__" type="application/json">[["ShallowReactive",0]]</script>',
    '<script id="__NUXT_DATA__" type="application/json">[{"data":true}]</script>',
])
def test_strict_nuxt_script_json_and_references(body):
    with pytest.raises(StoreError):run(Session(body))


def test_unrelated_cyclic_cache_is_not_eagerly_expanded():
    body=html();data=json.loads(body.split('application/json">')[1].split('</script>')[0])
    data.append(['ShallowReactive',len(data)])
    body=body.split('application/json">')[0]+'application/json">'+json.dumps(data)+'</script></html>'
    assert run(Session(body))['returned']==1


@pytest.mark.parametrize('suffix',['','</style></html>'])
def test_complete_json_in_unclosed_nuxt_script_is_not_a_complete_ssr_container(suffix):
    body=html().split('</script>')[0]+suffix
    with pytest.raises(StoreError,match='REVIEWS_SCHEMA_CHANGED'):
        run(Session(body))


@pytest.mark.parametrize('status',[301,302,401,403,429])
def test_refusals_never_follow_or_retry(status):
    fake=Session(status=status)
    with pytest.raises(StoreError,match='REVIEWS_HTTP_BLOCKED'):run(fake)
    assert len(fake.calls)==1 and fake.closed
    with pytest.raises(StoreError):run(Session())


def test_challenge_mime_body_budget_and_transport_failures_are_bounded(monkeypatch):
    for fake in [Session('<title>Just a moment</title>'),Session(mime='application/json'),Session(b'x'*(reviews.MAX_BODY+1))]:
        with pytest.raises(StoreError):run(fake)
        assert len(fake.calls)==1 and fake.closed
        store_gate._STATE.clear()
    fake=Session()
    def fail(*a,**k):raise TimeoutError('PRIVATE_COOKIE')
    fake.request=fail
    with pytest.raises(StoreError,match='^REVIEWS_HTTP_FAILED$'):run(fake)
    assert fake.closed


def test_logger_failure_cannot_change_success(monkeypatch):
    monkeypatch.setattr(reviews.diagnostics,'record',lambda *a,**k:(_ for _ in ()).throw(OSError('PRIVATE')))
    assert run(Session())['returned']==1


def test_expired_deadline_and_busy_lock_never_send(monkeypatch):
    clock=iter([100,121]);monkeypatch.setattr(reviews,'time',SimpleNamespace(monotonic=lambda:next(clock)))
    with pytest.raises(StoreError,match='REQUEST_BUDGET_EXCEEDED'):reviews.reviews(URL,factory=Session)


def test_gate_changed_by_session_factory_is_rechecked_before_wire():
    fake=Session()
    def factory():
        store_gate.refuse('magnit','HTTP_403')
        return fake
    with pytest.raises(StoreError,match='STORE_COOLDOWN'):
        reviews.reviews(URL,factory=factory)
    assert not fake.calls and fake.closed


def test_busy_lock_never_creates_session():
    with reviews._LOCK:
        with pytest.raises(StoreError,match='STORE_BUSY'):
            reviews.reviews(URL,factory=lambda:pytest.fail('busy reader created session'))
