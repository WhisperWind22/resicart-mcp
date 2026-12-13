"""Normal-profile Ozon/Lamoda lifecycle, all sources synthetic and offline."""
from copy import deepcopy
import json
import sqlite3
import subprocess
import time
import uuid

import pytest

from ozon_mcp import browser_history as legacy
from ozon_mcp import browser_order_history as history
from ozon_mcp.accounts.core import AccountError,AccountService,digest
from ozon_mcp.accounts.ozon_identity import buyer_fingerprint
from ozon_mcp.store_sessions import import_snapshot,save_private
from test_store_sessions import sample
from test_ozon_browser_history import projection


def uid():return str(uuid.uuid4())


@pytest.fixture
def env(tmp_path):
    config,state=tmp_path/'config',tmp_path/'state'
    s=sample();s.update(context_id='primary',captured_at=time.time()-1,browser_source='profile',incognito=False)
    s['cookies'][0].update(name='__Secure-user-id',value='123456789',path='/')
    import_snapshot(s,config)
    fp=buyer_fingerprint(dict(s,valid_until=s['captured_at']+3600),'primary')
    c=dict(version=1,store='ozon',account='primary',live_access=True,
        permissions=dict(cart_write=False,checkout=False),adapter=dict(history_identity='ozon_user_cookie',buyer_fingerprint=fp))
    save_private(config/'accounts/ozon/primary/config.json',c)
    return config,state,s


def prepare(env,request_id=None):
    c,s,_=env
    return legacy.dispatch(dict(version=1,operation='history_browser_prepare',request_id=request_id or uid(),
        store='ozon',account='primary',snapshot_version=8,browser_source='profile'),c,s)


def capture(env):
    p=prepare(env)
    return p,dict(version=8,store='ozon',account='primary',capture_id=uid(),nonce=p['nonce'],
        session_sha256=p['session_sha256'],buyer_fingerprint=p['buyer_fingerprint'],config_revision=p['config_revision'],
        captured_at=p['prepared_at'],source_kind='ozon_browser_rendered_snapshot',source_requested_at=p['prepared_at'],
        document_time_origin_ms=(p['prepared_at']-600)*1000,browser_source='profile',incognito=False,
        source_server_freshness='unknown',source_cache='service_worker',projection=projection())


def counts(env):
    rt=history._runtime(env[0],env[1],'primary','ozon')
    with rt.service()as(s,_):
        with s.db()as db:
            return tuple(db.execute('SELECT count(*) FROM '+name).fetchone()[0] for name in
                ('history','history_observations','browser_history_receipts'))


def test_prepare_import_and_receipt_are_exact_idempotent_and_local(env):
    p,v=capture(env)
    assert set(p)==legacy.PREPARE_KEYS|{'config_revision','snapshot_version','browser_source'}
    assert prepare(env,p['request_id'])==p
    r=history.import_snapshot(v,env[0],env[1])
    assert r['rows']==r['orders']==1 and r['snapshot_sha256']==digest(v)
    assert r['live_verified'] is r['authenticated_verified'] is False
    assert r['source_server_freshness']=='unknown' and r['source_cache']=='service_worker'
    assert not {'projection','order_url','buyer_fingerprint'}&set(r)
    assert history.import_snapshot(v,env[0],env[1],now=p['valid_until']+1)==r
    assert history.receipt(env[0],env[1],'primary',v['capture_id'],store='ozon')==r
    assert counts(env)==(1,1,1)


@pytest.mark.parametrize('change',[{'version':9},{'browser_source':'incognito'},{'incognito':True},
    {'source_server_freshness':'fresh'},{'source_cache':'invented'},{'source_kind':'wb_purchases'},
    {'source_requested_at':float('nan')},{'config_revision':True},{'extra':True}])
def test_snapshot_source_contract_is_not_silently_downgraded(env,change):
    _,v=capture(env);v.update(change)
    with pytest.raises(AccountError):history.import_snapshot(v,env[0],env[1])


@pytest.mark.parametrize('field',['session_sha256','buyer_fingerprint','config_revision','nonce'])
def test_wrong_binding_or_nonce_never_writes(env,field):
    _,v=capture(env);v[field]=uid() if field=='nonce' else 'f'*64
    with pytest.raises(AccountError):history.import_snapshot(v,env[0],env[1])
    assert counts(env)==(0,0,0)


def test_rendered_source_must_be_after_prepare_and_still_recent(env):
    p,v=capture(env);v['source_requested_at']=p['prepared_at']-31
    with pytest.raises(AccountError,match='SOURCE_EXPIRED'):history.import_snapshot(v,env[0],env[1])
    assert counts(env)==(0,0,0)


