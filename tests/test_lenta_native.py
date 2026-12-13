import copy
import json
import time
from types import SimpleNamespace
import pytest
from ozon_mcp import addressed,store_gate
from ozon_mcp.grocery import StoreError
from test_lenta_session import install
from test_lenta_reviews import Fake


def response():
    return {'items':[{'id':345136,'name':'Хлеб','slug':'hleb-test','storeId':377,'count':57,
        'prices':{'price':8499,'priceRegular':8999,'cost':8499,'costRegular':8999,
          'isLoyaltyCardPrice':False,'isPromoactionPrice':True,'isQuantPrice':False,'isSubscriptionPrice':False},
        'units':{'itemUnit':'шт','itemUnitQuantity':1,'saleUnit':'шт','saleUnitQuantity':1},
        'images':[], 'personalization':{'secret':'NEVER_OUTPUT'}}], 'total':148}


class Registry:
    def __init__(self):self.tools={}
    def tool(self,**kwargs):
        def register(fn):self.tools[fn.__name__]=fn;return fn
        return register


@pytest.fixture(autouse=True)
def private(monkeypatch,tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path.resolve()));store_gate._STATE.clear();install(tmp_path)
    yield
    store_gate._STATE.clear()


def test_main_mcp_dispatch_uses_native_lenta_without_generic_profile(monkeypatch):
    monkeypatch.setattr(addressed.lenta_native,'search',lambda query,**kwargs:{'native':True,'query':query,**kwargs})
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('generic profile downgrade'))
    m=Registry();addressed.register_tools(m)
    result=m.tools['search_addressed_products']('lenta','хлеб',available_only=False)
    assert result['native'] is True and result['query']=='хлеб'


def test_one_observed_post_body_money_scope_and_no_cookies():
    from ozon_mcp import lenta_native as m
    fake=Fake([response()]);result=m.search('хлеб',available_only=False,factory=lambda:fake)
    [item]=result['items'];assert item['price_rub']=='84.99' and item['regular_price_rub']=='89.99'
    assert item['url']=='https://lenta.com/product/hleb-test-345136/'
    assert item['catalog_store_id']=='377' and item['for_delivery'] is None
    assert not any(item[k] for k in ('delivery_verified','stock_verified','authenticated_verified'))
    assert result['reported_total']==148 and result['source_count']==1 and result['complete'] is False
    assert result['next_page'] is result['next_offset'] is None
    assert 'NEVER_OUTPUT' not in str(result) and 'count' not in item
    [(method,url,options)]=fake.calls
    assert (method,url)==('POST',m.URL)
    assert options['json']=={'query':'хлеб','filters':{'checkbox':[],'multicheckbox':[],'range':[]},
        'sort':{'type':'popular','order':'desc'},'limit':40,'offset':0}
    assert options['headers']['sessiontoken']=='synthetic-only' and 'cookies' not in options
    assert options['allow_redirects'] is False and options['verify'] is True and fake.closed


def test_available_only_never_promotes_catalogue_count_to_delivery():
    from ozon_mcp import lenta_native as m
    result=m.search('хлеб',factory=lambda:Fake([response()]))
    assert result['items']==[] and result['excluded_unverified']==1 and result['source_count']==1


@pytest.mark.parametrize('kwargs',[{'context':'other'},{'page':2},{'offset':1},{'delivery_max_minutes':60},
    {'delivery_address':'Synthetic Street 12'},{'limit':True},{'available_only':1}])
def test_unsupported_scope_before_transport(kwargs):
    from ozon_mcp import lenta_native as m
    with pytest.raises(StoreError):m.search('хлеб',factory=lambda:pytest.fail('HTTP'),**kwargs)


@pytest.mark.parametrize('mutate',[
 lambda d:d['items'][0].update(id=True),lambda d:d['items'].append(copy.deepcopy(d['items'][0])),
 lambda d:d['items'][0].update(storeId=None),lambda d:d['items'][0].update(slug='../secret'),
 lambda d:d['items'][0]['prices'].update(cost=True),lambda d:d['items'][0]['prices'].update(cost='8499'),
 lambda d:d['items'][0]['prices'].update(cost=-1),lambda d:d['items'][0]['prices'].update(isLoyaltyCardPrice=1),
 lambda d:d.update(total=True),lambda d:d.update(items=[]),lambda d:d.update(total=0),
])
def test_malformed_response_cannot_become_empty_success(mutate):
    from ozon_mcp import lenta_native as m
    value=response();mutate(value)
    with pytest.raises(StoreError,match='LENTA_SEARCH_SCHEMA_CHANGED'):
        m.search('хлеб',available_only=False,factory=lambda:Fake([value]))


@pytest.mark.parametrize('segment',['','catalog-image/'])
def test_search_images_require_exact_sku_and_only_observed_paths(segment):
    from ozon_mcp import lenta_native as m
    image='https://cdn.api.lenta.com/resample/webp/500x500/photo/345136/'+segment+'07acf68f-6999-495f-814c-0e7548dd8987.png'
    value=response();value['items'][0]['images']=[{'id':345136,'position':1,'medium':image}]
    result=m.search('хлеб',available_only=False,factory=lambda:Fake([value]))
    assert result['items'][0]['images']==[image]
    for bad in [image.replace('/345136/','/345137/'),image.replace('cdn.api.lenta.com','evil.test'),image+'?token=x']:
        value['items'][0]['images'][0]['medium']=bad
        with pytest.raises(StoreError):m.search('хлеб',available_only=False,factory=lambda:Fake([value]))


