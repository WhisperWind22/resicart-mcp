import time
from pathlib import Path
import pytest
from ozon_mcp import lenta_reviews,store_sessions
from ozon_mcp.grocery import StoreError

DEVICE='00000000-0000-4000-8000-000000000001'
def capture(now=None):
    return {'version':1,'captured_at':time.time() if now is None else now,'source_method':'POST',
        'source_url':'https://lenta.com/api-gateway/v1/catalog/items','status':200,'content_type':'application/json',
        'headers':{'sessiontoken':'synthetic-only','deviceid':DEVICE,'client':'angular_web_0.0.2','app-version':'0.0.2',
          'x-delivery-mode':'delivery','x-organization-id':'','x-domain':'moscow','x-platform':'omniweb',
          'x-retail-brand':'lo','x-query-host':'lenta.com','x-device-brand':'','x-device-id':DEVICE,
          'x-device-name':'','x-device-os':'Web','x-device-os-version':'12.4.8','x-device-web-platform':'desktop_web'}}

def snapshot(now=None):
    now=time.time() if now is None else now
    return {'version':1,'store':'lenta','context_id':'home','scope':'catalog','browser_source':'profile','incognito':False,
        'captured_at':now,'account_consent':False,'yandex_sso_consent':False,'user_agent':'Synthetic Browser',
        'cookies':[{'name':'fixture','value':'synthetic','domain':'lenta.com','path':'/','secure':True,'httpOnly':True,
          'hostOnly':True,'sameSite':'lax','session':True}], 'lenta_catalog':capture(now)}

def install(root,now=None):
    return store_sessions.import_snapshot(snapshot(now),root.resolve())

def test_missing_header_session_fails_before_transport(monkeypatch,tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()))
    with pytest.raises(StoreError,match='LENTA_CATALOG_SESSION_REQUIRED'):
        lenta_reviews.read_product('721842',factory=lambda:pytest.fail('transport opened without session'))

@pytest.mark.parametrize('mutate',[
 lambda v:v.update(store='lavka'),lambda v:v.update(scope='account',account_consent=True),
 lambda v:v.update(context_id='other'),lambda v:v['lenta_catalog'].update(status=True),
 lambda v:v['lenta_catalog'].update(source_url='https://evil.test/api-gateway/v1/catalog/items'),
 lambda v:v['lenta_catalog'].update(source_method='GET'),lambda v:v['lenta_catalog'].update(captured_at=v['captured_at']-61),
 lambda v:v['lenta_catalog'].update(captured_at=v['captured_at']+1),
 lambda v:v['lenta_catalog']['headers'].update(authorization='private'),
 lambda v:v['lenta_catalog']['headers'].pop('sessiontoken'),
 lambda v:v['lenta_catalog']['headers'].update(sessiontoken='bad\r\nCookie: x'),
 lambda v:v['lenta_catalog']['headers'].update(deviceid='not-uuid'),
 lambda v:v['lenta_catalog']['headers'].update({'x-device-id':'00000000-0000-4000-8000-000000000002'}),
 lambda v:v['lenta_catalog']['headers'].update({'x-query-host':'evil.test'}),
 lambda v:v['lenta_catalog']['headers'].update({'x-delivery-mode':'pickup'}),
 lambda v:v['lenta_catalog']['headers'].update({'x-device-os':''}),
])
def test_invalid_projection_rejected_before_publication(tmp_path,mutate):
    v=snapshot();mutate(v)
    with pytest.raises(ValueError):store_sessions.import_snapshot(v,tmp_path.resolve())
    assert not (tmp_path/'contexts/home/lenta-cookies.json').exists()


def test_original_times_single_file_and_legacy_compatibility(monkeypatch,tmp_path):
    import json
    now=time.time();v=snapshot(now);v['lenta_catalog']['captured_at']-=59
    v['lenta_catalog']['source_url']+='/selections'
    store_sessions.import_snapshot(v,tmp_path.resolve())
    path=tmp_path/'contexts/home/lenta-cookies.json';doc=json.loads(path.read_text())
    assert doc['version']==3 and doc['valid_until']==now-59+3600
    assert doc['lenta_catalog']['captured_at']==now-59 and path.stat().st_mode&0o777==0o600
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()))
    from ozon_mcp.lenta_session import load
    context=load()
    assert context.headers_for('https://lenta.com/api-gateway/v1/catalog/items/721842?timestamp=1')['sessiontoken']=='synthetic-only'
    assert 'Cookie' not in context.headers_for('https://lenta.com/api-gateway/v1/reviews/list/721842?page=1&pageSize=40')
    for url in ['https://cdn.api.lenta.com/photo/721842','https://evil.test/','https://lenta.com/account',
                'https://lenta.com/api-gateway/v1/reviews/list/721842?page=2&pageSize=40']:
        with pytest.raises(StoreError,match='INVALID'):context.headers_for(url)
    monkeypatch.setattr(time,'time',lambda:now+3600)
    with pytest.raises(StoreError,match='EXPIRED'):context.headers_for('https://lenta.com/api-gateway/v1/catalog/items/721842?timestamp=1')
    with pytest.raises(StoreError,match='EXPIRED'):load()


