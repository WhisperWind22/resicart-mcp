"""Separate operator-selected account key never inherits catalogue/control authority."""
import io
import json
import shlex
import sys
from pathlib import Path

import pytest

from test_session_ssh_gateway import gateway, literal, command

UUID = '12345678-1234-4234-8234-123456789abc'


def account_command(kind):
    rel = 'src/ozon_mcp/store_native.py' if kind == 'store' else 'src/ozon_mcp/browser_history.py'
    suffix = [gateway.SOURCE, gateway.CONFIG] + ([gateway.STATE] if kind == 'history' else [])
    return shlex.join([*gateway.PREFIX, literal(rel, 'RECEIVER'), *suffix])


def payload(store='lavka', **updates):
    return dict(store=store, scope='account', context_id='primary', account_consent=True,
                yandex_sso_consent=False, **updates)


@pytest.mark.parametrize('kind', ['store', 'history'])
def test_account_profile_only_fixed_receiver_and_suffix(kind):
    accepted, argv = gateway.authorize_command(account_command(kind), literal=literal, account_history=True)
    assert accepted == kind
    assert argv[:7] == ['/usr/sbin/runuser', '-u', 'localcart', '--', gateway.PYTHON, '-I', '-B']
    assert argv[-(3 if kind == 'history' else 2):] == [gateway.SOURCE, gateway.CONFIG] + ([gateway.STATE] if kind == 'history' else [])
    for change in [lambda a:a+['extra'],lambda a:a[:-1]+['/tmp/other'],lambda a:['sh','-c',shlex.join(a)],
                   lambda a:a[:2]+['root']+a[3:], lambda a:a[:4]+['/usr/bin/python3']+a[5:]]:
        with pytest.raises(ValueError):gateway.authorize_command(shlex.join(change(shlex.split(account_command(kind)))),literal=literal,account_history=True)


@pytest.mark.parametrize('kind', [k for k in gateway.RECEIVERS if k != 'store'])
def test_account_profile_rejects_catalog_diagnostics_probe_and_control_receivers(kind):
    with pytest.raises(ValueError):gateway.authorize_command(command(kind),literal=literal,account_history=True)


def test_default_profile_still_denies_history():
    with pytest.raises(ValueError):gateway.authorize_command(account_command('history'),literal=literal)
    with pytest.raises(ValueError):gateway.scoped_payload('store',json.dumps(payload()).encode())


@pytest.mark.parametrize('store',['ozon','lavka','wildberries','lamoda'])
@pytest.mark.parametrize('wrapped',[False,True])
def test_account_store_scope_and_consent_only(store,wrapped):
    v=payload(store)
    if wrapped:v={'version':1,'request_id':UUID,'snapshot':v}
    raw=json.dumps(v).encode()
    assert gateway.scoped_payload('store',raw,account_history=True)==raw


@pytest.mark.parametrize('field,value', [('scope','catalog'),('scope','other'),('context_id','home'),
    ('context_id','other'),('context_id','Primary'),('store','aliexpress'),('store','ozon_fresh'),
    ('store','samokat'),('account_consent',False),('account_consent',1),('yandex_sso_consent',True),('yandex_sso_consent',0)])
def test_account_scope_does_not_expand_to_other_aliases_stores_or_sso(field,value):
    v=payload();v[field]=value
    with pytest.raises(ValueError):gateway.scoped_payload('store',json.dumps(v).encode(),account_history=True)


@pytest.mark.parametrize('store',['lavka','wildberries'])
@pytest.mark.parametrize('operation',['history_browser_prepare','history_browser_import','history_browser_receipt','history_browser_bind'])
def test_only_existing_history_operations_with_primary_identity(store,operation):
    v={'version':1,'operation':operation,'request_id':UUID}
    if operation=='history_browser_import':v['snapshot']={'store':store,'account':'primary'}
    else:
        v.update(store=store,account='primary')
        if operation=='history_browser_receipt':v['capture_id']=UUID
        if operation=='history_browser_bind':v['buyer_fingerprint']='a'*64
    raw=json.dumps(v).encode()
    if operation=='history_browser_bind' and store!='wildberries':
        with pytest.raises(ValueError):gateway.scoped_payload('history',raw,account_history=True)
    else:assert gateway.scoped_payload('history',raw,account_history=True)==raw
    wrong=json.loads(raw)
    (wrong['snapshot'] if operation=='history_browser_import' else wrong)['account']='other'
    with pytest.raises(ValueError):gateway.scoped_payload('history',json.dumps(wrong).encode(),account_history=True)


