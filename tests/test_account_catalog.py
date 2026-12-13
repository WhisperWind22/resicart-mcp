import copy
import json
from datetime import date
import pytest
from ozon_mcp.accounts import adapters
from ozon_mcp.accounts.http import route
from ozon_mcp.accounts.core import AccountError

class Wire:
    def __init__(self,payload):self.payload=payload;self.calls=[]
    def request(self,op,**kw):self.calls.append((op,kw));return copy.deepcopy(self.payload)

CFG={'position':[30,59],'depot_type':'regular','address':{}}


def test_lavka_search_is_location_bound_and_not_default_in_stock():
    w=Wire({'cacheProducts':[{'id':'sku-1','title':'Тест','currentPrice':'12.50'}]})
    a=adapters.Lavka(w,CFG)
    assert hasattr(a,'search'), 'authenticated search missing'
    r=a.search('Тест',limit=3)
    assert r['items'][0]['available'] is None and r['items'][0]['unit_minor']==1250
    assert r['address_verified'] is False and not r['complete']
    assert w.calls[0][1]['body']['position']=={'location':[30,59]}


def test_lavka_exact_product_and_unknown_price():
    w=Wire({'product':{'id':'sku-1','title':'Fixture','available':True}})
    a=adapters.Lavka(w,CFG)
    assert hasattr(a,'product'), 'authenticated product detail missing'
    assert a.product('sku-1')['unit_minor'] is None
    with pytest.raises(AccountError,match='PRODUCT_ID_MISMATCH'):a.product('sku-2')


def test_lavka_schema_drift_is_not_empty_catalog():
    a=adapters.Lavka(Wire({'captcha':True}),CFG)
    assert hasattr(a,'search'), 'authenticated search missing'
    with pytest.raises(AccountError):a.search('milk')


def ozon_card():
    return {'widgetStates':{
        'webProductHeading-1':json.dumps({'title':'Fixture shirt'}),
        'webDetailSKU-1':json.dumps({'copyText':'12345'}),
        'webPrice-1':json.dumps({'price':'1 000 ₽','cardPrice':'900 ₽','isAvailable':True})}}


def test_ozon_product_keeps_conditional_price_separate():
    a=adapters.Ozon(Wire(ozon_card()),{})
    assert hasattr(a,'product'), 'authenticated product detail missing'
    r=a.product('12345')
    assert r['unit_minor']==100000 and r['conditional_prices'][0]['amount_minor']==90000
    assert r['available_for_delivery'] is None
    with pytest.raises(AccountError,match='PRODUCT_ID_MISMATCH'):a.product('98765')


def test_ozon_absent_availability_is_unknown():
    raw=ozon_card();raw['widgetStates']['webPrice-1']=json.dumps({'price':'100 ₽'})
    a=adapters.Ozon(Wire(raw),{})
    assert hasattr(a,'product'), 'authenticated product detail missing'
    assert a.product('12345')['available'] is None


def test_routes_are_fixed_and_search_query_stays_data():
    assert route('lavka','search')==('POST','/api/v1/providers/search/v3/lavka',{})
    method,path,q=route('ozon','search',params={'query':'milk&url=/my/orders','limit':5,'page':1})
    assert method=='GET' and '/my/orders' not in q['url'] and '%26' in q['url']
    assert route('ozon','product',identifier='12345')[2]=={'url':'/product/12345/'}
    for pid in ('https://evil.test','../orders','12&x=y'):
        with pytest.raises(AccountError):route('ozon','product',identifier=pid)


@pytest.mark.parametrize('query,limit', [('',1),('a',True),('a',0),('a',51),('a\nx',5),('a'*201,5)])
def test_search_inputs_validated(query,limit):
    a=adapters.Lavka(Wire({}),CFG)
    assert hasattr(a,'search'), 'authenticated search missing'
    with pytest.raises(AccountError):a.search(query,limit)


def test_ozon_search_grid_not_recommendations_and_regular_price():
    tile={'sku':'12345','mainState':[
        {'type':'textDS','id':'name','textDS':{'text':'Fixture shirt'}},
        {'type':'priceV2','priceV2':{'priceStyle':{'styleType':'SALE_PRICE'},
          'price':[{'text':'900 ₽','textStyle':'PRICE'},{'text':'1200 ₽','textStyle':'ORIGINAL_PRICE'}]}}]}
    # Reuse the existing parser's real tile contract: fixture adapts only content.
    raw={'layout':[{'component':'tileGridDesktop','stateId':'tileGridDesktop-1','widgetTrackingInfo':json.dumps({'name':'catalog.searchResultsV2'})}],
         'widgetStates':{'tileGridDesktop-1':json.dumps({'items':[tile]})}}
    a=adapters.Ozon(Wire(raw),{})
    result=a.search('shirt')
    assert result['items'][0]['product_id']=='12345' and not result['complete']
    assert result['items'][0]['available'] is None


@pytest.mark.parametrize('state',['{"price":"100 ₽","price":"1 ₽"}', '{"price":NaN}'])
def test_ambiguous_embedded_json_must_not_invent_price(state):
    raw=ozon_card();raw['widgetStates']['webPrice-1']=state
    a=adapters.Ozon(Wire(raw),{})
    with pytest.raises(AccountError):a.product('12345')
