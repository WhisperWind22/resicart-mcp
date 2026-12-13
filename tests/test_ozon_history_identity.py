"""Explicit Ozon buyer history binding never promotes a session or merges history."""
import copy
import json
import time

import pytest

from ozon_mcp.accounts.core import AccountError,digest
from ozon_mcp.accounts.runtime import Runtime
from ozon_mcp.store_sessions import import_snapshot,normalize_snapshot,read_private,save_private,SnapshotImportError
from test_store_sessions import sample


@pytest.fixture
def env(tmp_path):
    config,state=tmp_path/'config',tmp_path/'state'
    snap=sample();snap.update(context_id='primary',captured_at=time.time()-5)
    snap['cookies'][0].update(name='__Secure-user-id',value='123456789',path='/')
    import_snapshot(snap,config)
    rt=Runtime(config,state,store='ozon',account='primary')
    c=dict(version=1,store='ozon',account='primary',live_access=True,permissions={'cart_write':False,'checkout':False},adapter={})
    save_private(rt.config_base/'config.json',c)
    fp=digest({'store':'ozon','account':'primary','buyer':'123456789','basis':'bound_http_history_identity'})
    return rt,snap,fp


def bind(env):
    from ozon_mcp.accounts.ozon_identity import bind
    rt,_,fp=env
    return bind(rt.config_base.parents[2],rt.state_base.parents[1],account='primary',
                expected_session_sha256=digest(read_private(rt.config_base/'session.json')),expected_buyer_fingerprint=fp)


def row():
    return dict(order_id='order-one',line_id='line-one',product_id='123456',title='Synthetic',quantity=None,
        paid_minor=None,currency=None,status='received',occurred_at=None,date_kind='unknown')


def test_bound_history_survives_same_buyer_cookie_rotation_but_credentials_generation_changes(env):
    rt,snap,fp=env;receipt=bind(env)
    assert receipt['buyer_fingerprint']==fp and receipt['bound'] is True
    assert receipt['live_verified'] is receipt['authenticated_verified'] is False
    rt.import_rows([row()]);before=rt.history_sessions()
    with rt.service()as(s,_):old_credentials=s.session_generation
    snap['captured_at']+=1;snap['cookies'].append(dict(snap['cookies'][0],name='other',value='rotated'))
    import_snapshot(snap,rt.config_base.parents[2])
    assert len(rt.search_history()['items'])==1
    assert rt.history_sessions()['current_generation']==before['current_generation']
    with rt.service()as(s,_):assert s.session_generation!=old_credentials and s.history_generation!=s.session_generation
    assert rt.configuration()['permissions']=={'cart_write':False,'checkout':False}


def test_unbound_ozon_remains_session_scoped_and_binding_does_not_move_old_rows(env):
    rt,snap,_=env;rt.import_rows([row()]);old=rt.history_sessions()
    bind(env)
    assert rt.search_history()['items']==[]
    assert rt.history_sessions()['partitions']==old['partitions']
    assert sum(p['lines']for p in old['partitions'])==1


@pytest.mark.parametrize('change',[lambda s:s['cookies'][0].update(value='999'),
    lambda s:s['cookies'][0].update(name='other'),lambda s:s['cookies'].append(dict(s['cookies'][0],domain='www.ozon.ru',hostOnly=True))])
def test_bound_import_rejects_changed_missing_or_ambiguous_buyer_before_write(env,change):
    rt,snap,_=env;bind(env);path=rt.config_base/'session.json';before=path.read_bytes()
    snap['captured_at']+=1;change(snap)
    with pytest.raises(SnapshotImportError)as exc:import_snapshot(snap,rt.config_base.parents[2])
    assert exc.value.imported is False and str(exc.value)=='OZON_HISTORY_BUYER_MISMATCH'
    assert path.read_bytes()==before and not (rt.config_base/'.session.json.import-lock').exists()


def test_direct_private_session_rotation_cannot_expose_bound_history_for_another_buyer(env):
    rt,snap,_=env;bind(env);rt.import_rows([row()])
    snap['cookies'][0]['value']='999';snap['captured_at']+=1
    save_private(rt.config_base/'session.json',normalize_snapshot(snap))
    with pytest.raises(AccountError,match='^OZON_HISTORY_BUYER_MISMATCH$'):rt.search_history()


