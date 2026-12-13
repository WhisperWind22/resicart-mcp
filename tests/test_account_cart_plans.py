import copy
import os
import pytest
from ozon_mcp.accounts.core import AccountError,AccountService
from ozon_mcp.accounts.mock_backend import MockShop,PRODUCTS


def service(tmp_path,store='lavka',generation='a'*64):
    s=AccountService(tmp_path/'state',MockShop(tmp_path/'shop',store),store=store,account='home',
                     session_generation=generation,policy={'cart_write':True,'checkout':True,'max_total_minor':1000000})
    s.context_fingerprint='fixture-context'
    return s


def make(s,changes):
    assert hasattr(s,'plan_cart'), 'batch cart planning missing'
    return s.plan_cart(changes)


@pytest.mark.parametrize('store',list(PRODUCTS))
def test_plan_is_no_merchant_write_and_apply_is_once(tmp_path,store):
    s=service(tmp_path,store);one,two=PRODUCTS[store]
    before=s.adapter.cart();p=make(s,[{'product_id':two,'quantity':2}])
    assert s.adapter.cart()==before
    assert p['mutates_merchant_cart'] is False and p['submitted'] is False
    result=s.apply_cart_plan(p['plan_id'])
    items={i['product_id']:i['quantity'] for i in s.adapter.cart()['items']}
    assert items=={one:'1',two:'2'} and result['state']=='applied'
    revision=s.adapter.cart()['cart_revision']
    second=s.apply_cart_plan(p['plan_id'])
    assert second['replayed'] is True and s.adapter.cart()['cart_revision']==revision
    assert s.cart_plan_state(p['plan_id'])['state']=='applied'


def test_changed_cart_or_context_cannot_be_overwritten(tmp_path):
    s=service(tmp_path);one,two=PRODUCTS['lavka'];p=make(s,[{'product_id':two,'quantity':1}])
    s.adapter.set_quantity(one,3,s.adapter.cart()['cart_revision'])
    with pytest.raises(AccountError,match='CART_CHANGED'):s.apply_cart_plan(p['plan_id'])
    p=make(s,[{'product_id':two,'quantity':1}]);s.context_fingerprint='different-destination'
    with pytest.raises(AccountError,match='CONTEXT_CHANGED'):s.apply_cart_plan(p['plan_id'])
    assert len(s.adapter.cart()['items'])==1


def test_product_price_drift_requires_new_plan(tmp_path):
    s=service(tmp_path);_,two=PRODUCTS['lavka'];p=make(s,[{'product_id':two,'quantity':1}])
    with s.adapter.db() as db:
        x=s.adapter._read(db);x['catalog'][two]['unit_minor']+=100;s.adapter._write(db,x)
    with pytest.raises(AccountError,match='PRODUCT_CHANGED'):s.apply_cart_plan(p['plan_id'])
    assert len(s.adapter.cart()['items'])==1


def test_partial_cart_and_ambiguous_lines_refused(tmp_path,monkeypatch):
    s=service(tmp_path);before=s.adapter.cart();one,_=PRODUCTS['lavka']
    for broken in ({**before,'complete':False},{**before,'items':before['items']*2}):
        monkeypatch.setattr(s.adapter,'cart',lambda:broken)
        with pytest.raises(AccountError):make(s,[{'product_id':one,'quantity':2}])


@pytest.mark.parametrize('changes',[
 [],[{'product_id':'fixture-milk','quantity':True}],
 [{'product_id':'fixture-milk','quantity':-1}],
 [{'product_id':'fixture-milk','quantity':1.5}],
 [{'product_id':'fixture-milk','quantity':1,'url':'https://evil.invalid'}],
 [{'product_id':'fixture-milk','quantity':1}]*2,
 [{'product_id':str(i),'quantity':1} for i in range(21)]])
def test_plan_input_has_exact_bounded_absolute_quantities(tmp_path,changes):
    s=service(tmp_path)
    with pytest.raises(AccountError):make(s,changes)


def test_lost_reply_blocks_plan_and_all_writes_until_local_reconciliation(tmp_path):
    s=service(tmp_path);one,two=PRODUCTS['lavka'];p=make(s,[{'product_id':two,'quantity':1}])
    s.adapter.inject_fault('cart_reply_lost')
    with pytest.raises(AccountError,match='CART_PLAN_OUTCOME_UNKNOWN'):s.apply_cart_plan(p['plan_id'])
    before=s.adapter.cart()
    with pytest.raises(AccountError,match='CART_PLAN_OUTCOME_UNKNOWN'):s.apply_cart_plan(p['plan_id'])
    assert s.adapter.cart()==before
    assert s.cart_plan_state(p['plan_id'])['state']=='unknown'
    with pytest.raises(AccountError,match='UNRESOLVED_CART'):make(s,[{'product_id':one,'quantity':2}])
    pending=s.pending_operations();assert pending


def test_success_shaped_reply_that_did_not_write_is_not_success(tmp_path,monkeypatch):
    s=service(tmp_path);_,two=PRODUCTS['lavka'];p=make(s,[{'product_id':two,'quantity':1}])
    monkeypatch.setattr(s.adapter,'set_quantity',lambda *args:{'ok':True})
    with pytest.raises(AccountError,match='OUTCOME_UNKNOWN'):s.apply_cart_plan(p['plan_id'])
    assert s.cart_plan_state(p['plan_id'])['state']=='unknown'