@pytest.mark.parametrize('mutation',['session','config','clock'])
def test_final_recheck_rolls_back_rows_observations_receipt_and_nonce(env,monkeypatch,mutation):
    p,v=capture(env);old=AccountService._import_history;clock=[p['prepared_at']]
    def write(self,*a,**kw):
        result=old(self,*a,**kw)
        if mutation=='clock':clock[0]=p['valid_until']+1
        else:
            path=env[0]/'accounts/ozon/primary'/('session.json' if mutation=='session' else 'config.json')
            data=json.loads(path.read_text())
            if mutation=='session':data['user_agent']='Synthetic changed UA'
            else:data['live_access']=False
            save_private(path,data)
        return result
    monkeypatch.setattr(AccountService,'_import_history',write)
    monkeypatch.setattr(history.time,'time',lambda:clock[0])
    with pytest.raises(AccountError):history.import_snapshot(v,env[0],env[1])
    path=env[1]/'localcart-accounts/ozon/primary/orders.sqlite3'
    with sqlite3.connect(path)as db:
        assert all(db.execute('SELECT count(*) FROM '+t).fetchone()[0]==0 for t in
            ('history','history_observations','browser_history_receipts'))
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations').fetchone()[0] is None


def test_exact_capture_conflict_is_not_reimported(env):
    _,v=capture(env);history.import_snapshot(v,env[0],env[1]);v['projection']['shipments'][0]['products'][0]['title']='Changed'
    with pytest.raises(AccountError,match='CAPTURE_CONFLICT'):history.import_snapshot(v,env[0],env[1])
    assert counts(env)==(1,1,1)


