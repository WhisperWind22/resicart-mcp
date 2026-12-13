"""Shareable diagnostics: real file IO and redirect policy, no live store requests."""
import importlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid

import pytest


def diagnostics():
    assert importlib.util.find_spec('ozon_mcp.diagnostics'), 'structured diagnostic log is missing'
    return importlib.import_module('ozon_mcp.diagnostics')


def test_wb_ssh_denial_is_retained_without_private_error_text():
    d = diagnostics()
    event = d.sanitize_event({'component': 'native', 'event': 'native_result', 'timestamp_ms': 1,
                              'store': 'wildberries', 'operation': 'import_wb',
                              'code': 'WB_SYNC_COMMAND_DENIED', 'imported': False,
                              'stderr': 'SECRET_NEVER_EXPORTED'})
    assert event['code'] == 'WB_SYNC_COMMAND_DENIED'
    assert event['imported'] is False
    assert 'SECRET_NEVER_EXPORTED' not in json.dumps(event)


def test_known_prewrite_import_errors_keep_their_value_free_code():
    from ozon_mcp.store_sessions import IMPORT_ERRORS
    d = diagnostics()
    for code in IMPORT_ERRORS:
        event = d.sanitize_event({'timestamp_ms':1, 'component':'native', 'event':'native_result', 'store':'ozon',
                              'operation':'import_store', 'code':code, 'imported':False})
        assert event['code'] == code


@pytest.mark.parametrize(('code', 'outcome'), [
    ('DIXY_CONTROL_BUSY', 'deferred'),
    ('DIXY_REFRESH_UNFINISHED', 'requires_action'),
    ('DIXY_REFRESH_POLICY_INVALID', 'requires_action'),
    ('DIXY_REFRESH_REQUEST_ID_REQUIRED', 'requires_action'),
    ('HTTP_REQUEST_FAILED', 'requires_action'),
    ('SUCCESS', 'published'),
])
def test_dixy_tick_reason_and_outcome_survive_disk_and_native_export(tmp_path, code, outcome):
    from ozon_mcp.diagnostic_bundle import safe_source
    d = diagnostics()
    assert d.record('control_result', root=tmp_path, component='runtime_control', store='dixy',
                    operation='dixy_refresh_tick', code=code, outcome=outcome,
                    ok=outcome == 'published', error='PRIVATE_EXCEPTION', address='PRIVATE_ADDRESS')
    exported = safe_source(d.read_log(tmp_path))
    [event] = exported['events']
    assert event['code'] == code
    assert event.get('outcome') == outcome
    assert event['ok'] is (outcome == 'published')
    assert 'PRIVATE_' not in json.dumps(exported)


def test_every_dixy_tick_error_has_a_value_free_export_code():
    from ozon_mcp.dixy_auto import _CODES
    d = diagnostics()
    for code in _CODES | {'DIXY_AUTO_FAILED', 'DIXY_REFRESH_FAILED'}:
        event = d.sanitize_event({'timestamp_ms': 1, 'component': 'runtime_control',
                                  'event': 'control_result', 'store': 'dixy',
                                  'operation': 'dixy_refresh_tick', 'code': code})
        assert event['code'] == code


def test_dixy_outcome_is_scoped_and_never_invented_for_legacy_events():
    d = diagnostics()
    base = {'timestamp_ms': 1, 'component': 'runtime_control', 'event': 'control_result',
            'store': 'dixy', 'operation': 'dixy_refresh_tick', 'code': 'FAILED', 'ok': False}
    assert 'outcome' not in d.sanitize_event(base)
    for override in ({'component': 'native'}, {'event': 'native_result'},
                     {'store': 'ozon'}, {'operation': 'reset_cooldown'}):
        assert 'outcome' not in d.sanitize_event({**base, 'outcome': 'deferred', **override})
    for value in ('PRIVATE_STATUS', ['requires_action'], {'state': 'requires_action'}, True, None):
        event = d.sanitize_event({**base, 'code': 'DIXY_PRIVATE_TOKEN', 'outcome': value})
        assert event['code'] == 'UNKNOWN'
        assert 'outcome' not in event
        assert 'PRIVATE' not in json.dumps(event)