@pytest.mark.parametrize('v',[
 {'version':1,'operation':'restart_mcp','request_id':UUID,'store':'lavka','account':'primary'},
 {'version':1,'operation':'history_browser_prepare','request_id':UUID,'store':'ozon','account':'primary'},
 {'version':1,'operation':'history_browser_prepare','request_id':UUID,'store':'lavka','account':'primary','run_as':'root'},
 {'version':True,'operation':'history_browser_prepare','request_id':UUID,'store':'lavka','account':'primary'},
 {'version':1,'operation':'history_browser_import','request_id':UUID,'snapshot':{'store':'lamoda','account':'primary'}},
])
def test_unknown_history_capabilities_denied(v):
    with pytest.raises(ValueError):gateway.scoped_payload('history',json.dumps(v).encode(),account_history=True)


def test_main_account_flag_is_operator_argv_only(monkeypatch):
    monkeypatch.setattr(gateway.os,'geteuid',lambda:0)
    monkeypatch.setattr(gateway.sys,'argv',['gateway','--account-history'])
    monkeypatch.setattr(gateway.sys,'stdin',io.TextIOWrapper(io.BytesIO(json.dumps(payload()).encode())))
    monkeypatch.setattr(gateway.signal,'signal',lambda *a:None)
    monkeypatch.setattr(gateway.signal,'alarm',lambda *a:None)
    calls=[]
    def authorize(command,**kwargs):
        calls.append(kwargs);return 'store',['fixed']
    monkeypatch.setattr(gateway,'authorize_command',authorize)
    monkeypatch.setattr(gateway,'execute',lambda argv,raw:0)
    assert gateway.main()==0
    assert calls==[{'account_history':True}]


def test_fixed_receiver_env_shares_native_mutex_root_without_caller_override(monkeypatch):
    seen=[]
    class Child:
        returncode=0
        def communicate(self,raw,timeout):return b'{}',None
    monkeypatch.setattr(gateway.subprocess,'Popen',lambda argv,**kw:seen.append((argv,kw)) or Child())
    monkeypatch.setenv('LOCALCART_ACCOUNT_LOCK_ROOT','/attacker/root')
    class Output:
        def write(self,raw):pass
        def flush(self):pass
    from types import SimpleNamespace
    monkeypatch.setattr(gateway.sys,'stdout',SimpleNamespace(buffer=Output()))
    assert gateway.execute(['fixed'],b'{}')==0
    assert seen[0][1]['env']['LOCALCART_ACCOUNT_LOCK_ROOT']=='/srv/localcart/state/account-session-locks'
    launcher=(Path(__file__).resolve().parents[1]/'scripts/localcart-host-mcp').read_text()
    assert '--setenv=LOCALCART_ACCOUNT_LOCK_ROOT=/srv/localcart/state/account-session-locks' in launcher
    assert '--property=ProtectSystem=strict' in launcher
    assert 'ReadWritePaths=/srv/localcart/config/ozon-mcp/accounts' not in launcher


@pytest.mark.parametrize('argv',[['gateway','--unknown'],['gateway','--account-history','extra'],['gateway','--account-history=true']])
def test_unknown_operator_cli_rejected(monkeypatch,argv):
    monkeypatch.setattr(gateway.os,'geteuid',lambda:0)
    monkeypatch.setattr(gateway.sys,'argv',argv)
    monkeypatch.setattr(gateway.signal,'alarm',lambda *a:None)
    assert gateway.main()==126


@pytest.mark.parametrize('kind', ['store','history'])
@pytest.mark.parametrize('raw', [b'',b'[]',b'{"scope":"account","scope":"catalog"}',
    b'{"n":NaN}',b'x'*(gateway.MAX_INPUT+1)])
def test_account_profile_keeps_same_bounded_duplicate_free_json_gate(kind,raw):
    with pytest.raises(ValueError):gateway.scoped_payload(kind,raw,account_history=True)


