"""Offline acceptance of observed public Perekrestok search projections."""
import copy
import json
from pathlib import Path
import uuid

import pytest
from ozon_mcp import perekrestok_catalog as catalog
from ozon_mcp.accounts.core import AccountError

FIXTURE = Path(__file__).parent / 'fixtures/perekrestok_search_public.json'
NOW = 1800000000.0
CAPTURE_ID = '3183ff46-4312-4b85-8be8-26d12f4571c6'
CARD = 'https://perekrestok.ru/product/moloko-detskoe-ultrapasterizovannoe-3-2-sarafanovo--3645807'


def payload():
    return json.loads(FIXTURE.read_text())


def snapshot(**kwargs):
    return catalog.project(payload(), 'молоко', captured_at=NOW, capture_id=CAPTURE_ID, **kwargs)


def test_observed_thirteen_products_no_invented_links_or_delivery_claims():
    x = snapshot()
    assert x['store_code'] == 'B505'
    assert x['source_items'] == len(x['items']) == 13  # upstream requested12 returned13
    assert set(x) == catalog.KEYS
    first = x['items'][0]
    assert first == {'id': '4358516', 'name': payload()['products'][0]['name'],
                     'url': None, 'price_rub': '139.99',
                     'images': payload()['products'][0]['image_links']['normal']}
    assert x['items'][1]['price_rub'] == '126.99'
    assert x['items'][2]['price_rub'] == '134.99'  # no discount: actual regular, not median
    assert all(set(r) == catalog.ITEM_KEYS and r['url'] is None for r in x['items'])
    assert x['browser_login_observed'] is False


def test_optional_observed_product_anchor_must_match_explicit_plu():
    x = snapshot(product_urls={'3645807': CARD})
    assert x['items'][1]['url'] == CARD and x['items'][0]['url'] is None
    with pytest.raises(AccountError, match='INVALID'):
        snapshot(product_urls={'4358516': CARD})
    with pytest.raises(AccountError, match='INVALID'):
        snapshot(product_urls={'9999999': CARD})


@pytest.mark.parametrize('url', [
    CARD + '?token=private', CARD + '#reviews', CARD + '/', CARD.replace('--3645807', '--4358516'),
    CARD.replace('perekrestok.ru', 'perekrestok.ru.evil.test'),
    CARD.replace('/product/', '/private/'), CARD.replace('https:', 'http:'),
    CARD.replace('/product/moloko-', '/product/../moloko-'),
])
def test_observed_card_destinations_are_narrow(url):
    with pytest.raises(AccountError, match='INVALID_PRODUCT'):
        catalog.product_url(url, '3645807')


@pytest.mark.parametrize('key,value', [
    ('version', True), ('store_code', 'B506'), ('store_code', None),
    ('store', 'pyaterochka'), ('context_id', 'other'), ('incognito', True),
    ('browser_login_observed', True), ('source_status', 302), ('source_status', True),
    ('source_method', 'POST'), ('content_type', 'text/html'),
    ('source_url', catalog.SOURCE+'?q=secret'),
    ('source_url', catalog.SOURCE.replace('B505', 'B506')),
    ('capture_id', 'not-uuid'), ('capture_id', CAPTURE_ID.upper()),
    ('source_items', True), ('source_items', 12), ('source_items', 1001),
    ('cookies', []), ('headers', {}), ('address', 'PRIVATE'), ('query', 'bad\x7f'),
])
def test_snapshot_scope_and_authority_are_strict(key, value):
    x = snapshot(); x[key] = value
    with pytest.raises(AccountError):
        catalog.normalize(x, now=NOW)


@pytest.mark.parametrize('value', [None, 1, True, '0', '001', '-1', '1.2', '1e7', '١٢٣', '1'*16])
def test_product_id_is_canonical_positive_decimal_string(value):
    with pytest.raises(AccountError, match='INVALID_PRODUCT'):
        catalog.product_id(value)


@pytest.mark.parametrize('mutate', [
    lambda x: x['products'][0].update(plu=True),
    lambda x: x['products'][0].update(plu='4358516'),
    lambda x: x['products'][0].update(plu=0),
    lambda x: x['products'][0].update(plu=10**15),
    lambda x: x['products'][1].update(plu=x['products'][0]['plu']),
    lambda x: x['products'][0].update(name='bad\n'),
    lambda x: x['products'][0].update(name='bad\x7f'),
    lambda x: x['products'][0].update(name=' '*5),
    lambda x: x['products'][0]['prices'].update(regular=154.99),
    lambda x: x['products'][0]['prices'].update(discount=True),
    lambda x: x['products'][0]['prices'].update(discount='1e2'),
    lambda x: x['products'][0]['prices'].update(discount='-1.00'),
    lambda x: x['products'][0]['prices'].update(discount='139.9'),
    lambda x: x['products'][0]['prices'].update(regular='100000000.00'),
    lambda x: x['products'][0]['image_links'].update(normal=['https://127.0.0.1/private']),
    lambda x: x['products'][0]['image_links'].update(normal=x['products'][0]['image_links']['normal']*2),
    lambda x: x.update(products=[]),
])
def test_source_product_price_and_media_validation(mutate):
    x=payload(); mutate(x)
    with pytest.raises(AccountError, match='INVALID'):
        catalog.project(x, 'молоко', captured_at=NOW, capture_id=CAPTURE_ID)