def test_url_never_exports_credentials_or_dynamic_segments():
    d = diagnostics()
    value = d.safe_url('https://user:secret@lavka.yandex.ru/showcaptcha/private-token?retpath=secret#private')
    assert value == {'scheme': 'https', 'host': 'lavka.yandex.ru', 'path': '/showcaptcha/:redacted',
                     'query_present': True, 'fragment_present': True}
    assert 'secret' not in json.dumps(value) and 'private' not in json.dumps(value)


@pytest.mark.parametrize('url', ['https://SECRET.evil.test/TOKEN', 'file:///private/key',
    'https://lavka.yandex.ru/%73ecret?token=VALUE', 'https://[broken', None, 'x'*5000])
def test_untrusted_urls_are_value_free(url):
    text = json.dumps(diagnostics().safe_url(url))
    assert all(x not in text for x in ('SECRET', 'TOKEN', 'VALUE', 'private', '%73'))


def test_persistent_log_roundtrip_filters_unknown_fields(tmp_path):
    d = diagnostics()
    assert d.record('redirect', root=tmp_path, store='lavka', component='lavka_redirect',
                    status=302, method='GET', code='FOLLOW', source='https://lavka.yandex.ru/',
                    target='https://lavka.yandex.ru/213/search?token=secret', hop=1,
                    cookie='secret-cookie', error='secret-exception')
    exported = d.read_log(tmp_path)
    assert exported['status'] == 'ok' and len(exported['events']) == 1
    event = exported['events'][0]
    assert event['status'] == 302 and event['target']['path'] == '/:redacted/search'
    assert 'secret' not in json.dumps(exported)
    assert (tmp_path/'diagnostics/events.jsonl').stat().st_mode & 0o077 == 0


def test_native_probe_success_keeps_request_identity_and_typed_classification(tmp_path, monkeypatch):
    d = diagnostics()
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    request_id = '12345678-1234-4234-8234-123456789abc'
    message = {'version': 1, 'operation': 'probe_store', 'request_id': request_id,
               'store': 'ozon', 'scope': 'catalog', 'context_id': 'home'}
    d.native_result(message, {'ok': True, 'code': 'PROBE_OK', 'request_id': request_id})
    [event] = d.read_log(tmp_path)['events']
    assert event['operation'] == 'probe_store'
    assert event['code'] == 'PROBE_OK' and event['ok'] is True and event['imported'] is None
    assert event['request_id'] == request_id
    from ozon_mcp.diagnostic_bundle import safe_source
    [exported] = safe_source(d.read_log(tmp_path))['events']
    assert exported == event


def test_probe_result_enum_is_complete_without_allowing_arbitrary_error_text():
    from ozon_mcp.session_probe import CODES
    d = diagnostics()
    for code in CODES:
        event = d.sanitize_event({'component': 'native', 'event': 'native_result', 'timestamp_ms': 1,
                                 'operation': 'probe_store', 'code': code})
        assert event['operation'] == 'probe_store' and event['code'] == code
    event = d.sanitize_event({'component': 'native', 'event': 'native_result', 'timestamp_ms': 1,
                             'operation': 'probe_secret', 'code': 'PROBE_COOKIE_VALUE_SECRET'})
    assert event['operation'] == 'unknown' and event['code'] == 'UNKNOWN'
    assert 'SECRET' not in json.dumps(event)


@pytest.mark.parametrize('value', [None, True, 42, 'secret-cookie', '12345678123442348234123456789abc',
                                  '12345678-1234-4234-8234-123456789ABC',
                                  '12345678-1234-4234-8234-123456789abc\n'])
def test_diagnostic_request_id_is_only_a_canonical_uuid(value):
    d = diagnostics()
    event = d.sanitize_event({'component': 'native', 'event': 'native_result', 'timestamp_ms': 1,
                             'operation': 'import_store', 'code': 'SUCCESS', 'request_id': value})
    assert 'request_id' not in event


