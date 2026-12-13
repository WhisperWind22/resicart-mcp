"""Synthetic Ali review rows shaped by the official 0.35.0 widget, no live calls."""
import json
from http.cookiejar import CookieJar
from types import SimpleNamespace

import pytest

from ozon_mcp import fashion, store_gate, store_reviews
from ozon_mcp.grocery import StoreError

SKU='1005001234567890'
PHOTO='https://ae-pic-a1.aliexpress-media.com/kf/synthetic-review.jpg'


def row():
    return {'product':{'id':SKU,'sourceId':0,'skuProperties':'Synthetic variant'},
        'reviewer':{'name':'Synthetic reviewer'},
        'root':{'id':'review-one','date':'13 ноября 2026','grade':5,'text':'Synthetic review',
                'originalText':None,'images':[{'id':'image-one','url':PHOTO,'analyticEvents':{}}],'comments':[]},
        'additional':None,'interaction':{'likesAmount':2,'isLiked':False}}


class Session:
    def __init__(self, payload=None, status=200, mime='application/json'):
        self.payload={'data':{'reviews':[row()]},'error':None} if payload is None else payload
        self.status=status;self.mime=mime;self.calls=[];self.closed=False
        self.cookies=SimpleNamespace(jar=CookieJar())
    def request(self,method,url,**kwargs):
        self.calls.append((method,url,kwargs))
        raw=self.payload if isinstance(self.payload,bytes) else json.dumps(self.payload).encode()
        if kwargs['content_callback'](raw)==0xFFFFFFFF:raise RuntimeError('overflow')
        return SimpleNamespace(status_code=self.status,headers={'content-type':self.mime})
    def close(self):self.closed=True


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    store_gate._STATE.clear();fashion._LAST_REQUEST.pop('aliexpress',None)
    monkeypatch.setattr(fashion.time,'sleep',lambda _:None)
    yield
    store_gate._STATE.clear();fashion._LAST_REQUEST.pop('aliexpress',None)


def run(fake,tmp_path,**kwargs):
    return store_reviews.reviews('aliexpress',kwargs.pop('product',SKU),limit=kwargs.pop('limit',10),
        root=tmp_path,factory=lambda:fake,**kwargs)


def test_fixed_official_post_exact_identity_photos_and_honest_partial_scope(tmp_path):
    fake=Session();result=run(fake,tmp_path)
    assert fake.closed and len(fake.calls)==1
    method,url,kw=fake.calls[0]
    assert method=='POST' and url=='https://aliexpress.ru/aer-jsonapi/review/v5/desktop/product-reviews'
    assert kw['json']=={'productKey':{'id':SKU,'sourceId':0},'pagination':{'pageNum':1,'pageSize':10},
        'sort':1,'filters':[],'skuFilter':[]}
    assert kw['allow_redirects'] is False and kw['verify'] is True
    assert not any(k.lower().startswith('bx-') for k in kw['headers'])
    assert result['complete'] is False and result['next_page']==2 and result['pagination_verified'] is False
    assert result['reviews_in_scope'] is None and result['returned']==1
    review=result['reviews'][0]
    assert review['product_identity_verified'] is True and review['product_id']==SKU
    assert review['date'] is None and review['date_display']=='13 ноября 2026'
    assert review['photo_urls']==[PHOTO] and review['rating']==5
    assert 'Synthetic reviewer' not in json.dumps(result)


@pytest.mark.parametrize('params',[{'offset':1}])
def test_unproven_pagination_rejected_before_transport(tmp_path,params):
    fake=Session()
    with pytest.raises(StoreError,match='REVIEWS_PARAMETERS_UNSUPPORTED'):run(fake,tmp_path,**params)
    assert not fake.calls


@pytest.mark.parametrize('change',[{'id':'1005001234567891'},{'sourceId':'1'},{'sourceId':False},{'id':None}])
def test_each_row_must_echo_exact_product_and_source(tmp_path,change):
    item=row();item['product'].update(change);fake=Session({'data':{'reviews':[item]}})
    with pytest.raises(StoreError,match='REVIEWS_PRODUCT_IDENTITY_UNVERIFIED'):run(fake,tmp_path)
    assert fake.closed


@pytest.mark.parametrize('payload',[{}, {'data':{}},{'data':{'reviews':None}}, {'data':{'reviews':[]},'error':{'code':'fail'}}])
def test_changed_or_error_envelope_is_not_empty_reviews(tmp_path,payload):
    with pytest.raises(StoreError,match='REVIEWS_SCHEMA_CHANGED'):run(Session(payload),tmp_path)


