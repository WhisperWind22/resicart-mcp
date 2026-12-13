"""Real protocol/filesystem tests; retailer and process boundaries are injected."""
import importlib
import json
import os
from pathlib import Path
from types import SimpleNamespace
import uuid
import pytest


@pytest.fixture(autouse=True)
def no_prior_reader_log(monkeypatch):
    p = importlib.import_module('ozon_mcp.session_probe')
    monkeypatch.setattr(p, '_recent_gate', lambda *a: 0)


def mod():
    return importlib.import_module('ozon_mcp.session_probe')


def req(**kw):
    return dict(version=1, operation='probe_store', request_id=str(uuid.uuid4()),
                store='lavka', scope='catalog', context_id='home', **kw)


def snapshot(root, store='lavka', captured=1000.0):
    folder=root/'contexts'/'home';folder.mkdir(parents=True,exist_ok=True,mode=0o700)
    path=folder/(store+'-cookies.json')
    path.write_text(json.dumps(dict(captured_at=captured,valid_until=4600.0,cookies=[{'value':'SECRET_COOKIE'}])))
    path.chmod(0o600)
    return path


def test_success_is_live_but_never_proof_of_import_address_or_running_daemon(tmp_path):
    p=mod();snapshot(tmp_path)
    calls=[];result=p.receive(req(),tmp_path,now=2000.0,checker=lambda *args:calls.append(args))
    assert len(calls)==1 and result['ok'] is True and result['code']=='PROBE_OK'
    assert result['live_verified'] is True
    assert result['session_captured_at']==1000.0
    assert result['import_verified'] is result['address_verified'] is result['authenticated_verified'] is result['runtime_verified'] is False
    assert result['check_scope']=='paired_host_new_reader'
    assert 'SECRET_COOKIE' not in json.dumps(result)


def test_server_probe_logs_existing_uuid_without_new_receiver_envelope(tmp_path, monkeypatch):
    import time
    from ozon_mcp import diagnostics
    p=mod();snapshot(tmp_path,captured=time.time()-1)
    path=tmp_path/'contexts/home/lavka-cookies.json'
    value=json.loads(path.read_text());value['valid_until']=value['captured_at']+3600;path.write_text(json.dumps(value))
    monkeypatch.setattr(p,'_perform',lambda *a:None)
    message=req()
    result=p.receive_raw(json.dumps(message).encode(),tmp_path)
    assert result['code']=='PROBE_OK'
    [event]=diagnostics.read_log(tmp_path)['events']
    assert event['request_id']==message['request_id'] and event['operation']=='probe_store'
    assert event['code']=='PROBE_OK' and event['ok'] is True and event['imported'] is None


def test_server_probe_metadata_failure_does_not_change_receipt(tmp_path,monkeypatch):
    from ozon_mcp import diagnostics
    p=mod();message=req()
    expected=p.receipt(message,code='PROBE_OK',ok=True)
    monkeypatch.setattr(p,'receive',lambda *a:expected)
    monkeypatch.setattr(diagnostics,'native_result',lambda *a,**k:(_ for _ in ()).throw(RuntimeError('DO_NOT_ECHO')))
    assert p.receive_raw(json.dumps(message).encode(),tmp_path)==expected


@pytest.mark.parametrize('changes',[
 {'operation':'import_store'},{'store':'evil'},{'scope':'other'},
 {'context_id':'../../secrets'},{'url':'https://evil.test'}, {'version':True},
 {'request_id':'secret'}, {'store':['lavka']},
])
def test_invalid_request_never_calls_a_reader(tmp_path,changes):
    r=req();r.update(changes)
    out=mod().receive(r,tmp_path,checker=lambda *a:pytest.fail('network'))
    assert out['ok'] is None and out['code']=='PROBE_INVALID_REQUEST'


def test_account_scope_is_explicitly_unsupported_not_a_catalog_success(tmp_path):
    r=req();r['scope']='account'
    out=mod().receive(r,tmp_path,checker=lambda *a:pytest.fail('network'))
    assert out['code']=='PROBE_UNSUPPORTED' and out['ok'] is None


