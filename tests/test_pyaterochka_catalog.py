"""Offline public Pyaterochka X5 projection and cross-profile acceptance."""
import copy
import json
from pathlib import Path

import pytest

from ozon_mcp import perekrestok_catalog as perekrestok, pyaterochka_catalog as catalog, x5_catalog
from ozon_mcp.accounts.core import AccountError

FIXTURE=Path(__file__).parent/'fixtures/pyaterochka_search_public.json'
NOW=1800000000.0
CAPTURE='3183ff46-4312-4b85-8be8-26d12f4571c6'


def payload():return json.loads(FIXTURE.read_text())


def snapshot():
    return catalog.project(payload(),'молоко',captured_at=NOW,capture_id=CAPTURE)


def test_observed_thirteen_products_twenty_nine_photos_and_conditional_price_ignored():
    value=snapshot()
    assert set(value)==catalog.KEYS and value['store']=='pyaterochka'
    assert value['store_code']=='5413' and value['source_url']=='https://5d.5ka.ru/api/catalog/v3/stores/5413/search'
    assert value['source_method']=='GET' and value['source_status']==200
    assert value['source_items']==len(value['items'])==13
    assert sum(len(row['images']) for row in value['items'])==29
    first=value['items'][0]
    assert first['id']=='3255206' and first['price_rub']=='99.99'  # CPD89.99 is conditional
    assert first['images']==payload()['products'][0]['image_links']['normal']
    assert first['url'] is None
    assert all(set(row)==catalog.ITEM_KEYS and row['url'] is None for row in value['items'])
    assert value['browser_login_observed'] is False
    assert '89.99' not in json.dumps(value) and 'cpd_promo_price' not in json.dumps(value)


def test_actual_discount_wins_over_regular_but_not_conditional_promotions():
    value=payload();value['products'][0]['prices']['discount']='95.00'
    value['products'][0]['prices']['cpd_promo_price']='1.00'
    result=catalog.project(value,'молоко',captured_at=NOW,capture_id=CAPTURE)
    assert result['items'][0]['price_rub']=='95.00'


def test_shared_implementation_preserves_narrow_profiles_and_existing_perek_policy():
    assert catalog.product_id is perekrestok.product_id is x5_catalog.product_id
    vertical='https://catalog-images.x5static.net/product/ef18d29bca43ea986be705cf1d0ca9eb-main_v2/1125x1688.jpeg'
    small='https://catalog-images.x5static.net/product/1252572-main/320x320.jpeg'
    for image in [vertical,small]:
        assert perekrestok.image_url(image)==image
        with pytest.raises(AccountError,match='IMAGE_DESTINATION_DENIED'):catalog.image_url(image)
    perek_payload=json.loads((FIXTURE.parent/'perekrestok_search_public.json').read_text())
    perek_value=perekrestok.project(perek_payload,'молоко',captured_at=NOW,capture_id=CAPTURE)
    with pytest.raises(AccountError,match='INVALID'):catalog.normalize(perek_value,now=NOW)
    with pytest.raises(AccountError,match='INVALID'):perekrestok.normalize(snapshot(),now=NOW)
    for store in ['lenta','other',None,True,[]]:
        with pytest.raises(AccountError,match='INVALID'):
            x5_catalog.normalize(snapshot(),store=store,now=NOW)


@pytest.mark.parametrize('key,value',[
    ('store','perekrestok'),('store_code','B505'),('store_code',5413),('store_code','5414'),
    ('source_url',perekrestok.SOURCE),('source_url',catalog.SOURCE.replace('5413','5414')),
    ('source_url',catalog.SOURCE+'?q=secret'),('source_url',catalog.SOURCE.replace('5d.5ka.ru','evil.test')),
    ('version',True),('context_id','other'),('incognito',True),('browser_login_observed',True),
    ('source_method','POST'),('source_status',302),('source_status',True),('content_type','text/html'),
    ('source_kind','browser_dom'),('capture_id','bad'),('capture_id',CAPTURE.upper()),
    ('source_items',True),('source_items',12),('source_items',1001),('headers',{}),('cookies',[]),
    ('address','PRIVATE'),('query','bad\x7f'),('query','bad\n'),('query',''),
])
def test_snapshot_profile_scope_authority_and_shape_are_strict(key,value):
    data=snapshot();data[key]=value
    with pytest.raises(AccountError):catalog.normalize(data,now=NOW)


@pytest.mark.parametrize('code',['B505','38zd','38Z','38ZD5','38_Z',5413,None,True,'../5413'])
def test_foreign_or_malformed_request_store_code_is_refused(code):
    with pytest.raises(AccountError,match='INVALID'):
        catalog.project(payload(),'молоко',code,captured_at=NOW,capture_id=CAPTURE)


