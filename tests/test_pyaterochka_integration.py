"""Local receiver + registered MCP tool acceptance; never contacts a merchant."""
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

import pytest

from ozon_mcp import addressed, browser_catalog as catalog, diagnostics, fashion, grocery_media
from ozon_mcp import pyaterochka_catalog as pyaterochka, product_media
from ozon_mcp.grocery import StoreError

FIXTURE = Path(__file__).parent / 'fixtures/pyaterochka_search_public.json'


def snapshot(now=None):
    return pyaterochka.project(json.loads(FIXTURE.read_text()), 'молоко',
                              captured_at=time.time() if now is None else now,
                              capture_id=str(uuid.uuid4()))


class Registry:
    def __init__(self):
        self.tools = {}

    def tool(self, **kwargs):
        def bind(fn):
            self.tools[fn.__name__] = fn
            return fn
        return bind


def target(tmp_path):
    return {'version': 1, 'transport': 'local', 'python': sys.executable,
            'source_dir': str(Path(__file__).parents[1]/'src'),
            'config_dir': str(tmp_path/'private'), 'state_dir': str(tmp_path/'state')}


def message(value):
    return {'version': 1, 'operation': 'import_pyaterochka_browser_catalog',
            'request_id': str(uuid.uuid4()), 'context_id': 'home', 'snapshot': value}


def lookup(value):
    return {'version': 1, 'operation': 'pyaterochka_browser_catalog_receipt',
            'request_id': str(uuid.uuid4()), 'context_id': 'home', 'capture_id': value['capture_id']}


def test_real_native_receiver_correlates_original_import_and_receipt_uuid(tmp_path):
    value=snapshot(); request=message(value); destination=target(tmp_path)
    result=catalog.handle(request, target=destination)
    assert result['imported'] is True and result['store']=='pyaterochka'
    assert result['request_id']==request['request_id']
    root=Path(destination['config_dir']); path=root/'contexts/home/pyaterochka-browser-catalog.json'
    assert path.stat().st_mode&0o777==0o600
    before=path.read_bytes(),path.stat().st_mtime_ns
    event=diagnostics.read_log(root)['events'][-1]
    assert event['request_id']==request['request_id'] and event['store']=='pyaterochka'
    assert event['code']=='SUCCESS' and event['imported'] is True
    assert event['operation']=='import_pyaterochka_browser_catalog'
    request2=lookup(value); receipt=catalog.handle(request2,target=destination)
    assert receipt['imported'] is True and receipt['request_id']==request2['request_id']
    assert receipt['capture_id']==value['capture_id']
    assert receipt['snapshot_sha256']==result['snapshot_sha256']
    event=diagnostics.read_log(root)['events'][-1]
    assert event['request_id']==request2['request_id'] and event['operation']=='pyaterochka_browser_catalog_receipt'
    assert (path.read_bytes(),path.stat().st_mtime_ns)==before
    events=json.dumps(diagnostics.read_log(root)['events'])
    for excluded in [value['query'],value['capture_id'],value['items'][0]['name'],value['items'][0]['images'][0]]:
        assert excluded not in events


def test_receipt_after_expiry_is_identity_only_never_renews_cache(tmp_path,monkeypatch):
    value=snapshot(); destination=target(tmp_path); imported=catalog.handle(message(value),target=destination)
    assert imported['imported'] is True
    root=Path(destination['config_dir']); path=root/'contexts/home/pyaterochka-browser-catalog.json'
    before=path.read_bytes(),path.stat().st_mtime_ns
    monkeypatch.setattr(catalog.time,'time',lambda:value['captured_at']+601)
    receipt=catalog.handle(lookup(value),target=destination)  # actual subprocess, read-only receiver
    assert receipt['imported'] is True and receipt['captured_at']==value['captured_at']
    assert receipt['valid_until']==value['captured_at']+600
    assert (path.read_bytes(),path.stat().st_mtime_ns)==before
    with pytest.raises(StoreError,match='EXPIRED'):
        catalog.search('молоко',root=root,store='pyaterochka')
    with pytest.raises(StoreError,match='EXPIRED'):
        catalog.product(value['items'][0]['id'],'молоко',root=root,store='pyaterochka')