def test_sanitizer_preserves_canonical_request_uuid_for_existing_import_event():
    value = '12345678-1234-4234-8234-123456789abc'
    event = diagnostics().sanitize_event({'component': 'native', 'event': 'native_result', 'timestamp_ms': 1,
                                         'operation': 'import_store', 'code': 'SUCCESS', 'request_id': value})
    assert event.get('request_id') == value


def test_collecting_diagnostics_does_not_log_itself_even_with_request_uuid(tmp_path, monkeypatch):
    d = diagnostics()
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    d.native_result({'operation': 'collect_diagnostics', 'request_id': str(uuid.uuid4())},
                    {'ok': True, 'code': 'DIAGNOSTICS_COLLECTED'})
    assert d.read_log(tmp_path)['status'] == 'missing'


def test_no_logs_is_not_reported_as_healthy(tmp_path):
    assert diagnostics().read_log(tmp_path)['status'] == 'missing'
    assert list(tmp_path.iterdir()) == []  # collection is read-only


def test_persistent_events_survive_other_process(tmp_path):
    d = diagnostics()
    d.record('cooldown_started', root=tmp_path, component='store_gate', store='lavka', code='HTTP_429', seconds=900)
    result = subprocess.run([sys.executable, '-c',
        'from ozon_mcp.diagnostics import read_log; import json,sys; print(json.dumps(read_log(sys.argv[1])))', str(tmp_path)],
        capture_output=True, check=True, env={**os.environ, 'PYTHONPATH': str(Path(__file__).resolve().parents[1]/'src')})
    assert json.loads(result.stdout)['events'][0]['code'] == 'HTTP_429'


def test_bounded_rotation_and_explicit_truncation(tmp_path, monkeypatch):
    d = diagnostics()
    monkeypatch.setattr(d, 'MAX_EVENTS', 5)
    monkeypatch.setattr(d, 'EXPORT_EVENTS', 3)
    for n in range(12):
        d.record('redirect', root=tmp_path, component='lavka_redirect', store='lavka', status=302, hop=n, code='FOLLOW')
    result = d.read_log(tmp_path)
    assert [e['hop'] for e in result['events']] == [9,10,11]
    assert result['truncated'] is True
    assert len((tmp_path/'diagnostics/events.jsonl').read_text().splitlines()) == 5


def test_unreadable_and_symlink_logs_do_not_break_requests(tmp_path):
    d = diagnostics()
    external = tmp_path/'outside'; external.mkdir()
    (tmp_path/'diagnostics').symlink_to(external, target_is_directory=True)
    assert d.record('redirect', root=tmp_path, component='lavka_redirect') is False
    assert d.read_log(tmp_path)['status'] == 'unavailable'
    assert list(external.iterdir()) == []


def test_export_resanitizes_disk_data(tmp_path):
    d = diagnostics()
    d.record('redirect', root=tmp_path, component='lavka_redirect', code='FOLLOW')
    file = tmp_path/'diagnostics/events.jsonl'
    row = json.loads(file.read_text())
    row.update(cookie='PRIVATE', code='PRIVATE', target={'host':'PRIVATE','path':'PRIVATE', 'query':'PRIVATE'})
    file.write_text(json.dumps(row)+'\nNOT JSON PRIVATE\n')
    result = d.read_log(tmp_path)
    assert result['status'] == 'partial' and 'PRIVATE' not in json.dumps(result)


def test_logging_lock_never_blocks_request(tmp_path):
    import fcntl
    import time
    d = diagnostics()
    d.record('redirect', root=tmp_path, component='lavka_redirect')
    with (tmp_path/'diagnostics/events.jsonl').open('r+b') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        started = time.monotonic()
        assert d.record('redirect', root=tmp_path, component='lavka_redirect') is False
        assert time.monotonic() - started < 0.75
        started = time.monotonic()
        assert d.read_log(tmp_path)['status'] == 'busy'
        assert time.monotonic() - started < 0.1