@pytest.mark.parametrize('kind', ['probe','catalog','receipt','wb','diagnostics','refresh_status','unknown'])
def test_account_profile_payload_cannot_select_unpaired_receiver_kind(kind):
    with pytest.raises(ValueError):gateway.scoped_payload(kind,json.dumps(payload()).encode(),account_history=True)


@pytest.mark.parametrize('profile',[1,'account',None,[]])
def test_untyped_profile_never_selects_authority(profile):
    with pytest.raises(ValueError):gateway.authorize_command(account_command('store'),literal=literal,account_history=profile)
    with pytest.raises(ValueError):gateway.scoped_payload('store',json.dumps(payload()).encode(),account_history=profile)


def profile_prepare():
    return {'version':1,'operation':'history_browser_prepare','request_id':UUID,'store':'lavka','account':'primary',
            'snapshot_version':5,'browser_source':'profile'}


@pytest.mark.parametrize('version',[5,6])
def test_account_gateway_accepts_exact_profile_lavka_prepare_only(version):
    p=profile_prepare();p['snapshot_version']=version
    raw=json.dumps(p).encode()
    assert gateway.scoped_payload('history',raw,account_history=True)==raw
    with pytest.raises(ValueError):gateway.scoped_payload('history',raw)


@pytest.mark.parametrize('change',[
    lambda p:p.pop('snapshot_version'),lambda p:p.pop('browser_source'),
    lambda p:p.update(snapshot_version=True),lambda p:p.update(snapshot_version=5.0),
    lambda p:p.update(snapshot_version=2),lambda p:p.update(browser_source='incognito'),
    lambda p:p.update(store='wildberries'),lambda p:p.update(account='other'),
    lambda p:p.update(operation='history_browser_receipt',capture_id=UUID),
    lambda p:p.update(source_dir='/tmp/other'),
])
def test_profile_prepare_pair_does_not_extend_other_scope_or_receiver(change):
    p=profile_prepare();change(p)
    with pytest.raises(ValueError):gateway.scoped_payload('history',json.dumps(p).encode(),account_history=True)


def test_wb_history_cannot_claim_profile_snapshot_v5_at_account_gateway():
    p={'version':1,'operation':'history_browser_import','request_id':UUID,
       'snapshot':{'version':5,'browser_source':'profile','store':'wildberries','account':'primary'}}
    with pytest.raises(ValueError):gateway.scoped_payload('history',json.dumps(p).encode(),account_history=True)


def test_account_gateway_accepts_only_explicit_wb7_profile_prepare():
    p=dict(profile_prepare(),store='wildberries',snapshot_version=7)
    raw=json.dumps(p).encode()
    assert gateway.scoped_payload('history',raw,account_history=True)==raw
    with pytest.raises(ValueError):gateway.scoped_payload('history',raw)


@pytest.mark.parametrize('change',[{'snapshot_version':7.0},{'snapshot_version':True},
    {'snapshot_version':4},{'snapshot_version':6},{'store':'lavka'},
    {'browser_source':'incognito'},{'account':'other'}])
def test_account_gateway_wb7_prepare_refuses_cross_mode_or_scope(change):
    p=dict(profile_prepare(),store='wildberries',snapshot_version=7);p.update(change)
    with pytest.raises(ValueError):gateway.scoped_payload('history',json.dumps(p).encode(),account_history=True)


@pytest.mark.parametrize('store,version,accepted',[('wildberries',7,True),('lavka',7,False),('wildberries',6,False),('wildberries',5,False),('lavka',6,True),('lavka',5,True)])
def test_account_gateway_profile_import_version_is_store_bound(store,version,accepted):
    p={'version':1,'operation':'history_browser_import','request_id':UUID,
       'snapshot':{'version':version,'browser_source':'profile','store':store,'account':'primary'}}
    raw=json.dumps(p).encode()
    if accepted:assert gateway.scoped_payload('history',raw,account_history=True)==raw
    else:
        with pytest.raises(ValueError):gateway.scoped_payload('history',raw,account_history=True)


@pytest.mark.parametrize('store',[[],{}])
def test_account_gateway_unhashable_profile_prepare_store_is_value_error(store):
    p=dict(profile_prepare(),store=store,snapshot_version=7)
    with pytest.raises(ValueError):gateway.scoped_payload('history',json.dumps(p).encode(),account_history=True)
