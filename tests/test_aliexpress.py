import time
from types import SimpleNamespace
import pytest
from ozon_mcp import aliexpress as a, store_gate
from ozon_mcp.grocery import StoreError

SKU='1005001234567890'
def fixture():
 return {'data':{'productsFeed':{'productsV2':[{'snippetContainer':{'itemData':{'properties':{'id':SKU,'preselectSkuId':'123'},'pdpInfo':{'url':f'https://aliexpress.ru/item/{SKU}.html?sku_id=123','preloadedData':{'title':'Футболка','price':{'currency':'RUB','value':729}}}},'presentations':[{'gallery':{'images':['https://ae-pic-a1.aliexpress-media.com/kf/test.jpg','https://evil.test/x.jpg']}}]}}]}}}
def test_feed_product_identity_images_and_price():
 item=a.items(fixture())[0]
 assert item['id']==SKU and item['price']['amount']=='729.00'
 assert item['images']==['https://ae-pic-a1.aliexpress-media.com/kf/test.jpg']
 assert item['availability']['for_delivery'] is None

def test_mismatched_sku_is_refused():
 data=fixture();data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData']['properties']['id']='1005001234567891'
 with pytest.raises(StoreError,match='PRODUCT_IDENTITY_UNVERIFIED'):a.items(data)

@pytest.mark.parametrize('data',[{}, {'data':{}}, {'data':{'productsFeed':{'productsV2':[{}]}}}])
def test_shell_or_changed_schema_not_empty_store(data):
 with pytest.raises(StoreError,match='ALI_SCHEMA_CHANGED'):a.items(data)

def test_valid_empty_feed():assert a.items({'data':{'productsFeed':{'productsV2':[]}}})==[]

@pytest.mark.parametrize('location',[
 'https://evil.test/aer-api/v2/bx/session/v1/web/aer-cookie/set-directly?cookie_sync_parameters=x',
 'https://login.aliexpress.ru/other?cookie_sync_parameters=x',
 'https://login.aliexpress.ru/aer-api/v2/bx/session/v1/web/aer-cookie/set-directly?next=x',
])
def test_guest_bootstrap_rejects_foreign_destination(monkeypatch,location):
 monkeypatch.setattr(store_gate,'check',lambda *_:None);monkeypatch.setattr(a.time,'sleep',lambda _:None)
 calls=[]
 def request(method,url,**kwargs):calls.append(url);return SimpleNamespace(status_code=302,headers={'location':location})
 r=SimpleNamespace(session=SimpleNamespace(request=request),settings={},deadline=time.monotonic()+45)
 with pytest.raises(StoreError,match='ALI_REDIRECT_DENIED'):a.search(r,'футболка')
 assert len(calls)==1

def test_guest_bootstrap_is_bounded_and_feed_is_fixed(monkeypatch):
 import json
 monkeypatch.setattr(store_gate,'check',lambda *_:None);monkeypatch.setattr(a.time,'sleep',lambda _:None)
 calls=[]
 def request(method,url,**kwargs):
  calls.append((method,url))
  if len(calls)==1:return SimpleNamespace(status_code=302,headers={'location':'https://login.aliexpress.ru/aer-api/v2/bx/session/v1/web/aer-cookie/set-directly?cookie_sync_parameters=opaque'})
  if len(calls)==2:return SimpleNamespace(status_code=302,headers={'location':'https://aliexpress.ru/wholesale?SearchText=shirt&utm_referrer=discarded'})
  assert kwargs['json']['searchText']=='shirt' and kwargs['allow_redirects'] is False
  kwargs['content_callback'](json.dumps(fixture()).encode())
  return SimpleNamespace(status_code=200,headers={'content-type':'application/json'})
 r=SimpleNamespace(session=SimpleNamespace(request=request),settings={},deadline=time.monotonic()+45)
 assert len(a.items(a.search(r,'shirt')))==1
 assert calls[-1]==('POST','https://aliexpress.ru/aer-webapi/v1/search') and len(calls)==3