@pytest.mark.parametrize('mutation', ['foreign_operation','foreign_context','foreign_snapshot_context','extra_secret'])
def test_native_foreign_scope_rejected_before_receiver_dispatch(tmp_path,mutation):
    request=message(snapshot())
    if mutation=='foreign_operation':request['operation']='import_perekrestok_browser_catalog'
    elif mutation=='foreign_context':request['context_id']='other'
    elif mutation=='foreign_snapshot_context':request['snapshot']['context_id']='other'
    else:request['snapshot']['cookies']=[{'value':'PRIVATE'}]
    result=catalog.handle(request,target=target(tmp_path),runner=lambda *a,**k:pytest.fail('foreign receiver dispatch'))
    assert result['imported'] is False and result['error']=='BROWSER_CATALOG_INVALID'
    assert not list(tmp_path.rglob('*browser-catalog.json'))


def test_unknown_dispatched_import_stops_without_replay(tmp_path):
    calls=[]
    def lost(*args,**kwargs):
        calls.append(args)
        raise subprocess.TimeoutExpired(args[0],1)
    result=catalog.handle(message(snapshot()),target=target(tmp_path),runner=lost)
    assert result['imported'] is None and result['error']=='SESSION_SYNC_OUTCOME_UNKNOWN'
    assert len(calls)==1


def test_registered_explicit_browser_search_no_http_fallback_or_claims(tmp_path,monkeypatch):
    value=snapshot(); catalog.import_snapshot(value,tmp_path)
    monkeypatch.setattr(catalog,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('HTTP fallback'))
    m=Registry(); addressed.register_tools(m); search=m.tools['search_addressed_products']
    result=search('pyaterochka','МОЛОКО',source='browser_snapshot',available_only=False,limit=2)
    assert result['returned']==2 and result['source_items']==13
    assert result['source']=='explicit_browser_snapshot' and result['source_status']==200
    assert result['live_verified'] is False and result['authenticated_verified'] is False
    assert result['complete'] is False
    assert result['location']=={'address_verified':False,'delivery_eta_verified':False}
    assert result['items'][0]['availability']=={'for_delivery':None}
    assert result['items'][0]['url'] is None
    assert result['items'][0]['price']['amount']=='99.99'
    assert result['capture_id']==value['capture_id']
    with pytest.raises(Exception,match='QUERY_MISMATCH'):
        search('pyaterochka','сыр',source='browser_snapshot',available_only=False)
    monkeypatch.setattr(catalog.time,'time',lambda:value['captured_at']+601)
    with pytest.raises(Exception,match='EXPIRED'):
        search('pyaterochka','молоко',source='browser_snapshot',available_only=False)


@pytest.mark.parametrize('kwargs', [
    {'available_only':True}, {'context_id':'other'}, {'page':2}, {'offset':1},
    {'delivery_address':'PRIVATE HOUSE'}, {'delivery_max_minutes':60}, {'lavka_format':'nearby'},
])
def test_explicit_snapshot_refuses_unverified_address_delivery_and_paging(kwargs,monkeypatch):
    monkeypatch.setattr(catalog,'search',lambda *a,**k:pytest.fail('unsupported snapshot lookup'))
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('HTTP fallback'))
    m=Registry(); addressed.register_tools(m)
    with pytest.raises(Exception,match='PARAMETERS_UNSUPPORTED'):
        m.tools['search_addressed_products']('pyaterochka','молоко',source='browser_snapshot',
                                            **({'available_only':False}|kwargs))


def test_default_http_does_not_silently_select_browser_snapshot(tmp_path,monkeypatch):
    catalog.import_snapshot(snapshot(),tmp_path)
    monkeypatch.setattr(catalog,'search',lambda *a,**k:pytest.fail('implicit browser fallback'))
    calls=[]
    def refused(*a,**k):
        calls.append(a)
        raise StoreError('HTTP_ONLY_BLOCKED')
    monkeypatch.setattr(addressed.catalog,'query_catalog',refused)
    m=Registry(); addressed.register_tools(m)
    with pytest.raises(Exception,match='HTTP_ONLY_BLOCKED'):
        m.tools['search_addressed_products']('pyaterochka','молоко',available_only=False)
    assert len(calls)==1