@pytest.mark.parametrize('lock_kind', ['reader', 'writer'])
def test_brief_concurrent_log_lock_does_not_discard_import_event(tmp_path, lock_kind):
    import fcntl
    import threading
    import time
    d = diagnostics()
    assert d.record('native_result', root=tmp_path, component='native', store='ozon',
                    operation='import_store', code='SUCCESS')
    held = threading.Event()
    def export():
        with (tmp_path/'diagnostics/events.jsonl').open('rb') as stream:
            fcntl.flock(stream, fcntl.LOCK_SH if lock_kind == 'reader' else fcntl.LOCK_EX)
            held.set()
            time.sleep(0.05)
    reader = threading.Thread(target=export)
    reader.start()
    try:
        assert held.wait(1)
        request_id = str(uuid.uuid4())
        assert d.record('native_result', root=tmp_path, component='native', store='lavka',
                        operation='import_store', code='SUCCESS', imported=True, request_id=request_id)
    finally:
        reader.join(timeout=1)
    rows = d.read_log(tmp_path)['events']
    assert len(rows) == 2
    assert rows[-1]['request_id'] == request_id and rows[-1]['imported'] is True


def test_redirect_policy_records_allowed_and_denied_without_changing_behavior(tmp_path, monkeypatch):
    d = diagnostics()
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    from ozon_mcp.lavka_redirects import next_url, RedirectError
    current='https://lavka.yandex.ru/'
    assert next_url(current, '/213/search?token=secret', 302, method='GET', bootstrap=True, read_only=True,
                    seen={current}) == 'https://lavka.yandex.ru/213/search?token=secret'
    with pytest.raises(RedirectError, match='CHALLENGE_REQUIRED'):
        next_url(current, '/showcaptcha?key=secret', 302, method='GET', bootstrap=True, read_only=True, seen={current})
    rows = d.read_log(tmp_path)['events']
    assert [r['code'] for r in rows] == ['FOLLOW','CHALLENGE_REQUIRED']
    assert 'secret' not in json.dumps(rows)


def test_collect_request_rejects_paths_and_unknown_fields():
    assert importlib.util.find_spec('ozon_mcp.diagnostic_bundle'), 'native diagnostic collector is missing'
    from ozon_mcp.diagnostic_bundle import handle
    result = handle({'version':1,'operation':'collect_diagnostics','request_id':str(uuid.uuid4()),'path':'/etc/passwd'})
    assert result['ok'] is False and result['code'] == 'DIAGNOSTICS_REQUEST_INVALID'


def test_native_collection_keeps_local_log_when_remote_unavailable(tmp_path, monkeypatch):
    d = diagnostics()
    from ozon_mcp import diagnostic_bundle as b
    d.record('native_result', root=tmp_path, component='native', operation='import_store', code='SUCCESS')
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    monkeypatch.setattr(b, '_target', lambda path: (_ for _ in ()).throw(ValueError('PRIVATE')))
    result = b.handle({'version':1,'operation':'collect_diagnostics','request_id':str(uuid.uuid4())})
    assert result['ok'] is True
    assert result['sources']['helper']['status'] == 'ok'
    assert result['sources']['server']['status'] == 'unavailable'
    assert 'PRIVATE' not in json.dumps(result)


@pytest.mark.skipif(os.getuid() == 0, reason='production launcher requires a non-root user')
@pytest.mark.skipif(sys.platform != 'linux', reason='Launcher requires Linux Bash and GNU utilities')
def test_container_mounts_only_private_diagnostic_directory_rw(tmp_path):
    bin_dir=tmp_path/'bin'; bin_dir.mkdir()
    podman=bin_dir/'podman'
    podman.write_text('#!/bin/sh\ncase "$*" in *Security.Rootless*) echo true;; *CgroupsVersion*) echo v2;; *"image exists"*) exit 0;; *) printf "%s\\n" "$@";; esac\n')
    podman.chmod(0o755)
    result=subprocess.run(['bash', str(Path(__file__).resolve().parents[1]/'scripts/ozon-mcp-http'), 'addressed'],
        env={**os.environ,'PATH':str(bin_dir)+':'+os.environ['PATH'],'XDG_CONFIG_HOME':str(tmp_path/'config')},
        capture_output=True,text=True,check=True)
    args=result.stdout.splitlines()
    root=tmp_path/'config/ozon-mcp'
    assert str(root/'diagnostics')+':/run/localcart-diagnostics:rw' in args
    assert 'LOCALCART_DIAGNOSTICS_DIR=/run/localcart-diagnostics' in args
    assert str(root/'runtime-control')+':/run/localcart-control:ro' in args
    assert root.joinpath('diagnostics').stat().st_mode & 0o077 == 0
    assert not any(v == str(root)+':/run/shopping:rw' for v in args)


