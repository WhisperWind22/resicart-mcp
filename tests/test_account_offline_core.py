"""Regression contracts: synthetic data only; no network or retailer credentials."""
import json
import sqlite3
import pytest
from ozon_mcp.accounts.core import AccountError, AccountService
from test_account_core import Adapter, history, quote


def service(tmp_path, generation='a'*64):
    a=Adapter()
    s=AccountService(tmp_path/'private',a,store='lavka',account='primary',
        session_generation=generation,policy={'cart_write':True,'checkout':True,'max_total_minor':50000})
    return s,a


def test_cart_crash_invalidates_approval_before_network(tmp_path):
    s,a=service(tmp_path);q=s.prepare_checkout();s.approve_local(q['quote_id'])
    def crash(*args):raise SystemExit(77)
    a.set_quantity=crash
    with pytest.raises(SystemExit):s.set_cart_quantity('sku1',2,'r1')
    with s.db() as db:
        assert db.execute('SELECT state FROM quotes WHERE id=?',(q['quote_id'],)).fetchone()[0]=='invalid'
        assert db.execute('SELECT state FROM cart_operations').fetchone()[0]=='submitting'
    with pytest.raises(AccountError,match='UNRESOLVED_CART'):s.prepare_checkout()


def test_successful_checkout_revokes_other_quotes_even_if_cart_has_not_changed(tmp_path):
    s,a=service(tmp_path);q1=s.prepare_checkout();q2=s.prepare_checkout()
    s.approve_local(q1['quote_id']);s.approve_local(q2['quote_id'])
    s.commit_checkout(q1['quote_id'])
    with pytest.raises(AccountError,match='APPROVAL_REQUIRED'):s.commit_checkout(q2['quote_id'])
    assert a.submitted==1


def test_unknown_order_can_be_reconciled_but_not_replayed(tmp_path):
    s,a=service(tmp_path);q=s.prepare_checkout();s.approve_local(q['quote_id']);a.fail=True
    with pytest.raises(AccountError,match='ORDER_OUTCOME_UNKNOWN'):s.commit_checkout(q['quote_id'])
    pending=s.pending_operations();assert pending[0]['kind']=='checkout'
    assert 'payload' not in pending[0] and 'payment' not in pending[0]
    s.resolve_local('checkout',q['quote_id'],'not_submitted')
    with pytest.raises(AccountError,match='APPROVAL_REQUIRED'):s.commit_checkout(q['quote_id'])
    a.fail=False;assert s.prepare_checkout()['quote_id']!=q['quote_id']
    assert a.submitted==1


def test_reconcile_submitted_is_not_payment_confirmation(tmp_path):
    s,a=service(tmp_path);q=s.prepare_checkout();s.approve_local(q['quote_id']);a.fail=True
    with pytest.raises(AccountError):s.commit_checkout(q['quote_id'])
    s.resolve_local('checkout',q['quote_id'],'submitted',order_id='test-order')
    status=s.order_state(q['quote_id'])
    assert status['result']=={'order_id':'test-order','payment_status':'operator_reported_unknown'}
    assert s.commit_checkout(q['quote_id'])==status['result'] and a.submitted==1
    with pytest.raises(AccountError,match='OPERATION_NOT_UNRESOLVED'):
        s.resolve_local('checkout',q['quote_id'],'not_submitted')


def test_read_after_expiry_and_reconciliation_after_session_rotation(tmp_path):
    s,a=service(tmp_path);q=s.prepare_checkout();s.approve_local(q['quote_id']);a.fail=True
    with pytest.raises(AccountError):s.commit_checkout(q['quote_id'])
    fresh,_=service(tmp_path,'b'*64)
    with pytest.raises(AccountError,match='SESSION_CHANGED'):fresh.order_state(q['quote_id'])
    assert fresh.pending_operations()[0]['operation_id']==q['quote_id']
    fresh.resolve_local('checkout',q['quote_id'],'not_submitted')
    assert fresh.prepare_checkout()


