import base64
import copy
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

import pytest
from ozon_mcp import kuper_catalog as kuper, browser_catalog as catalog
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.grocery import StoreError

FIXTURE=Path(__file__).parent/'fixtures/kuper_multisearch_public.json'
def payload():return json.loads(FIXTURE.read_text())
def snapshot(now=None):return kuper.project(payload(),'молоко',captured_at=time.time() if now is None else now,capture_id=str(uuid.uuid4()))

class Registry:
    def __init__(self):self.tools={}
    def tool(self,**kwargs):
        def bind(fn):self.tools[fn.__name__]=fn;return fn
        return bind


def test_observed_product_schema_join_id_money_and_image_parent():
    value=snapshot();rows=value['items']
    assert len(rows)==36 and len({r['store_uuid'] for r in rows})==6
    assert len({r['sku'] for r in rows})==20 and len({r['id'] for r in rows})==36
    assert sum(len(r['images']) for r in rows)==71
    magnit=next(r for r in rows if r['retailer_name']=='Магнит')
    assert magnit['price_rub']=='89.99' and magnit['sku']=='15294886'
    for r in rows:
        assert r['id']==r['store_uuid']+':'+r['sku']
        assert kuper.product_id(r['id'])==r['id']
        assert all(kuper.image_url(url,r['sku'])==url for url in r['images'])
    assert not any(key in json.dumps(value) for key in ['latitude','longitude','sessiontoken','legacy_offer_id','delivery_forecast','shipping_options'])
    assert set(value)==kuper.KEYS


@pytest.mark.parametrize('mutate',[
 lambda x:x['data']['stores'].append(copy.deepcopy(x['data']['stores'][0])),
 lambda x:x['data']['products'].pop(next(iter(x['data']['products']))),
 lambda x:x['data']['products'].__setitem__(str(uuid.uuid4()),[]),
 lambda x:next(iter(x['data']['products'].values()))[0].update(id='999'),
 lambda x:next(iter(x['data']['products'].values()))[0].update(price_type='per_kg'),
 lambda x:next(iter(x['data']['products'].values()))[0].update(price=True),
 lambda x:next(iter(x['data']['products'].values()))[0].update(price=1.001),
])
def test_source_projection_refuses_ambiguous_or_unproven_contract(mutate):
    x=payload();mutate(x)
    with pytest.raises(AccountError):kuper.project(x,'молоко',captured_at=time.time(),capture_id=str(uuid.uuid4()))


@pytest.mark.parametrize('key,value',[
 ('version',1),('version',True),('incognito',True),('browser_login_observed',True),('context_id','other'),
 ('source_kind','rendered'),('source_method','POST'),('source_status',403),('content_type','text/html'),
 ('source_url',kuper.SOURCE+'?lat=PRIVATE'),('headers',{}),('cookies',[]),('account_consent',True),
 ('query','bad'+chr(127)),('scope','account'),('lat','PRIVATE'),('delivery_address','PRIVATE'),('capture_id','bad'),
])
def test_snapshot_authority_and_location_fields_fail_closed(key,value):
    x=snapshot();x[key]=value
    with pytest.raises(AccountError,match='BROWSER_CATALOG_INVALID'):catalog.normalize(x)


@pytest.mark.parametrize('mutate',[
 lambda x:x['items'].append(copy.deepcopy(x['items'][0])),
 lambda x:x['items'][0].update(id=x['items'][0]['sku']),
 lambda x:x['items'][0].update(sku='999'),
 lambda x:x['items'][0].update(store_uuid=str(uuid.uuid4())),
 lambda x:x['items'][0].update(price_rub=89.99),
 lambda x:x['items'][0].update(price_rub=None),
 lambda x:x['items'][0].update(name='bad'+chr(127)),
 lambda x:x['items'][0].update(available_observed=1),
 lambda x:x['items'][0].update(url='https://kuper.ru/products/131513-example'),
 lambda x:x['items'][0].update(url=x['items'][0]['url']+'?token=PRIVATE'),
 lambda x:x['items'][0].update(address='PRIVATE'),
 lambda x:x['items'][0].update(images=x['items'][-1]['images']),
])
def test_exact_offer_and_source_schema_refuses_substitution(mutate):
    x=snapshot();mutate(x)
    with pytest.raises(AccountError,match='BROWSER_CATALOG_INVALID'):catalog.normalize(x)