def test_expired_snapshot_keeps_local_history_identity_without_granting_live_access(env,monkeypatch):
    rt,_,_=env;bind(env);rt.import_rows([row()]);expired=time.time()+4000
    monkeypatch.setattr(time,'time',lambda:expired)
    assert len(rt.search_history()['items'])==1
    with pytest.raises(AccountError,match='^SESSION_EXPIRED$'):
        with rt.service(live=True):pass


@pytest.mark.parametrize('change',[{'expected_session_sha256':'f'*64},{'expected_buyer_fingerprint':'f'*64},
    {'expected_session_sha256':None},{'expected_buyer_fingerprint':False}])
def test_operator_bind_requires_both_exact_private_witnesses_and_leaves_config(env,change):
    from ozon_mcp.accounts.ozon_identity import bind
    rt,_,fp=env;path=rt.config_base/'config.json';before=path.read_bytes()
    args=dict(expected_session_sha256=digest(read_private(rt.config_base/'session.json')),expected_buyer_fingerprint=fp);args.update(change)
    with pytest.raises(AccountError):bind(rt.config_base.parents[2],rt.state_base.parents[1],account='primary',**args)
    assert path.read_bytes()==before


def test_operator_bind_is_idempotent_private_backup_and_same_fence_busy(env):
    rt,_,_=env;config_before=read_private(rt.config_base/'config.json');first=bind(env)
    assert read_private(rt.config_base/'config.json.previous')==config_before
    before=(rt.config_base/'config.json').stat().st_mtime_ns
    assert bind(env)==first and (rt.config_base/'config.json').stat().st_mtime_ns==before
    lock=rt.config_base/'.session.json.import-lock';lock.mkdir(mode=0o700)
    with pytest.raises(AccountError,match='^SESSION_IMPORT_BUSY$'):bind(env)
    assert lock.exists();lock.rmdir()


@pytest.mark.parametrize('changes',[{'history_identity':'other','buyer_fingerprint':'f'*64},
    {'history_identity':'ozon_user_cookie'},{'buyer_fingerprint':'f'*64},
    {'history_identity':'ozon_user_cookie','buyer_fingerprint':'bad'},
    {'history_identity':'ozon_user_cookie','buyer_fingerprint':'f'*64,'extra':True}])
def test_ozon_binding_config_is_exact(env,changes):
    rt,_,_=env;c=rt.configuration();c['adapter']=changes;save_private(rt.config_base/'config.json',c)
    with pytest.raises(AccountError,match='^ADAPTER_CONFIG_INVALID$'):rt.configuration()


@pytest.mark.parametrize('cookie_change',[{'value':'0'},{'value':'0123'},{'value':'abc'},{'secure':False},
    {'path':'/api'},{'domain':'ozon.ru','hostOnly':True},
    {'partitionKey':{'topLevelSite':'https://ozon.ru','hasCrossSiteAncestor':False}}])
def test_cookie_identity_requires_single_secure_unpartitioned_applicable_root_decimal_cookie(env,cookie_change):
    from ozon_mcp.accounts.ozon_identity import buyer_fingerprint
    rt,snap,_=env;snap['cookies'][0].update(cookie_change)
    with pytest.raises(AccountError,match='^OZON_HISTORY_BUYER_MISMATCH$'):
        buyer_fingerprint(normalize_snapshot(snap),'primary')


def test_status_and_sync_reject_wrong_bound_buyer_before_transport(env,monkeypatch):
    from ozon_mcp import account_history_tools as tools
    from ozon_mcp.accounts import runtime
    from test_account_history_tools import MCP
    from mcp.server.mcpserver.exceptions import ToolError
    rt,snap,_=env;bind(env)
    def forbidden(*a,**kw):pytest.fail('transport construction before buyer validation')
    monkeypatch.setattr(runtime,'HTTP',forbidden)
    mcp=MCP();tools.register_tools(mcp,config_root=rt.config_base.parents[2],state_root=rt.state_base.parents[1])
    snap['cookies'][0]['value']='999';snap['captured_at']+=1
    save_private(rt.config_base/'session.json',normalize_snapshot(snap))
    status=mcp.tools['account_history_status']('ozon')
    assert status['error']=='OZON_HISTORY_BUYER_MISMATCH' and status['sync_ready'] is False and status['local_history_ready'] is False
    assert status['live_verified'] is status['authenticated_verified'] is False
    with pytest.raises(ToolError,match='^OZON_HISTORY_BUYER_MISMATCH$'):
        mcp.tools['sync_purchase_history']('ozon',limit=1)
    with pytest.raises(AccountError,match='^OZON_HISTORY_BUYER_MISMATCH$'):
        with rt.service(live=True):pass


