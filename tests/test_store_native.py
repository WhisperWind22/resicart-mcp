import importlib
import json
import subprocess
import uuid
import pytest
from test_store_sessions import sample

@pytest.fixture
def mod():
    try:return importlib.import_module('ozon_mcp.store_native')
    except ImportError:pytest.fail('store_native missing')

def message():return {'version':1,'operation':'import_store','request_id':str(uuid.uuid4()),'context_id':'home','snapshot':sample()}

def target(tmp_path):
    return {'version':1,'transport':'local','python':'/usr/bin/python3','source_dir':'/opt/localcart/src',
            'config_dir':str(tmp_path/'private'),'state_dir':str(tmp_path/'state')}

def test_fixed_receiver_no_secret_arguments(mod,tmp_path):
    calls=[]
    def run(args,**kw):
        calls.append((args,kw));d=json.loads(kw['input'])
        assert set(d)=={'version','request_id','snapshot'} and d['snapshot']['store']=='ozon'
        return subprocess.CompletedProcess(args,0,b'{"imported":true,"store":"ozon","scope":"account","context_id":"home","live_verified":false,"authenticated_verified":false,"reload_strategy":"new_account_reader_per_call","address_verification_required":false}')
    r=mod.handle(message(),target=target(tmp_path),runner=run)
    assert r['imported'] is True and len(calls)==1
    args,kwargs=calls[0]
    assert all('test-value' not in arg for arg in args)
    assert not kwargs.get('shell') and kwargs['stderr']==subprocess.DEVNULL

def test_unknown_outcome_not_retried(mod,tmp_path):
    count=[]
    def timeout(args,**kw):count.append(1);raise subprocess.TimeoutExpired(args,1)
    r=mod.handle(message(),target=target(tmp_path),runner=timeout)
    assert r['imported'] is None and r['error']=='SESSION_SYNC_OUTCOME_UNKNOWN' and len(count)==1

def test_no_target_from_extension(mod,tmp_path):
    m=message();m['ssh_host']='evil'
    r=mod.handle(m,target=target(tmp_path),runner=lambda *a,**k:pytest.fail('network'))
    assert not r['imported'] and r['error']=='NATIVE_REQUEST_INVALID'

def test_receipt_not_upstream_proof_and_sanitized(mod,tmp_path):
    def run(args,**kwargs):return subprocess.CompletedProcess(args,0,b'{"secret":"DO_NOT_ECHO"}')
    r=mod.handle(message(),target=target(tmp_path),runner=run)
    assert r['imported'] is None and 'DO_NOT_ECHO' not in json.dumps(r)

def test_ssh_is_local_configuration_not_browser(mod,tmp_path):
    t=target(tmp_path);t.update(transport='ssh',ssh_host='home-gateway')
    calls=[]
    def run(args,**kw):calls.append(args);return subprocess.CompletedProcess(args,1,b'')
    mod.handle(message(),target=t,runner=run)
    assert calls[0][0]=='ssh' and 'StrictHostKeyChecking=yes' in calls[0] and 'home-gateway' in calls[0]

def test_documented_source_dir_is_not_appended_twice(mod,tmp_path):
    t=target(tmp_path);t['source_dir']='/opt/localcart/src';calls=[]
    def run(args,**kw):
        calls.append(args)
        return subprocess.CompletedProcess(args,0,b'{"imported":true,"store":"ozon","scope":"account","context_id":"home","live_verified":false,"authenticated_verified":false,"reload_strategy":"new_account_reader_per_call","address_verification_required":false}')
    assert mod.handle(message(),target=t,runner=run)['imported'] is True
    assert calls[0][3]=='/opt/localcart/src'


def test_real_import_with_shared_wb_target_layout(mod,tmp_path,monkeypatch):
    monkeypatch.delenv("PYTHONPATH",raising=False)
    from pathlib import Path
    import sys
    t=target(tmp_path);t.update(python=sys.executable,source_dir=str(Path(__file__).parents[1]/'src'))
    request=message();result=mod.handle(request,target=t)
    assert result['imported'] is True
    assert (tmp_path/'private/accounts/ozon/home/session.json').is_file()
    from ozon_mcp import diagnostics
    [event]=diagnostics.read_log(tmp_path/'private')['events']
    assert event['request_id']==request['request_id'] and event['imported'] is True


def error_receipt(imported=False,error='SESSION_IMPORT_BUSY',**changes):
    return dict(imported=imported,store='ozon',scope='account',context_id='home',
                live_verified=False,authenticated_verified=False,error=error,**changes)


