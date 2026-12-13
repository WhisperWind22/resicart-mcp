from types import SimpleNamespace
import pytest
from ozon_mcp import grocery, lavka_results as result


def evidence():
    return SimpleNamespace(
        _address={'city':'Санкт-Петербург','street':'Тестовая улица','house':'10к2','lon':30.0,'lat':59.0},
        _startup={'depots':[{'depotId':'test-depot','isSupermarket':True,'available':True}]},
        _service_info={'depotId':'test-depot','status':'open','isOpen':True,'isDisabled':False,
                       'deliveryMethods':{'onDemand':True}, 'serviceMetadata':{'deliveryType':'car'}},
        _result={'layoutItems':[{'id':'1','type':'good','isSupermarket':True,'depotType':'supermarket'}],
                 'cacheProducts':[{'id':'1','title':'Моло\u00adко','deepLink':'milk-test',
                                   'currentPrice':99,'currentPriceSigned':'99 ₽','available':True,'maxAmount':5}]},
        _limit=20, _format='large')


def nearby_evidence():
    e = evidence()
    e._format = 'nearby'
    e._startup['depots'].append({'depotId':'nearby-depot','isSupermarket':False,'available':True})
    e._service_info.update(depotId='nearby-depot', serviceMetadata={'deliveryType':'pedestrian'})
    e._result['layoutItems'][0].update(isSupermarket=False, depotType='regular')
    return e


@pytest.mark.parametrize('factory,allowed', [(evidence, True), (nearby_evidence, False)])
def test_night_taxi_requires_open_matching_supermarket_courier(factory, allowed):
    e = factory()
    e._service_info['serviceMetadata']['deliveryType'] = 'yandex_taxi_night'
    if allowed:
        assert result._service(e)['courier_mode_verified'] is True
        e._service_info['deliveryMethods']['onDemand'] = False
    with pytest.raises(grocery.StoreError, match='LAVKA_COURIER_UNVERIFIED'):
        result._service(e)


def test_nearby_checks_its_own_courier_depot_and_product_url():
    e = nearby_evidence()
    assert result._service(e)['serviceability_verified'] is True
    items, count = result._items(e, 'молоко', True)
    assert count == 1 and items[0]['url'] == 'https://lavka.yandex.ru/good/milk-test'
    assert items[0]['availability']['for_delivery'] is True
    # Recommendations from other formats are not ordinary result rows.
    e._result['layoutItems'].append({'type':'supermarket_products_suggest'})
    assert result._items(e, 'молоко', True)[1] == 1


@pytest.mark.parametrize('change, error', [
    (lambda e: e._service_info.update(depotId='test-depot'), 'DEPOT_UNVERIFIED'),
    (lambda e: e._service_info['serviceMetadata'].update(deliveryType='car'), 'COURIER_UNVERIFIED'),
    (lambda e: e._startup['depots'].append(dict(e._startup['depots'][-1])), 'DEPOT_UNVERIFIED'),
    (lambda e: e._service_info['deliveryMethods'].update(onDemand=False), 'COURIER_UNVERIFIED'),
])
def test_nearby_rejects_wrong_or_ambiguous_courier_evidence(change, error):
    e = nearby_evidence(); change(e)
    with pytest.raises(grocery.StoreError, match=error):
        result._service(e)


@pytest.mark.parametrize('factory,other_type,other_flag', [
    (evidence, 'regular', False),
    (nearby_evidence, 'supermarket', True),
])
def test_mixed_valid_formats_exclude_the_other_format(factory, other_type, other_flag):
    e = factory()
    other = dict(e._result['cacheProducts'][0], id='other', deepLink='other-milk')
    e._result['cacheProducts'].append(other)
    e._result['layoutItems'].append({'id':'other', 'type':'good',
                                     'isSupermarket':other_flag, 'depotType':other_type})
    items, count = result._items(e, 'молоко', True)
    assert count == 1 and [item['id'] for item in items] == ['1']


@pytest.mark.parametrize('depot_type, flag', [
    ('regular', True), ('supermarket', False), ('unknown', False),
    ('regular', 0), ('unknown', None), (None, 0),
])
def test_unknown_or_inconsistent_offer_format_fails_closed(depot_type, flag):
    e = nearby_evidence()
    e._result['layoutItems'][0].update(isSupermarket=flag, depotType=depot_type)
    with pytest.raises(grocery.StoreError, match='OFFER_SCOPE_UNVERIFIED'):
        result._items(e, 'молоко', True)


@pytest.mark.parametrize('missing', [
    {}, {'depotType':'regular'}, {'isSupermarket':False},
    {'depotType':None, 'isSupermarket':False},
    {'depotType':'regular', 'isSupermarket':None},
])
def test_unverified_offer_format_is_skipped_without_a_claim(missing):
    e = nearby_evidence()
    e._result['layoutItems'].append({'type':'good', 'id':'unknown', **missing})
    items, count = result._items(e, 'молоко', True)
    assert count == 1 and [item['id'] for item in items] == ['1']