def test_stable_history_never_stabilizes_credential_cursor_or_exports_uid(env,monkeypatch):
    from ozon_mcp import account_history_tools as tools
    from ozon_mcp.accounts import runtime
    from test_account_history_tools import MCP
    from mcp.server.mcpserver.exceptions import ToolError
    rt,snap,_=env;receipt=bind(env)
    old=read_private(rt.config_base/'session.json')
    cursor=tools._next_sync_cursor('0:0',digest(['ozon','primary',digest(old)]))
    snap['captured_at']+=1;import_snapshot(snap,rt.config_base.parents[2])
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:pytest.fail('stale cursor constructed transport'))
    mcp=MCP();tools.register_tools(mcp,config_root=rt.config_base.parents[2],state_root=rt.state_base.parents[1])
    with pytest.raises(ToolError,match='^HISTORY_CURSOR_INVALID$'):
        mcp.tools['sync_purchase_history']('ozon',limit=1,cursor=cursor)
    assert '123456789' not in json.dumps(receipt) and '123456789' not in json.dumps(rt.configuration())


def test_operator_bind_rechecks_config_before_atomic_replacement(env,monkeypatch):
    rt,_,_=env;path=rt.config_base/'config.json';original=Runtime.configuration;calls=[];foreign={}
    def rotating(self):
        calls.append(1)
        if len(calls)==2:
            foreign.update(original(self));foreign['live_access']=False;save_private(path,foreign)
        return original(self)
    monkeypatch.setattr(Runtime,'configuration',rotating)
    with pytest.raises(AccountError,match='^SESSION_CHANGED$'):bind(env)
    assert read_private(path)==foreign and read_private(path)['adapter']=={}
    assert not path.with_name('config.json.previous').exists()


def test_operator_bind_rechecks_exact_snapshot_before_config_write(env,monkeypatch):
    from ozon_mcp.accounts import ozon_identity as identity
    rt,snap,_=env;path=rt.config_base/'config.json';before=path.read_bytes();original=identity.buyer_fingerprint
    def rotate(snapshot,account,**kwargs):
        snap['captured_at']+=1;save_private(rt.config_base/'session.json',normalize_snapshot(snap))
        return original(snapshot,account,**kwargs)
    monkeypatch.setattr(identity,'buyer_fingerprint',rotate)
    with pytest.raises(AccountError,match='^SESSION_CHANGED$'):bind(env)
    assert path.read_bytes()==before and not path.with_name('config.json.previous').exists()


def test_operator_bind_never_replaces_another_explicit_buyer_binding(env):
    rt,_,_=env;c=rt.configuration();c['adapter']={'history_identity':'ozon_user_cookie','buyer_fingerprint':'f'*64}
    save_private(rt.config_base/'config.json',c)
    with pytest.raises(AccountError,match='^BUYER_BINDING_CONFLICT$'):bind(env)
    assert rt.configuration()==c


def test_fingerprint_namespaces_account_and_store_and_guest_is_not_identity(env):
    from ozon_mcp.accounts.ozon_identity import buyer_fingerprint
    _,snap,fp=env
    assert buyer_fingerprint(normalize_snapshot(snap),'primary')==fp
    other=copy.deepcopy(snap);other['context_id']='other'
    assert buyer_fingerprint(normalize_snapshot(other),'other')!=fp
    other['store']='lamoda'
    with pytest.raises(AccountError,match='^OZON_HISTORY_BUYER_MISMATCH$'):buyer_fingerprint(other,'other')


