"""Observed Lenta public PDP/list contract; synthetic data, never buyer identities."""
import copy
import importlib
import json
from http.cookiejar import CookieJar
from types import SimpleNamespace
from urllib.parse import parse_qs,urlsplit

import pytest

from ozon_mcp import store_gate,store_reviews
from ozon_mcp.grocery import StoreError

SKU='721842'
SLUG='moloko-bezlaktoznoe-upast-18-bez-zmzh-rossiya-950g'
URL=f'https://lenta.com/product/{SLUG}-{SKU}/'
IMAGE=f'https://cdn.api.lenta.com/resample/webp/500x500/photo/{SKU}/catalog-image/8a198df4-6677-467b-b63e-cf93be6df373.png'


def card():
    return {'id':int(SKU),'name':'Молоко','slug':SLUG,'images':[{'id':int(SKU),'position':1,'medium':IMAGE}],
            'rating':{'rate':4.9,'votes':346},'reviews':[{'userName':'DO_NOT_ECHO'}]}


def row(identity=123,**changes):
    return {'id':identity,'rating':5,'createdAt':'2026-11-11T16:49:33.888179Z','text':'',
            'upvote':2,'downvote':0,'parentId':0,'userName':'DO_NOT_ECHO','isReviewOwner':True,
            'userPic':'https://private.test/avatar','userRating':4,**changes}


def data(*rows):
    return {'reviews':list(rows) if rows else [row()],'total':346}


class Fake:
    def __init__(self,responses=None):
        self.responses=list(responses or [card(),data()]);self.calls=[];self.closed=False
        self.cookies=SimpleNamespace(jar=CookieJar())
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
def clear_gate(monkeypatch,tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path));store_gate._STATE.clear()
    from test_lenta_session import install
    install(tmp_path)
    yield
    store_gate._STATE.clear()


def module():return importlib.import_module('ozon_mcp.lenta_reviews')


def test_dispatch_observed_lenta_public_reviews():
    fake=Fake();result=store_reviews.reviews('lenta',URL,factory=lambda:fake)
    assert result['store']=='lenta' and result['returned']==1 and len(fake.calls)==2


def test_public_request_scoped_rows_omit_buyer_identity_and_unverified_photos(monkeypatch):
    now=module().time.time()
    monkeypatch.setattr(module().time,'time',lambda:now)
    fake=Fake();result=module().reviews(URL,factory=lambda:fake)
    assert result['product_id']==SKU and result['requested_sku']==SKU
    assert result['scope']=='request_scoped' and result['product_identity_verified'] is False
    assert result['pdp_identity_verified'] is True and result['reported_total']==346
    assert result['session_cookies_applied'] is result['authenticated_verified'] is False
    [review]=result['reviews']
    assert review['sku'] is None and review['text'] is None and review['rating']==5
    assert review['photo_urls']==[] and review['photos_verified'] is False
    assert review['date']=='2026-11-11T16:49:33.888179+00:00'
    assert all(x not in str(result) for x in ('DO_NOT_ECHO','userName','isReviewOwner','userRating','avatar'))
    assert fake.closed
    first,last=fake.calls
    assert first[0]==last[0]=='GET'
    assert urlsplit(first[1]).path==f'/api-gateway/v1/catalog/items/{SKU}'
    assert list(parse_qs(urlsplit(first[1]).query))==['timestamp']
    assert parse_qs(urlsplit(first[1]).query)['timestamp']==[str(int(now*1000))]
    assert last[1]==f'https://lenta.com/api-gateway/v1/reviews/list/{SKU}?page=1&pageSize=40'
    for _,_,options in fake.calls:
        assert options['allow_redirects'] is False and options['verify'] is True
        assert 0<options['timeout']<=15 and options['headers']['Accept']=='application/json'
        assert options['headers']['sessiontoken']=='synthetic-only' and options['headers']['User-Agent']=='Synthetic Browser'
        assert 'cookies' not in options


def test_read_product_one_get_exact_public_image_binding():
    fake=Fake([card()]);value=module().read_product(URL,factory=lambda:fake)
    assert value['store']=='lenta' and value['id']==SKU and value['url']==URL and value['images']==[IMAGE]
    assert value['name']=='Молоко' and 'reviews' not in value and len(fake.calls)==1


def test_guest_response_cookies_are_cleared_before_each_request():
    class Jar:
        pending=False
        clears=0
        def clear(self):self.pending=False;self.clears+=1
    class CookieResponse(Fake):
        def __init__(self):super().__init__();self.cookies=SimpleNamespace(jar=Jar())
        def request(self,*args,**kwargs):
            assert self.cookies.jar.pending is False
            response=super().request(*args,**kwargs)
            self.cookies.jar.pending=True
            return response
    fake=CookieResponse();module().reviews(URL,factory=lambda:fake)
    assert fake.cookies.jar.clears==2 and fake.closed


def test_default_transport_is_fresh_guest_explicit_proxy_and_tls(monkeypatch):
    from curl_cffi import requests
    created=[];fake=Fake([card()])
    def factory(**kwargs):created.append(kwargs);return fake
    monkeypatch.setattr(requests,'Session',factory)
    monkeypatch.setenv('LOCALCART_PROXY','socks5h://127.0.0.1:19633')
    module().read_product(SKU)
    assert created==[{'impersonate':'chrome','trust_env':False,'verify':True,
                     'proxy':'socks5h://127.0.0.1:19633'}]