def test_native_outcome_logs_store_and_does_not_call_failed_import_success(tmp_path, monkeypatch):
    d = diagnostics()
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    d.native_result({'operation':'import_store','snapshot':{'store':'lavka','cookies':['SECRET']}},
                    {'imported':False,'live_verified':False})
    event=d.read_log(tmp_path)['events'][0]
    assert event['store']=='lavka'
    assert event['code']=='FAILED'
    assert 'SECRET' not in json.dumps(event)


def test_real_local_receiver_returns_correlated_events_without_mutation(tmp_path, monkeypatch):
    from ozon_mcp import diagnostic_bundle as b
    d=diagnostics()
    helper=tmp_path/'helper';server=tmp_path/'server'
    d.record('native_result',root=helper,component='native',operation='import_store',code='SUCCESS')
    d.record('redirect',root=server,component='lavka_redirect',code='CHALLENGE_REQUIRED',store='lavka',
             status=302,target='https://lavka.yandex.ru/showcaptcha?secret=PRIVATE')
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(helper))
    monkeypatch.setenv('OPENAI_API_KEY','PRIVATE')
    monkeypatch.setattr(b,'_target',lambda _: {'transport':'local','python':sys.executable,
        'source_dir':str(Path(__file__).resolve().parents[1]/'src'),'config_dir':str(server)})
    before={p:p.read_bytes() for p in tmp_path.rglob('*.jsonl')}
    result=b.handle({'version':1,'operation':'collect_diagnostics','request_id':str(uuid.uuid4())})
    assert result['code']=='DIAGNOSTICS_COLLECTED'
    assert result['sources']['server']['events'][0]['code']=='CHALLENGE_REQUIRED'
    assert 'PRIVATE' not in json.dumps(result)
    assert before=={p:p.read_bytes() for p in tmp_path.rglob('*.jsonl')}


@pytest.mark.parametrize('kind', ['timeout','oversized','wrong_id','failed','invalid_json'])
def test_remote_failures_preserve_local_metadata(tmp_path,monkeypatch,kind):
    from types import SimpleNamespace
    from ozon_mcp import diagnostic_bundle as b
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))
    monkeypatch.setattr(b,'_target',lambda _: {'transport':'ssh','ssh_host':'fixture',
        'python':'/usr/bin/python3','source_dir':'/trusted/src','config_dir':'/trusted/config'})
    message={'version':1,'operation':'collect_diagnostics','request_id':str(uuid.uuid4())}
    def runner(command,**kwargs):
        assert command[:3]==['ssh','-T','-o'] and 'StrictHostKeyChecking=yes' in command
        assert kwargs['timeout']==20 and 'OPENAI_API_KEY' not in kwargs['env']
        if kind=='timeout':raise subprocess.TimeoutExpired(command,20,stderr='PRIVATE')
        raw= b'PRIVATE' if kind=='invalid_json' else b'x'*(b.MAX_REPLY+1) if kind=='oversized' else json.dumps(
            {**message,'request_id':str(uuid.uuid4()),'source':{'status':'ok','events':[]}}).encode()
        return SimpleNamespace(returncode=2 if kind=='failed' else 0,stdout=raw)
    result=b.handle(message,runner=runner)
    assert result['code']=='DIAGNOSTICS_PARTIAL'
    assert result['sources']['server']['status'] in {'timeout','invalid','unavailable'}
    assert 'PRIVATE' not in json.dumps(result)