def test_absent_and_expired_session_never_fall_back_to_guest(tmp_path):
    p=mod()
    assert p.receive(req(),tmp_path,now=2000,checker=lambda *a:pytest.fail())['code']=='SESSION_MISSING'
    path=snapshot(tmp_path);data=json.loads(path.read_text());data['valid_until']=1001;path.write_text(json.dumps(data))
    assert p.receive(req(),tmp_path,now=2000,checker=lambda *a:pytest.fail())['code']=='SESSION_EXPIRED'


def test_same_store_probe_is_rate_limited_across_process_calls(tmp_path):
    p=mod();snapshot(tmp_path)
    a=p.receive(req(),tmp_path,now=2000,checker=lambda *a:None)
    b=p.receive(req(),tmp_path,now=2001,checker=lambda *a:pytest.fail('repeat'))
    assert a['ok'] is True and b['code']=='PROBE_RATE_LIMITED' and b['retry_after_seconds']>0


def test_captcha_is_distinct_and_persists_a_probe_pause(tmp_path):
    p=mod();snapshot(tmp_path)
    def captcha(*a):raise ValueError('CHALLENGE_REQUIRED')
    a=p.receive(req(),tmp_path,now=2000,checker=captcha)
    b=p.receive(req(),tmp_path,now=2061,checker=lambda *a:pytest.fail('captcha retry'))
    assert a['code']=='CHALLENGE_REQUIRED' and a['ok'] is False
    assert b['code']=='STORE_COOLDOWN' and b['retry_after_seconds']==839


def test_new_session_during_probe_is_not_announced_as_verified(tmp_path):
    p=mod();path=snapshot(tmp_path)
    def replace(*a):
        data=json.loads(path.read_text());data['captured_at']=1002;path.write_text(json.dumps(data))
    out=p.receive(req(),tmp_path,now=2000,checker=replace)
    assert out['code']=='SESSION_CHANGED_DURING_PROBE' and out['ok'] is None and not out['live_verified']


def test_symlink_session_and_public_files_are_rejected(tmp_path):
    p=mod();path=snapshot(tmp_path);target=tmp_path/'secret';path.rename(target);path.symlink_to(target)
    out=p.receive(req(),tmp_path,now=2000,checker=lambda *a:pytest.fail())
    assert out['code']=='PROBE_CONFIG_INVALID'
    path.unlink();target.rename(path);path.chmod(0o644)
    assert p.receive(req(),tmp_path,now=2000,checker=lambda *a:pytest.fail())['code']=='PROBE_CONFIG_INVALID'


def test_private_exception_text_is_not_returned(tmp_path):
    snapshot(tmp_path)
    def bad(*a):raise RuntimeError('SECRET_COOKIE https://example.test/?token=SECRET')
    out=mod().receive(req(),tmp_path,now=2000,checker=bad)
    assert out['code']=='PROBE_FAILED' and 'SECRET' not in json.dumps(out)


def test_remote_receipt_is_correlated_and_fails_closed(tmp_path,monkeypatch):
    p=mod();message=req()
    monkeypatch.setattr(p,'_target',lambda path:dict(transport='local',python='/usr/bin/python3',source_dir='/src',config_dir='/cfg'))
    reply=p.receipt(message,code='PROBE_OK',ok=True,captured=1000)
    runner=lambda *a,**kw:SimpleNamespace(returncode=0,stdout=json.dumps(reply).encode())
    assert p.handle(message,runner=runner)['ok'] is True
    reply['request_id']=str(uuid.uuid4())
    assert p.handle(message,runner=runner)['code']=='PROBE_REPLY_INVALID'
    reply['request_id']=message['request_id'];reply['secret']='SECRET'
    assert p.handle(message,runner=runner)['code']=='PROBE_REPLY_INVALID'


def test_timeout_is_not_an_import_failure(monkeypatch):
    p=mod();monkeypatch.setattr(p,'_target',lambda path:dict(transport='local',python='/usr/bin/python3',source_dir='/src',config_dir='/cfg'))
    import subprocess
    def timeout(*a,**kw):raise subprocess.TimeoutExpired('private',40)
    out=p.handle(req(),runner=timeout)
    assert out['ok'] is None and out['code']=='PROBE_TIMEOUT' and not out['import_verified']


