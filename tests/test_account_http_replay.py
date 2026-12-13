"""Replay only known protocol shapes. No captured credentials and no store requests."""
import copy
import json
from pathlib import Path
import socket
from urllib.parse import urlsplit
import pytest
from ozon_mcp.accounts import adapters,http
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.store_sessions import normalize_snapshot
from test_store_sessions import sample

FIXTURES=Path(__file__).with_name('fixtures')/'account_http'
def data(name):return json.loads((FIXTURES/(name+'.json')).read_text())

class Response:
    def __init__(self,value,status=200):self.raw=value if isinstance(value,bytes) else json.dumps(value).encode();self.status_code=status;self.closed=False;self.headers={}
    def iter_content(self):
        for offset in range(0,len(self.raw),37):yield self.raw[offset:offset+37]
    def close(self):self.closed=True

class Wire:
    def __init__(self,store):self.store=store;self.calls=[];self.cart=data(store+'_cart');self.responses=[];self.forced=None
    def request(self,method,url,**kw):
        self.calls.append((method,url,copy.deepcopy(kw)))
        assert kw['verify'] is True and kw['allow_redirects'] is False and kw['stream'] is True
        assert urlsplit(url).netloc=={'lavka':'lavka.yandex.ru','ozon':'www.ozon.ru'}[self.store]
        if self.forced is not None:r=Response(self.forced)
        elif self.store=='lavka':
            paths={'/api/v1/providers/cart/v1/retrieve':'cart','/api/v1/providers/cart/v1/update':'write',
              '/api/v1/providers/geo/v1/geocode':'geo','/api/v1/providers/v2/service-info':'service',
              '/api/v1/orders/v1/history/list':'history','/api/v1/orders/v1/history/order-1':'order','/api/v1/orders/submit':'submit'}
            path=urlsplit(url).path
            if path=='/':r=Response(b'<script type="application/json">{"csrfToken":"fixture-csrf"}</script>')
            else:
                operation=paths[path]
                assert kw['headers']['X-CSRF-Token']=='fixture-csrf'
                if operation=='write':
                    body=kw['json'];assert body['cartId']=='cart-fixture' and body['cartVersion']==self.cart['cartVersion']
                    assert body['position']=={'location':[30.0,59.0]}
                    assert len(body['idempotencyToken'])==32
                    self.cart['items'][0]['quantity']=body['items'][0]['quantity'];self.cart['cartVersion']+=1
                    r=Response(self.cart)
                elif operation=='cart':r=Response(self.cart)
                elif operation=='submit':
                    assert kw['json']['paymentMethodId']=='card-fixture' and kw['json']['position']['depotId']=='depot-fixture'
                    r=Response({'data':{'orderId':'fixture-created'}})
                else:r=Response(data('lavka_'+operation))
        else:
            path=urlsplit(url).path;params=kw['params'] or {}
            if path.endswith('/_action/v2/addToCart'):
                assert method=='POST' and kw['json'][0]['id']==12345
                self.cart['widgetStates']['cartSplit-1']['cartItems'][0]['controls']['quantity']['current']=kw['json'][0]['quantity'];r=Response({})
            else:
                assert path=='/api/composer-api.bx/page/json/v2'
                if params['url']=='/cart':r=Response(self.cart)
                elif params['url'].startswith('/my/orderlist?'):r=Response(data('ozon_history'))
                elif params['url']=='/my/orderdetails/?order=123456-123':r=Response(data('ozon_order'))
                else:raise AssertionError('unknown page')
        self.responses.append(r);return r
    def close(self):pass

@pytest.fixture(autouse=True)
def offline(monkeypatch):
    def deny(*args,**kwargs):pytest.fail('wire replay attempted a real network request')
    monkeypatch.setattr(socket,'create_connection',deny)
    http.BLOCKED.clear();yield;http.BLOCKED.clear()


def client(store):
    snapshot=sample();snapshot['store']=store
    snapshot['cookies'][0]['domain']='.lavka.yandex.ru' if store=='lavka' else '.ozon.ru'
    cfg=data('lavka_config') if store=='lavka' else {}
    wire=Wire(store);h=http.HTTP(store,normalize_snapshot(snapshot),cfg,session_factory=lambda **kw:wire)
    return adapters.make_adapter(store,h,cfg),wire,h

@pytest.mark.parametrize('store',['ozon','lavka'])
def test_history_and_cart_through_actual_transport_and_parser(store):
    a,w,h=client(store)
    history=a.history(1);assert len(history['rows'])==1
    cart=a.cart();pid=cart['items'][0]['product_id']
    changed=a.set_quantity(pid,3,cart['cart_revision'])
    assert changed['items'][0]['quantity']=='3'
    assert all(r.closed for r in w.responses)
    if store=='ozon':assert cart['complete'] is False
    assert history['rows'][0]['paid_minor'] is None


def test_lavka_quote_submit_wire_contract_and_no_implicit_payment_success():
    a,w,h=client('lavka');q=a.preview();result=a.submit(q,'a'*32)
    assert result=={'order_id':'fixture-created','payment_status':'not_checked'}
    assert len([c for c in w.calls if c[1].endswith('/orders/submit')])==1

@pytest.mark.parametrize('raw',[b'{"cartId":"a","cartId":"b"}',b'{"lat":NaN}',b'{"lat":Infinity}'])
def test_ambiguous_or_nonfinite_json_refused(raw):
    _,w,h=client('ozon');w.forced=raw
    with pytest.raises(AccountError,match='SCHEMA'):h.request('cart')


def test_nan_geo_never_proves_address():
    from test_account_adapters import Fake,CFG
    f=Fake();original=f.request
    def call(operation,**kw):
        value=original(operation,**kw)
        if operation=='geo':value['lat']=float('nan')
        return value
    f.request=call
    with pytest.raises(AccountError,match='ADDRESS'):adapters.Lavka(f,CFG).preview()