def test_observed_hex16_png_filename_preserves_sku_and_cdn_identity():
    from ozon_mcp import lenta_native as m
    image='https://cdn.api.lenta.com/resample/webp/500x500/photo/345136/0123456789abcdef.png'
    value=response();value['items'][0]['images']=[{'id':345136,'position':1,'medium':image}]
    assert m._items(value)[0][0]['images']==[image]
    for bad in [image.replace('/345136/','/345137/'),image.replace('.png','.jpg'),
                image.replace('0123456789abcdef','0123456789abcde'),image.replace('/345136/','/345136/catalog-image/'),image+'?token=x']:
        value['items'][0]['images'][0]['medium']=bad
        with pytest.raises(StoreError,match='IMAGE_DESTINATION_DENIED'):m._items(value)


@pytest.mark.parametrize('status',[302,401,403,429])
def test_post_refusal_is_one_request_and_preserves_gate(status):
    from ozon_mcp import lenta_native as m
    fake=Fake([(status,b'blocked','text/html',{})])
    with pytest.raises(StoreError):m.search('хлеб',factory=lambda:fake)
    assert len(fake.calls)==1 and fake.closed
    with pytest.raises(StoreError,match='STORE_COOLDOWN'):
        m.search('хлеб',factory=lambda:pytest.fail('retry'))


def test_credentials_are_method_bound_and_get_pdp_stays_accepted():
    from ozon_mcp.lenta_session import load
    context=load();url='https://lenta.com/api-gateway/v1/catalog/items'
    assert context.headers_for(url,method='POST')['sessiontoken']=='synthetic-only'
    for target,method in [(url,'GET'),(url+'/selections','POST'),(url+'?q=x','POST'),
                           (url+'/721842?timestamp=1','POST'),(url,'DELETE')]:
        with pytest.raises(StoreError):context.headers_for(target,method=method)
    assert context.headers_for(url+'/721842?timestamp=1')['sessiontoken']=='synthetic-only'


def test_main_mcp_status_is_local_session_not_generic_profile(monkeypatch):
    monkeypatch.setattr(addressed.catalog,'status',lambda store,*a:{'store':store})
    m=Registry();addressed.register_tools(m)
    lenta=next(x for x in m.tools['get_delivery_contexts']()['contexts'] if x['store']=='lenta')
    assert lenta['configured'] is True and lenta['live_verified'] is False
    check=m.tools['check_delivery_context']('lenta')
    assert check['error']=='DELIVERY_VERIFICATION_UNAVAILABLE' and check['delivery_verified'] is False


@pytest.mark.parametrize('position',[99,100])
def test_observed_high_image_positions_do_not_break_real_catalogue(position):
    from ozon_mcp import lenta_native as m
    value=response();value['items'][0]['images']=[{'id':345136,'position':position,
        'medium':'https://cdn.api.lenta.com/resample/webp/500x500/photo/345136/07acf68f-6999-495f-814c-0e7548dd8987.png'}]
    assert len(m.search('хлеб',available_only=False,factory=lambda:Fake([value]))['items'][0]['images'])==1


def test_real_mcp_dispatch_response_uses_one_native_request(monkeypatch):
    from curl_cffi import requests
    fake=Fake([response()]);monkeypatch.setattr(requests,'Session',lambda **kwargs:fake)
    m=Registry();addressed.register_tools(m)
    result=m.tools['search_addressed_products']('lenta','хлеб',available_only=False,limit=1)
    assert result['items'][0]['price_rub']=='84.99' and len(fake.calls)==1


def test_missing_lenta_v3_cannot_downgrade_to_generic_profile(monkeypatch,tmp_path):
    (tmp_path/'contexts/home/lenta-cookies.json').unlink()
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('fallback'))
    m=Registry();addressed.register_tools(m)
    from mcp.server.mcpserver.exceptions import ToolError
    with pytest.raises(ToolError,match='LENTA_CATALOG_SESSION_REQUIRED'):
        m.tools['search_addressed_products']('lenta','хлеб',available_only=False)


def test_empty_result_is_only_valid_with_zero_reported_total():
    from ozon_mcp import lenta_native as m
    result=m.search('хлеб',available_only=False,factory=lambda:Fake([{'items':[],'total':0}]))
    assert result['items']==[] and result['reported_total']==0 and result['complete'] is False


def test_post_diagnostics_exclude_query_and_headers(tmp_path):
    from ozon_mcp import lenta_native as m,diagnostics
    m.search('PRIVATE_QUERY',available_only=False,factory=lambda:Fake([response()]))
    events=diagnostics.read_log(root=tmp_path)['events']
    event=next(e for e in events if e.get('store')=='lenta' and e.get('event')=='http_response')
    assert event['operation']=='search' and event['auth_context_present'] is True
    text=json.dumps(events)
    assert 'PRIVATE_QUERY' not in text and 'synthetic-only' not in text and 'sessiontoken' not in text