def load_native():
    path=Path(__file__).resolve().parents[1]/'scripts/localcart-wb-native.py'
    spec=importlib.util.spec_from_file_location('fixture_native_receiver',path)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    return module


def test_native_framing_origin_and_collection_are_read_only(tmp_path,monkeypatch):
    from io import BytesIO
    from ozon_mcp import diagnostic_bundle as b
    d=diagnostics();native=load_native();extension='a'*32
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))
    monkeypatch.setattr(b,'_target',lambda _: (_ for _ in ()).throw(ValueError()))
    message={'version':1,'operation':'collect_diagnostics','request_id':str(uuid.uuid4())}
    request=BytesIO();native.write_message(request,message);request.seek(0)
    output=BytesIO()
    assert native.serve(extension,'chrome-extension://'+extension+'/',request,output)==0
    output.seek(0);result=native.read_message(output)
    assert result['request_id']==message['request_id'] and result['code']=='DIAGNOSTICS_PARTIAL'
    assert list(tmp_path.iterdir())==[]
    request.seek(0);output=BytesIO()
    assert native.serve(extension,'https://evil.test/',request,output)==2
    assert request.tell()==0 and list(tmp_path.iterdir())==[]


@pytest.mark.parametrize('kind',['permissions','symlink','hardlink','fifo'])
def test_unsafe_log_files_are_not_read_or_written(tmp_path,kind):
    d=diagnostics();folder=tmp_path/'diagnostics';folder.mkdir(mode=0o700)
    path=folder/'events.jsonl'
    if kind=='fifo':os.mkfifo(path,0o600)
    elif kind=='symlink':path.symlink_to(tmp_path/'private')
    elif kind=='hardlink':
        original=tmp_path/'private';original.write_text('PRIVATE');original.chmod(0o600);os.link(original,path)
    else:path.write_text('PRIVATE');path.chmod(0o644)
    assert d.read_log(tmp_path)['status']=='unavailable'
    assert d.record('redirect',root=tmp_path,component='lavka_redirect') is False
    if kind=='hardlink':assert original.read_text()=='PRIVATE'


def test_redirect_logging_failure_keeps_original_policy_result(monkeypatch):
    d=diagnostics()
    from ozon_mcp.lavka_redirects import next_url,RedirectError
    monkeypatch.setattr(d,'record',lambda *a,**k: (_ for _ in ()).throw(OSError('full disk')))
    current='https://lavka.yandex.ru/'
    kwargs={'method':'GET','bootstrap':True,'read_only':True,'seen':{current}}
    assert next_url(current,'/supermarket',302,**kwargs)==current+'supermarket'
    with pytest.raises(RedirectError,match='LAVKA_REDIRECT_DENIED'):
        next_url(current,'https://evil.test/private',302,**kwargs)


def test_gate_records_real_cooldown_without_changing_refusal(tmp_path,monkeypatch):
    # This focused test isolates the unchanged reset-generation and error dependencies.
    # The gate logic and persistent diagnostic storage are the real production modules.
    from types import ModuleType
    reset=ModuleType('ozon_mcp.cooldown_reset');reset.generation=lambda _: None
    grocery=ModuleType('ozon_mcp.grocery')
    class StoreError(ValueError):pass
    grocery.StoreError=StoreError
    monkeypatch.setitem(sys.modules,reset.__name__,reset)
    monkeypatch.setitem(sys.modules,grocery.__name__,grocery)
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))
    path=Path(__file__).resolve().parents[1]/'src/ozon_mcp/store_gate.py'
    spec=importlib.util.spec_from_file_location('ozon_mcp._diagnostics_gate_test',path)
    gate=importlib.util.module_from_spec(spec);spec.loader.exec_module(gate)
    gate.refuse('lavka','HTTP_429','1200')
    with pytest.raises(StoreError,match='STORE_COOLDOWN:lavka'):
        gate.check('lavka')
    rows=diagnostics().read_log(tmp_path)['events']
    assert [r['event'] for r in rows]==['cooldown_started','cooldown_blocked']
    assert all(r['code']=='HTTP_429' for r in rows)
    assert rows[0]['seconds']==1200


