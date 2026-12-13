"""WB normal-profile v7 is explicit and cannot consume legacy/Lavka nonces."""
import sqlite3
from types import SimpleNamespace

import pytest

from test_wb_browser_history import env,session,uid,row,rt,bound,counts
from test_browser_history import target
from ozon_mcp import browser_history as h
from ozon_mcp.accounts.core import AccountError,AccountService,digest,canonical
from ozon_mcp.store_sessions import import_snapshot,save_private


def profile_session(env,**change):
    value=dict(session(),incognito=False,browser_source='profile');value.update(change)
    import_snapshot(value,env[0])


def capture(env):
    profile_session(env);bound(env)
    p=h.prepare(*env,'primary',uid(),store='wildberries',snapshot_version=7,browser_source='profile')
    s=dict(version=7,store='wildberries',account='primary',capture_id=uid(),nonce=p['nonce'],
        session_sha256=p['session_sha256'],buyer_fingerprint=p['buyer_fingerprint'],
        config_revision=p['config_revision'],captured_at=p['prepared_at'],source_url=h.WB_SOURCE,
        source_path=h.WB_PATH,source_kind='wb_purchases',source_requested_at=p['prepared_at'],
        document_time_origin_ms=(p['prepared_at']-86400)*1000,incognito=False,browser_source='profile',
        orders=0,unknown_order_lines=1,rows=[dict(row(),order_id=None)])
    return p,s


def test_wb_profile_prepare_import_receipt_preserve_v7_source_and_unknown_orders(env):
    p,s=capture(env)
    assert set(p)==h.PREPARE_KEYS|{'config_revision','snapshot_version','browser_source'}
    assert h.prepare(*env,'primary',p['request_id'],store='wildberries',snapshot_version=7,browser_source='profile')==p
    receipt=h.import_snapshot(s,*env)
    assert receipt['snapshot_sha256']==digest(s)
    assert receipt['snapshot_version']==7 and receipt['browser_source']=='profile'
    assert receipt['source_requested_at']==s['source_requested_at']
    assert receipt['document_time_origin_ms']==s['document_time_origin_ms']
    assert receipt['unknown_order_lines']==1 and receipt['orders']==0
    assert receipt['live_verified'] is receipt['authenticated_verified'] is False
    assert h.import_snapshot(s,*env,now=p['valid_until']+1)==receipt
    assert h.receipt(*env,'primary',s['capture_id'],store='wildberries')==receipt
    assert counts(env)==(1,1)


@pytest.mark.parametrize('change',[{'incognito':True},{'browser_source':'incognito'},{'browser_source':None},
    {'version':4},{'version':6},{'store':'lavka'},{'source_kind':'lavka_history_response'},
    {'source_url':h.SOURCE},{'source_path':'/history'},{'unknown_order_lines':0},
    {'source_requested_at':True},{'document_time_origin_ms':float('nan')}])
def test_v7_exact_structure_never_downgrades_or_switches_store(env,change):
    _,s=capture(env);s.update(change)
    with pytest.raises(AccountError,match='BROWSER_HISTORY_INVALID'):h.normalize(s)
    assert counts(env)==(0,0)


@pytest.mark.parametrize('source',[None,'incognito'])
def test_v7_preparation_requires_actual_fresh_profile_source(env,source):
    if source is not None:import_snapshot(dict(session(),browser_source=source),env[0])
    bound(env)
    with pytest.raises(AccountError,match='BROWSER_HISTORY_BINDING_CHANGED'):
        h.prepare(*env,'primary',uid(),store='wildberries',snapshot_version=7,browser_source='profile')


@pytest.mark.parametrize('version',[5,6])
def test_lavka_profile_versions_cannot_be_prepared_for_wb(env,version):
    profile_session(env);bound(env)
    with pytest.raises(AccountError,match='NATIVE_REQUEST_INVALID'):
        h.prepare(*env,'primary',uid(),store='wildberries',snapshot_version=version,browser_source='profile')