def test_plan_partial_progress_is_recorded_but_never_auto_rolled_back(tmp_path,monkeypatch):
    s=service(tmp_path);one,two=PRODUCTS['lavka'];p=make(s,[{'product_id':one,'quantity':2},{'product_id':two,'quantity':1}])
    original=s.adapter.set_quantity
    def write(pid,*args):
        if pid==two:raise TimeoutError('secret upstream body')
        return original(pid,*args)
    monkeypatch.setattr(s.adapter,'set_quantity',write)
    with pytest.raises(AccountError,match='OUTCOME_UNKNOWN'):s.apply_cart_plan(p['plan_id'])
    state=s.cart_plan_state(p['plan_id'])
    assert state['verified_changes']==1 and 'secret' not in str(state)
    assert s.adapter.cart()['items'][0]['quantity']=='2'


def test_removed_item_noop_and_expiry_do_not_write(tmp_path):
    s=service(tmp_path);one,two=PRODUCTS['lavka'];p=make(s,[{'product_id':one,'quantity':1},{'product_id':two,'quantity':0}])
    assert p['changes']==[]
    assert s.apply_cart_plan(p['plan_id'])['state']=='applied'
    assert s.adapter.cart()['cart_revision']=='1'
    p=make(s,[{'product_id':one,'quantity':2}]);s.clock=lambda:p['expires_at']+1
    with pytest.raises(AccountError,match='EXPIRED'):s.apply_cart_plan(p['plan_id'])


def test_session_change_does_not_reuse_plan_and_policy_is_rechecked(tmp_path):
    s=service(tmp_path);one,_=PRODUCTS['lavka'];p=make(s,[{'product_id':one,'quantity':2}])
    s.session_generation='b'*64
    with pytest.raises(AccountError,match='SESSION_CHANGED'):s.apply_cart_plan(p['plan_id'])
    s.session_generation='a'*64;s.policy['cart_write']=False
    with pytest.raises(AccountError,match='WRITES_DISABLED'):s.apply_cart_plan(p['plan_id'])


def test_previous_order_approval_revoked_by_batch(tmp_path):
    s=service(tmp_path);one,_=PRODUCTS['lavka'];q=s.prepare_checkout();s.approve_local(q['quote_id'])
    p=make(s,[{'product_id':one,'quantity':2}]);s.apply_cart_plan(p['plan_id'])
    with pytest.raises(AccountError,match='APPROVAL_REQUIRED'):s.commit_checkout(q['quote_id'])


def test_external_writer_after_our_write_is_detected(tmp_path,monkeypatch):
    s=service(tmp_path);one,two=PRODUCTS['lavka'];p=make(s,[{'product_id':two,'quantity':1}])
    original=s.adapter.set_quantity
    def competing(pid,count,revision):
        result=original(pid,count,revision)
        original(one,8,result['cart_revision'])
        return result
    monkeypatch.setattr(s.adapter,'set_quantity',competing)
    with pytest.raises(AccountError,match='OUTCOME_UNKNOWN'):s.apply_cart_plan(p['plan_id'])
    assert s.cart_plan_state(p['plan_id'])['verified_changes']==0


def test_other_process_lock_prevents_batch_write(tmp_path):
    s=service(tmp_path);one,_=PRODUCTS['lavka'];p=make(s,[{'product_id':one,'quantity':2}])
    with s.operation_lock():
        with pytest.raises(AccountError,match='ACCOUNT_OPERATION_BUSY'):s.apply_cart_plan(p['plan_id'])
    assert s.adapter.cart()['cart_revision']=='1'


def test_crash_leaves_durable_applying_and_no_replay(tmp_path):
    import subprocess,sys
    from pathlib import Path
    s=service(tmp_path);one,_=PRODUCTS['lavka'];p=make(s,[{'product_id':one,'quantity':2}])
    code='''import os,sys
from ozon_mcp.accounts.core import AccountService
from ozon_mcp.accounts.mock_backend import MockShop
from pathlib import Path
root=Path(sys.argv[1])
a=MockShop(root/'shop','lavka')
s=AccountService(root/'state',a,store='lavka',account='home',session_generation='a'*64,policy={'cart_write':True})
s.context_fingerprint='fixture-context'
a.set_quantity=lambda *args:os._exit(79)
s.apply_cart_plan(sys.argv[2])
'''
    env=dict(os.environ);env['PYTHONPATH']=str(Path(__file__).parents[1]/'src')
    child=subprocess.run([sys.executable,'-c',code,str(tmp_path),p['plan_id']],env=env,capture_output=True,timeout=5)
    assert child.returncode==79
    assert s.cart_plan_state(p['plan_id'])['state']=='applying'
    with pytest.raises(AccountError,match='OUTCOME_UNKNOWN'):s.apply_cart_plan(p['plan_id'])


def test_applied_plan_replay_survives_restart(tmp_path):
    s=service(tmp_path);one,_=PRODUCTS['lavka'];p=make(s,[{'product_id':one,'quantity':2}]);s.apply_cart_plan(p['plan_id'])
    fresh=service(tmp_path)
    assert fresh.apply_cart_plan(p['plan_id'])['replayed'] is True
    assert fresh.adapter.cart()['items'][0]['quantity']=='2'
