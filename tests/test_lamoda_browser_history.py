"""Synthetic Lamoda browser projection and data-only identity proof; no account material."""
import copy
import importlib
import json
import pytest
from ozon_mcp.accounts.core import AccountError,digest


@pytest.fixture
def m():return importlib.import_module('ozon_mcp.accounts.lamoda_browser_history')


def projection():
    return {'list':{'orders':[{'order_number':'order-1'}],'total':1,'active_total':0},
        'details':[{'order_number':'order-1','status_code':'delivered','cart_info':{'items':[
            {'product':{'sku':'MP002XM0F0H0','title':'Synthetic product'},'size':{'sku':'MP002XM0F0H01234'},'quantity':2}]}}]}


def document(customer='{id:123,is_active:true}'):
    return '<html><script>window.__NUXT__={payload:{data:{},state:{user:{customer:'+customer+'}},serverRendered:true}};LMDA.pageState=__NUXT__;</script></html>'


def test_projection_uses_observed_size_sku_and_preserves_unknown_date_and_paid(m):
    rows=m.rows_from_projection(projection())
    assert rows==[{'order_id':'order-1','line_id':'0:MP002XM0F0H01234','product_id':'MP002XM0F0H01234',
        'title':'Synthetic product','quantity':'2','paid_minor':None,'currency':'RUB','status':'received',
        'occurred_at':None,'date_kind':'unknown'}]
    assert m.SOURCE=='https://www.lamoda.ru/sales/order/history/'
    assert m.LIST_PATH=='/api/v1/orders/list' and m.DETAIL_PATH=='/api/v1/orders/details' and m.SOURCE_KIND=='lamoda_orders'


@pytest.mark.parametrize('status,expected',[('canceled','cancelled'),('other','unknown'),(None,'unknown')])
def test_status_is_conservative_and_product_sku_fallback_is_observed(m,status,expected):
    p=projection();p['details'][0]['status_code']=status;p['details'][0]['cart_info']['items'][0]['size']=None
    r=m.rows_from_projection(p)[0];assert r['status']==expected and r['product_id']=='MP002XM0F0H0'


def test_missing_status_normalizes_to_unknown_and_empty_history_is_partial(m):
    p=projection();p['details'][0].pop('status_code');assert m.rows_from_projection(p)[0]['status']=='unknown'
    assert m.rows_from_projection({'list':{'orders':[],'total':0,'active_total':0},'details':[]})==[]


@pytest.mark.parametrize('change',[
    lambda p:p.update(customer={'email':'PRIVATE'}),lambda p:p['list'].update(offset=10),
    lambda p:p['list']['orders'].append({'order_number':'order-1'}),
    lambda p:p['details'].append(copy.deepcopy(p['details'][0])),
    lambda p:p['details'][0].update(order_number='other-order'),
    lambda p:p['details'][0].update(customer={'email':'PRIVATE'}),
    lambda p:p['details'][0]['cart_info']['items'][0]['product'].update(sku='not-a-sku'),
    lambda p:p['details'][0]['cart_info']['items'][0].update(quantity=True),
    lambda p:p['details'][0]['cart_info']['items'][0].update(quantity=0),
    lambda p:p['details'][0]['cart_info']['items'][0].update(price=123),
    lambda p:p['list'].update(total=True),lambda p:p['list'].update(active_total=2),
    lambda p:p['list'].update(total=2),lambda p:p['details'][0].update(status_code=1),
])
def test_invalid_or_pii_expanded_projection_refused(m,change):
    p=projection();change(p)
    with pytest.raises(AccountError,match='^BROWSER_HISTORY_INVALID$'):m.rows_from_projection(p)


def test_bounded_first_page_and_selected_details_only(m):
    p=projection();p['list']={'orders':[{'order_number':'order-'+str(i)}for i in range(10)],'total':20,'active_total':0}
    assert len(m.rows_from_projection(p))==1
    p['details']=[dict(p['details'][0],order_number='order-'+str(i))for i in range(6)]
    with pytest.raises(AccountError,match='^BROWSER_HISTORY_INVALID$'):m.rows_from_projection(p)
    p=projection();p['list']['orders']*=11
    with pytest.raises(AccountError,match='^BROWSER_HISTORY_INVALID$'):m.rows_from_projection(p)


@pytest.mark.parametrize('uid',[123,'123'])
def test_customer_fingerprint_exact_store_account_basis_and_never_returns_uid(m,uid):
    expected=digest({'store':'lamoda','account':'primary','buyer':'123','basis':'bound_browser_history_identity'})
    assert m.customer_fingerprint(uid,'primary')==expected
    assert m.customer_fingerprint(uid,'secondary')!=expected
    assert m.bootstrap_fingerprint(document(),'primary')==expected


@pytest.mark.parametrize('uid',[True,False,None,0,-1,'0','001','abc',1.0,2**53,[],{}])
def test_invalid_customer_identity_is_never_inferred(m,uid):
    with pytest.raises(AccountError,match='^BROWSER_HISTORY_INVALID$'):m.customer_fingerprint(uid,'primary')


@pytest.mark.parametrize('html',[
    '<script>window.__NUXT__=(function(){return {}})()</script>',
    '<script>window.__NUXT__={user:{customer:{id:123,is_active:true}}};</script>',
    document('{id:123,id:456,is_active:true}'),document('{id:0,is_active:true}'),
    document('{id:123,is_active:false}'),document('{email:"PRIVATE",phone:"PRIVATE"}'),
    document()+'<script>window.__NUXT__={};</script>',
    document().replace('</script>',''),document().replace(';LMDA.pageState=__NUXT__;',';fetch("https://foreign.invalid");'),
])
def test_bootstrap_requires_single_literal_exact_current_customer_path(m,html):
    with pytest.raises(AccountError,match='^BROWSER_HISTORY_INVALID$'):m.bootstrap_fingerprint(html,'primary')


def test_observed_var_nuxt_assignment_publishes_same_window_buyer(m):
    assert m.bootstrap_fingerprint(document().replace('window.__NUXT__=','var __NUXT__='),'primary')==m.customer_fingerprint(123,'primary')


@pytest.mark.parametrize('attrs',['type="application/json"','type="module"','src="https://foreign.invalid/script.js"','type="text/javascript" type="application/json"'])
def test_nonexecuting_or_ambiguous_inline_script_cannot_attest_window_buyer(m,attrs):
    html=document().replace('<script>','<script '+attrs+'>')
    with pytest.raises(AccountError,match='^BROWSER_HISTORY_INVALID$'):m.bootstrap_fingerprint(html,'primary')