@pytest.mark.parametrize('change',[
    lambda p:p.update(id=721843),lambda p:p.update(id=True),lambda p:p.update(slug='other'),
    lambda p:p['images'][0].update(id=721843),lambda p:p['images'][0].update(medium=IMAGE.replace('/721842/','/721843/')),
])
def test_wrong_pdp_or_image_identity_stops_before_review_get(change):
    value=card();change(value);fake=Fake([value])
    with pytest.raises(StoreError):module().reviews(URL,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed


@pytest.mark.parametrize('product',['https://evil.test/product/milk-721842/',URL+'?token=x',
                                  URL+'#reviews',URL.replace('https:','http:'),'../721842'])
def test_arbitrary_product_input_never_opens_transport(product):
    with pytest.raises(StoreError):module().reviews(product,factory=lambda:pytest.fail('no request'))


@pytest.mark.parametrize('kwargs',[{'context':'other'},{'page':2},{'offset':41},{'limit':True},{'offset':True}])
def test_unsupported_cursor_or_context_is_local(kwargs):
    with pytest.raises(StoreError):module().reviews(URL,factory=lambda:pytest.fail('no request'),**kwargs)


@pytest.mark.parametrize('change',[
    lambda v:v['reviews'][0].update(id=True),lambda v:v['reviews'][0].update(rating=6),
    lambda v:v['reviews'][0].update(createdAt='2026-02-31T00:00:00Z'),
    lambda v:v['reviews'][0].update(createdAt='2026-11-11T00:00:00'),
    lambda v:v['reviews'][0].update(upvote=True),lambda v:v['reviews'][0].update(parentId=123),
    lambda v:v['reviews'].append(copy.deepcopy(v['reviews'][0])),lambda v:v.update(total=True),
    lambda v:v.update(total=0),
])
def test_review_schema_changes_never_become_an_empty_success(change):
    value=data();change(value)
    with pytest.raises(StoreError,match='^REVIEWS_SCHEMA_CHANGED$'):
        module().reviews(URL,factory=lambda:Fake([card(),value]))


def test_local_offset_is_bounded_to_one_fresh_first_page():
    result=module().reviews(SKU,offset=1,limit=1,factory=lambda:Fake([card(),data(row(1),row(2),row(3))]))
    assert result['reviews'][0]['review_id']=='2' and result['next_offset']==2
    assert result['complete'] is False and result['source_page_size']==40
    value=data();value.update(reviews=[],total=0)
    assert module().reviews(SKU,factory=lambda:Fake([card(),value]))['returned']==0


@pytest.mark.parametrize('status',[302,401,403,429])
def test_refusal_blocks_followup_and_later_attempt_without_fallback(status):
    fake=Fake([(status,b'blocked','text/html',{'location':URL})])
    with pytest.raises(StoreError):module().reviews(URL,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed and store_gate.status('lenta')['blocked']
    with pytest.raises(StoreError,match='STORE_COOLDOWN'):
        module().reviews(URL,factory=lambda:pytest.fail('must not retry'))


@pytest.mark.parametrize('body',[b'{"reviews":[],"total":0,"total":1}',b'{"reviews":[],"total":NaN}',b'not-json'])
def test_invalid_or_duplicate_json_is_rejected(body):
    with pytest.raises(StoreError,match='^REVIEWS_SCHEMA_CHANGED$'):
        module().reviews(URL,factory=lambda:Fake([card(),body]))


def test_size_and_transport_exceptions_remain_value_free(monkeypatch):
    m=module();monkeypatch.setattr(m,'MAX_BODY',8)
    with pytest.raises(StoreError,match='^RESPONSE_TOO_LARGE$'):
        m.reviews(URL,factory=lambda:Fake([b'x'*9]))
    with pytest.raises(StoreError,match='^REVIEWS_HTTP_FAILED$'):
        m.reviews(URL,factory=lambda:Fake([RuntimeError('PRIVATE_COOKIE')]))


def test_json_review_copy_cannot_set_challenge_cooldown():
    text='Текст <title>Captcha</title> отзыва'
    fake=Fake([card(),data(row(text=text))])
    result=module().reviews(URL,factory=lambda:fake)
    assert result['reviews'][0]['text']==text
    assert len(fake.calls)==2 and fake.closed
    assert store_gate.status('lenta')['blocked'] is False


def test_json_product_copy_cannot_set_challenge_cooldown():
    value=card();value['name']='<title>Access denied</title> — название товара'
    fake=Fake([value]);result=module().read_product(URL,factory=lambda:fake)
    assert result['name']==value['name'] and len(fake.calls)==1 and fake.closed
    assert store_gate.status('lenta')['blocked'] is False


@pytest.mark.parametrize('mime',['text/html','application/json'])
def test_actual_html_challenge_stops_lenta_even_with_json_mime(mime):
    fake=Fake([(200,b'\xef\xbb\xbf \r\n<html><title>Captcha</title></html>',mime,{})])
    with pytest.raises(StoreError,match='^CHALLENGE_REQUIRED$'):
        module().reviews(URL,factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed
    assert store_gate.status('lenta')['reason']=='CHALLENGE'