def test_v7_cannot_consume_legacy_nonce_or_downgrade_its_own_nonce(env):
    _,s=capture(env)
    legacy=h.prepare(*env,'primary',uid(),store='wildberries')
    with pytest.raises(AccountError,match='BROWSER_HISTORY_NONCE_INVALID'):
        h.import_snapshot(dict(s,nonce=legacy['nonce']),*env)
    old=dict(s,version=4,incognito=True);old.pop('browser_source')
    with pytest.raises(AccountError,match='BROWSER_HISTORY_NONCE_INVALID'):h.import_snapshot(old,*env)
    assert counts(env)==(0,0)


@pytest.mark.parametrize('offset',[1.2,30])
def test_v7_cross_clock_allowance_keeps_raw_request_times_and_old_document(env,offset):
    p,s=capture(env);s.update(captured_at=p['prepared_at']-offset,source_requested_at=p['prepared_at']-offset)
    receipt=h.import_snapshot(s,*env,now=p['prepared_at']+.1)
    assert receipt['snapshot_sha256']==digest(s)
    assert receipt['source_requested_at']==s['source_requested_at']
    assert receipt['captured_at']==s['captured_at']


@pytest.mark.parametrize('field',['captured_at','source_requested_at'])
def test_v7_prepare_allowance_is_bounded_and_legacy_request_lower_bound_unchanged(env,field):
    p,s=capture(env);s[field]=p['prepared_at']-30.001
    with pytest.raises(AccountError,match='BROWSER_HISTORY_PREPARE_EXPIRED|BROWSER_HISTORY_SOURCE_EXPIRED'):
        h.import_snapshot(s,*env,now=p['prepared_at']+.1)
    assert counts(env)==(0,0)


@pytest.mark.parametrize('field',['session','buyer','config'])
def test_v7_rotations_reject_without_writes(env,field):
    _,s=capture(env)
    if field=='session':profile_session(env,cookies=session(value='different')['cookies'])
    elif field=='buyer':s['buyer_fingerprint']='f'*64
    else:
        path=rt(env).config_base/'config.json'
        import json
        value=json.loads(path.read_text());value['adapter']['buyer_fingerprint']='f'*64;save_private(path,value)
    with pytest.raises(AccountError,match='BROWSER_HISTORY_BINDING_CHANGED'):h.import_snapshot(s,*env)
    assert counts(env)==(0,0)


@pytest.mark.parametrize('boundary',['source_age','nonce'])
def test_v7_final_freshness_failure_rolls_back_history_observations_receipt_and_nonce(env,monkeypatch,boundary):
    p,s=capture(env)
    s['captured_at']=s['source_requested_at']=p['prepared_at']-30
    clock=[p['prepared_at']+.1];monkeypatch.setattr(h.time,'time',lambda:clock[0])
    original=AccountService._import_history
    def slow(self,*a,**kw):
        result=original(self,*a,**kw);clock[0]=p['valid_until'] if boundary=='nonce' else p['prepared_at']+100;return result
    monkeypatch.setattr(AccountService,'_import_history',slow)
    with pytest.raises(AccountError,match='BROWSER_HISTORY_SOURCE_EXPIRED|BROWSER_HISTORY_PREPARE_EXPIRED'):
        h.import_snapshot(s,*env)
    assert counts(env)==(0,0)
    with sqlite3.connect(rt(env).state_base/'orders.sqlite3')as db:
        assert db.execute('SELECT count(*) FROM history_observations').fetchone()[0]==0
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations WHERE nonce=?',(p['nonce'],)).fetchone()[0] is None