def test_cart_unknown_requires_local_reconciliation(tmp_path):
    s,a=service(tmp_path)
    a.set_quantity=lambda *args:(_ for _ in ()).throw(TimeoutError('private secret'))
    with pytest.raises(AccountError):s.set_cart_quantity('sku1',2,'r1')
    p=s.pending_operations()[0];assert p['kind']=='cart'
    with pytest.raises(AccountError,match='UNRESOLVED_CART'):s.set_cart_quantity('sku1',2,'r1')
    s.resolve_local('cart',p['operation_id'],'observed')
    assert not s.pending_operations()
    assert b'private secret' not in s.path.read_bytes()


def test_no_reconciliation_while_other_writer_owns_lock(tmp_path):
    s,a=service(tmp_path)
    with s.operation_lock():
        with pytest.raises(AccountError,match='ACCOUNT_OPERATION_BUSY'):s.set_cart_quantity('sku1',2,'r1')
        with pytest.raises(AccountError,match='ACCOUNT_OPERATION_BUSY'):s.resolve_local('cart','0'*32,'observed')
    assert a.changed==0


def test_history_keyset_pages_do_not_truncate_at_100(tmp_path):
    s,_=service(tmp_path)
    s.import_history([history(oid=f'o{i:04}') for i in range(235)],source='operator_export')
    collected=[];cursor=None
    while True:
        page=s.history_page('футболка',limit=30,cursor=cursor)
        collected+=page['items'];cursor=page['next_cursor']
        assert page['complete'] is False
        if cursor is None:break
    assert len(collected)==235 and len({x['order_id'] for x in collected})==235


def test_cursor_cannot_cross_session_or_query(tmp_path):
    s,_=service(tmp_path);s.import_history([history(oid=str(i)) for i in range(3)],source='operator_export')
    cursor=s.history_page(limit=1)['next_cursor']
    with pytest.raises(AccountError,match='HISTORY_CURSOR_INVALID'):s.history_page('other',cursor=cursor)
    s.session_generation='b'*64
    with pytest.raises(AccountError,match='HISTORY_CURSOR_INVALID'):s.history_page(cursor=cursor)


def test_history_carry_only_by_explicit_local_link_no_approval_transfer(tmp_path):
    old,a=service(tmp_path);old.import_history([history()],source='store_api')
    q=old.prepare_checkout();old.approve_local(q['quote_id'])
    new,_=service(tmp_path,'b'*64)
    assert not new.search_history()['items']
    assert new.carry_history('a'*64)['carried']==1
    assert new.search_history()['items'][0]['source']=='store_api'
    assert new.carry_history('a'*64)['carried']==0
    with pytest.raises(AccountError,match='SESSION_CHANGED'):new.commit_checkout(q['quote_id'])


def test_history_carry_does_not_overwrite_new_return_or_other_account(tmp_path):
    s,_=service(tmp_path);s.import_history([history()],source='store_api')
    n,_=service(tmp_path,'b'*64);n.import_history([history('returned')],source='store_api')
    assert n.carry_history('a'*64)['carried']==0
    assert not n.search_history()['items']
    n.account='other'
    with pytest.raises(AccountError,match='HISTORY_PARTITION_NOT_FOUND'):n.carry_history('a'*64)


def test_received_summary_reports_unknown_prices_not_zero(tmp_path):
    s,_=service(tmp_path);unknown=history(oid='o2');unknown['paid_minor']=None
    s.import_history([history(),unknown,history('cancelled','o3')],source='operator_export')
    summary=s.purchase_summary()
    assert summary['received_lines']==2 and summary['unknown_paid_lines']==1
    assert summary['known_paid_minor']==22000 and summary['complete'] is False
    assert summary['products'][0]['product_id']=='sku1' and summary['products'][0]['purchase_count']==2


def test_out_of_range_money_is_rejected_before_integer_materialization(monkeypatch):
    from ozon_mcp.accounts import core
    def unexpected_int(_):
        raise AssertionError('out-of-range Decimal was materialized as int')
    monkeypatch.setattr(core, 'int', unexpected_int, raising=False)
    with pytest.raises(core.AccountError, match='INVALID_MONEY'):
        core.money_from_rubles('1e1000')
