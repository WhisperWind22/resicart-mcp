"""Public browser snapshots: synthetic fields, no retailer requests or credentials."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

import pytest
from ozon_mcp import browser_catalog as catalog, lenta_catalog as lenta
from ozon_mcp.accounts.core import AccountError,canonical
from ozon_mcp.grocery import StoreError
from test_lenta_native import response,Registry


def snapshot(now=None):
    raw=response();row=raw['items'][0]
    items=[{k:row[k]for k in lenta.ROW_KEYS}]
    return {'version':2,'store':'lenta','context_id':'home','incognito':False,'query':'хлеб',
            'source_url':lenta.URL,'source_kind':'browser_network_projection','source_method':'POST',
            'source_status':200,'content_type':'application/json','captured_at':time.time()if now is None else now,
            'capture_id':str(uuid.uuid4()),'browser_login_observed':False,'items':items,'reported_total':raw['total']}


def test_wire_projection_keeps_exact_hash_prices_and_public_fields(tmp_path):
    value=snapshot();before=canonical(value)
    assert lenta.normalize(value)==value and canonical(value)==before
    receipt=catalog.import_snapshot(value,tmp_path)
    saved=json.loads((tmp_path/'contexts/home/lenta-browser-catalog.json').read_bytes())
    assert saved==value and receipt==catalog._receipt(value)
    result=catalog.search('хлеб',root=tmp_path,store='lenta',limit=1)
    [item]=result['items']
    assert item['id']=='345136' and item['price']['amount']=='84.99'
    assert item['regular_price_rub']=='89.99' and item['price_conditions']['isPromoactionPrice'] is True
    assert item['catalog_store_id']=='377' and item['availability']['for_delivery'] is None
    assert result['capture_id']==receipt['capture_id'] and result['snapshot_sha256']==receipt['snapshot_sha256']
    assert result['authenticated_verified'] is result['live_verified'] is False
    assert catalog.product('345136','хлеб',root=tmp_path,store='lenta')['capture_id']==value['capture_id']
    assert (tmp_path/'contexts/home/lenta-browser-catalog.json').stat().st_mode&0o777==0o600
    assert 'NEVER_OUTPUT' not in canonical(saved)


@pytest.mark.parametrize('key,value',[
 ('query','bad'+chr(127)),('context_id','other'),('incognito',True),('browser_login_observed',True),
 ('source_method','GET'),('source_url',lenta.URL+'/selections'),('source_status',403),
 ('headers',{}),('cookies',[]),('account_consent',True),('source_kind','rendered'),('reported_total',True),
])
def test_unobserved_scope_or_credentials_rejected(key,value):
    data=snapshot();data[key]=value
    with pytest.raises(AccountError):lenta.normalize(data)


@pytest.mark.parametrize('change',[
 lambda d:d['items'][0].update(personal='PRIVATE'),
 lambda d:d['items'][0]['prices'].update(account='PRIVATE'),
 lambda d:d['items'][0].update(id=True),
 lambda d:d['items'][0]['prices'].update(cost=1.1),
 lambda d:d['items'].append(copy.deepcopy(d['items'][0])),
 lambda d:d['items'][0]['images'].append({'id':999,'position':1,'medium':'https://private.test/'}),
])
def test_raw_public_projection_cannot_bypass_native_mapper(change):
    data=snapshot();change(data)
    with pytest.raises(AccountError):lenta.normalize(data)


@pytest.mark.parametrize('age,importing',[(601,False),(121,True),(-31,False)])
def test_original_ttl_never_renewed(age,importing):
    now=time.time()
    with pytest.raises(AccountError,match='EXPIRED'):lenta.normalize(snapshot(now-age),now=now,importing=importing)


def test_explicit_mcp_source_and_exact_photo_card_never_fallback(tmp_path,monkeypatch):
    from ozon_mcp import addressed,grocery_media
    value=snapshot();catalog.import_snapshot(value,tmp_path);monkeypatch.setattr(catalog,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(addressed.lenta_native,'search',lambda *a,**k:pytest.fail('HTTP fallback'))
    m=Registry();addressed.register_tools(m)
    result=m.tools['search_addressed_products']('lenta','хлеб',source='browser_snapshot',available_only=False,limit=1)
    assert result['returned']==1
    card=grocery_media.card('lenta','345136','home','хлеб',source='browser_snapshot')
    assert card['capture_id']==value['capture_id'] and card['catalog_live_verified'] is False
    with pytest.raises(StoreError,match='QUERY_MISMATCH'):grocery_media.card('lenta','345136','home','молоко',source='browser_snapshot')
    with pytest.raises(StoreError,match='NOT_IN_BROWSER'):grocery_media.card('lenta','999','home','хлеб',source='browser_snapshot')
    for kwargs in [{'available_only':True},{'page':2},{'offset':1},{'delivery_address':'PRIVATE'},{'context_id':'other'}]:
        with pytest.raises(Exception,match='PARAMETERS_UNSUPPORTED'):
            m.tools['search_addressed_products']('lenta','хлеб',source='browser_snapshot',**({'available_only':False}|kwargs))


def test_real_native_receipt_lookup_and_lost_reply_keep_original_identity(tmp_path):
    value=snapshot();target={'version':1,'transport':'local','python':sys.executable,
        'source_dir':str(Path(__file__).parents[1]/'src'),'config_dir':str(tmp_path/'private'),'state_dir':str(tmp_path/'state')}
    message={'version':1,'operation':'import_lenta_browser_catalog','request_id':str(uuid.uuid4()),'context_id':'home','snapshot':value}
    result=catalog.handle(message,target=target);assert result['imported'] is True and result['items']==1
    request={'version':1,'operation':'lenta_browser_catalog_receipt','request_id':str(uuid.uuid4()),'context_id':'home','capture_id':value['capture_id']}
    receipt=catalog.handle(request,target=target)
    assert receipt['snapshot_sha256']==result['snapshot_sha256'] and receipt['captured_at']==value['captured_at']
    def lost(*a,**k):raise subprocess.TimeoutExpired(a[0],1)
    assert catalog.handle(message,target=target,runner=lost)['imported'] is None
    message['context_id']='other'
    assert catalog.handle(message,target=target,runner=lambda *a,**k:pytest.fail('wrong context dispatch'))['imported'] is False


def test_readiness_is_separate_from_missing_http_profile_and_has_no_network(tmp_path,monkeypatch):
    from ozon_mcp import addressed
    value=snapshot();catalog.import_snapshot(value,tmp_path);monkeypatch.setattr(catalog,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(addressed.catalog,'status',lambda store,context:{'store':store,'configured':False,'error':'CONFIG_MISSING'})
    monkeypatch.setattr(addressed.lenta_native,'status',lambda context:{'store':'lenta','configured':False,'error':'LENTA_CATALOG_SESSION_REQUIRED'})
    m=Registry();addressed.register_tools(m)
    row=next(r for r in m.tools['get_delivery_contexts']()['contexts']if r['store']=='lenta')
    assert row['configured'] is False and row['error']=='LENTA_CATALOG_SESSION_REQUIRED'
    assert row['browser_snapshot']['ready'] is True and row['browser_snapshot']['query']=='хлеб'
    assert row['browser_snapshot']['items']==1 and row['browser_snapshot']['expires_in_seconds']<=600
    assert not row['browser_snapshot']['live_verified'] and not row['browser_snapshot']['address_verified']
    assert 'prices' not in str(row['browser_snapshot']) and 'cookies' not in str(row['browser_snapshot'])
    assert catalog.status('kuper',root=tmp_path)['error']=='BROWSER_CATALOG_CAPTURE_REQUIRED'
    monkeypatch.setattr(catalog.time,'time',lambda:value['captured_at']+601)
    assert catalog.status('lenta',root=tmp_path)['error']=='BROWSER_CATALOG_EXPIRED'
    assert 'query' not in catalog.status('lenta',root=tmp_path)


def test_other_bounded_query_is_wire_bound_without_relabelling():
    value=snapshot();value['query']='молоко'
    assert lenta.normalize(value)['query']=='молоко'
    for query in ['', 'x'*201, 'bad'+chr(127), 'bad\nquery']:
        value['query']=query
        with pytest.raises(AccountError):lenta.normalize(value)


@pytest.mark.parametrize('store',['kuper','samokat','perekrestok','pyaterochka','lenta'])
def test_public_readiness_for_each_supported_grocery_adapter(tmp_path,store):
    import importlib
    value=importlib.import_module('test_'+store+'_catalog').snapshot()
    value['captured_at']=time.time()
    catalog.import_snapshot(value,tmp_path)
    ready=catalog.status(store,root=tmp_path)
    assert ready['ready'] is True and ready['query']==value['query'] and ready['items']==len(value['items'])
    assert ready['source']=='browser_snapshot' and not ready['address_verified']
    assert catalog.status(store,'other',root=tmp_path)['ready'] is False


def test_catalog_gateway_accepts_only_catalogue_scope_not_account_channel():
    import runpy
    gateway=runpy.run_path(str(Path(__file__).parents[1]/'scripts/localcart-session-ssh.py'))
    value=snapshot();raw=json.dumps({'version':1,'request_id':str(uuid.uuid4()),'snapshot':value}).encode()
    assert gateway['scoped_payload']('catalog',raw)==raw
    with pytest.raises(ValueError):gateway['scoped_payload']('catalog',raw,account_history=True)
    value['cookies']=[];raw=json.dumps(value).encode()
    with pytest.raises(ValueError):gateway['scoped_payload']('catalog',raw)