def test_matching_courier_depot_and_offer_are_both_required():
    e=evidence()
    assert result._service(e)['serviceability_verified'] is True
    items,count=result._items(e,'молоко',True)
    assert count==1 and items[0]['availability']['for_delivery'] is True
    assert items[0]['availability']['displayed_stock'] is None
    assert items[0]['availability']['purchase_limit']==5
    assert items[0]['price']['amount']=='99.00'
    e._service_info['depotId']='other'
    with pytest.raises(grocery.StoreError,match='DEPOT_UNVERIFIED'):result._service(e)


def test_unknown_availability_and_recommendations_are_not_deliverable():
    e=evidence();e._result['cacheProducts'][0].pop('maxAmount')
    assert result._items(e,'молоко',True)[0]==[]
    assert result._items(e,'молоко',False)[0][0]['availability']['for_delivery'] is None
    assert result._items(e,'несуществующийтовар',False)[0]==[]


def test_ambiguous_depot_and_price_mismatch_fail_closed():
    e=evidence();e._startup['depots'].append(dict(e._startup['depots'][0]))
    with pytest.raises(grocery.StoreError,match='DEPOT_UNVERIFIED'):result._service(e)
    e=evidence();e._result['cacheProducts'][0]['currentPriceSigned']='100 ₽'
    with pytest.raises(grocery.StoreError,match='PRICE_UNVERIFIED'):result._items(e,'молоко',True)
    e=evidence();e._result['cacheProducts'][0].update(currentPrice=10000001,currentPriceSigned='10000001 ₽')
    with pytest.raises(grocery.StoreError,match='PRICE_UNVERIFIED'):result._items(e,'молоко',True)
    e=evidence();e._service_info['serviceMetadata']['deliveryType']='pickup'
    with pytest.raises(grocery.StoreError,match='COURIER_UNVERIFIED'):result._service(e)


def test_address_default_is_local_and_different_city_is_not_replaced(monkeypatch):
    monkeypatch.setenv('OZON_EXPECT_CITY','Санкт-Петербург')
    monkeypatch.setenv('OZON_EXPECT_ADDRESS','Тестовая улица, 10к2')
    assert result._default_address(None)=='Санкт-Петербург, Тестовая улица, 10к2'
    assert result._default_address('Казань, улица Ленина, 2')=='Казань, улица Ленина, 2'
    monkeypatch.setenv('LAVKA_DEFAULT_ADDRESS','Казань, улица Ленина, 2')
    assert result._default_address(None)=='Казань, улица Ленина, 2'
    assert result._default_address('Тестовый проспект, 24к2')=='Санкт-Петербург, Тестовый проспект, 24к2'


def test_unknown_delivery_deadline_is_not_claimed(monkeypatch):
    monkeypatch.setattr(result.lavka_native,'search',lambda *a,**k:pytest.fail('unexpected request'))
    with pytest.raises(grocery.StoreError,match='DEADLINE_UNVERIFIED'):
        result.search('молоко',delivery_address='Тестовая улица, 10',delivery_max_minutes=30)


def test_shopping_dispatch_keeps_existing_tool_schema(monkeypatch):
    import importlib.util
    from pathlib import Path
    from mcp.server.mcpserver import MCPServer
    from ozon_mcp import server
    monkeypatch.setattr(server, 'mcp', MCPServer('isolated-lavka-routing'))
    path = Path(__file__).resolve().parents[1] / 'src/ozon_mcp/shopping.py'
    spec = importlib.util.spec_from_file_location('ozon_mcp._isolated_lavka_shopping', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(result, 'search', lambda query, **kwargs: {'query':query,'guest':True})
    monkeypatch.setattr(grocery, 'search_catalog', lambda store, query, limit: {'store':store})
    assert module.search_grocery_products('lavka','молоко',2)['guest'] is True
    assert module.search_grocery_products('samokat','молоко',2)['store']=='samokat'
    monkeypatch.setenv('OZON_EXPECT_ADDRESS','Тестовая улица, 10')
    assert module.get_grocery_status('lavka')['cookies_required'] is False


@pytest.mark.parametrize('change,stage', [
    (lambda e: e._result.update(layoutItems=None), 'result_arrays'),
    (lambda e: e._result['cacheProducts'].append(dict(e._result['cacheProducts'][0])), 'cache_product_identity'),
    (lambda e: e._result['layoutItems'].append(None), 'layout_row'),
    (lambda e: e._result['layoutItems'][0].update(id='PRIVATE_UNEXPECTED_ID'), 'layout_product_identity'),
    (lambda e: e._result['cacheProducts'][0].update(title=None), 'product_name'),
    (lambda e: e._result['cacheProducts'][0].update(deepLink='PRIVATE_INVALID_SLUG?token=secret'), 'product_deeplink'),
])
def test_schema_failure_identifies_static_stage_without_provider_values(change, stage):
    e = evidence()
    change(e)
    with pytest.raises(grocery.StoreError) as error:
        result._items(e, 'молоко', True)
    assert str(error.value) == 'LAVKA_SEARCH_SCHEMA_CHANGED: ' + stage
    assert 'PRIVATE' not in str(error.value)
