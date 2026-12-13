import importlib
import json
import sqlite3
import time
from pathlib import Path

import pytest


def core():
    try:
        return importlib.import_module('ozon_mcp.accounts.core')
    except ImportError:
        pytest.fail('accounts.core is not implemented')


def quote():
    return {'currency':'RUB','total_minor':12500,'cart_revision':'r1',
            'destination':{'id':'home-test','label':'Synthetic address'},
            'payment':{'id':'test-card','label':'Test payment'},
            'delivery':{'id':'slot-test','label':'Synthetic slot'},
            'items':[{'product_id':'sku1','title':'T-shirt','quantity':'1','unit_minor':12500}],
            'checkout_verified':True}


class Adapter:
    supports = {'history', 'cart', 'cart_write', 'checkout'}
    def __init__(self):
        self.current = quote(); self.submitted=0; self.changed=0; self.fail=False
    def preview(self): return json.loads(json.dumps(self.current))
    def cart(self): return {**self.preview(),'complete':True}
    def set_quantity(self, product, quantity, revision):
        self.changed += 1
        self.current['items']=[{**i,'quantity':str(quantity)} if i['product_id']==product else i for i in self.current['items']]
        if quantity==0:self.current['items']=[i for i in self.current['items'] if i['product_id']!=product]
        self.current['cart_revision']='r'+str(self.changed+1)
        return {**self.cart(),'verified':True}
    def submit(self, preview, operation_id):
        self.submitted += 1
        if self.fail: raise TimeoutError('private session must never leak')
        return {'order_id':'order-test', 'payment_status':'unknown'}


def service(tmp_path, **kw):
    c=core(); a=Adapter()
    s=c.AccountService(tmp_path/'account', a, store='lavka', account='home',
                       session_generation='a'*64,
                       policy={'cart_write':True,'checkout':True,'max_total_minor':50000}, **kw)
    return s,a,c


def test_checkout_requires_out_of_band_approval(tmp_path):
    s,a,c=service(tmp_path)
    q=s.prepare_checkout()
    with pytest.raises(c.AccountError,match='APPROVAL_REQUIRED'):
        s.commit_checkout(q['quote_id'])
    assert a.submitted==0
    assert 'approval_token' not in q
    s.approve_local(q['quote_id'])
    result=s.commit_checkout(q['quote_id'])
    assert result['order_id']=='order-test' and a.submitted==1
    assert s.commit_checkout(q['quote_id'])==result and a.submitted==1


@pytest.mark.parametrize('field', ['total_minor','cart_revision','destination','payment','delivery','items'])
def test_any_checkout_drift_invalidates_approval(tmp_path,field):
    s,a,c=service(tmp_path); q=s.prepare_checkout();s.approve_local(q['quote_id'])
    if field=='total_minor': a.current[field]+=1
    elif field=='cart_revision': a.current[field]='r2'
    elif field=='items': a.current[field][0]['quantity']='2'
    else: a.current[field]['id']='other'
    with pytest.raises(c.AccountError,match='QUOTE_CHANGED'):
        s.commit_checkout(q['quote_id'])
    assert a.submitted==0


def test_timeout_is_durable_unknown_and_never_retry(tmp_path):
    s,a,c=service(tmp_path); q=s.prepare_checkout();s.approve_local(q['quote_id']);a.fail=True
    with pytest.raises(c.AccountError,match='ORDER_OUTCOME_UNKNOWN'):
        s.commit_checkout(q['quote_id'])
    with pytest.raises(c.AccountError,match='ORDER_OUTCOME_UNKNOWN'):
        s.commit_checkout(q['quote_id'])
    assert a.submitted==1
    with pytest.raises(c.AccountError,match='UNRESOLVED_ORDER'):
        s.prepare_checkout()
    assert 'private session' not in (tmp_path/'account'/'orders.sqlite3').read_bytes().decode('latin1')


def test_unknown_submission_blocks_another_already_prepared_quote(tmp_path):
    s,a,c=service(tmp_path); q1=s.prepare_checkout();q2=s.prepare_checkout()
    s.approve_local(q1['quote_id']);s.approve_local(q2['quote_id']);a.fail=True
    with pytest.raises(c.AccountError):s.commit_checkout(q1['quote_id'])
    with pytest.raises(c.AccountError,match='UNRESOLVED_ORDER'):s.commit_checkout(q2['quote_id'])
    assert a.submitted==1