@pytest.mark.parametrize('store', ['B506', '../B505', 'b505', None, True])
def test_unobserved_store_contract_is_refused(store):
    with pytest.raises(AccountError, match='INVALID'):
        catalog.project(payload(), 'молоко', store, captured_at=NOW, capture_id=CAPTURE_ID)


def test_unknown_response_fields_are_never_exported():
    x=payload()
    x.update(headers={'secret':'private'}, account={'id':'private'}, search_query_id=str(uuid.uuid4()))
    x['products'][0].update(account='private', rating={'rating_average':5}, is_available=True,
                            stock_limit='82.00', median_price='1.00', slug='invented', url='https://bad.test')
    result=catalog.project(x, 'молоко', captured_at=NOW, capture_id=CAPTURE_ID)
    assert 'private' not in json.dumps(result)
    assert result['items'][0]['url'] is None
    assert result['items'][0]['price_rub']=='139.99'


def test_truncation_preserves_total_but_validates_unexported_rows():
    x=payload()
    original=x['products'][0]
    x['products']=[{**copy.deepcopy(original),'plu':1000000+i} for i in range(101)]
    result=catalog.project(x, 'молоко', captured_at=NOW, capture_id=CAPTURE_ID)
    assert result['source_items']==101 and len(result['items'])==100
    x['products'][100]['prices']['discount']='private'
    with pytest.raises(AccountError,match='INVALID'):
        catalog.project(x, 'молоко', captured_at=NOW, capture_id=CAPTURE_ID)


def test_cdn_preserves_observed_asset_and_updated_at_without_guessing_plu():
    url='https://catalog-images.x5static.net/product/1252572-main/800x800.jpeg?updated_at=2025-12-29T12:20:44.643Z'
    assert catalog.image_url(url)==url
    assert catalog.image_url('https://catalog-images.x5static.net/product/ef18d29bca43ea986be705cf1d0ca9eb-main_v2/1125x1688.jpeg')
    assert catalog.image_url('https://catalog-images.x5static.net/product/1be4c510719509848cfb081a481b7c7b-additional/800x800.jpeg')


@pytest.mark.parametrize('url', [
    'http://127.0.0.1/image',
    'https://catalog-images.x5static.net.evil.test/product/1252572-main/800x800.jpeg',
    'https://user@catalog-images.x5static.net/product/1252572-main/800x800.jpeg',
    'https://catalog-images.x5static.net:443/product/1252572-main/800x800.jpeg',
    'https://catalog-images.x5static.net/product/../1252572-main/800x800.jpeg',
    'https://catalog-images.x5static.net/product/1252572-main/999x999.jpeg',
    'https://catalog-images.x5static.net/product/1252572-main/800x800.jpeg?token=secret',
    'https://catalog-images.x5static.net/product/1252572-main/800x800.jpeg#secret',
    'https://catalog-images.x5static.net/product/1252572-main/800x800.jpeg?',
    '\nhttps://catalog-images.x5static.net/product/1252572-main/800x800.jpeg',
    'https://catalog-images.x5static.net/product/1252572-main/800x800.jpeg?updated_at=2025-02-30T12:20:44.643Z',
    'https://catalog-images.x5static.net/product/1252572-main/800x800.jpeg?updated_at=2025-12-29T12:20:44.643Z&token=secret',
])
def test_unobserved_image_destinations_and_private_query_fields_refused(url):
    with pytest.raises(AccountError,match='IMAGE_DESTINATION_DENIED'):
        catalog.image_url(url)


@pytest.mark.parametrize('age,importing', [(600,False),(601,False),(121,True),(-31,False)])
def test_original_expiry_and_import_age_never_renewed(age,importing):
    x=snapshot();x['captured_at']=NOW-age
    with pytest.raises(AccountError,match='EXPIRED'):
        catalog.normalize(x,now=NOW,importing=importing)


@pytest.mark.parametrize('captured', [True, None, float('nan'), float('inf'), -1])
def test_invalid_original_time_refused(captured):
    x=snapshot();x['captured_at']=captured
    with pytest.raises(AccountError,match='EXPIRED'):
        catalog.normalize(x,now=NOW)


def test_time_boundary_acceptance_preserves_original_timestamp():
    x=snapshot();x['captured_at']=NOW-120
    result=catalog.normalize(x,now=NOW,importing=True)
    assert result['captured_at']==NOW-120
    x['captured_at']=NOW+30
    assert catalog.normalize(x,now=NOW)['captured_at']==NOW+30