@pytest.mark.parametrize('store',['kuper','samokat'])
@pytest.mark.parametrize('recovering',[False,True])
def test_browser_native_diagnostics_preserve_operation_store_and_uuid(tmp_path,store,recovering):
    from ozon_mcp import diagnostics
    operation=f'{store}_browser_catalog_receipt' if recovering else f'import_{store}_browser_catalog'
    rid='12345678-1234-4234-8234-123456789abc'
    message={'version':1,'operation':operation,'request_id':rid,'context_id':'home'}
    if operation.startswith('import_'):
        message['snapshot']={'store':store,'items':[{'name':'PRIVATE_PRODUCT'}]}
    result={'imported':True,'live_verified':False,'store':store}
    diagnostics.native_result(message,result,root=tmp_path)
    [event]=diagnostics.read_log(root=tmp_path)['events']
    assert event['operation']==operation and event['store']==store and event['request_id']==rid
    assert event['code']=='SUCCESS' and event['imported'] is True
    assert 'PRIVATE_PRODUCT' not in str(event) and 'snapshot' not in event


def test_kuper_recovery_rejection_diagnostics_need_no_snapshot_or_result_store(tmp_path):
    from ozon_mcp import diagnostics
    diagnostics.native_result({'operation':'kuper_browser_catalog_receipt'},
        {'imported':False,'error':'BROWSER_CATALOG_RECEIPT_UNCONFIRMED'},root=tmp_path)
    [event]=diagnostics.read_log(root=tmp_path)['events']
    assert event['operation']=='kuper_browser_catalog_receipt' and event['store']=='kuper'
    assert event['imported'] is False


@pytest.mark.parametrize('code',['BROWSER_CATALOG_RECEIPT_UNCONFIRMED','BROWSER_CATALOG_INVALID'])
def test_finite_browser_catalogue_failures_keep_code_and_request_identity(tmp_path,code):
    from ozon_mcp import diagnostics
    rid='12345678-1234-4234-8234-123456789abc'
    diagnostics.native_result({'operation':'kuper_browser_catalog_receipt','request_id':rid},
        {'imported':False,'error':code},root=tmp_path)
    [event]=diagnostics.read_log(root=tmp_path)['events']
    assert event['code']==code and event['request_id']==rid
    assert event['store']=='kuper' and event['operation']=='kuper_browser_catalog_receipt'
    assert event['imported'] is False


def test_arbitrary_browser_failure_text_remains_unknown_without_leak(tmp_path):
    from ozon_mcp import diagnostics
    diagnostics.native_result({'operation':'kuper_browser_catalog_receipt'},
        {'imported':False,'error':'PRIVATE_TOKEN=secret'},root=tmp_path)
    [event]=diagnostics.read_log(root=tmp_path)['events']
    assert event['code']=='UNKNOWN' and 'PRIVATE' not in json.dumps(event) and 'secret' not in json.dumps(event)

@pytest.mark.parametrize('operation,code',[
 ('catalog_guard_reserve','GUARD_PREPARED'),('catalog_guard_reconcile','FENCE_CLEAR'),
 ('catalog_guard_import','BROWSER_CATALOG_FENCE_PENDING'),('catalog_guard_import','BROWSER_CATALOG_FENCE_UNAVAILABLE'),
 ('import_browser_catalog','BROWSER_CATALOG_GUARD_REQUIRED')])
def test_guard_diagnostic_allowlist_preserves_only_metadata(operation,code):
    d=diagnostics();row=d.sanitize_event({'component':'native','event':'native_result','timestamp_ms':1,
      'store':'wildberries','operation':operation,'code':code,'imported':False,'ticket':'PRIVATE_TICKET','snapshot':'PRIVATE_SNAPSHOT'})
    assert row['operation']==operation and row['code']==code
    assert 'PRIVATE' not in json.dumps(row)