def test_remote_command_is_fixed_and_ssh_is_noninteractive(monkeypatch):
    p=mod();message=req();calls=[]
    monkeypatch.setattr(p,'_target',lambda path:dict(transport='ssh',ssh_host='paired',python='/usr/bin/python3',source_dir='/src',config_dir='/cfg',run_as='mcp'))
    def runner(command,**kw):
        calls.append((command,kw));return SimpleNamespace(returncode=0,stdout=json.dumps(p.receipt(message,code='PROBE_UNSUPPORTED')).encode())
    p.handle(message,runner=runner)
    command,kw=calls[0]
    assert command[:2]==['ssh','-T'] and 'StrictHostKeyChecking=yes' in command
    assert kw['timeout']<=50 and kw.get('shell') is not True
    assert json.loads(kw['input'])==message


def test_probe_requires_explicit_network_config_not_ambient_http_proxy(tmp_path,monkeypatch):
    p=mod();monkeypatch.delenv('LOCALCART_PROXY',raising=False)
    monkeypatch.setenv('HTTPS_PROXY','http://unrelated.invalid:8080')
    with pytest.raises(p.ProbeError,match='PROBE_CONFIG_REQUIRED'):p._transport(tmp_path)


@pytest.mark.parametrize('value',['http://127.0.0.1:80','socks5h://example.test:123','socks5h://127.0.0.1:65536'])
def test_probe_transport_rejects_non_loopback_or_invalid_config(tmp_path,value):
    path=tmp_path/'probe-config.json';path.write_text(json.dumps({'version':1,'proxy':value}));path.chmod(0o600)
    with pytest.raises(mod().ProbeError,match='PROBE_CONFIG_INVALID'):mod()._transport(tmp_path)


def test_probe_transport_accepts_explicit_direct_or_loopback(tmp_path,monkeypatch):
    p=mod();path=tmp_path/'probe-config.json';path.write_text(json.dumps({'version':1,'proxy':'socks5h://127.0.0.1:19633'}));path.chmod(0o600)
    p._transport(tmp_path);assert os.environ['LOCALCART_PROXY']=='socks5h://127.0.0.1:19633'
    path.write_text(json.dumps({'version':1,'proxy':None}));p._transport(tmp_path)
    assert 'LOCALCART_PROXY' not in os.environ


def test_ozon_probe_loads_private_native_settings_before_the_reader(tmp_path,monkeypatch):
    import importlib.util
    p=mod();monkeypatch.setattr(os,'environ',dict(os.environ))
    launcher=Path(__file__).resolve().parents[1]/'scripts/localcart-native.py'
    spec=importlib.util.spec_from_file_location('probe_launcher_config_test',launcher)
    native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)
    settings={
        'OZON_EXPECT_CITY':'Тестовый город', 'OZON_EXPECT_ADDRESS':'Тестовая улица, 1',
        'OZON_USER_AGENT':'ResiCart Test', 'OZON_MIN_INTERVAL':'2',
        'OZON_IMPERSONATE':'chrome', 'OZON_FRESH_ENABLED':'1',
        'OZON_ADDRESS_SWITCH_ENABLED':'1', 'LAVKA_DEFAULT_ADDRESS':'Тестовая улица, 1'}
    text='\n'.join(key+'='+value for key,value in settings.items())+'\n'
    assert p.OZON_SETTINGS==native.KEYS and native.parse_env(text)==settings
    path=tmp_path/'ozon.env';path.write_text(text);path.chmod(0o600)
    (tmp_path/'address-state').mkdir(mode=0o700)
    path=tmp_path/'probe-config.json';path.write_text(json.dumps({'version':1,'proxy':None}));path.chmod(0o600)
    os.environ.update(OZON_EXPECT_CITY='ambient',OZON_PROXY='must-not-inherit',OZON_LOCATION='must-not-inherit')
    calls=[]
    class Reader:
        def __init__(self):
            assert all(os.environ.get(key)==value for key,value in settings.items())
            assert os.environ['OZON_COOKIE_FILE']==str(tmp_path/'ozon-cookies.json')
            assert os.environ['OZON_ADDRESS_STATE_DIR']==str(tmp_path/'address-state')
            assert os.environ['SHOPPING_CONFIG_DIR']==str(tmp_path)
            assert 'OZON_PROXY' not in os.environ and 'OZON_LOCATION' not in os.environ
            assert 'LOCALCART_PROXY' not in os.environ
            self._thread=SimpleNamespace(stop=lambda:calls.append('stop'))
        def search(self,*args):
            calls.append(args);return {'widgetStates':{}}
    monkeypatch.setattr(importlib.import_module('ozon_mcp.client'),'OzonClient',Reader)
    p._perform('ozon','home',tmp_path)
    assert calls==[('молоко',1,'popular',None,None,False),'stop']


