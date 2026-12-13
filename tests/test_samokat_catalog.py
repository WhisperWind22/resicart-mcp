import copy
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

import pytest
from ozon_mcp import samokat_catalog as samokat, browser_catalog as catalog
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.grocery import StoreError

FIXTURE = Path(__file__).parent / 'fixtures/samokat_search_public.json'
def payload(): return json.loads(FIXTURE.read_text())
def snapshot(now=None):
    raw = payload()
    return samokat.project(raw, 'молоко', raw['result'][0]['showcaseId'],
                           captured_at=time.time() if now is None else now, capture_id=str(uuid.uuid4()))

class Registry:
    def __init__(self): self.tools = {}
    def tool(self, **kwargs):
        def bind(fn): self.tools[fn.__name__] = fn; return fn
        return bind


def test_observed_search_projects_minor_units_and_deliberate_prefix():
    x = snapshot()
    assert x['source_items'] == 147 and len(x['items']) == 100
    first = x['items'][0]
    assert first['price_rub'] == '89.00'
    assert first['id'] == 'b1464c02-ef08-11e8-80c5-0cc47a817925'
    assert first['url'] == 'https://samokat.ru/product/moloko-domik-v-derevne-2-5-pasterizovannoe-930-ml'
    assert first['quantity_observed'] == 10
    assert set(x) == samokat.KEYS and set(first) == samokat.ITEM_KEYS
    assert all('score' not in r and 'rating' not in r for r in x['items'])


@pytest.mark.parametrize('mutate', [
    lambda r: r['result'].append(copy.deepcopy(r['result'][0])),
    lambda r: r['result'][0].update(showcaseId=str(uuid.uuid4())),
    lambda r: r['result'][0].update(queryCorrection='сыр'),
    lambda r: r['result'][0]['items'][0]['prices'].update(current=True),
    lambda r: r['result'][0]['items'][0]['prices'].update(current=89.5),
    lambda r: r['result'][0]['items'][0].update(quantity=True),
    lambda r: r['result'][0]['items'][0].update(quantity=-1),
    lambda r: r['result'][0]['items'][0].update(type='AD'),
    lambda r: r['result'][0]['items'][0].update(slug='../private'),
    lambda r: r['result'][0]['items'][101].update(id=r['result'][0]['items'][0]['id']),
    lambda r: r['result'][0]['items'][101].update(name='bad\x7f'),
    lambda r: r['result'][0]['items'][101].update(name='\nbad'),
    lambda r: r['result'][0]['items'][101]['media'][0].update(url='http://127.0.0.1/private'),
])
def test_entire_source_validated_before_truncation(mutate):
    r = payload(); showcase = r['result'][0]['showcaseId']; mutate(r)
    with pytest.raises(AccountError):
        samokat.project(r, 'молоко', showcase, captured_at=time.time(), capture_id=str(uuid.uuid4()))


@pytest.mark.parametrize('key,value', [
    ('version', True), ('source_items', True), ('source_items', 99), ('source_items', 1001),
    ('context_id', 'other'), ('source_method', 'GET'), ('source_url', samokat.SOURCE+'?token=secret'),
    ('source_status', 302), ('incognito', True), ('browser_login_observed', True),
    ('cookies', []), ('headers', {}), ('address', 'private'), ('query', 'bad\x7f'),
])
def test_snapshot_authority_is_narrow(key,value):
    x = snapshot(); x[key] = value
    with pytest.raises(AccountError): catalog.normalize(x)


@pytest.mark.parametrize('url', [
    'https://damcdn.samokat.ru.evil.test/dam-storage-ext-env-prod/2026/05/a?resolution=480x480',
    'https://damcdn.samokat.ru/dam-storage-ext-env-prod/2026/05/9a23f456-2614-4b63-9c0b-163fc977ca57?resolution=1000x1000',
    'https://damcdn.samokat.ru/dam-storage-ext-env-prod/2026/05/9a23f456-2614-4b63-9c0b-163fc977ca57?resolution=480x480&token=secret',
    'http://127.0.0.1/image',
])
def test_only_observed_public_image_route_allowed(url):
    with pytest.raises(AccountError): samokat.image_url(url)


@pytest.mark.parametrize('mutate', [
    lambda x:x['items'][0].update(id='B1464C02-EF08-11E8-80C5-0CC47A817925'),
    lambda x:x['items'][1].update(showcase_uuid=str(uuid.uuid4())),
    lambda x:x['items'][0].update(quantity_observed=True),
    lambda x:x['items'][0].update(price_rub='89'),
    lambda x:x['items'][0].update(url=x['items'][0]['url']+'?token=private'),
    lambda x:x['items'][0].update(rating=5),
    lambda x:x['items'][0].update(images=x['items'][0]['images']*2),
])
def test_projected_item_identity_authority_and_destinations(mutate):
    x=snapshot(); mutate(x)
    with pytest.raises(AccountError):catalog.normalize(x)