@pytest.mark.parametrize('asset',[
 'http://127.0.0.1/private',
 's3://other-bucket/products/131513/original/1/date/test.jpg',
 's3://sb-obs-prod-content-images01/products/131513/original/1/date/../test.jpg',
 's3://sb-obs-prod-content-images01/products/999/original/1/date/test.jpg',
])
def test_encoded_cdn_destination_and_wrong_product_are_denied(asset):
    url='https://imgproxy.kuper.ru/imgproxy/width-auto/'+base64.urlsafe_b64encode(asset.encode()).decode()
    with pytest.raises(AccountError,match='IMAGE_DESTINATION_DENIED'):kuper.image_url(url,'131513')


def test_observed_jpeg_extension_keeps_exact_sku_and_snapshot_validation():
    x=payload();row=next(iter(x['data']['products'].values()))[0]
    asset=f's3://sb-obs-prod-content-images01/products/{row["sku"]}/original/1/date/test_1.jpeg'
    image='https://imgproxy.kuper.ru/imgproxy/width-auto/'+base64.urlsafe_b64encode(asset.encode()).decode()
    row['image_urls']=[image]
    value=kuper.project(x,'молоко',captured_at=time.time(),capture_id=str(uuid.uuid4()))
    assert any(item['images']==[image] and item['sku']==row['sku'] for item in value['items'])
    assert kuper.normalize(value)==value
    with pytest.raises(AccountError,match='IMAGE_DESTINATION_DENIED'):kuper.image_url(image,'999')
    png='https://imgproxy.kuper.ru/imgproxy/width-auto/'+base64.urlsafe_b64encode(asset.replace('.jpeg','.png').encode()).decode()
    with pytest.raises(AccountError,match='IMAGE_DESTINATION_DENIED'):kuper.image_url(png,row['sku'])


def test_shared_import_receipt_exact_offer_and_expiry_keep_original_capture(tmp_path):
    value=snapshot();receipt=catalog.import_snapshot(value,tmp_path)
    assert receipt['items']==36 and receipt['valid_until']==value['captured_at']+600
    assert (tmp_path/'contexts/home/kuper-browser-catalog.json').stat().st_mode&0o777==0o600
    result=catalog.search('МОЛОКО',limit=100,root=tmp_path,store='kuper')
    assert result['returned']==36 and result['live_verified'] is False and result['authenticated_verified'] is False
    assert result['source_kind']=='browser_network_projection' and result['complete'] is False
    first=value['items'][0];item=catalog.product(first['id'],'молоко',root=tmp_path,store='kuper')
    assert item['id']==first['id'] and item['capture_id']==receipt['capture_id']
    assert item['availability']['for_delivery'] is None and item['available_observed'] is True
    assert catalog.lookup_receipt({'context_id':'home','capture_id':value['capture_id']},tmp_path,store='kuper')==receipt
    with pytest.raises(StoreError,match='QUERY_MISMATCH'):catalog.search('сыр',root=tmp_path,store='kuper')
    with pytest.raises(StoreError,match='INVALID_PRODUCT'):catalog.product(first['sku'],'молоко',root=tmp_path,store='kuper')
    with pytest.raises(AccountError):catalog.lookup_receipt({'context_id':'other','capture_id':value['capture_id']},tmp_path,store='kuper')


@pytest.mark.parametrize('age,importing',[(601,False),(121,True),(-31,False)])
def test_original_time_is_not_refreshed(age,importing):
    now=time.time();x=snapshot(now-age)
    with pytest.raises(AccountError,match='EXPIRED'):catalog.normalize(x,now=now,importing=importing)