@pytest.mark.parametrize('imported,code',[
    (False,'SESSION_IMPORT_BUSY'),(False,'ADDRESS_STATE_PENDING'),
    (None,'SESSION_SYNC_OUTCOME_UNKNOWN'),(True,'SESSION_IMPORT_FINALIZE_FAILED'),
])
def test_correlated_receiver_error_exit_preserves_write_outcome_and_safe_code(mod,tmp_path,imported,code):
    calls=[]
    def run(args,**kwargs):
        calls.append(args)
        return subprocess.CompletedProcess(args,2,json.dumps(error_receipt(imported,code)).encode())
    request=message();result=mod.handle(request,target=target(tmp_path),runner=run)
    assert result['imported'] is imported and result['error']==code
    assert result['request_id']==request['request_id'] and result['scope']=='account'
    assert result['authenticated_verified'] is False and len(calls)==1


@pytest.mark.parametrize('kind',[
    'wrong_store','wrong_context','wrong_scope','missing_field','unknown_field','non_bool',
    'unsafe_error','unknown_error','success_exit','transport_exit','duplicate_key','legacy_error',
])
def test_untrusted_or_incomplete_error_receipts_remain_unknown(mod,tmp_path,kind):
    receipt=error_receipt();rc=2
    if kind=='wrong_store':receipt['store']='lavka'
    elif kind=='wrong_context':receipt['context_id']='other'
    elif kind=='wrong_scope':receipt['scope']='catalog'
    elif kind=='missing_field':del receipt['authenticated_verified']
    elif kind=='unknown_field':receipt['cookie']='never echo'
    elif kind=='non_bool':receipt['imported']=0
    elif kind=='unsafe_error':receipt['error']='PRIVATE_COOKIE=do not echo'
    elif kind=='unknown_error':receipt['error']='DO_NOT_ECHO'
    elif kind=='success_exit':rc=0
    elif kind=='transport_exit':rc=255
    elif kind=='legacy_error':receipt={'imported':False,'error':'SESSION_IMPORT_REJECTED'}
    raw=json.dumps(receipt).encode()
    if kind=='duplicate_key':raw=raw[:-1]+b',"imported": false}'
    def run(args,**kwargs):return subprocess.CompletedProcess(args,rc,raw)
    result=mod.handle(message(),target=target(tmp_path),runner=run)
    assert result['imported'] is None and result['error']=='SESSION_SYNC_OUTCOME_UNKNOWN'
    assert 'never echo' not in json.dumps(result) and 'DO_NOT_ECHO' not in json.dumps(result)


def test_source_validation_failure_correlates_receipt_without_dispatch(mod,tmp_path):
    request=message();request['snapshot'].update(browser_source='profile',incognito=True)
    result=mod.handle(request,target=target(tmp_path),runner=lambda *a,**k:pytest.fail('must not dispatch'))
    assert result['imported'] is False and result['error']=='BROWSER_SOURCE_MISMATCH'
    assert result['request_id']==request['request_id']
    assert {k:result[k] for k in ('store','scope','context_id')}=={
        'store':'ozon','scope':'account','context_id':'home'}


def test_real_receiver_prewrite_failure_is_rejected_with_reason_not_unknown(mod,tmp_path):
    import sys
    from pathlib import Path
    t=target(tmp_path);t.update(python=sys.executable,source_dir=str(Path(__file__).parents[1]/'src'))
    root=tmp_path/'private';root.mkdir(mode=0o755);root.chmod(0o755)
    result=mod.handle(message(),target=t)
    assert result['imported'] is False and result['error']=='PRIVATE_DIRECTORY_PERMISSIONS'
    assert not (root/'accounts').exists()


def test_receiver_import_failure_after_write_remains_unknown_and_never_leaks_exception(mod,tmp_path,monkeypatch):
    from ozon_mcp import store_sessions
    save=store_sessions.save_private
    def save_then_fail(*args,**kwargs):
        save(*args,**kwargs)
        raise OSError('DO_NOT_ECHO_PRIVATE_COOKIE')
    monkeypatch.setattr(store_sessions,'save_private',save_then_fail)
    request=message();result=mod.receive_snapshot(json.dumps(request['snapshot']).encode(),tmp_path/'private')
    assert result['imported'] is None and result['error']=='SESSION_SYNC_OUTCOME_UNKNOWN'
    assert 'DO_NOT_ECHO' not in json.dumps(result)
    assert (tmp_path/'private/accounts/ozon/home/session.json').exists()


def test_receiver_untyped_import_failure_cannot_claim_rejection(mod,tmp_path,monkeypatch):
    def unknown(*args,**kwargs):raise RuntimeError('DO_NOT_ECHO_PRIVATE_COOKIE')
    monkeypatch.setattr(mod,'import_snapshot',unknown)
    result=mod.receive_snapshot(json.dumps(message()['snapshot']).encode(),tmp_path/'private')
    assert result['imported'] is None and result['error']=='SESSION_SYNC_OUTCOME_UNKNOWN'
    assert 'DO_NOT_ECHO' not in json.dumps(result)