def test_registered_photo_uses_only_exact_product_from_fresh_query(tmp_path,monkeypatch):
    value=snapshot(); catalog.import_snapshot(value,tmp_path)
    monkeypatch.setattr(catalog,'config_dir',lambda:tmp_path)
    calls=[]
    def load(store,urls,maximum):
        calls.append((store,urls,maximum))
        return [{'data':'anBlZw==','index':1,'width':1,'height':1}],[]
    monkeypatch.setattr(product_media,'load_images',load)
    m=Registry();grocery_media.register_tools(m); photo=m.tools['view_grocery_product_images']
    item=value['items'][0]
    result=photo('pyaterochka',item['id'],'молоко',source='browser_snapshot',max_images=1)
    data=result.structured_content
    assert data['product_id']==item['id'] and data['capture_id']==value['capture_id']
    assert data['photos_returned']==1 and data['catalog_live_verified'] is False and data['url'] is None
    assert data['availability']=={'for_delivery':None}
    assert calls==[('pyaterochka',item['images'],1)]
    assert [block.type for block in result.content]==['text','text','image']
    assert fashion.image_url('pyaterochka',item['images'][0])==item['images'][0]
    for product,query,extra,code in [
        ('9999999','молоко',{},'PRODUCT_NOT_IN_BROWSER_CATALOG'),
        (item['id'],'сыр',{},'QUERY_MISMATCH'),
        (item['id'],'молоко',{'context_id':'other'},'PARAMETERS_UNSUPPORTED'),
        ('../private','молоко',{},'INVALID_PRODUCT'),
    ]:
        with pytest.raises(Exception,match=code):
            photo('pyaterochka',product,query,source='browser_snapshot',**extra)
    assert len(calls)==1
    monkeypatch.setattr(catalog.time,'time',lambda:value['captured_at']+601)
    with pytest.raises(Exception,match='EXPIRED'):
        photo('pyaterochka',item['id'],'молоко',source='browser_snapshot')
    assert len(calls)==1


def test_native_store_snapshots_coexist_without_cross_store_receipt_adoption(tmp_path):
    from ozon_mcp import perekrestok_catalog
    destination=target(tmp_path);root=Path(destination['config_dir'])
    source=json.loads((FIXTURE.parent/'perekrestok_search_public.json').read_text())
    perek=perekrestok_catalog.project(source,'молоко',captured_at=time.time(),capture_id=str(uuid.uuid4()))
    perek_request=message(perek);perek_request['operation']='import_perekrestok_browser_catalog'
    perek_receipt=catalog.handle(perek_request,target=destination)
    assert perek_receipt['imported'] is True and perek_receipt['store']=='perekrestok'
    perek_path=root/'contexts/home/perekrestok-browser-catalog.json'
    before=perek_path.read_bytes(),perek_path.stat().st_mtime_ns
    pyat=snapshot();pyat_receipt=catalog.handle(message(pyat),target=destination)
    assert pyat_receipt['imported'] is True and pyat_receipt['store']=='pyaterochka'
    assert (perek_path.read_bytes(),perek_path.stat().st_mtime_ns)==before
    assert catalog.search('молоко',root=root,store='perekrestok')['capture_id']==perek['capture_id']
    assert catalog.search('молоко',root=root,store='pyaterochka')['capture_id']==pyat['capture_id']
    cross=catalog.handle(lookup(perek),target=destination)
    assert cross['imported'] is False and cross['error']=='BROWSER_CATALOG_RECEIPT_UNCONFIRMED'
    correct=catalog.handle(lookup(pyat),target=destination)
    assert correct['imported'] is True and correct['capture_id']==pyat['capture_id']
    assert (perek_path.read_bytes(),perek_path.stat().st_mtime_ns)==before
