"""Native reload advisory is trusted local opt-in, never a delivery/auth proof."""
import json
import os
import subprocess
import time
from pathlib import Path
import pytest
from ozon_mcp import store_sessions as sessions,store_native as native
from test_store_sessions import sample
from test_store_native import target,message


def snapshot(store):
    s=sample(scope='catalog');s['store']=store;s['cookies'][0]['domain']='.'+sessions.HOSTS[store][0]
    return s


def policy(root,value=None):
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    p=root/'catalog-reader-policy.json'
    p.write_text(json.dumps(value or {'version':1,'mode':'native_live_reload'}));p.chmod(0o600);return p


@pytest.mark.parametrize('store',sorted(set(sessions.HOSTS)-{'wildberries'}))
@pytest.mark.parametrize('optin',[False,True])
def test_catalog_advisory_uses_explicit_local_policy_or_legacy_default(tmp_path,store,optin):
    root=tmp_path/'private'
    if optin:policy(root)
    r=sessions.import_snapshot(snapshot(store),root)
    assert r['reload_strategy']==('native_live_reload' if optin else 'restart_required')
    assert r['address_verification_required'] is (store in ('ozon','ozon_fresh'))
    assert r['authenticated_verified'] is r['live_verified'] is False


@pytest.mark.parametrize('raw',['{}','{"version":true,"mode":"native_live_reload"}',
    '{"version":1.0,"mode":"native_live_reload"}','{"version":1,"mode":"other"}',
    '{"version":1,"mode":"native_live_reload","extra":true}',
    '{"version":1,"version":1,"mode":"native_live_reload"}','[1]','NaN','x'*1025])
def test_invalid_policy_refuses_before_credential_or_backup_write(tmp_path,raw):
    root=tmp_path/'private';s=snapshot('ozon');sessions.import_snapshot(s,root)
    before=(root/'ozon-cookies.json').read_bytes();p=policy(root);p.write_text(raw)
    s['captured_at']+=1
    with pytest.raises(sessions.SnapshotImportError)as exc:sessions.import_snapshot(s,root)
    assert str(exc.value)=='CATALOG_RELOAD_POLICY_INVALID' and exc.value.imported is False
    assert (root/'ozon-cookies.json').read_bytes()==before
    assert not (root/'ozon-cookies.json.previous').exists()


@pytest.mark.parametrize('unsafe',['symlink','permissions','readonly'])
def test_policy_is_exact_owner_private_regular_0600_file(tmp_path,unsafe):
    root=tmp_path/'private';p=policy(root)
    if unsafe=='symlink':
        other=root/'other.json';p.rename(other);p.symlink_to(other)
    elif unsafe=='permissions':p.chmod(0o640)
    else:p.chmod(0o400)
    with pytest.raises(sessions.SnapshotImportError)as exc:sessions.import_snapshot(snapshot('ozon'),root)
    assert str(exc.value)=='CATALOG_RELOAD_POLICY_INVALID' and exc.value.imported is False
    assert not (root/'ozon-cookies.json').exists()


@pytest.mark.parametrize('store',['ozon','lavka','lamoda','wildberries'])
def test_account_import_ignores_even_invalid_catalog_policy(tmp_path,store):
    root=tmp_path/'private';p=policy(root);p.write_text('invalid')
    r=sessions.import_snapshot(sample(store),root)
    assert r['reload_strategy']=='new_account_reader_per_call'
    assert r['address_verification_required'] is False


def test_native_accepts_catalog_reload_receipt_once_and_never_authenticates_it(tmp_path):
    request=message();request['snapshot']=snapshot('ozon');calls=[]
    receipt=dict(imported=True,store='ozon',scope='catalog',context_id='home',live_verified=False,
        authenticated_verified=False,reload_strategy='native_live_reload',address_verification_required=True)
    def run(args,**kw):calls.append(1);return subprocess.CompletedProcess(args,0,json.dumps(receipt).encode())
    result=native.handle(request,target=target(tmp_path),runner=run)
    assert result['imported'] is True and result['reload_strategy']=='native_live_reload'
    assert result['authenticated_verified'] is result['live_verified'] is False and calls==[1]


def test_account_receipt_cannot_claim_catalog_native_reload_strategy(tmp_path):
    receipt=dict(imported=True,store='ozon',scope='account',context_id='home',live_verified=False,
        authenticated_verified=False,reload_strategy='native_live_reload',address_verification_required=False)
    result=native.handle(message(),target=target(tmp_path),runner=lambda *a,**kw:subprocess.CompletedProcess(a,0,json.dumps(receipt).encode()))
    assert result['imported'] is None and result['error']=='SESSION_SYNC_OUTCOME_UNKNOWN'


@pytest.mark.parametrize('invalid',[False,True])
def test_real_fixed_receiver_preserves_native_policy_receipt_or_prewrite_error(tmp_path,monkeypatch,invalid):
    import sys
    monkeypatch.delenv('PYTHONPATH',raising=False)
    t=target(tmp_path);t.update(python=sys.executable,source_dir=str(Path(__file__).resolve().parents[1]/'src'))
    root=Path(t['config_dir']);p=policy(root)
    if invalid:p.write_text('invalid')
    request=message();request['snapshot']=snapshot('ozon')
    result=native.handle(request,target=t)
    if invalid:
        assert result['imported'] is False and result['error']=='CATALOG_RELOAD_POLICY_INVALID'
        assert not (root/'ozon-cookies.json').exists()
    else:
        assert result['imported'] is True and result['reload_strategy']=='native_live_reload'
        assert result['address_verification_required'] is True
        assert result['authenticated_verified'] is result['live_verified'] is False
