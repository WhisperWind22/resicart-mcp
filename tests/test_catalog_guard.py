"""Synthetic custody tests; never persist product or session material."""
import json
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
import pytest
from ozon_mcp import catalog_guard

ID='11111111-1111-4111-8111-111111111111'
ID2='22222222-2222-4222-8222-222222222222'

@pytest.fixture(autouse=True)
def fixed_wall_clock(monkeypatch):
    monkeypatch.setattr(catalog_guard.time,'time',lambda:1000.0)

def request(operation, capture=ID, store='lamoda', context='home', legacy=None, ticket=None, captured_at=1000.0):
    q={'version':1,'operation':operation,'request_id':str(uuid.uuid4()),'store':store,'context_id':context}
    identity={'capture_id':capture,'captured_at':captured_at}
    if operation=='catalog_guard_reserve':q.update(identity=identity,legacy=legacy or [])
    if operation=='catalog_guard_reconcile':q.update(legacy=legacy or [])
    if operation=='catalog_guard_import':q.update(snapshot={'version':1,'store':store,'context_id':context,**identity},ticket=ticket)
    return q

def reserve(root, capture=ID, captured_at=1000.0, delegate=None):
    return catalog_guard.handle(request('catalog_guard_reserve',capture,captured_at=captured_at),root=root,delegate=delegate,validate_snapshot=lambda s:s)

def receipt(capture=ID, captured_at=1000.0):
    return {'imported':True,'store':'lamoda','context_id':'home','capture_id':capture,'captured_at':captured_at,
            'valid_until':captured_at+600,'live_verified':False,'items':1,'snapshot_sha256':'a'*64}

def test_unknown_cannot_be_dispatched_again_or_cross_profile(tmp_path):
    calls=[]
    def delegate(q):
        calls.append(q['operation'])
        if q['operation'].endswith('receipt'):return {'imported':False,'error':'BROWSER_CATALOG_RECEIPT_UNCONFIRMED'}
        return {'imported':None,'error':'SESSION_SYNC_OUTCOME_UNKNOWN'}
    token=reserve(tmp_path,delegate=delegate)['ticket']
    a=catalog_guard.handle(request('catalog_guard_import',ticket=token),root=tmp_path,delegate=delegate,validate_snapshot=lambda s:s)
    b=reserve(tmp_path,ID2,1001.0,delegate=delegate)
    assert a['imported'] is None and b['error']=='BROWSER_CATALOG_FENCE_PENDING'
    assert calls.count('import_browser_catalog')==1
    assert 'snapshot' not in (tmp_path/'catalog-guard'/'lamoda-home.json').read_text()

def test_confirmed_exact_receipt_recovers_without_replaying(tmp_path):
    calls=[]
    def delegate(q):
        calls.append(q['operation'])
        return ({'version':1,'request_id':q['request_id'],**receipt()} if q['operation'].endswith('receipt') else {'imported':None,'error':'SESSION_SYNC_OUTCOME_UNKNOWN'})
    token=reserve(tmp_path,delegate=delegate)['ticket']
    catalog_guard.handle(request('catalog_guard_import',ticket=token),root=tmp_path,delegate=delegate,validate_snapshot=lambda s:s)
    answer=catalog_guard.handle(request('catalog_guard_reconcile'),root=tmp_path,delegate=delegate)
    assert answer['status']=='clear' and calls.count('import_browser_catalog')==1

def test_simultaneous_imports_are_serialized_and_second_blocked(tmp_path):
    started=threading.Event();release=threading.Event();calls=[]
    def delegate(q):
        calls.append(q['operation'])
        if q['operation'].endswith('receipt'):return {'imported':False}
        started.set();release.wait(2);return {'imported':None,'error':'SESSION_SYNC_OUTCOME_UNKNOWN'}
    token=reserve(tmp_path,delegate=delegate)['ticket']
    with ThreadPoolExecutor(max_workers=2) as pool:
        first=pool.submit(catalog_guard.handle,request('catalog_guard_import',ticket=token),root=tmp_path,delegate=delegate,validate_snapshot=lambda s:s)
        assert started.wait(1)
        second=pool.submit(reserve,tmp_path,ID2,1001.0,delegate)
        time.sleep(.05);release.set();a,b=first.result(),second.result()
    assert b['error']=='BROWSER_CATALOG_FENCE_PENDING' and calls.count('import_browser_catalog')==1

def test_expired_prepared_ticket_is_revoked_and_cannot_dispatch_late(tmp_path,monkeypatch):
    now=1000;monkeypatch.setattr(catalog_guard.time,'time',lambda:now)
    old=reserve(tmp_path)['ticket'];now+=91
    new=reserve(tmp_path,ID2,1001.0)['ticket'];calls=[]
    stale=catalog_guard.handle(request('catalog_guard_import',ticket=old),root=tmp_path,delegate=lambda q:calls.append(q),validate_snapshot=lambda s:s)
    assert stale['error']=='BROWSER_CATALOG_FENCE_PENDING' and calls==[]
    assert new!=old
    assert reserve(tmp_path,ID,1000.0)['error']=='BROWSER_CATALOG_FENCE_PENDING'