@pytest.mark.parametrize('text',[
    'OZON_EXPECT_CITY=X\r\n', 'export OZON_EXPECT_CITY=X', "OZON_EXPECT_CITY='X'",
    'OZON_EXPECT_CITY=X\nOZON_EXPECT_CITY=Y', 'OZON_EXPECT_CITY=X\nOZON_FRESH_ENABLED=yes',
    'OZON_EXPECT_CITY=X\nUNRELATED_TOKEN=SYNTHETIC', 'OZON_EXPECT_CITY= ', 'OZON_EXPECT_CITY=X\x00',
])
def test_ozon_probe_rejects_invalid_settings_without_changing_environment(tmp_path,monkeypatch,text):
    monkeypatch.setattr(os,'environ',dict(os.environ));before=dict(os.environ)
    path=tmp_path/'ozon.env';path.write_text(text);path.chmod(0o600)
    with pytest.raises(mod().ProbeError,match='PROBE_CONFIG_INVALID'):mod()._ozon_environment(tmp_path)
    assert dict(os.environ)==before


def test_ozon_probe_requires_private_saved_settings_and_safe_address_state(tmp_path,monkeypatch):
    p=mod();monkeypatch.setattr(os,'environ',dict(os.environ));os.environ['OZON_EXPECT_CITY']='ambient'
    with pytest.raises(p.ProbeError,match='PROBE_CONFIG_REQUIRED'):p._ozon_environment(tmp_path)
    path=tmp_path/'ozon.env';path.write_text('OZON_EXPECT_CITY=X\n');path.chmod(0o644)
    with pytest.raises(p.ProbeError,match='PROBE_CONFIG_INVALID'):p._ozon_environment(tmp_path)
    path.chmod(0o600);target=tmp_path/'saved.env';path.rename(target);path.symlink_to(target)
    with pytest.raises(p.ProbeError,match='PROBE_CONFIG_INVALID'):p._ozon_environment(tmp_path)
    path.unlink();target.rename(path)
    path.write_text('OZON_EXPECT_CITY=X\nOZON_ADDRESS_SWITCH_ENABLED=1\n')
    with pytest.raises(p.ProbeError,match='PROBE_CONFIG_INVALID'):p._ozon_environment(tmp_path)
    (tmp_path/'address-state').mkdir(mode=0o755)
    with pytest.raises(p.ProbeError,match='PROBE_CONFIG_INVALID'):p._ozon_environment(tmp_path)


@pytest.mark.parametrize('code',['CONFIG_REQUIRED','CONFIG_INVALID'])
def test_reader_configuration_errors_are_not_generic_probe_failures(code):
    assert mod()._error(RuntimeError(code+': private settings omitted'))=='PROBE_'+code


def test_receiver_runs_in_a_real_subprocess_without_http(tmp_path):
    import subprocess,sys
    p=mod();r=req();r['scope']='account'
    source=Path(__file__).resolve().parents[1]/'src'
    result=subprocess.run([sys.executable,'-c',p.RECEIVER,str(source),str(tmp_path)],
                          input=json.dumps(r).encode(),capture_output=True,timeout=5)
    assert result.returncode==0
    reply=json.loads(result.stdout)
    assert p.valid_reply(reply,r) and reply['code']=='PROBE_UNSUPPORTED'


def test_native_host_dispatches_the_new_read_only_operation(tmp_path,monkeypatch):
    import importlib.util
    path=Path(__file__).resolve().parents[1]/'scripts/localcart-wb-native.py'
    spec=importlib.util.spec_from_file_location('probe_native_test',path)
    native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)
    p=mod();r=req();seen=[]
    def handle(message,**kwargs):
        seen.append((message,kwargs));return p.receipt(message,code='PROBE_UNSUPPORTED')
    monkeypatch.setattr(p,'handle',handle)
    reply=native.handle(r,config_path=tmp_path/'target.json')
    assert reply['code']=='PROBE_UNSUPPORTED'
    assert seen==[(r,{'config_path':tmp_path/'target.json'})]