def test_exact_card_uses_search_metadata_without_visiting_pdp(monkeypatch):
 from contextlib import contextmanager
 from ozon_mcp import fashion
 calls=[]
 @contextmanager
 def reader(*args,**kwargs):
  def request(operation,**kw):calls.append((operation,kw));return fixture()
  yield SimpleNamespace(request=request)
 monkeypatch.setattr(fashion,'reader',reader)
 item=fashion.card('aliexpress',SKU)
 assert calls==[('search',{'query':SKU})]
 assert item['source']=='search_feed_exact_id' and item['detail_scope']=='search_metadata'
 assert item['sizes']==[] and item['availability']['for_delivery'] is None
 with pytest.raises(StoreError,match='PRODUCT_IDENTITY_UNVERIFIED'):fashion.card('aliexpress','1005001234567891')

def test_oversized_body_is_classified_even_when_transport_raises(monkeypatch):
 from ozon_mcp import fashion
 monkeypatch.setattr(store_gate,'check',lambda *_:None);monkeypatch.setattr(a.time,'sleep',lambda _:None)
 def request(*args,**kwargs):
  kwargs['content_callback'](b'x'*(fashion.MAX_BODY+1))
  raise OSError('callback aborted')
 r=SimpleNamespace(session=SimpleNamespace(request=request),settings={},deadline=time.monotonic()+45)
 with pytest.raises(StoreError,match='RESPONSE_TOO_LARGE'):a.search(r,'shirt')

@pytest.mark.parametrize('location',['https://[invalid','https://[::1/path'])
def test_malformed_location_is_bounded_error(monkeypatch,location):
 monkeypatch.setattr(store_gate,'check',lambda *_:None);monkeypatch.setattr(a.time,'sleep',lambda _:None)
 r=SimpleNamespace(session=SimpleNamespace(request=lambda *args,**kwargs:SimpleNamespace(status_code=302,headers={'location':location})),settings={},deadline=time.monotonic()+45)
 with pytest.raises(StoreError,match='ALI_REDIRECT_DENIED'):a.search(r,'shirt')

def test_observed_prefixed_product_url_preserves_numeric_identity():
 from ozon_mcp import fashion
 data=fixture();pdp=data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData']['pdpInfo']
 pdp['url']=f'https://aliexpress.ru/item/0_{SKU}.html?tracking=PRIVATE'
 item=a.items(data)[0]
 assert item['id']==SKU and item['url']==f'https://aliexpress.ru/item/{SKU}.html'
 assert fashion.product_id('aliexpress',pdp['url'])==SKU
 for value in [f'https://evil.test/item/0_{SKU}.html',f'https://aliexpress.ru/item/0_{SKU}.html#fragment',f'https://aliexpress.ru/item/2_{SKU}.html',f'https://u@aliexpress.ru/item/0_{SKU}.html']:
  with pytest.raises(StoreError,match='INVALID_PRODUCT'):fashion.product_id('aliexpress',value)

@pytest.mark.parametrize('stage,value,kind,shape',[
 ('id',123,'int','not_applicable'),('id','PRIVATE','str','not_applicable'),
 ('url','https://aliexpress.ru/item/not-an-id.html?secret=PRIVATE','str','ali_other_path'),
 ('url','https://evil.test/item/0_1005001234567890.html?secret=PRIVATE','str','foreign_origin'),
 ('url','/item/0_1005001234567890.html?secret=PRIVATE','str','relative_prefixed'),
 ('url',None,'null','not_string'),
])
def test_invalid_product_logs_only_safe_shape_without_swallowing(monkeypatch,stage,value,kind,shape):
 from ozon_mcp import diagnostics
 events=[];monkeypatch.setattr(diagnostics,'record',lambda event,**kw:events.append({'event':event,**kw}))
 data=fixture();own=data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData']
 if stage=='id':own['properties']['id']=value
 else:own['pdpInfo']['url']=value
 with pytest.raises(StoreError,match='INVALID_PRODUCT'):a.items(data)
 assert len(events)==1
 event=events[0]
 assert (event['ali_stage'],event['ali_value_type'],event['ali_route_shape'])==(stage,kind,shape)
 assert 'PRIVATE' not in repr(event)
 safe=diagnostics.sanitize_event({**event,'timestamp_ms':1})
 assert safe['ali_stage']==stage and safe['ali_value_type']==kind and safe['ali_route_shape']==shape
 assert 'PRIVATE' not in repr(safe)