def test_generation_change_or_expired_quote_cannot_spend(tmp_path):
    clock=[1000.0];s,a,c=service(tmp_path,clock=lambda:clock[0]);q=s.prepare_checkout();s.approve_local(q['quote_id'])
    s.session_generation='b'*64
    with pytest.raises(c.AccountError,match='SESSION_CHANGED'):s.commit_checkout(q['quote_id'])
    s.session_generation='a'*64;q=s.prepare_checkout();s.approve_local(q['quote_id']);clock[0]+=301
    with pytest.raises(c.AccountError,match='QUOTE_EXPIRED'):s.commit_checkout(q['quote_id'])
    assert not a.submitted


def test_read_only_default_and_unknown_capability(tmp_path):
    c=core();a=Adapter();s=c.AccountService(tmp_path/'p',a,store='ozon',account='home',session_generation='a'*64)
    with pytest.raises(c.AccountError,match='WRITES_DISABLED'):s.set_cart_quantity('sku1',2,'r1')
    with pytest.raises(c.AccountError,match='CHECKOUT_DISABLED'):s.prepare_checkout()
    a.supports={'history'}
    with pytest.raises(c.AccountError,match='CAPABILITY_UNAVAILABLE'):s.get_cart()


def test_cart_update_uses_revision_and_absolute_quantity(tmp_path):
    s,a,c=service(tmp_path)
    with pytest.raises(c.AccountError,match='CART_CHANGED'):s.set_cart_quantity('sku1',2,'wrong')
    assert a.changed==0
    assert s.set_cart_quantity('sku1',2,'r1')['verified']
    assert a.changed==1
    for bad in (True, -1, 1001, 1.5):
        with pytest.raises(c.AccountError):s.set_cart_quantity('sku1',bad,'r1')


@pytest.mark.parametrize('value',[None,False,-1,1.2,10**20])
def test_invalid_money_or_unknown_checkout_is_rejected(tmp_path,value):
    s,a,c=service(tmp_path);a.current['total_minor']=value
    with pytest.raises(c.AccountError):s.prepare_checkout()
    assert not a.submitted


def test_budget_and_verification_required(tmp_path):
    s,a,c=service(tmp_path);a.current['total_minor']=50001
    with pytest.raises(c.AccountError,match='SPEND_LIMIT'):s.prepare_checkout()
    a.current=quote();a.current['checkout_verified']=False
    with pytest.raises(c.AccountError,match='CHECKOUT_UNVERIFIED'):s.prepare_checkout()


def history(status='received',oid='o1'):
    return {'order_id':oid,'line_id':'line1','product_id':'sku1','title':'Чёрная футболка',
            'quantity':'2','paid_minor':22000,'currency':'RUB','status':status,
            'occurred_at':'2026-10-01','date_kind':'received_at'}


def test_history_import_search_is_private_scoped_and_not_catalog_price(tmp_path):
    s,a,c=service(tmp_path)
    rows=[history(),history('cancelled','o2'),history('unknown','o3')]
    s.import_history(rows,source='operator_export',complete=False)
    result=s.search_history('футболка')
    assert len(result['items'])==1 and result['items'][0]['paid_minor']==22000
    assert result['complete'] is False and result['basis']=='received_only'
    assert len(s.search_history('ФУТБОЛКА',include_uncertain=True)['items'])==3
    assert not s.search_history("' OR 1=1 --")['items']
    s.import_history([history('returned')],source='operator_export',complete=False)
    assert not s.search_history('футболка')['items']
    assert (tmp_path/'account'/'orders.sqlite3').stat().st_mode & 0o777==0o600
    s.session_generation='b'*64
    assert not s.search_history('футболка',include_uncertain=True)['items']


def test_history_rejects_raw_credentials_and_bad_status_atomically(tmp_path):
    s,a,c=service(tmp_path);bad=history();bad['cookie']='do-not-save'
    with pytest.raises(c.AccountError):s.import_history([history(),bad],source='operator_export',complete=False)
    assert not s.search_history('')['items']
    bad=history('bought_maybe')
    with pytest.raises(c.AccountError):s.import_history([bad],source='operator_export',complete=False)


def test_private_state_rejects_symlinks(tmp_path):
    c=core();(tmp_path/'elsewhere').mkdir();(tmp_path/'link').symlink_to(tmp_path/'elsewhere')
    with pytest.raises(c.AccountError):
        c.AccountService(tmp_path/'link',Adapter(),store='lavka',account='home',session_generation='a'*64)