def test_v7_native_exact_prepare_import_receipt(env):
    p,s=capture(env)
    prep=dict(version=1,operation='history_browser_prepare',request_id=p['request_id'],store='wildberries',account='primary',snapshot_version=7,browser_source='profile')
    assert h.handle(prep,target=target(*env))==p
    receipt=h.handle(dict(version=1,operation='history_browser_import',request_id=uid(),snapshot=s),target=target(*env))
    assert set(receipt)==h.RECEIPT_KEYS|h.WB_RECEIPT_KEYS|h.WB_UNKNOWN_KEYS|{'browser_source'}
    assert receipt['snapshot_version']==7 and receipt['unknown_order_lines']==1
    found=h.handle(dict(version=1,operation='history_browser_receipt',request_id=uid(),store='wildberries',account='primary',capture_id=s['capture_id']),target=target(*env))
    assert {k:v for k,v in found.items()if k!='request_id'}=={k:v for k,v in receipt.items()if k!='request_id'}


@pytest.mark.parametrize('operation',['history_browser_import','history_browser_receipt'])
@pytest.mark.parametrize('change',[{'snapshot_version':4},{'snapshot_version':7.0},{'browser_source':'incognito'},
    {'source_kind':'lavka_history_response'},{'source_requested_at':True},{'unknown_order_lines':2}])
def test_v7_malformed_native_receipt_is_unknown_once(env,operation,change):
    _,s=capture(env);receipt=h.import_snapshot(s,*env)
    request=dict(version=1,operation=operation,request_id=uid())
    if operation=='history_browser_import':request['snapshot']=s
    else:request.update(store='wildberries',account='primary',capture_id=s['capture_id'])
    reply=dict(receipt,request_id=request['request_id'],**change);calls=[]
    def runner(*a,**kw):calls.append(1);return SimpleNamespace(returncode=0,stdout=canonical(reply).encode())
    result=h.handle(request,target=target(),runner=runner)
    assert result['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' and result['imported'] is None and calls==[1]


@pytest.mark.parametrize('change',[{'snapshot_version':7.0},{'snapshot_version':4},
    {'snapshot_version':6},{'browser_source':'incognito'}])
def test_v7_native_prepare_reply_cannot_change_mode(env,change):
    p,_=capture(env)
    request=dict(version=1,operation='history_browser_prepare',request_id=p['request_id'],
        store='wildberries',account='primary',snapshot_version=7,browser_source='profile')
    calls=[];reply=dict(p,**change)
    def runner(*a,**kw):calls.append(1);return SimpleNamespace(returncode=0,stdout=canonical(reply).encode())
    result=h.handle(request,target=target(),runner=runner)
    assert result['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' and result['imported'] is None and calls==[1]


@pytest.mark.parametrize('version',[3,4])
def test_legacy_wb_source_request_still_cannot_predate_preparation(env,version):
    from test_wb_browser_history import capture as legacy_capture
    p,s=legacy_capture(env)
    if version==4:s.update(version=4,unknown_order_lines=0)
    s['source_requested_at']=p['prepared_at']-.001
    with pytest.raises(AccountError,match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        h.import_snapshot(s,*env,now=p['prepared_at']+.1)
    assert counts(env)==(0,0)


def test_v7_actual_expired_profile_session_cannot_prepare(env,monkeypatch):
    import time
    profile_session(env);bound(env)
    expired=time.time()+3700;monkeypatch.setattr(h.time,'time',lambda:expired)
    with pytest.raises(AccountError,match='SESSION_EXPIRED'):
        h.prepare(*env,'primary',uid(),store='wildberries',snapshot_version=7,browser_source='profile')


@pytest.mark.parametrize('store',[[],{}])
def test_v7_unhashable_prepare_store_is_invalid_before_dispatch(env,store):
    request=dict(version=1,operation='history_browser_prepare',request_id=uid(),store=store,
        account='primary',snapshot_version=7,browser_source='profile')
    with pytest.raises(AccountError,match='^NATIVE_REQUEST_INVALID$'):
        h.dispatch(request,*env)
    result=h.handle(request,target=target(),runner=lambda *a,**kw:pytest.fail('must not dispatch'))
    assert result['error']=='NATIVE_REQUEST_INVALID' and result['imported'] is False