def test_legacy_lenta_snapshot_does_not_activate_guest_fallback(monkeypatch,tmp_path):
    v=snapshot();v.pop('lenta_catalog');store_sessions.import_snapshot(v,tmp_path.resolve())
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()))
    with pytest.raises(StoreError,match='LENTA_CATALOG_SESSION_INVALID'):
        lenta_reviews.read_product('721842',factory=lambda:pytest.fail('guest fallback'))


def test_expiry_between_pdp_and_reviews_stops_before_second_get(monkeypatch,tmp_path):
    from test_lenta_reviews import Fake,card
    now=time.time();install(tmp_path,now)
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()))
    class Expiring(Fake):
        def request(self,*args,**kwargs):
            response=super().request(*args,**kwargs)
            monkeypatch.setattr(time,'time',lambda:now+3601)
            return response
    fake=Expiring([card()])
    with pytest.raises(StoreError,match='LENTA_CATALOG_SESSION_EXPIRED'):
        lenta_reviews.reviews('721842',factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed


def test_private_file_tampering_fails_before_transport(monkeypatch,tmp_path):
    import json
    install(tmp_path);path=tmp_path/'contexts/home/lenta-cookies.json'
    doc=json.loads(path.read_text());doc['valid_until']+=1;path.write_text(json.dumps(doc));path.chmod(0o600)
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()))
    with pytest.raises(StoreError,match='INVALID'):
        lenta_reviews.read_product('721842',factory=lambda:pytest.fail('tampered context'))


def test_request_event_provenance_v2_import_load_roundtrip(monkeypatch,tmp_path):
    import json
    from ozon_mcp.lenta_session import load
    value=snapshot();value['lenta_catalog'].update(version=2,header_source='request_event',wire_verified=False)
    result=store_sessions.import_snapshot(value,tmp_path.resolve())
    assert result['imported'] is True
    path=tmp_path/'contexts/home/lenta-cookies.json';stored=json.loads(path.read_text())
    assert stored['version']==3 and stored['lenta_catalog']==value['lenta_catalog']
    assert stored['valid_until']==value['lenta_catalog']['captured_at']+3600
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()))
    context=load()
    assert context.headers_for('https://lenta.com/api-gateway/v1/catalog/items',method='POST')['sessiontoken']=='synthetic-only'


@pytest.mark.parametrize('mutate',[
 lambda v:v['lenta_catalog'].pop('header_source'),lambda v:v['lenta_catalog'].pop('wire_verified'),
 lambda v:v['lenta_catalog'].update(header_source='wire_event'),
 lambda v:v['lenta_catalog'].update(wire_verified=True),lambda v:v['lenta_catalog'].update(wire_verified=0),
 lambda v:v['lenta_catalog'].update(version=True),lambda v:v['lenta_catalog'].update(version=3),
 lambda v:v['lenta_catalog'].update(extra='unapproved'),
 lambda v:v.update(store='lavka'),lambda v:v.update(context_id='other'),
 lambda v:v.update(scope='account',account_consent=True),
])
def test_v2_invalid_provenance_or_scope_has_known_prewrite_outcome(tmp_path,mutate):
    value=snapshot();value['lenta_catalog'].update(version=2,header_source='request_event',wire_verified=False)
    mutate(value)
    with pytest.raises(store_sessions.SnapshotImportError) as error:
        store_sessions.import_snapshot(value,tmp_path.resolve())
    assert error.value.imported is False
    assert not (tmp_path/'contexts/home/lenta-cookies.json').exists()


def test_v1_does_not_accept_unattested_provenance_fields(tmp_path):
    value=snapshot();value['lenta_catalog'].update(header_source='request_event',wire_verified=False)
    with pytest.raises(store_sessions.SnapshotImportError,match='SNAPSHOT_SCHEMA_INVALID') as error:
        store_sessions.import_snapshot(value,tmp_path.resolve())
    assert error.value.imported is False


def test_v2_retains_earlier_original_request_expiry(monkeypatch,tmp_path):
    import json
    now=time.time();value=snapshot(now)
    value['lenta_catalog'].update(version=2,header_source='request_event',wire_verified=False,captured_at=now-59)
    store_sessions.import_snapshot(value,tmp_path.resolve())
    stored=json.loads((tmp_path/'contexts/home/lenta-cookies.json').read_text())
    assert stored['valid_until']==now-59+3600 and stored['lenta_catalog']['wire_verified'] is False
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()))
    from ozon_mcp.lenta_session import load
    context=load();monkeypatch.setattr(time,'time',lambda:now-59+3600)
    with pytest.raises(StoreError,match='LENTA_CATALOG_SESSION_EXPIRED'):
        context.headers_for('https://lenta.com/api-gateway/v1/catalog/items',method='POST')