@pytest.mark.parametrize('store', ['ozon', 'lavka'])
def test_import_request_uuid_roundtrips_helper_receiver_and_both_logs(mod, tmp_path, monkeypatch, store):
    from ozon_mcp import diagnostics
    helper_root = tmp_path/'helper'
    server_root = tmp_path/'private'
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(helper_root))
    request = message();request['snapshot'] = sample(store, 'catalog')
    inputs = []
    def run(args, **kwargs):
        inputs.append(json.loads(kwargs['input']))
        receipt = mod.receive_snapshot(kwargs['input'], server_root)
        return subprocess.CompletedProcess(args, 2 if 'error' in receipt else 0, json.dumps(receipt).encode())
    result = mod.handle(request, target=target(tmp_path), runner=run)
    diagnostics.native_result(request, result)
    assert result['imported'] is True
    assert inputs == [{'version':1, 'request_id':request['request_id'], 'snapshot':request['snapshot']}]
    for root in (helper_root, server_root):
        [event] = diagnostics.read_log(root)['events']
        assert event['request_id'] == request['request_id'] and event['operation'] == 'import_store'
        assert event['store'] == store and event['imported'] is True and event['code'] == 'SUCCESS'
        assert 'test-value' not in json.dumps(event)


def test_raw_legacy_snapshot_still_imports_without_fabricated_request_id(mod, tmp_path):
    result = mod.receive_snapshot(json.dumps(sample('lavka', 'catalog')).encode(), tmp_path/'private')
    assert result['imported'] is True and result['store'] == 'lavka'
    assert 'request_id' not in result


@pytest.mark.parametrize('change', [
    lambda w:w.update(request_id='not-a-uuid'),
    lambda w:w.update(request_id='12345678-1234-4234-8234-123456789ABC'),
    lambda w:w.update(version=True),
    lambda w:w.update(source_dir='/tmp/attacker'),
    lambda w:w.pop('request_id'),
    lambda w:w.update(snapshot='not-a-snapshot'),
])
def test_invalid_correlation_wrapper_is_rejected_before_import(mod, tmp_path, monkeypatch, change):
    monkeypatch.setattr(mod, 'import_snapshot', lambda *a,**k:pytest.fail('must not import'))
    wrapper = {'version':1, 'request_id':str(uuid.uuid4()), 'snapshot':sample('lavka','catalog')}
    change(wrapper)
    result = mod.receive_snapshot(json.dumps(wrapper).encode(), tmp_path/'private')
    assert result['imported'] is False and result['error'] == 'SESSION_IMPORT_REJECTED'
    assert not (tmp_path/'private/contexts').exists()


def test_correlated_transport_keeps_existing_byte_cap_for_near_maximum_valid_snapshot(mod, tmp_path):
    request=message();snapshot=sample('lavka','catalog')
    template=snapshot['cookies'][0]
    snapshot['cookies']=[dict(template,name='fixture-'+str(i),value='x'*16384) for i in range(31)]
    snapshot['cookies'].append(dict(template,name='fixture-last',value=''))
    low,high=0,16384
    while low<high:
        middle=(low+high+1)//2;snapshot['cookies'][-1]['value']='x'*middle
        try:mod.normalize_snapshot(snapshot)
        except ValueError:high=middle-1
        else:low=middle
    snapshot['cookies'][-1]['value']='x'*low
    mod.normalize_snapshot(snapshot)
    sent=[]
    def run(args,**kwargs):
        sent.append(kwargs['input'])
        return subprocess.CompletedProcess(args,0,b'{}')
    mod.run_receiver(snapshot,target(tmp_path),mod.RECEIVER,run,request_id=request['request_id'])
    assert mod.MAX_BYTES-4096<len(sent[0])<=mod.MAX_BYTES
    assert json.loads(sent[0])['snapshot']==snapshot


def test_metadata_wrapper_never_sends_oversized_or_other_receiver_payload(mod,tmp_path):
    never=lambda *a,**k:pytest.fail('must not dispatch')
    with pytest.raises(ValueError,match='SNAPSHOT_TOO_LARGE'):
        mod.run_receiver({'blob':'x'*mod.MAX_BYTES},target(tmp_path),mod.RECEIVER,never,request_id=str(uuid.uuid4()))
    with pytest.raises(ValueError,match='NATIVE_REQUEST_INVALID'):
        mod.run_receiver(sample('lavka','catalog'),target(tmp_path),'another receiver',never,request_id=str(uuid.uuid4()))


def test_server_log_failure_does_not_change_confirmed_import(mod,tmp_path,monkeypatch):
    from ozon_mcp import diagnostics
    monkeypatch.setattr(diagnostics,'native_result',lambda *a,**k:(_ for _ in ()).throw(RuntimeError('DO_NOT_ECHO')))
    wrapper={'version':1,'request_id':str(uuid.uuid4()),'snapshot':sample('lavka','catalog')}
    result=mod.receive_snapshot(json.dumps(wrapper).encode(),tmp_path/'private')
    assert result['imported'] is True and 'error' not in result
    assert 'DO_NOT_ECHO' not in json.dumps(result)