def test_prefixed_url_must_still_match_properties_id():
 data=fixture();pdp=data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData']['pdpInfo']
 pdp['url']='https://aliexpress.ru/item/0_1005001234567891.html?fixture=x'
 with pytest.raises(StoreError,match='PRODUCT_IDENTITY_UNVERIFIED'):a.items(data)

def test_diagnostic_is_persisted_as_bounded_enums_without_payload(monkeypatch,tmp_path):
 from ozon_mcp import diagnostics
 monkeypatch.setenv('LOCALCART_DIAGNOSTICS_DIR',str(tmp_path/'diagnostics'))
 data=fixture();own=data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData']
 own['pdpInfo']['url']='https://aliexpress.ru/item/PRIVATE.html?token=PRIVATE'
 with pytest.raises(StoreError,match='INVALID_PRODUCT'):a.items(data)
 log=diagnostics.read_log();event=log['events'][-1]
 assert (event['ali_stage'],event['ali_value_type'],event['ali_route_shape'])==('url','str','ali_other_path')
 assert 'PRIVATE' not in repr(log)
 forged=diagnostics.sanitize_event({**event,'ali_stage':'PRIVATE','ali_route_shape':'PRIVATE','ali_value_type':'PRIVATE'})
 assert 'PRIVATE' not in repr(forged)


def test_observed_feed_routes_and_exact_promotion():
 data=fixture();product=data['data']['productsFeed']['productsV2'][0]
 rows=data['data']['productsFeed']['productsV2']=[{}, {}, {}, {}, product]+[{} for _ in range(12)]+[fixture()['data']['productsFeed']['productsV2'][0]]
 first=rows[4]['snippetContainer']['itemData'];first['properties']['id']='675831736';first['pdpInfo']['url']='https://aliexpress.ru/item/1_675831736.html?fixture=x'
 promo=rows[17]['snippetContainer']['itemData'];promo['pdpInfo']['url']='https://aliexpress.ru/one-price?fixture=x'
 result=a.items(data)
 assert len(result)==1 and result[0]['id']=='675831736'
 assert result[0]['url']=='https://aliexpress.ru/item/675831736.html'

@pytest.mark.parametrize('url',['https://evil.test/one-price','http://aliexpress.ru/one-price',
 'https://aliexpress.ru/one-price#fragment','https://aliexpress.ru/one-price/','/one-price'])
def test_other_promotion_shapes_are_not_silently_skipped(url):
 data=fixture();own=data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData'];own['pdpInfo']['url']=url
 with pytest.raises(StoreError,match='INVALID_PRODUCT'):a.items(data)

def test_promotion_still_requires_valid_id_and_title():
 for field in ['id','title']:
  data=fixture();own=data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData'];own['pdpInfo']['url']='https://aliexpress.ru/one-price'
  if field=='id':own['properties']['id']=123
  else:own['pdpInfo']['preloadedData']['title']=''
  with pytest.raises(StoreError):a.items(data)

def test_prefixed_one_route_still_requires_matching_id():
 data=fixture();own=data['data']['productsFeed']['productsV2'][0]['snippetContainer']['itemData'];own['pdpInfo']['url']='https://aliexpress.ru/item/1_1005001234567891.html'
 with pytest.raises(StoreError,match='PRODUCT_IDENTITY_UNVERIFIED'):a.items(data)