def test_verified_empty_list_has_unknown_total_and_no_next_page(tmp_path):
    result=run(Session({'data':{'reviews':[]}}),tmp_path)
    assert result['returned']==0 and result['reviews_in_scope'] is None and result['next_page'] is None
    assert result['complete'] is False


@pytest.mark.parametrize('change',[{'grade':True},{'grade':0},{'grade':6},{'text':None},{'date':None},{'images':None},{'id':''}])
def test_root_schema_does_not_invent_missing_values(tmp_path,change):
    item=row();item['root'].update(change)
    with pytest.raises(StoreError,match='REVIEWS_SCHEMA_CHANGED'):run(Session({'data':{'reviews':[item]}}),tmp_path)


def test_duplicate_review_ids_and_oversized_page_rejected(tmp_path):
    for rows in [[row(),row()],[{**row(),'root':{**row()['root'],'id':str(i)}} for i in range(11)]]:
        with pytest.raises(StoreError,match='REVIEWS_SCHEMA_CHANGED'):run(Session({'data':{'reviews':rows}}),tmp_path)


def test_foreign_photo_urls_are_never_returned(tmp_path):
    item=row();item['root']['images'] += [{'id':'other','url':'https://evil.test/photo.jpg'}]
    result=run(Session({'data':{'reviews':[item]}}),tmp_path)
    assert result['reviews'][0]['photo_urls']==[PHOTO]


@pytest.mark.parametrize('status',[302,401,403,429])
def test_blocked_http_never_falls_back_or_retries(tmp_path,status):
    fake=Session(status=status)
    with pytest.raises(StoreError,match='HTTP_ONLY_BLOCKED'):run(fake,tmp_path)
    assert len(fake.calls)==1 and fake.closed


def test_html_challenge_refused_but_review_text_does_not_set_cooldown(tmp_path):
    fake=Session(b'<html><title>Just a moment</title></html>',mime='text/html')
    with pytest.raises(StoreError):run(fake,tmp_path)
    assert len(fake.calls)==1
    store_gate._STATE.clear()
    item=row();item['root']['text']='<title>Just a moment</title>'
    assert run(Session({'data':{'reviews':[item]}}),tmp_path)['returned']==1


def test_strict_json_and_size_limit(tmp_path):
    for payload in [b'{"data":{},"data":{"reviews":[]}}',b'{"data":{"reviews":NaN}}',b'x'*(fashion.MAX_BODY+1)]:
        with pytest.raises(StoreError):run(Session(payload),tmp_path)


def test_imported_context_cookies_and_exact_captured_user_agent_override_stale_config(tmp_path):
    import time
    from ozon_mcp.store_sessions import import_snapshot, save_private
    import_snapshot({'version':1,'store':'aliexpress','context_id':'primary','scope':'catalog',
        'incognito':False,'browser_source':'profile','captured_at':time.time(),'account_consent':False,
        'yandex_sso_consent':False,'user_agent':'Synthetic Ali Browser',
        'cookies':[{'name':'synthetic_session','value':'PRIVATE_SYNTHETIC','domain':'.aliexpress.ru',
          'path':'/','secure':True,'httpOnly':True,'hostOnly':False,'sameSite':'lax','session':True,'expires':None}]},tmp_path)
    save_private(tmp_path/'contexts/primary/aliexpress-fashion.json',{'user_agent':'Synthetic configured UA'})
    fake=Session();result=run(fake,tmp_path,context='primary')
    assert result['session_cookies_applied'] is True
    assert [c.domain for c in fake.cookies.jar]==['.aliexpress.ru']
    assert fake.calls[0][2]['headers']['User-Agent']=='Synthetic Ali Browser'
    saved=json.loads((tmp_path/'contexts/primary/aliexpress-cookies.json').read_text())
    assert saved['user_agent']=='Synthetic Ali Browser'
    assert saved['valid_until']-saved['captured_at']==3600
    assert 'PRIVATE_SYNTHETIC' not in json.dumps(result)
    other=Session();assert run(other,tmp_path,context='home')['session_cookies_applied'] is False
    assert list(other.cookies.jar)==[]


def test_reader_deadline_is_honored_before_transport(tmp_path,monkeypatch):
    original=fashion.Reader
    class Expired(original):
        def __init__(self,*a,**kw):
            super().__init__(*a,**kw);self.deadline=0
    monkeypatch.setattr(fashion,'Reader',Expired)
    fake=Session()
    with pytest.raises(StoreError,match='REQUEST_BUDGET_EXCEEDED'):run(fake,tmp_path)
    assert not fake.calls and fake.closed


