import copy
import importlib
import pytest
from ozon_mcp.accounts.core import AccountError,validate_quote

@pytest.fixture
def mod():
    try:return importlib.import_module('ozon_mcp.accounts.adapters')
    except ImportError:pytest.fail('account adapters missing')

CART={'cartId':'cart-fixture','cartVersion':3,'orderFlowVersion':'grocery_flow_v1',
 'items':[{'id':'sku1','title':'Example milk','quantity':'1','price':'100.00','isUnavailableOnDepot':False}],
 'totalPriceValue':'150.00','availableForCheckout':True,'paymentMethod':{'id':'card-fixture','type':'card'},
 'orderConditions':{'deliveryCost':'50.00','eta':'20–30 min'}}
CFG={'web_city':'2','locale':'ru-RU','position':[30.0,59.0],'depot_type':'regular','depot_id':'depot-fixture',
     'address':{'city':'Test City','street':'Test Street','house':'1','flat':'2'},
     'delivery_type':'eats_dispatch','delivery_time_info':{'tariff':'default','kind':'on_demand'}}

class Fake:
 def __init__(self):self.calls=[];self.raw=copy.deepcopy(CART);self.outcome={}
 def request(self,operation,*,body=None,params=None,identifier=None):
  self.calls.append((operation,copy.deepcopy(body),params,identifier))
  if operation=='cart':return copy.deepcopy(self.raw)
  if operation=='cart_write':
   row=body['items'][0];self.raw['items'][0]['quantity']=row['quantity'];self.raw['cartVersion']+=1
   return copy.deepcopy(self.raw)
  if operation=='geo':return {'city':'Test City','street':'Test Street','house':'1','lon':30.0,'lat':59.0}
  if operation=='service':return {'depotId':'depot-fixture','status':'open'}
  if operation=='submit':return {'data':{'orderId':'created-fixture'}}
  if operation=='history':return {'data':{'orders':[{'deliveryInfo':{'orderId':'order-1'}}]}}
  if operation=='order':return {'data':{'deliveryInfo':{'orderId':'order-1','status':'delivered','createdAt':'2026-01-01'},
   'calculation':{'currencyCode':'RUB'},'positions':[{'id':'sku1','title':'Example milk','count':2,'totalPrice':'200'}]}}
  return self.outcome

def test_lavka_cart_write_absolute_and_version_guard(mod):
 f=Fake();a=mod.Lavka(f,CFG);cart=a.cart()
 assert cart['items'][0]['unit_minor']==10000
 r=a.set_quantity('sku1',2,cart['cart_revision']);assert r['items'][0]['quantity']=='2'
 assert [x[0] for x in f.calls].count('cart_write')==1
 with pytest.raises(AccountError,match='CART_CHANGED'):a.set_quantity('sku1',3,cart['cart_revision'])
 with pytest.raises(AccountError,match='CART_PRODUCT_PRICE_REQUIRED'):a.set_quantity('new-sku',1,a.cart()['cart_revision'])

def test_lavka_quote_verifies_address_depot_payment_and_submit(mod):
 f=Fake();a=mod.Lavka(f,CFG);quote=validate_quote(a.preview())
 assert quote['total_minor']==15000 and quote['payment']['id']=='card-fixture'
 assert '2' in quote['destination']['label']
 result=a.submit(quote,'a'*32)
 assert result['order_id']=='created-fixture'
 body=[x[1] for x in f.calls if x[0]=='submit'][0]
 assert body['position']['flat']=='2' and body['paymentMethodId']=='card-fixture' and body['cartVersion']==3

@pytest.mark.parametrize('change',[{'availableForCheckout':None},{'paymentMethod':None},{'totalPriceValue':None}])
def test_lavka_unknown_checkout_fields_refuse(mod,change):
 f=Fake();f.raw.update(change);a=mod.Lavka(f,CFG)
 with pytest.raises(AccountError):a.preview()
 assert all(c[0]!='submit' for c in f.calls)

def test_lavka_changed_destination_blocks(mod):
 f=Fake();cfg=copy.deepcopy(CFG);cfg['address']['house']='99'
 with pytest.raises(AccountError,match='ADDRESS'):mod.Lavka(f,cfg).preview()
 cfg=copy.deepcopy(CFG);cfg['depot_id']='another'
 with pytest.raises(AccountError,match='DEPOT'):mod.Lavka(f,cfg).preview()

def test_lavka_history_strips_private_data_and_price_semantics(mod):
 f=Fake();a=mod.Lavka(f,CFG);result=a.history(1,None)
 assert result['rows'][0]['paid_minor'] is None # final charged line amount is not proven by totalPrice
 assert result['rows'][0]['status']=='unknown' # no fabricated status vocabulary mapping
 assert result['complete'] is False and 'address' not in result['rows'][0]

def test_lavka_missing_schema_not_empty_history(mod):
 f=Fake();f.request=lambda *a,**k:{}
 with pytest.raises(AccountError,match='SCHEMA'):mod.Lavka(f,CFG).history(1,None)

def test_unsupported_stores_do_not_guess_endpoints(mod):
 for store in ('wildberries',):
  assert mod.make_adapter(store,Fake(),{}).supports==frozenset()

def test_ozon_partial_cart_and_exact_variant(mod):
 class O:
  def request(self,op,**kw):return {'widgetStates':{'cartSplit-1':{'cartItems':[{
    'product':{'id':'12345','titleColumn':{'text':'Test item'},'priceColumn':{}},
    'controls':{'quantity':{'current':2}},'checkbox':{'isChecked':True}}]}}}
 a=mod.Ozon(O(),{});c=a.cart()
 assert c['complete'] is False and c['items'][0]['product_id']=='12345'
 assert 'checkout' not in a.supports

def test_ozon_order_status_is_per_parcel(mod):
 class O:
  def request(self,op,**kw):
   if op=='history':return {'widgetStates':{'orderList-1':{'ordersV2':[{'link':'/my/orderdetails/?order=123456-123'}]}}}
   return {'widgetStates':{'shipmentWidget-1':{'shipmentId':'s1','header':{'testInfo':{'automatizationId':'shipment-status'},'text':'Получен'},
      'items':[{'sellers':[{'products':[{'title':{'name':'Test','common':{'action':{'id':'12345'}}}}]}]}]}}}
 r=mod.Ozon(O(),{}).history(1,None)
 assert r['rows'][0]['status']=='received' and r['rows'][0]['quantity'] is None and r['rows'][0]['paid_minor'] is None


def test_lavka_observed_delivery_context_required_before_write(mod):
 cfg=copy.deepcopy(CFG);cfg['delivery_type']='eats_dispatch'
 cfg['delivery_time_info']={'tariff':'default','kind':'on_demand'}
 f=Fake();a=mod.Lavka(f,cfg);a.preview();a.set_quantity('sku1',2,'cart-fixture:3')
 body=next(x[1] for x in f.calls if x[0]=='cart_write')
 assert body['deliveryType']=='eats_dispatch' and body['deliveryTimeInfo']==cfg['delivery_time_info']
 cfg['delivery_type']='onDemand';f=Fake()
 with pytest.raises(AccountError,match='DELIVERY_MODE_UNSUPPORTED'):
  mod.Lavka(f,cfg).set_quantity('sku1',2,'cart-fixture:3')
 assert not f.calls
