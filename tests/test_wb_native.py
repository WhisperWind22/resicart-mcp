import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import struct
import sys
import time
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), ROOT / 'scripts' / (name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module
native = load('localcart-wb-native')
installer = load('install-wb-native')
ID = 'a' * 32
ORIGIN = f'chrome-extension://{ID}/'


def message():
    return {'version': 1, 'operation': 'import_wb', 'request_id': '0616ea90-c7f9-417c-bdb5-32fbce10b803',
            'context_id': 'home', 'snapshot': {'captured_at': time.time()-10, 'secret': 'private-fixture'}}


def frame(value):
    raw = json.dumps(value).encode(); return struct.pack('=I', len(raw)) + raw


def fixture_sync(callback=None):
    return SimpleNamespace(MAX_CAPTURE=512*1024, normalize_capture=lambda *args: None,
                           encode=lambda data: json.dumps(data).encode(),
                           sync_capture=callback or (lambda *args, **kwargs: {'imported': True, 'live_verified': False,
                              'reload_strategy': 'new_reader_per_request', 'auth_context_valid': True}))


def test_success_framing_origin_bound_receipt_and_private_cleanup():
    request = message(); seen = []
    def sync(path, **kwargs):
        seen.append(path)
        assert path.stat().st_mode & 0o777 == 0o600
        assert path.parent.stat().st_mode & 0o777 == 0o700
        assert json.loads(path.read_bytes()) == request['snapshot']
        assert kwargs == {'context': 'home'}
        return {'imported': True, 'live_verified': False, 'reload_strategy': 'new_reader_per_request', 'auth_context_valid': True}
    output = io.BytesIO()
    assert native.serve(ID, ORIGIN, io.BytesIO(frame(request)), output, fixture_sync(sync)) == 0
    result = native.read_message(io.BytesIO(output.getvalue()))
    assert result['request_id'] == request['request_id'] and result['captured_at'] == request['snapshot']['captured_at']
    assert result['imported'] is True and result['live_verified'] is False
    assert b'private-fixture' not in output.getvalue()
    assert not seen[0].exists() and not seen[0].parent.exists()


def test_wrong_origin_never_reads_input():
    class NoRead:
        def read(self, *args): pytest.fail('must reject before input')
    out = io.BytesIO()
    assert native.serve(ID, 'chrome-extension://' + 'b'*32 + '/', NoRead(), out) == 2
    assert native.read_message(io.BytesIO(out.getvalue()))['error'] == 'WB_NATIVE_ORIGIN_DENIED'


@pytest.mark.parametrize('raw', [b'', b'abc', struct.pack('=I', 0), struct.pack('=I', native.MAX_MESSAGE+1),
                                 struct.pack('=I', 10)+b'{}', struct.pack('=I', 4)+b'nope',
                                 struct.pack('=I', 13)+b'{"a":1,"a":2}'])
def test_bad_framing_is_bounded_and_redacted(raw):
    out=io.BytesIO();assert native.serve(ID, ORIGIN, io.BytesIO(raw), out) == 2
    assert native.read_message(io.BytesIO(out.getvalue()))['error'] == 'WB_NATIVE_MESSAGE_INVALID'


@pytest.mark.parametrize('change', [{'operation':'exec'}, {'host':'evil'}, {'context_id':'../x'},
                                    {'request_id':'invalid-secret'}, {'version':True}])
def test_schema_rejects_before_sync(change):
    value=message(); value.update(change)
    result=native.handle(value, fixture_sync(lambda *a, **k: pytest.fail('no sync')))
    assert result['imported'] is False and 'error' in result
    assert 'invalid-secret' not in json.dumps(result)


def test_unknown_outcome_no_retry_and_cleans_temp():
    seen=[]
    def sync(path, **kwargs):
        seen.append(path); raise OSError('credentials-must-not-leak')
    result=native.handle(message(), fixture_sync(sync))
    assert result['imported'] is None and result['error']=='WB_SYNC_OUTCOME_UNKNOWN'
    assert len(seen)==1 and not seen[0].exists()
    assert 'credentials' not in json.dumps(result)


def test_partial_unknown_receipt_preserved():
    result=native.handle(message(),fixture_sync(lambda *a, **k: {'imported':None,'live_verified':False,'error':'WB_REMOTE_IMPORT_FAILED'}))
    assert result['imported'] is None and result['error']=='WB_REMOTE_IMPORT_FAILED'


def test_unexpected_receipt_cannot_echo_credentials():
    result=native.handle(message(),fixture_sync(lambda *a, **k: {'imported':True,'live_verified':False,'secret':'private'}))
    assert result['imported'] is None and result['error']=='WB_NATIVE_INVALID_RECEIPT'
    assert 'private' not in json.dumps(result)


@pytest.mark.parametrize('platform,relative',[('darwin','Library/Application Support/Google/Chrome/NativeMessagingHosts'),
                                            ('linux','.config/google-chrome/NativeMessagingHosts')])
def test_installer_exact_origin_private_files_and_idempotence(tmp_path,platform,relative):
    result=installer.install(ID,home=tmp_path,platform=platform)
    assert result['installed'] is True
    p=tmp_path/relative/(installer.HOST+'.json');data=json.loads(p.read_text())
    assert data['allowed_origins']==[ORIGIN] and p.stat().st_mode & 0o777 == 0o600
    launcher=Path(data['path']);assert launcher.stat().st_mode & 0o777 == 0o700
    args=shlex.split(launcher.read_text().splitlines()[1])
    assert args[0]=='exec' and args[-3:]==['--extension-id',ID,'$@']
    assert installer.install(ID,home=tmp_path,platform=platform)==result
    with pytest.raises(ValueError):installer.install('b'*32,home=tmp_path,platform=platform)
    assert json.loads(p.read_text())==data


def test_installer_refuses_symlink_without_touching_target(tmp_path):
    target=tmp_path/'outside';target.mkdir()
    (tmp_path/'.local').symlink_to(target,target_is_directory=True)
    with pytest.raises(ValueError):installer.install(ID,home=tmp_path,platform='linux')
    assert not list(target.iterdir())


def test_installer_quotes_paths_with_spaces(tmp_path):
    home=tmp_path/'user name';home.mkdir()
    interpreter=tmp_path/'python executable';interpreter.write_text('fixture')
    installer.install(ID,home=home,platform='linux',python=interpreter)
    launcher=home/'.local/share/localcart/native-host'/installer.HOST
    assert shlex.split(launcher.read_text().splitlines()[1])[1]==str(interpreter)


def test_incomplete_success_receipt_is_unknown():
    result=native.handle(message(),fixture_sync(lambda *a, **k: {'imported':False,'live_verified':False}))
    assert result['imported'] is None and result['error']=='WB_NATIVE_INVALID_RECEIPT'


def test_installer_refuses_existing_foreign_launcher(tmp_path):
    launcher=tmp_path/'.local/share/localcart/native-host'/installer.HOST
    launcher.parent.mkdir(parents=True);launcher.write_text('foreign');launcher.chmod(0o700)
    with pytest.raises(ValueError):installer.install(ID,home=tmp_path,platform='linux')
    assert launcher.read_text()=='foreign'


def test_real_host_process_emits_one_frame_and_no_raw_error():
    import subprocess
    request=message();request['operation']='bad-private-value'
    process=subprocess.run([sys.executable,str(ROOT/'scripts/localcart-wb-native.py'),
                            '--extension-id',ID,ORIGIN], input=frame(request),capture_output=True)
    assert process.returncode==2 and process.stderr==b''
    source=io.BytesIO(process.stdout);response=native.read_message(source)
    assert response['error']=='WB_NATIVE_INVALID_REQUEST' and source.read()==b''
    assert b'bad-private-value' not in process.stdout


def test_real_sync_accepts_private_capture_under_symlinked_temp_root(monkeypatch, tmp_path):
    sync = load('localcart-wb-sync')
    root = tmp_path / 'real-temp'; root.mkdir()
    alias = tmp_path / 'temp-alias'; alias.symlink_to(root, target_is_directory=True)
    monkeypatch.setattr(native.tempfile, 'gettempdir', lambda: str(alias))
    seen = []
    success = {'imported': True, 'live_verified': False, 'auth_context_valid': True,
               'reload_strategy': 'new_reader_per_request'}
    def run(command, **kwargs):
        seen.append(json.loads(kwargs['input']))
        return SimpleNamespace(returncode=0, stdout=json.dumps(success).encode())
    monkeypatch.setattr(sync.subprocess, 'run', run)
    request = message()
    request['snapshot'] = {'version': 1, 'store': 'wildberries', 'captured_at': time.time()-10,
        'source_path': '/__internal/search/exactmatch/ru/common/v18/search',
        'status': 200, 'content_type': 'application/json', 'dest': '-1',
        'headers': {'authorization': 'Bearer fixture-not-real', 'deviceid': 'fixture-device',
                    'x-userid': '123456', 'x-spa-version': '1.2.3',
                    'user-agent': 'Fixture Browser', 'cookie': 'fixture_cookie=private-fixture'}}
    config_path = tmp_path.resolve() / 'target.json'
    config_path.write_text(json.dumps({'version': 1, 'transport': 'ssh', 'ssh_host': 'test-server',
        'python': '/opt/test/bin/python', 'source_dir': '/opt/test/src',
        'config_dir': '/srv/test/config', 'state_dir': '/srv/test/state'}))
    config_path.chmod(0o600)
    result = native.handle(request, sync, config_path=config_path)
    assert result['imported'] is True and result['auth_context_valid'] is True
    assert seen == [request['snapshot']]
    assert list(root.iterdir()) == []


def test_pinned_target_config_never_comes_from_browser_message(tmp_path):
    config = tmp_path.resolve() / 'target.json'
    seen = []
    def callback(path, **kwargs):
        seen.append(kwargs)
        return {'imported': True, 'live_verified': False,
                'reload_strategy': 'new_reader_per_request', 'auth_context_valid': True}
    out = io.BytesIO()
    assert native.serve(ID, ORIGIN, io.BytesIO(frame(message())), out,
                        fixture_sync(callback), config_path=config) == 0
    assert seen == [{'context': 'home', 'config_path': config}]
    request = message(); request['config_path'] = str(config)
    assert native.handle(request, fixture_sync(callback))['error'] == 'WB_NATIVE_INVALID_REQUEST'
    assert len(seen) == 1


def test_installer_pins_private_target_with_quoted_path(tmp_path):
    home = tmp_path.resolve() / 'user home'; home.mkdir()
    config = home / 'target connection.json'; config.write_text('{}'); config.chmod(0o600)
    installer.install(ID, home=home, platform='linux', target_config=config)
    launcher = home / '.local/share/localcart/native-host' / installer.HOST
    args = shlex.split(launcher.read_text().splitlines()[1])
    assert args[-5:] == ['--extension-id', ID, '--target-config', str(config), '$@']


@pytest.mark.parametrize('kind', ['relative', 'public', 'symlink', 'git'])
def test_installer_rejects_unsafe_target_config(tmp_path, kind):
    home = tmp_path.resolve() / 'user home'; home.mkdir()
    config = home / 'target.json'; config.write_text('{}'); config.chmod(0o600)
    if kind == 'relative': config = Path('target.json')
    elif kind == 'public': config.chmod(0o644)
    elif kind == 'symlink':
        alias = home / 'alias'; alias.symlink_to(config); config = alias
    else: (home / '.git').mkdir()
    with pytest.raises(ValueError):
        installer.install(ID, home=home, platform='linux', target_config=config)


@pytest.mark.parametrize('operation',['import_kuper_browser_catalog','kuper_browser_catalog_receipt'])
def test_kuper_catalogue_routes_original_request_uuid_to_existing_dispatch(monkeypatch,operation):
    from ozon_mcp import browser_catalog
    seen=[]
    request={'version':1,'operation':operation,'request_id':'12345678-1234-4234-8234-123456789abc',
             'context_id':'home',**({'capture_id':'12345678-1234-4234-8234-123456789abc'}
                if operation.endswith('receipt') else {'snapshot':{'version':2,'store':'kuper','context_id':'home','incognito':False}})}
    expected={'version':1,'request_id':request['request_id'],'imported':False,'live_verified':False,'error':'BROWSER_CATALOG_INVALID'}
    def dispatch(message,**kwargs):seen.append((message,kwargs));return expected
    monkeypatch.setattr(browser_catalog,'handle',dispatch)
    assert native.handle(request,config_path='paired-config')==expected
    assert seen==[(request,{'config_path':'paired-config'})]


def test_kuper_framed_native_roundtrip_keeps_outer_request_identity(monkeypatch):
    from ozon_mcp import browser_catalog,diagnostics
    request={'version':1,'operation':'kuper_browser_catalog_receipt','request_id':'12345678-1234-4234-8234-123456789abc',
             'context_id':'home','capture_id':'00000000-0000-4000-8000-000000000001'}
    expected={'version':1,'request_id':request['request_id'],'store':'kuper','context_id':'home',
              'capture_id':request['capture_id'],'imported':True,'live_verified':False}
    seen=[]
    monkeypatch.setattr(browser_catalog,'handle',lambda message,**kw:seen.append(message) or expected)
    monkeypatch.setattr(diagnostics,'native_result',lambda *a,**k:None)
    output=io.BytesIO()
    assert native.serve(ID,ORIGIN,io.BytesIO(frame(request)),output)==0
    output.seek(0)
    assert native.read_message(output)==expected and seen==[request]

def test_legacy_fashion_catalog_imports_fail_closed_before_effect():
    import uuid
    for operation in ('import_browser_catalog','import_wb_browser_catalog'):
        value={'operation':operation,'request_id':str(uuid.uuid4())}
        result=native.handle(value)
        assert result['error']=='BROWSER_CATALOG_GUARD_REQUIRED' and result['imported'] is False

def test_guarded_catalog_request_routes_to_private_broker(monkeypatch):
    from ozon_mcp import catalog_guard
    seen=[]
    monkeypatch.setattr(catalog_guard,'handle',lambda message,config_path=None:seen.append((message,config_path)) or {'marker':'fixture'})
    value={'operation':'catalog_guard_reconcile'}
    assert native.handle(value,config_path='paired-config')=={'marker':'fixture'}
    assert seen==[(value,'paired-config')]