def test_expired_imported_cookie_envelope_is_not_used(tmp_path):
    from ozon_mcp.store_sessions import save_private
    save_private(tmp_path/'contexts/home/aliexpress-cookies.json',{'version':2,'store':'aliexpress',
        'context_id':'home','valid_until':1,'cookies':[]})
    fake=Session()
    with pytest.raises(StoreError,match='SESSION_EXPIRED_OR_WRONG_CONTEXT'):run(fake,tmp_path)
    assert not fake.calls


@pytest.mark.parametrize('limit',[1,20,100])
def test_limit_is_upper_bound_and_default_stays_one_ten_row_post(tmp_path,limit):
    values=[{**row(),'root':{**row()['root'],'id':'review-'+str(i)}} for i in range(10)]
    fake=Session({'data':{'reviews':values}})
    result=store_reviews.reviews('aliexpress',SKU,limit=limit,root=tmp_path,factory=lambda:fake)
    assert result['returned']==min(limit,10)
    assert result['matched_in_response']==10 and result['complete'] is False
    assert result['next_page']==2 and result['pagination_verified'] is False
    assert len(fake.calls)==1 and fake.calls[0][2]['json']['pagination']=={'pageNum':1,'pageSize':10}


@pytest.mark.parametrize('ua',[None,False,123,'','bad\r\nHeader: injected','x'*513,'Неверный UA'])
def test_malformed_saved_ali_user_agent_fails_before_session_creation(tmp_path,ua):
    import time
    from ozon_mcp.store_sessions import save_private
    save_private(tmp_path/'contexts/home/aliexpress-cookies.json',{'version':2,'store':'aliexpress',
        'context_id':'home','valid_until':time.time()+300,'user_agent':ua,
        'cookies':[{'name':'synthetic','value':'SYNTHETIC','domain':'.aliexpress.ru','path':'/',
                    'session':True,'expires':None}]})
    with pytest.raises(StoreError,match='SESSION_USER_AGENT_INVALID'):
        store_reviews.reviews('aliexpress',SKU,root=tmp_path,
            factory=lambda:pytest.fail('invalid UA must fail before session creation'))


def test_legacy_ali_cookie_envelope_without_ua_keeps_configured_fallback(tmp_path):
    import time
    from ozon_mcp.store_sessions import save_private
    save_private(tmp_path/'contexts/home/aliexpress-cookies.json',{'version':2,'store':'aliexpress',
        'context_id':'home','valid_until':time.time()+300,
        'cookies':[{'name':'synthetic','value':'SYNTHETIC','domain':'.aliexpress.ru','path':'/',
                    'session':True,'expires':None}]})
    save_private(tmp_path/'contexts/home/aliexpress-fashion.json',{'user_agent':'Legacy configured UA'})
    fake=Session();result=run(fake,tmp_path)
    assert result['session_cookies_applied'] is True
    assert fake.calls[0][2]['headers']['User-Agent']=='Legacy configured UA'


@pytest.mark.parametrize('page,count,next_page',[(2,10,3),(3,1,4),(4,0,None),(500,1,None)])
def test_numeric_requested_page_uses_one_post_and_official_empty_stop_rule(tmp_path,page,count,next_page):
    values=[{**row(),'root':{**row()['root'],'id':'p'+str(page)+'r'+str(i)}} for i in range(count)]
    fake=Session({'data':{'reviews':values}})
    result=run(fake,tmp_path,page=page)
    assert len(fake.calls)==1 and fake.calls[0][2]['json']['pagination']=={'pageNum':page,'pageSize':10}
    assert result['requested_page']==page and result['first_page']==page
    assert result['page_identity_verified'] is False and result['pagination_verified'] is False
    assert result['next_page']==next_page and result['returned']==count
    assert result['complete'] is False and result['reviews_in_scope'] is None


@pytest.mark.parametrize('page',[0,501,True,2.0,'2'])
def test_invalid_numeric_page_never_opens_transport(tmp_path,page):
    fake=Session()
    with pytest.raises(StoreError):run(fake,tmp_path,page=page)
    assert not fake.calls


def test_reader_direct_page_validation_is_before_network(tmp_path):
    fake=Session()
    with fashion.reader('aliexpress','home',root=tmp_path,factory=lambda:fake) as reader:
        for page in [0,501,True,2.0,'2']:
            with pytest.raises(StoreError):reader.request('reviews',sku=SKU,page=page)
    assert not fake.calls


def test_numeric_page_two_preserves_per_row_product_identity_guard(tmp_path):
    item=row();item['product']['id']='1005001234567891';fake=Session({'data':{'reviews':[item]}})
    with pytest.raises(StoreError,match='REVIEWS_PRODUCT_IDENTITY_UNVERIFIED'):
        run(fake,tmp_path,page=2)
    assert len(fake.calls)==1 and fake.calls[0][2]['json']['pagination']['pageNum']==2