@pytest.mark.parametrize('age,importing', [(601,False),(121,True),(-31,False)])
def test_original_expiry_not_renewed(age,importing):
    now=time.time(); x=snapshot(now-age)
    with pytest.raises(AccountError,match='EXPIRED'): catalog.normalize(x,now=now,importing=importing)


def test_shared_receipt_lookup_product_and_expiry(tmp_path,monkeypatch):
    x=snapshot(); receipt=catalog.import_snapshot(x,tmp_path)
    assert receipt['items']==100 and receipt['valid_until']==x['captured_at']+600
    path=tmp_path/'contexts/home/samokat-browser-catalog.json'
    assert path.stat().st_mode&0o777==0o600
    result=catalog.search('МОЛОКО',root=tmp_path,store='samokat',limit=100)
    assert result['source_items']==147 and result['truncated'] is True and result['complete'] is False
    assert result['live_verified'] is False and result['authenticated_verified'] is False
    assert result['location']=={'address_verified':False,'delivery_eta_verified':False}
    assert result['items'][0]['availability']['for_delivery'] is None
    item=catalog.product(x['items'][0]['id'],'молоко',root=tmp_path,store='samokat')
    assert item['capture_id']==x['capture_id']
    with pytest.raises(StoreError,match='QUERY_MISMATCH'): catalog.search('сыр',root=tmp_path,store='samokat')
    with pytest.raises(StoreError,match='INVALID_PRODUCT'): catalog.product('123','молоко',root=tmp_path,store='samokat')
    monkeypatch.setattr(catalog.time,'time',lambda:x['captured_at']+601)
    assert catalog.lookup_receipt({'context_id':'home','capture_id':x['capture_id']},tmp_path,store='samokat')==receipt
    with pytest.raises(StoreError,match='EXPIRED'): catalog.search('молоко',root=tmp_path,store='samokat')


def test_real_native_receiver_exact_store_unknown_and_read_failure(tmp_path):
    x=snapshot()
    target={'version':1,'transport':'local','python':sys.executable,'source_dir':str(Path(__file__).parents[1]/'src'),'config_dir':str(tmp_path/'private'),'state_dir':str(tmp_path/'state')}
    message={'version':1,'operation':'import_samokat_browser_catalog','request_id':str(uuid.uuid4()),'context_id':'home','snapshot':x}
    result=catalog.handle(message,target=target)
    assert result['imported'] is True and result['store']=='samokat'
    request={'version':1,'operation':'samokat_browser_catalog_receipt','request_id':str(uuid.uuid4()),'context_id':'home','capture_id':x['capture_id']}
    receipt=catalog.handle(request,target=target)
    assert receipt['snapshot_sha256']==result['snapshot_sha256']
    def lost(*a,**k):raise subprocess.TimeoutExpired(a[0],1)
    unknown=catalog.handle(message,target=target,runner=lost)
    assert unknown['imported'] is None and unknown['error']=='SESSION_SYNC_OUTCOME_UNKNOWN'
    message['operation']='import_kuper_browser_catalog'
    assert catalog.handle(message,target=target,runner=lambda *a,**k:pytest.fail('foreign dispatch'))['imported'] is False
    request['capture_id']=str(uuid.uuid4())
    absent=catalog.handle(request,target=target)
    assert absent['imported'] is False and absent['error']=='BROWSER_CATALOG_RECEIPT_UNCONFIRMED'


def test_explicit_source_filters_and_photo_share_fresh_snapshot(tmp_path,monkeypatch):
    from ozon_mcp import addressed,grocery_media,product_media,fashion
    x=snapshot();catalog.import_snapshot(x,tmp_path);monkeypatch.setattr(catalog,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('HTTP fallback'))
    m=Registry();addressed.register_tools(m);search=m.tools['search_addressed_products']
    assert search('samokat','молоко',source='browser_snapshot',available_only=False)['returned']==20
    for kwargs in [{'available_only':True},{'page':2},{'offset':1},{'delivery_address':'PRIVATE HOUSE'},{'delivery_max_minutes':10},{'lavka_format':'nearby'},{'context_id':'other'}]:
        with pytest.raises(Exception,match='PARAMETERS_UNSUPPORTED'):search('samokat','молоко',source='browser_snapshot',**({'available_only':False}|kwargs))
    calls=[]
    def load(store,urls,maximum):calls.append((store,urls));return [{'data':'jpeg','index':1,'width':1,'height':1}],[]
    monkeypatch.setattr(product_media,'load_images',load)
    m=Registry();grocery_media.register_tools(m);item=x['items'][0]
    result=m.tools['view_grocery_product_images']('samokat',item['id'],'молоко',source='browser_snapshot',max_images=1)
    assert result.structured_content['capture_id']==x['capture_id'] and result.structured_content['catalog_live_verified'] is False
    assert calls==[('samokat',item['images'])] and fashion.image_url('samokat',item['images'][0])==item['images'][0]