def test_native_bad_reply_retains_unknown_and_sends_once(env):
    _,v=capture(env);calls=[]
    from test_browser_history import target
    def run(*a,**kw):calls.append(1);return subprocess.CompletedProcess([],0,b'{}')
    r=legacy.handle(dict(version=1,operation='history_browser_import',request_id=uid(),snapshot=v),target=target(env[0].parent),runner=run)
    assert r['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' and r['imported'] is None and calls==[1]


def test_actual_native_receiver_preserves_exact_correlation_and_receipt(env):
    from test_browser_history import target
    _,v=capture(env);t=target(env[0],env[1])
    request=dict(version=1,operation='history_browser_import',request_id=uid(),snapshot=v)
    result=legacy.handle(request,target=t)
    assert set(result)==legacy.RECEIPT_KEYS|history.RECEIPT_METADATA
    assert result['request_id']==request['request_id'] and result['snapshot_sha256']==digest(v)
    lookup=legacy.handle(dict(version=1,operation='history_browser_receipt',request_id=uid(),store='ozon',
        account='primary',capture_id=v['capture_id']),target=t)
    assert lookup['snapshot_sha256']==result['snapshot_sha256'] and counts(env)==(1,1,1)


@pytest.mark.parametrize('op',[[],{},None,1])
def test_malformed_operations_are_typed_before_dispatch(env,op):
    message=dict(version=1,operation=op,request_id=uid(),store='ozon',account='primary')
    with pytest.raises(AccountError,match='NATIVE_REQUEST_INVALID'):legacy.dispatch(message,env[0],env[1])
    calls=[]
    r=legacy.handle(message,runner=lambda *a,**kw:calls.append(1))
    assert r['imported']is False and r['error']=='NATIVE_REQUEST_INVALID' and calls==[]


@pytest.mark.parametrize('change',[{'browser_source':'incognito'},{'incognito':True}])
def test_prepare_requires_actual_profile_import(env,change):
    config,_,s=env;s=dict(s,captured_at=s['captured_at']+1,**change)
    if change.get('browser_source')=='incognito':s['incognito']=True
    else:s['browser_source']='incognito'
    import_snapshot(s,config)
    with pytest.raises(AccountError,match='BINDING_CHANGED'):prepare(env)


def test_unprepared_capture_does_not_create_nonce(env):
    _,v=capture(env);v['nonce']=uid()
    with pytest.raises(AccountError,match='NOT_PREPARED'):history.import_snapshot(v,env[0],env[1])
    assert counts(env)==(0,0,0)


def test_same_nonce_cannot_authorize_second_capture(env):
    _,v=capture(env);history.import_snapshot(v,env[0],env[1]);v['capture_id']=uid()
    with pytest.raises(AccountError,match='NONCE_INVALID'):history.import_snapshot(v,env[0],env[1])
    assert counts(env)==(1,1,1)


def test_ozon_bind_never_promotes_unbound_config_and_requires_actual_cookie(env):
    config,state,_=env;p=prepare(env);path=config/'accounts/ozon/primary/config.json';before=path.read_bytes()
    r=history.bind(config,state,'primary',p['buyer_fingerprint'],store='ozon')
    assert r['bound']is True and path.read_bytes()==before
    with pytest.raises(AccountError,match='BUYER_BINDING_CONFLICT'):history.bind(config,state,'primary','f'*64,store='ozon')
    c=json.loads(before);c['adapter']={};save_private(path,c);unbound=path.read_bytes()
    with pytest.raises(AccountError,match='BINDING_CHANGED'):history.bind(config,state,'primary',p['buyer_fingerprint'],store='ozon')
    assert path.read_bytes()==unbound


@pytest.fixture
def lamoda_env(tmp_path):
    from ozon_mcp.accounts.lamoda_browser_history import customer_fingerprint
    config,state=tmp_path/'lamoda-config',tmp_path/'lamoda-state'
    s=sample('lamoda');s.update(context_id='primary',captured_at=time.time()-1,browser_source='profile',incognito=False)
    import_snapshot(s,config)
    save_private(config/'accounts/lamoda/primary/config.json',dict(version=1,store='lamoda',account='primary',live_access=True,
        permissions=dict(cart_write=False,checkout=False),adapter={}))
    return config,state,customer_fingerprint(123,'primary')


def lamoda_capture(env):
    from test_lamoda_browser_history import projection as lp
    c,s,fp=env;history.bind(c,s,'primary',fp,store='lamoda')
    p=legacy.dispatch(dict(version=1,operation='history_browser_prepare',request_id=uid(),store='lamoda',account='primary',
        snapshot_version=9,browser_source='profile'),c,s)
    v=dict(version=9,store='lamoda',account='primary',capture_id=uid(),nonce=p['nonce'],session_sha256=p['session_sha256'],
        buyer_fingerprint=fp,config_revision=p['config_revision'],captured_at=p['prepared_at'],source_kind='lamoda_orders',
        source_requested_at=p['prepared_at'],document_time_origin_ms=p['prepared_at']*1000,browser_source='profile',incognito=False,
        source_server_freshness='unknown',source_cache='network',projection=lp())
    return p,v


def test_lamoda_explicit_binding_prepare_import_receipt_are_atomic(lamoda_env):
    c,s,fp=lamoda_env;p,v=lamoda_capture(lamoda_env)
    old=(c/'accounts/lamoda/primary/config.json').read_bytes()
    assert history.bind(c,s,'primary',fp,store='lamoda')['bound']is True
    assert (c/'accounts/lamoda/primary/config.json').read_bytes()==old
    r=history.import_snapshot(v,c,s)
    assert r['rows']==r['orders']==1 and r['snapshot_version']==9
    assert history.receipt(c,s,'primary',v['capture_id'],store='lamoda')==r
    with pytest.raises(AccountError,match='BUYER_BINDING_CONFLICT'):history.bind(c,s,'primary','f'*64,store='lamoda')
    assert (c/'accounts/lamoda/primary/config.json').read_bytes()==old


def test_lamoda_native_prepare_bind_and_import_use_same_fixed_receiver(lamoda_env):
    from test_browser_history import target
    c,s,fp=lamoda_env;t=target(c,s)
    bound=legacy.handle(dict(version=1,operation='history_browser_bind',request_id=uid(),store='lamoda',account='primary',buyer_fingerprint=fp),target=t)
    assert set(bound)==legacy.BIND_KEYS and bound['bound']is True
    p,v=lamoda_capture(lamoda_env)
    prepared=legacy.handle(dict(version=1,operation='history_browser_prepare',request_id=uid(),store='lamoda',account='primary',
        snapshot_version=9,browser_source='profile'),target=t)
    assert prepared['snapshot_version']==9
    r=legacy.handle(dict(version=1,operation='history_browser_import',request_id=uid(),snapshot=v),target=t)
    assert r['imported']is True and r['snapshot_sha256']==digest(v)


def test_final_source_age_is_checked_even_while_nonce_is_valid(env,monkeypatch):
    p,v=capture(env);v['source_requested_at']=p['prepared_at']-29;clock=[p['prepared_at']]
    old=AccountService._import_history
    def write(self,*a,**kw):
        r=old(self,*a,**kw);clock[0]=p['prepared_at']+100;return r
    monkeypatch.setattr(history.time,'time',lambda:clock[0]);monkeypatch.setattr(AccountService,'_import_history',write)
    with pytest.raises(AccountError,match='SOURCE_EXPIRED'):history.import_snapshot(v,env[0],env[1])
    assert counts(env)==(0,0,0)


def test_receipt_reconciliation_survives_expired_session_without_reimport(env,monkeypatch):
    p,v=capture(env);r=history.import_snapshot(v,env[0],env[1])
    monkeypatch.setattr(history.time,'time',lambda:p['prepared_at']+4000)
    assert history.receipt(env[0],env[1],'primary',v['capture_id'],store='ozon')==r
    with pytest.raises(AccountError,match='SESSION_EXPIRED'):history.import_snapshot(v,env[0],env[1])


def test_busy_prepare_never_removes_foreign_lock(env):
    lock=env[0]/'accounts/ozon/primary/.session.json.import-lock';lock.mkdir(mode=0o700)
    try:
        with pytest.raises(AccountError,match='SESSION_IMPORT_BUSY'):prepare(env)
        assert lock.is_dir()
    finally:lock.rmdir()


@pytest.mark.parametrize('field,value',[('source_requested_at',0),('document_time_origin_ms',True),
    ('source_cache',[]),('store',[]),('account',{}),('capture_id',None),('version',8.0)])
def test_bad_input_is_known_no_dispatch(env,field,value):
    _,v=capture(env);v[field]=value;calls=[]
    r=history.handle(dict(version=1,operation='history_browser_import',request_id=uid(),snapshot=v),
        runner=lambda *a,**kw:calls.append(1))
    assert r['imported']is False and r['error']=='BROWSER_HISTORY_INVALID' and calls==[]


def test_native_wrong_digest_cannot_look_successful_or_trigger_retry(env):
    from test_browser_history import target
    _,v=capture(env);request=uid();r=history.import_snapshot(v,env[0],env[1]);r.update(request_id=request,snapshot_sha256='f'*64)
    calls=[]
    def run(*a,**kw):calls.append(1);return subprocess.CompletedProcess([],0,json.dumps(r).encode())
    answer=legacy.handle(dict(version=1,operation='history_browser_import',request_id=request,snapshot=v),
        target=target(env[0],env[1]),runner=run)
    assert answer['imported']is None and answer['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' and calls==[1]
    assert counts(env)==(1,1,1)


def test_final_cleanup_failure_after_commit_remains_unknown(env,monkeypatch):
    from pathlib import Path
    from test_browser_history import target
    _,v=capture(env);original=Path.rmdir;calls=[]
    def cleanup(path):
        if path.name=='.session.json.import-lock':raise OSError('synthetic cleanup failure')
        return original(path)
    def run(*a,**kw):
        calls.append(1)
        try:history.dispatch(dict(version=1,operation='history_browser_import',request_id=request,snapshot=v),env[0],env[1])
        except Exception:return subprocess.CompletedProcess([],2,b'{"error":"BROWSER_HISTORY_OUTCOME_UNKNOWN"}')
        raise AssertionError
    request=uid();monkeypatch.setattr(Path,'rmdir',cleanup)
    answer=legacy.handle(dict(version=1,operation='history_browser_import',request_id=request,snapshot=v),
        target=target(env[0],env[1]),runner=run)
    assert answer['imported']is None and answer['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' and calls==[1]
    assert counts(env)==(1,1,1)
    original(env[0]/'accounts/ozon/primary/.session.json.import-lock')


def test_lamoda_old_document_cannot_supply_the_current_buyer(lamoda_env):
    c,s,_=lamoda_env;p,v=lamoda_capture(lamoda_env)
    v['document_time_origin_ms']=(p['prepared_at']-86400)*1000
    with pytest.raises(AccountError,match='SOURCE_EXPIRED'):history.import_snapshot(v,c,s)


def test_lamoda_final_document_identity_age_rolls_back_while_nonce_is_valid(lamoda_env,monkeypatch):
    c,s,_=lamoda_env;p,v=lamoda_capture(lamoda_env)
    v['document_time_origin_ms']=(p['prepared_at']-29)*1000;clock=[p['prepared_at']];old=AccountService._import_history
    def write(self,*a,**kw):
        result=old(self,*a,**kw);clock[0]=p['prepared_at']+100;return result
    monkeypatch.setattr(history.time,'time',lambda:clock[0]);monkeypatch.setattr(AccountService,'_import_history',write)
    with pytest.raises(AccountError,match='SOURCE_EXPIRED'):history.import_snapshot(v,c,s)
    with sqlite3.connect(s/'localcart-accounts/lamoda/primary/orders.sqlite3')as db:
        assert all(db.execute('SELECT count(*) FROM '+t).fetchone()[0]==0 for t in
            ('history','history_observations','browser_history_receipts'))
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations').fetchone()[0]is None