@pytest.mark.parametrize('entry',['runtime','status','bind','import'])
def test_live_expired_uid_cookie_is_refused_but_saved_local_history_remains(env,monkeypatch,entry):
    from ozon_mcp import account_history_tools as tools
    from ozon_mcp.accounts import runtime
    from test_account_history_tools import MCP
    rt,snap,fp=env;stamp=time.time()
    snap['cookies'][0].update(session=False,expires=stamp+5)
    snap['cookies'].append(dict(snap['cookies'][0],name='other',session=True,expires=None))
    snap['captured_at']+=1;import_snapshot(snap,rt.config_base.parents[2]);bind(env);rt.import_rows([row()])
    monkeypatch.setattr(time,'time',lambda:stamp+10)
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:pytest.fail('expired UID constructed transport'))
    assert len(rt.search_history()['items'])==1
    if entry=='runtime':
        with pytest.raises(AccountError,match='^OZON_HISTORY_BUYER_MISMATCH$'):
            with rt.service(live=True):pass
    elif entry=='status':
        mcp=MCP();tools.register_tools(mcp,config_root=rt.config_base.parents[2],state_root=rt.state_base.parents[1])
        status=mcp.tools['account_history_status']('ozon')
        assert status['sync_ready'] is False and status['local_history_ready'] is True
        assert status['error']=='OZON_HISTORY_BUYER_MISMATCH'
    elif entry=='bind':
        before=(rt.config_base/'config.json').read_bytes()
        with pytest.raises(AccountError,match='^OZON_HISTORY_BUYER_MISMATCH$'):bind(env)
        assert (rt.config_base/'config.json').read_bytes()==before
    else:
        # The new capture is otherwise valid; cookie expires while waiting for the mutex.
        original=__import__('ozon_mcp.store_sessions',fromlist=['normalize_snapshot']).normalize_snapshot
        from ozon_mcp import store_sessions
        monkeypatch.setattr(time,'time',lambda:stamp)
        snap['captured_at']=stamp
        def captured(*a,**kw):
            result=original(*a,**kw);monkeypatch.setattr(time,'time',lambda:stamp+10);return result
        monkeypatch.setattr(store_sessions,'normalize_snapshot',captured)
        before=(rt.config_base/'session.json').read_bytes()
        with pytest.raises(SnapshotImportError)as exc:import_snapshot(snap,rt.config_base.parents[2])
        assert str(exc.value)=='OZON_HISTORY_BUYER_MISMATCH' and exc.value.imported is False
        assert (rt.config_base/'session.json').read_bytes()==before


@pytest.mark.parametrize('entry',['runtime','tools'])
@pytest.mark.parametrize('phase',['network','after_write'])
@pytest.mark.parametrize('change',['same_buyer','different_buyer','config','policy'])
def test_live_history_source_rotation_never_commits_rows_or_observations_or_cursor(env,monkeypatch,entry,phase,change):
    import sqlite3
    from types import SimpleNamespace
    from ozon_mcp import account_history_tools as tools
    from ozon_mcp.accounts import runtime
    from ozon_mcp.accounts.core import AccountService
    from test_account_history_tools import MCP
    from mcp.server.mcpserver.exceptions import ToolError
    rt,snap,_=env;bind(env);calls=[]
    def rotate():
        if change in ('same_buyer','different_buyer'):
            snap['captured_at']+=1
            if change=='different_buyer':snap['cookies'][0]['value']='999'
            # Simulate even a noncooperating direct writer during the final transaction.
            save_private(rt.config_base/'session.json',normalize_snapshot(snap))
        else:
            c=rt.configuration()
            if change=='config':c['live_access']=False
            else:c['permissions']['max_total_minor']=1234
            save_private(rt.config_base/'config.json',c)
    class Reader:
        supports={'history'}
        def history(self,**kwargs):
            calls.append(1);assert not (rt.config_base/'.session.json.import-lock').exists()
            if phase=='network':rotate()
            return {'rows':[row()],'next_cursor':'0:1','complete':False}
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:SimpleNamespace(close=lambda:None))
    monkeypatch.setattr(runtime,'make_adapter',lambda *a,**kw:Reader())
    if phase=='after_write':
        original=AccountService._import_history
        def slow(self,*a,**kw):
            result=original(self,*a,**kw);assert (rt.config_base/'.session.json.import-lock').exists();rotate();return result
        monkeypatch.setattr(AccountService,'_import_history',slow)
    if entry=='runtime':
        with pytest.raises(AccountError,match='^SESSION_CHANGED$'):rt.sync_history(limit=1)
    else:
        mcp=MCP();tools.register_tools(mcp,config_root=rt.config_base.parents[2],state_root=rt.state_base.parents[1])
        with pytest.raises(ToolError,match='^SESSION_CHANGED$'):mcp.tools['sync_purchase_history']('ozon',limit=1)
    with sqlite3.connect(rt.state_base/'orders.sqlite3')as db:
        assert db.execute('SELECT COUNT(*) FROM history').fetchone()[0]==0
        assert db.execute('SELECT COUNT(*) FROM history_observations').fetchone()[0]==0
    assert calls==[1] and not (rt.config_base/'.session.json.import-lock').exists()