def test_reconcile_never_clears_live_prepared_or_wrong_receipt(tmp_path):
    token=reserve(tmp_path)['ticket'];calls=[]
    out=catalog_guard.handle(request('catalog_guard_reconcile'),root=tmp_path,delegate=lambda q:calls.append(q))
    assert out['error']=='BROWSER_CATALOG_FENCE_PENDING' and calls==[]
    catalog_guard.handle(request('catalog_guard_import',ticket=token),root=tmp_path,delegate=lambda q:{'imported':None},validate_snapshot=lambda s:s)
    bad=lambda q:{'version':1,'request_id':q['request_id'],**receipt(captured_at=1001.0)}
    assert catalog_guard.handle(request('catalog_guard_reconcile'),root=tmp_path,delegate=bad)['error']=='BROWSER_CATALOG_FENCE_PENDING'

def test_legacy_marker_requires_exact_receipt_and_cannot_be_cleared_by_claim(tmp_path):
    legacy=[{'capture_id':ID,'captured_at':1000.0}]
    q=request('catalog_guard_reserve',ID2,captured_at=1001.0,legacy=legacy)
    assert catalog_guard.handle(q,root=tmp_path,delegate=lambda q:{'version':1,'request_id':q['request_id'],**receipt(captured_at=1001.0)})['error']=='BROWSER_CATALOG_FENCE_PENDING'
    assert catalog_guard.handle(q,root=tmp_path,delegate=lambda q:{'version':1,'request_id':q['request_id'],**receipt()})['status']=='prepared'
    state=json.loads((tmp_path/'catalog-guard'/'lamoda-home.json').read_text())
    assert state['resolved']==legacy and 'snapshot' not in json.dumps(state)
def test_dispatching_never_expires_and_invalid_receipt_cannot_release(tmp_path,monkeypatch):
    now=1000.0;monkeypatch.setattr(catalog_guard.time,'time',lambda:now)
    ticket=reserve(tmp_path)['ticket']
    def lost(_):raise OSError('PRIVATE_TOKEN')
    out=catalog_guard.handle(request('catalog_guard_import',ticket=ticket),root=tmp_path,delegate=lost,validate_snapshot=lambda s:s)
    assert out['imported'] is None and out['error']=='SESSION_SYNC_OUTCOME_UNKNOWN'
    now+=100000
    status=catalog_guard.handle(request('catalog_guard_reconcile'),root=tmp_path,delegate=lambda q:{'version':1,'request_id':q['request_id'],**receipt(captured_at=1001.0)})
    assert status['error']=='BROWSER_CATALOG_FENCE_PENDING'
    assert 'PRIVATE_TOKEN' not in json.dumps(out)

def test_bad_and_malformed_legacy_fail_closed(tmp_path):
    for legacy in [[{'capture_id':ID}], [{'capture_id':'secret','captured_at':1000.0}], [{'capture_id':ID,'captured_at':True}]]:
        out=catalog_guard.handle(request('catalog_guard_reconcile',legacy=legacy),root=tmp_path,delegate=lambda _:pytest.fail('no lookup'))
        assert out['error']=='BROWSER_CATALOG_FENCE_UNAVAILABLE'

def test_delayed_reserve_cannot_reuse_older_capture_after_newer_reservation(tmp_path):
    first=reserve(tmp_path,ID2,1001.0)
    assert first['status']=='prepared'
    old=reserve(tmp_path,ID,1000.0)
    assert old['error']=='BROWSER_CATALOG_FENCE_PENDING'

def test_late_import_after_confirmed_old_receipt_cannot_reuse_ticket(tmp_path):
    ticket=reserve(tmp_path)['ticket'];calls=[]
    catalog_guard.handle(request('catalog_guard_import',ticket=ticket),root=tmp_path,delegate=lambda q:{'imported':None},validate_snapshot=lambda s:s)
    assert catalog_guard.handle(request('catalog_guard_reconcile'),root=tmp_path,delegate=lambda q:{'version':1,'request_id':q['request_id'],**receipt()})['status']=='clear'
    result=catalog_guard.handle(request('catalog_guard_import',ticket=ticket),root=tmp_path,delegate=lambda q:calls.append(q),validate_snapshot=lambda s:s)
    assert result['error']=='BROWSER_CATALOG_FENCE_PENDING' and calls==[]
