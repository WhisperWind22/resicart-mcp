"""Explicit normal-profile network capture, synthetic data only."""
import pytest
from test_browser_history import environment, uid, row, counts
from test_browser_history_profile import profile_session
from ozon_mcp import browser_history as h
from ozon_mcp.accounts.core import AccountError, digest


def capture(environment):
    config,state,_=environment
    profile_session(environment)
    p=h.prepare(config,state,'primary',uid(),snapshot_version=6,browser_source='profile')
    s=dict(version=6,store='lavka',account='primary',capture_id=uid(),nonce=p['nonce'],
        session_sha256=p['session_sha256'],buyer_fingerprint=p['buyer_fingerprint'],
        captured_at=p['prepared_at'],source_url=h.SOURCE,source_path=h.PATH,
        source_kind='lavka_history_response',incognito=False,browser_source='profile',orders=1,rows=[row()])
    return p,s


def test_network_profile_import_keeps_exact_provenance_and_idempotent_receipt(environment):
    config,state,_=environment
    p,s=capture(environment)
    assert p['snapshot_version']==6
    r=h.import_snapshot(s,config,state)
    assert r['snapshot_sha256']==digest(s)
    assert {k:r[k] for k in ('snapshot_version','browser_source','source_kind','captured_at')}==dict(
        snapshot_version=6,browser_source='profile',source_kind='lavka_history_response',captured_at=s['captured_at'])
    assert h.import_snapshot(s,config,state,now=p['valid_until']+1)==r
    assert h.receipt(config,state,'primary',s['capture_id'])==r
    assert counts(environment)==(1,1)


@pytest.mark.parametrize('change',[{'version':1},{'version':5},{'incognito':True},
    {'browser_source':'incognito'},{'store':'wildberries'},{'source_path':'/history'},
    {'source_kind':'lavka_ssr_initial'},{'source_updated_at_ms':1000},
    {'document_time_origin_ms':1000},{'orders':22}])
def test_network_profile_strict_schema_rejects_wrong_source(environment,change):
    _,s=capture(environment);s.update(change)
    with pytest.raises(AccountError,match='BROWSER_HISTORY_INVALID'):h.normalize(s)
    assert counts(environment)==(0,0)


@pytest.mark.parametrize('version',[None,5])
def test_network_profile_cannot_consume_nonce_for_other_mode(environment,version):
    config,state,_=environment
    _,s=capture(environment)
    p=h.prepare(config,state,'primary',uid(),**({} if version is None else dict(snapshot_version=version,browser_source='profile')))
    s['nonce']=p['nonce']
    with pytest.raises(AccountError,match='BROWSER_HISTORY_NONCE_INVALID'):h.import_snapshot(s,config,state)
    assert counts(environment)==(0,0)


@pytest.mark.parametrize('offset',[1.2,30])
def test_network_profile_bounded_cross_clock_allowance_preserves_original_time(environment,offset):
    config,state,_=environment
    p,s=capture(environment);s['captured_at']=p['prepared_at']-offset
    r=h.import_snapshot(s,config,state,now=p['prepared_at']+.01)
    assert r['captured_at']==s['captured_at']


@pytest.mark.parametrize('offset',[30.001,121])
def test_network_profile_older_capture_refused_without_writes(environment,offset):
    config,state,_=environment
    p,s=capture(environment);s['captured_at']=p['prepared_at']-offset
    with pytest.raises(AccountError,match='BROWSER_HISTORY_PREPARE_EXPIRED'):h.import_snapshot(s,config,state,now=p['prepared_at']+.01)
    assert counts(environment)==(0,0)


def test_network_profile_native_exact_prepare_import_receipt(environment):
    from test_browser_history import target
    config,state,_=environment
    p,s=capture(environment)
    prepared=h.handle(dict(version=1,operation='history_browser_prepare',request_id=p['request_id'],store='lavka',
        account='primary',snapshot_version=6,browser_source='profile'),target=target(config,state))
    assert prepared==p
    r=h.handle(dict(version=1,operation='history_browser_import',request_id=uid(),snapshot=s),target=target(config,state))
    assert set(r)==h.RECEIPT_KEYS|h.NETWORK_RECEIPT_KEYS|{'browser_source'}
    assert r['snapshot_version']==6
    found=h.handle(dict(version=1,operation='history_browser_receipt',request_id=uid(),store='lavka',account='primary',
        capture_id=s['capture_id']),target=target(config,state))
    assert {k:v for k,v in found.items() if k!='request_id'}=={k:v for k,v in r.items() if k!='request_id'}


@pytest.mark.parametrize('operation',['history_browser_import','history_browser_receipt'])
@pytest.mark.parametrize('change',[{'snapshot_version':5},{'snapshot_version':6.0},{'browser_source':'incognito'},
    {'source_kind':'lavka_ssr_initial'},{'captured_at':True},{'captured_at':float('nan')},{'captured_at':-1}])
def test_network_profile_native_bad_receipt_is_unknown_without_retry(environment,operation,change):
    from types import SimpleNamespace
    from test_browser_history import target
    config,state,_=environment
    _,s=capture(environment)
    receipt=h.import_snapshot(s,config,state)
    request=dict(version=1,operation=operation,request_id=uid())
    if operation=='history_browser_import':request['snapshot']=s
    else:request.update(store='lavka',account='primary',capture_id=s['capture_id'])
    reply=dict(receipt,request_id=request['request_id'],**change);calls=[]
    def runner(*a,**kw):
        import json
        calls.append(1)
        return SimpleNamespace(returncode=0,stdout=json.dumps(reply).encode())
    r=h.handle(request,target=target(),runner=runner)
    assert r['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' and r['imported'] is None
    assert calls==[1]


def test_network_profile_nonce_expires_during_commit_and_rolls_back(environment,monkeypatch):
    config,state,_=environment
    p,s=capture(environment)
    from ozon_mcp.accounts.core import AccountService
    clock=[p['prepared_at']+.1]
    monkeypatch.setattr(h.time,'time',lambda:clock[0])
    original=AccountService._import_history
    def slow_import(self,*a,**kw):
        result=original(self,*a,**kw)
        clock[0]=p['valid_until']
        return result
    monkeypatch.setattr(AccountService,'_import_history',slow_import)
    with pytest.raises(AccountError,match='BROWSER_HISTORY_PREPARE_EXPIRED'):h.import_snapshot(s,config,state)
    assert counts(environment)==(0,0)


def test_v6_final_source_age_is_bounded_even_before_nonce_expiry(environment,monkeypatch):
 from ozon_mcp.accounts.core import AccountService
 config,state,_=environment
 p,s=capture(environment)
 s['captured_at']=p['prepared_at']-30
 clock=[p['prepared_at']+.1]
 monkeypatch.setattr(h.time,'time',lambda:clock[0])
 original=AccountService._import_history
 def slow(self,*a,**kw):
  result=original(self,*a,**kw)
  clock[0]=p['prepared_at']+100
  return result
 monkeypatch.setattr(AccountService,'_import_history',slow)
 with pytest.raises(AccountError,match='BROWSER_HISTORY_SOURCE_EXPIRED|BROWSER_HISTORY_PREPARE_EXPIRED'):
  h.import_snapshot(s,config,state)
 assert counts(environment)==(0,0)