@pytest.mark.parametrize('entry',['runtime','tools'])
def test_authorized_same_buyer_import_during_network_is_not_blocked_and_old_result_refuses(env,monkeypatch,entry):
    from types import SimpleNamespace
    from ozon_mcp import account_history_tools as tools
    from ozon_mcp.accounts import runtime
    from test_account_history_tools import MCP
    from mcp.server.mcpserver.exceptions import ToolError
    rt,snap,_=env;bind(env);imports=[]
    class Reader:
        def history(self,**kwargs):
            snap['captured_at']+=1
            imports.append(import_snapshot(snap,rt.config_base.parents[2]))
            return {'rows':[row()],'next_cursor':'0:1','complete':False}
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:SimpleNamespace(close=lambda:None))
    monkeypatch.setattr(runtime,'make_adapter',lambda *a,**kw:Reader())
    if entry=='runtime':
        with pytest.raises(AccountError,match='^SESSION_CHANGED$'):rt.sync_history(limit=1)
    else:
        mcp=MCP();tools.register_tools(mcp,config_root=rt.config_base.parents[2],state_root=rt.state_base.parents[1])
        with pytest.raises(ToolError,match='^SESSION_CHANGED$'):mcp.tools['sync_purchase_history']('ozon',limit=1)
    assert len(imports)==1 and imports[0]['imported'] is True and rt.search_history()['items']==[]


@pytest.mark.parametrize('entry',['runtime','tools'])
def test_live_history_success_has_one_read_and_one_transaction_held_by_file_mutex(env,monkeypatch,entry):
    from types import SimpleNamespace
    from ozon_mcp import account_history_tools as tools
    from ozon_mcp.accounts import runtime
    from ozon_mcp.accounts.core import AccountService
    from test_account_history_tools import MCP
    rt,_,_=env;bind(env);calls=[];lock=rt.config_base/'.session.json.import-lock'
    class Reader:
        def history(self,**kwargs):
            calls.append('read');assert not lock.exists()
            return {'rows':[row()],'next_cursor':'0:1','complete':False}
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:SimpleNamespace(close=lambda:None))
    monkeypatch.setattr(runtime,'make_adapter',lambda *a,**kw:Reader())
    original=AccountService._import_history
    def observed(self,*a,**kw):
        calls.append('write');assert lock.exists();return original(self,*a,**kw)
    monkeypatch.setattr(AccountService,'_import_history',observed)
    if entry=='runtime':result=rt.sync_history(limit=1)
    else:
        mcp=MCP();tools.register_tools(mcp,config_root=rt.config_base.parents[2],state_root=rt.state_base.parents[1])
        result=mcp.tools['sync_purchase_history']('ozon',limit=1)
    assert result['imported']==1 and result['next_cursor'] is not None
    assert calls==['read','write'] and not lock.exists() and len(rt.search_history()['items'])==1


def test_live_history_busy_commit_preserves_foreign_mutex_and_does_not_retry(env,monkeypatch):
    from types import SimpleNamespace
    from ozon_mcp.accounts import runtime
    rt,_,_=env;bind(env);calls=[];lock=rt.config_base/'.session.json.import-lock'
    class Reader:
        def history(self,**kwargs):
            calls.append(1);lock.mkdir(mode=0o700)
            return {'rows':[row()],'next_cursor':None,'complete':False}
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:SimpleNamespace(close=lambda:None))
    monkeypatch.setattr(runtime,'make_adapter',lambda *a,**kw:Reader())
    with pytest.raises(AccountError,match='^SESSION_IMPORT_BUSY$'):rt.sync_history(limit=1)
    assert calls==[1] and lock.exists() and rt.search_history()['items']==[]
    lock.rmdir()