@pytest.mark.parametrize('url',[
    'https://5ka.ru/product/milk--3255206','https://www.5ka.ru/product/milk--3255206',
    'https://perekrestok.ru/product/milk--3255206','http://127.0.0.1/private','',False,
])
def test_unobserved_canonical_product_urls_cannot_be_imported_or_projected(url):
    data=snapshot();data['items'][0]['url']=url
    with pytest.raises(AccountError,match='INVALID'):catalog.normalize(data,now=NOW)
    with pytest.raises(AccountError,match='INVALID'):
        catalog.project(payload(),'молоко',captured_at=NOW,capture_id=CAPTURE,product_urls={'3255206':url})


@pytest.mark.parametrize('mutate',[
    lambda d:d['products'][0].update(plu=True),lambda d:d['products'][0].update(plu='3255206'),
    lambda d:d['products'][0].update(plu=0),lambda d:d['products'][0].update(plu=10**15),
    lambda d:d['products'][1].update(plu=d['products'][0]['plu']),
    lambda d:d['products'][0].update(name='bad\x00'),lambda d:d['products'][0].update(name=' '*2),
    lambda d:d['products'][0]['prices'].update(regular='99.9'),
    lambda d:d['products'][0]['prices'].update(regular=99.99),
    lambda d:d['products'][0]['prices'].update(regular='100000000.00'),
    lambda d:d['products'][0]['prices'].update(discount=True),
    lambda d:d['products'][0]['prices'].update(discount='-1.00'),
    lambda d:d['products'][0]['image_links'].update(normal=['https://private.test/photo']),
    lambda d:d['products'][0]['image_links'].update(normal=d['products'][0]['image_links']['normal']*2),
    lambda d:d.update(products=[]),
])
def test_source_items_are_validated_before_projection(mutate):
    data=payload();mutate(data)
    with pytest.raises(AccountError,match='INVALID'):
        catalog.project(data,'молоко',captured_at=NOW,capture_id=CAPTURE)


def test_all_unexported_rows_validated_and_original_total_preserved():
    data=payload();original=data['products'][0]
    data['products']=[{**copy.deepcopy(original),'plu':1000000+i} for i in range(101)]
    result=catalog.project(data,'молоко',captured_at=NOW,capture_id=CAPTURE)
    assert result['source_items']==101 and len(result['items'])==100
    data['products'][100]['image_links']['normal']=['http://127.0.0.1/private']
    with pytest.raises(AccountError,match='INVALID'):
        catalog.project(data,'молоко',captured_at=NOW,capture_id=CAPTURE)


def test_metadata_and_unknown_fields_never_exported():
    raw=payload();raw.update(headers={'secret':'PRIVATE'},device='PRIVATE')
    raw['products'][0].update(account='PRIVATE',url='PRIVATE',rating={'value':5},stock_limit='99.00')
    result=catalog.project(raw,'молоко',captured_at=NOW,capture_id=CAPTURE)
    assert 'PRIVATE' not in json.dumps(result)
    assert set(result['items'][0])==catalog.ITEM_KEYS


@pytest.mark.parametrize('suffix',[
    '?token=PRIVATE','#fragment','?',
    '?updated_at=2026-02-30T14:58:19.371Z',
    '?updated_at=2026-06-09T14:58:19.371Z&token=PRIVATE',
])
def test_only_observed_public_cdn_cache_query_is_allowed(suffix):
    with pytest.raises(AccountError,match='IMAGE_DESTINATION_DENIED'):
        catalog.image_url('https://catalog-images.x5static.net/product/1164532-main/800x800.jpeg'+suffix)


def test_observed_cdn_timestamp_preserved_exactly_not_resized_or_bound_to_plu():
    image=payload()['products'][0]['image_links']['normal'][0]
    assert '1164532-main' in image and '3255206' not in image
    assert catalog.image_url(image)==image
    assert snapshot()['items'][0]['images'][0]==image


@pytest.mark.parametrize('captured,importing',[
    (NOW-600,False),(NOW-601,False),(NOW-121,True),(NOW+31,False),
    (True,False),(None,False),(float('nan'),False),(float('inf'),False),(-1,False),
])
def test_original_capture_time_and_import_age_are_never_renewed(captured,importing):
    data=snapshot();data['captured_at']=captured
    with pytest.raises(AccountError,match='EXPIRED'):
        catalog.normalize(data,now=NOW,importing=importing)


def test_time_boundaries_accept_original_without_mutation():
    data=snapshot();data['captured_at']=NOW-120
    assert catalog.normalize(data,now=NOW,importing=True)['captured_at']==NOW-120
    data['captured_at']=NOW+30
    assert catalog.normalize(data,now=NOW)['captured_at']==NOW+30


def test_observed_new_store_code_keeps_its_own_exact_source_descriptor():
    value=catalog.project(payload(),'молоко','38ZD',captured_at=NOW,capture_id=CAPTURE)
    assert value['store_code']=='38ZD'
    assert value['source_url']=='https://5d.5ka.ru/api/catalog/v3/stores/38ZD/search'
    assert catalog.normalize(value,now=NOW)==value
    changed=copy.deepcopy(value);changed['source_url']=catalog.SOURCE
    with pytest.raises(AccountError,match='INVALID'):catalog.normalize(changed,now=NOW)