def test_lost_reply_stays_unknown_and_real_receipt_receiver_is_store_bound(tmp_path):
    x=snapshot();target={'version':1,'transport':'local','python':sys.executable,'source_dir':str(Path(__file__).parents[1]/'src'),'config_dir':str(tmp_path/'private'),'state_dir':str(tmp_path/'state')}
    message={'version':1,'operation':'import_kuper_browser_catalog','request_id':str(uuid.uuid4()),'context_id':'home','snapshot':x}
    result=catalog.handle(message,target=target);assert result['imported'] is True and result['store']=='kuper'
    receipt=catalog.handle({'version':1,'operation':'kuper_browser_catalog_receipt','request_id':str(uuid.uuid4()),'context_id':'home','capture_id':x['capture_id']},target=target)
    assert receipt['snapshot_sha256']==result['snapshot_sha256']
    def lost(*a,**k):raise subprocess.TimeoutExpired(a[0],1)
    unknown=catalog.handle(message,target=target,runner=lost)
    assert unknown['imported'] is None and unknown['request_id']==message['request_id']
    message['operation']='import_browser_catalog'
    wrong=catalog.handle(message,target=target,runner=lambda *a,**k:pytest.fail('foreign store dispatch'))
    assert wrong['imported'] is False and wrong['request_id']==message['request_id']


def test_addressed_browser_source_is_explicit_and_uses_no_merchant_requests(tmp_path,monkeypatch):
    from ozon_mcp import addressed
    catalog.import_snapshot(snapshot(),tmp_path);monkeypatch.setattr(catalog,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('HTTP fallback'))
    m=Registry();addressed.register_tools(m);search=m.tools['search_addressed_products']
    result=search('kuper','молоко',source='browser_snapshot',available_only=False,limit=100)
    assert result['returned']==36 and all(i['availability']['for_delivery'] is None for i in result['items'])
    for kwargs in [{'available_only':True},{'page':2},{'offset':1},{'delivery_address':'PRIVATE HOUSE'},{'delivery_max_minutes':10},{'lavka_format':'nearby'},{'context_id':'other'}]:
        with pytest.raises(Exception,match='PARAMETERS_UNSUPPORTED'):search('kuper','молоко',source='browser_snapshot',**({'available_only':False}|kwargs))
    with pytest.raises(Exception,match='PARAMETERS_UNSUPPORTED'):search('magnit','молоко',source='browser_snapshot',available_only=False)


def test_explicit_grocery_images_use_same_fresh_offer_and_never_fetch_merchant(tmp_path,monkeypatch):
    from ozon_mcp import grocery_media,product_media,fashion
    value=snapshot();catalog.import_snapshot(value,tmp_path);monkeypatch.setattr(catalog,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(grocery_media.lavka_results,'search',lambda *a,**k:pytest.fail('merchant fallback'))
    calls=[]
    def load(store,urls,maximum):
        calls.append((store,urls));return [{'data':'jpeg','index':1,'width':1,'height':1}],[]
    monkeypatch.setattr(product_media,'load_images',load)
    m=Registry();grocery_media.register_tools(m);view=m.tools['view_grocery_product_images'];item=value['items'][0]
    result=view('kuper',item['id'],'молоко',source='browser_snapshot',max_images=1)
    assert result.structured_content['capture_id']==value['capture_id'] and result.structured_content['catalog_live_verified'] is False
    assert calls==[('kuper',item['images'])] and fashion.image_url('kuper',item['images'][0])==item['images'][0]
    with pytest.raises(Exception,match='QUERY_MISMATCH'):view('kuper',item['id'],'сыр',source='browser_snapshot')
    assert len(calls)==1


def test_failed_real_kuper_receipt_lookup_is_confirmed_read_failure_not_unknown_import(tmp_path):
    target={'version':1,'transport':'local','python':sys.executable,'source_dir':str(Path(__file__).parents[1]/'src'),'config_dir':str(tmp_path/'private'),'state_dir':str(tmp_path/'state')}
    request={'version':1,'operation':'kuper_browser_catalog_receipt','request_id':str(uuid.uuid4()),'context_id':'home','capture_id':str(uuid.uuid4())}
    result=catalog.handle(request,target=target)
    assert result['request_id']==request['request_id']
    assert result['imported'] is False
    assert result['error']=='BROWSER_CATALOG_RECEIPT_UNCONFIRMED'
    assert not list((tmp_path/'private').glob('contexts/*/kuper-browser-catalog.json'))