def test_tampered_or_expired_ticket_never_dispatches(tmp_path,monkeypatch):
    now=1000.0;monkeypatch.setattr(catalog_guard.time,'time',lambda:now)
    ticket=reserve(tmp_path)['ticket'];calls=[]
    for bad in [ID2,'PRIVATE_TOKEN']:
        out=catalog_guard.handle(request('catalog_guard_import',ticket=bad),root=tmp_path,delegate=lambda q:calls.append(q),validate_snapshot=lambda s:s)
        assert out['error']=='BROWSER_CATALOG_FENCE_PENDING'
    now+=31
    out=catalog_guard.handle(request('catalog_guard_import',ticket=ticket),root=tmp_path,delegate=lambda q:calls.append(q),validate_snapshot=lambda s:s)
    assert out['error']=='BROWSER_CATALOG_FENCE_PENDING' and calls==[]

def test_corrupt_or_foreign_custody_fails_closed_without_effect(tmp_path):
    reserve(tmp_path);p=tmp_path/'catalog-guard'/'lamoda-home.json'
    state=json.loads(p.read_text());state['target_hash']='wrong';p.write_text(json.dumps(state))
    calls=[];out=catalog_guard.handle(request('catalog_guard_reconcile'),root=tmp_path,delegate=lambda q:calls.append(q))
    assert out['error']=='BROWSER_CATALOG_FENCE_UNAVAILABLE' and calls==[]

def test_confirmed_legacy_does_not_depend_on_later_receipt_retention(tmp_path):
    legacy=[{'capture_id':ID,'captured_at':1000.0}]
    status=catalog_guard.handle(request('catalog_guard_reconcile',legacy=legacy),root=tmp_path,delegate=lambda q:{'version':1,'request_id':q['request_id'],**receipt()})
    assert status['status']=='clear'
    status=catalog_guard.handle(request('catalog_guard_reconcile',legacy=legacy),root=tmp_path,delegate=lambda q:pytest.fail('already confirmed'))
    assert status['status']=='clear'

@pytest.mark.parametrize('invalid_stamp',[399.0,1031.0,1e12])
def test_expired_or_future_reservation_never_poison_high_water(tmp_path,invalid_stamp):
    invalid=reserve(tmp_path,ID,captured_at=invalid_stamp)
    assert invalid['error']=='BROWSER_CATALOG_FENCE_PENDING'
    path=tmp_path/'catalog-guard'/'lamoda-home.json'
    if path.exists():
        state=json.loads(path.read_text());assert state['high_water']==0 and state['pending'] is None
    assert reserve(tmp_path,ID2,captured_at=1000.0)['status']=='prepared'

def test_negative_prepared_deadline_is_invalid_and_never_auto_released(tmp_path):
    reserve(tmp_path);path=tmp_path/'catalog-guard'/'lamoda-home.json'
    state=json.loads(path.read_text());state['pending']['until']=-1;path.write_text(json.dumps(state))
    result=catalog_guard.handle(request('catalog_guard_reconcile'),root=tmp_path,delegate=lambda q:pytest.fail('no receipt'))
    assert result['error']=='BROWSER_CATALOG_FENCE_UNAVAILABLE'

def test_two_independent_processes_serialize_reservation(tmp_path):
    import os
    from pathlib import Path
    import subprocess
    import sys
    child = r'''
import json,sys,time
from pathlib import Path
from ozon_mcp import catalog_guard
root,ready,start,capture=sys.argv[1:]
catalog_guard.time.time=lambda:1000.0
Path(ready).write_text('ready')
deadline=time.monotonic()+8
while not Path(start).exists():
    if time.monotonic()>deadline: raise SystemExit('barrier timed out')
    time.sleep(.01)
message={'version':1,'operation':'catalog_guard_reserve','request_id':capture,'store':'lamoda','context_id':'home',
         'legacy':[],'identity':{'capture_id':capture,'captured_at':1000.0}}
print(json.dumps(catalog_guard.handle(message,root=Path(root))))
'''
    env=dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parents[1]/'src'))
    start=tmp_path/'go';ready=[tmp_path/'ready-a',tmp_path/'ready-b']
    processes=[subprocess.Popen([sys.executable,'-c',child,str(tmp_path),str(ready[i]),str(start),capture],
                               env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
               for i,capture in enumerate((ID,ID2))]
    try:
        deadline=time.monotonic()+8
        while not all(p.exists() for p in ready):
            assert all(p.poll() is None for p in processes),'child exited before barrier'
            assert time.monotonic()<deadline,'children did not reach barrier'
            time.sleep(.01)
        start.write_text('go')
        outputs=[]
        for process in processes:
            stdout,stderr=process.communicate(timeout=10)
            assert process.returncode==0,stderr
            outputs.append(json.loads(stdout))
        winners=[x for x in outputs if x.get('status')=='prepared']
        losers=[x for x in outputs if x.get('error')=='BROWSER_CATALOG_FENCE_PENDING']
        assert len(winners)==len(losers)==1
        state=json.loads((tmp_path/'catalog-guard'/'lamoda-home.json').read_text())
        assert state['pending']['phase']=='prepared'
        assert state['pending']['identity']==winners[0]['identity']
        assert state['pending']['ticket']==winners[0]['ticket']
    finally:
        for process in processes:
            if process.poll() is None:process.kill();process.wait()
