"""Catalog pairing cannot turn the native receiver SSH key into a shell."""
import ast
import importlib.util
import json
from pathlib import Path
import shlex

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('session_ssh', ROOT/'scripts/localcart-session-ssh.py')
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


def literal(relative, name):
    module = ast.parse((ROOT/relative).read_bytes())
    return next(node.value.value for node in module.body if isinstance(node, ast.Assign)
                and isinstance(node.targets[0], ast.Name) and node.targets[0].id == name)


def command(kind, version='1'):
    source, name = gateway.RECEIVERS[kind]
    tail = ['home', gateway.SOURCE, gateway.CONFIG, gateway.STATE] if kind == 'wb' else [gateway.SOURCE, gateway.CONFIG]
    if kind == 'refresh_status':tail.append(version)
    return shlex.join([*gateway.PREFIX, literal(source, name), *tail])


@pytest.mark.parametrize('kind', gateway.RECEIVERS)
def test_exact_installed_receivers_only(kind):
    accepted, argv = gateway.authorize_command(command(kind), literal=literal)
    assert accepted == kind
    assert argv[:7] == ['/usr/sbin/runuser', '-u', 'localcart', '--', gateway.PYTHON, '-I', '-B']
    assert argv[8] == literal(*gateway.RECEIVERS[kind])


@pytest.mark.parametrize('change', [
    lambda args: ['sh', '-c', shlex.join(args)],
    lambda args: args+[';', 'id'],
    lambda args: [*args[:6], 'print("untrusted")', *args[7:]],
    lambda args: [*args[:6], args[6]+'\nimport os;os.system("id")', *args[7:]],
    lambda args: [*args[:2], 'root', *args[3:]],
    lambda args: [*args[:-1], '/tmp/attacker'],
    lambda args: [*args[:4], '/usr/bin/python3', *args[5:]],
    lambda args: args[4:],
])
def test_changed_command_never_executes(change):
    args = shlex.split(command('store'))
    with pytest.raises(ValueError):
        gateway.authorize_command(shlex.join(change(args)), literal=literal)


def test_wb_only_home():
    args = shlex.split(command('wb'))
    args[-4] = 'primary'
    with pytest.raises(ValueError):
        gateway.authorize_command(shlex.join(args), literal=literal)


@pytest.mark.parametrize('payload', [
    {'store':'ozon','scope':'catalog','context_id':'home','yandex_sso_consent':False},
    {'store':'lavka','scope':'catalog','context_id':'home','yandex_sso_consent':False},
])
def test_store_catalog_scope(payload):
    raw = json.dumps(payload).encode()
    assert gateway.scoped_payload('store', raw) == raw


def test_store_metadata_wrapper_does_not_change_receiver_argv_or_inner_authority():
    value={'version':1, 'request_id':'12345678-1234-4234-8234-123456789abc',
           'snapshot':{'store':'lavka','scope':'catalog','context_id':'home','yandex_sso_consent':False}}
    raw=json.dumps(value).encode()
    assert gateway.scoped_payload('store', raw) == raw
    kind,argv=gateway.authorize_command(command('store'),literal=literal)
    assert kind=='store' and argv[8] == literal(*gateway.RECEIVERS['store'])


@pytest.mark.parametrize('change', [
    lambda w:w.update(request_id='not-a-uuid'), lambda w:w.update(version=True),
    lambda w:w.update(source_dir='/tmp/attacker'), lambda w:w.pop('request_id'),
    lambda w:w['snapshot'].update(scope='account'), lambda w:w['snapshot'].update(context_id='primary'),
    lambda w:w['snapshot'].update(yandex_sso_consent=True),
])
def test_wrapping_does_not_authorize_accounts_sso_paths_or_untyped_metadata(change):
    value={'version':1, 'request_id':'12345678-1234-4234-8234-123456789abc',
           'snapshot':{'store':'lavka','scope':'catalog','context_id':'home','yandex_sso_consent':False}}
    change(value)
    with pytest.raises(ValueError):
        gateway.scoped_payload('store',json.dumps(value).encode())


def test_nested_wrapper_duplicate_scope_is_not_flattened():
    raw=(b'{"version":1,"request_id":"12345678-1234-4234-8234-123456789abc",'
         b'"snapshot":{"store":"lavka","scope":"account","scope":"catalog",'
         b'"context_id":"home","yandex_sso_consent":false}}')
    with pytest.raises(ValueError):
        gateway.scoped_payload('store',raw)


@pytest.mark.parametrize('field,value', [('scope','account'), ('context_id','primary'),
                                      ('yandex_sso_consent',True), ('store','unknown')])
def test_account_sso_other_context_denied(field, value):
    payload = {'store':'ozon','scope':'catalog','context_id':'home','yandex_sso_consent':False}
    payload[field] = value
    with pytest.raises(ValueError):
        gateway.scoped_payload('store', json.dumps(payload).encode())


@pytest.mark.parametrize('raw', [
    b'{"store":"ozon","scope":"account","scope":"catalog","context_id":"home","yandex_sso_consent":false}',
    b'{"store":"ozon","scope":"catalog","context_id":"home","yandex_sso_consent":false,"n":NaN}',
    b'[]', b'', b'x'*(gateway.MAX_INPUT+1),
])
def test_malformed_never_reaches_receiver(raw):
    with pytest.raises(ValueError):
        gateway.scoped_payload('store', raw)


def test_diagnostics_does_not_authorize_control():
    raw = json.dumps({'version':1,'operation':'restart_mcp','request_id':'any'}).encode()
    with pytest.raises(ValueError):
        gateway.scoped_payload('diagnostics', raw)


@pytest.mark.parametrize('kind,payload', [
    ('probe', {'store':'ozon','scope':'catalog','context_id':'home'}),
    ('catalog', {'store':'wildberries','context_id':'home'}),
    ('receipt', {'store':'wildberries','context_id':'home','capture_id':'id'}),
    ('receipt', {'context_id':'home','capture_id':'id'}),
    ('wb', {'store':'wildberries'}),
    ('diagnostics', {'version':1,'operation':'collect_diagnostics','request_id':'id'}),
])
def test_scope_layer_preserves_bytes_for_full_receiver_validation(kind,payload):
    raw = json.dumps(payload).encode()
    assert gateway.scoped_payload(kind, raw) == raw


@pytest.mark.parametrize('kind,payload', [
    ('probe', {'store':'ozon','scope':'account','context_id':'home'}),
    ('catalog', {'store':'lamoda','context_id':'primary'}),
    ('receipt', {'store':'ozon','context_id':'home','capture_id':'id'}),
    ('receipt', {'context_id':'home','capture_id':'id','operation':'exec'}),
    ('wb', {'store':'ozon'}),
])
def test_other_capabilities_denied(kind,payload):
    with pytest.raises(ValueError):
        gateway.scoped_payload(kind, json.dumps(payload).encode())


def test_symlinked_code_is_not_trusted(tmp_path, monkeypatch):
    monkeypatch.setattr(gateway, 'APP', tmp_path)
    (tmp_path/'code.py').symlink_to(ROOT/'src/ozon_mcp/store_native.py')
    with pytest.raises(ValueError):
        gateway.trusted_literal('code.py','RECEIVER')


@pytest.mark.parametrize('store',['kuper','samokat','perekrestok','pyaterochka'])
def test_browser_catalogue_normal_profile_and_receipt_home_scope(store):
    payload={'version':2,'store':store,'context_id':'home','incognito':False}
    raw=json.dumps(payload).encode()
    assert gateway.scoped_payload('catalog',raw)==raw
    receipt=json.dumps({'store':store,'context_id':'home','capture_id':'12345678-1234-4234-8234-123456789abc'}).encode()
    assert gateway.scoped_payload('receipt',receipt)==receipt


@pytest.mark.parametrize('change',[
 lambda p:p.update(version=1),lambda p:p.update(version=True),lambda p:p.update(version=2.0),
 lambda p:p.pop('version'),lambda p:p.update(incognito=True),lambda p:p.update(incognito=0),
 lambda p:p.pop('incognito'),lambda p:p.update(context_id='other'),
 lambda p:p.update(scope='account'),lambda p:p.update(account_consent=True),
 lambda p:p.update(yandex_sso_consent=True),lambda p:p.update(cookies=[]),
 lambda p:p.update(headers={}),lambda p:p.update(authorization='Bearer synthetic'),
 lambda p:p.update(source_dir='/tmp/foreign'),lambda p:p.update(run_as='root'),
])
@pytest.mark.parametrize('store',['kuper','samokat','perekrestok','pyaterochka'])
def test_browser_catalogue_scope_does_not_enable_credentials_accounts_or_other_profiles(change,store):
    payload={'version':2,'store':store,'context_id':'home','incognito':False}
    change(payload)
    with pytest.raises(ValueError):gateway.scoped_payload('catalog',json.dumps(payload).encode())


@pytest.mark.parametrize('store',['kuper','samokat','perekrestok','pyaterochka'])
def test_browser_receipt_keeps_exact_home_keys(store):
    payload={'store':store,'context_id':'home','capture_id':'12345678-1234-4234-8234-123456789abc'}
    for change in [{'context_id':'other'},{'scope':'account'},{'cookies':[]},{'operation':'exec'}]:
        with pytest.raises(ValueError):gateway.scoped_payload('receipt',json.dumps({**payload,**change}).encode())


@pytest.mark.parametrize('kind',['catalog','receipt'])
@pytest.mark.parametrize('store',['samokat','kuper','perekrestok','pyaterochka'])
def test_browser_correlation_envelope_preserves_bytes_and_store_scope(kind,store):
    inner={'store':store,'context_id':'home',**({'capture_id':'12345678-1234-4234-8234-123456789abc'} if kind=='receipt' else {'version':2,'incognito':False})}
    wrapper={'version':1,'request_id':'12345678-1234-4234-8234-123456789abc','snapshot':inner}
    raw=json.dumps(wrapper).encode()
    assert gateway.scoped_payload(kind,raw)==raw
    for update in [{'context_id':'other'},{'cookies':[]},{'scope':'account'}]:
        payload={**wrapper,'snapshot':{**inner,**update}}
        with pytest.raises(ValueError):gateway.scoped_payload(kind,json.dumps(payload).encode())
    for update in [{'request_id':'invalid'},{'version':True},{'authorization':'secret'},{'source_dir':'/tmp/other'}]:
        with pytest.raises(ValueError):gateway.scoped_payload(kind,json.dumps({**wrapper,**update}).encode())


def test_kuper_catalogue_uses_unchanged_trusted_receiver_and_destination():
    kind,argv=gateway.authorize_command(command('catalog'),literal=literal)
    assert kind=='catalog' and argv[8]==literal('src/ozon_mcp/browser_catalog.py','RECEIVER')
    assert argv[-2:]==[gateway.SOURCE,gateway.CONFIG]
    payload=b'{"version":2,"store":"kuper","context_id":"home","incognito":false,"incognito":true}'
    with pytest.raises(ValueError):gateway.scoped_payload('catalog',payload)
    with pytest.raises(ValueError):gateway.scoped_payload('catalog',b'x'*(gateway.MAX_INPUT+1))


@pytest.mark.parametrize('version', ['1', '2'])
def test_refresh_status_only_exact_fixed_version_and_paths(version):
    kind, argv = gateway.authorize_command(command('refresh_status', version), literal=literal)
    assert kind == 'refresh_status'
    assert argv[-3:] == [gateway.SOURCE, gateway.CONFIG, version]
    for change in [lambda a:a[:-1], lambda a:a+['other'],
                   lambda a:a[:-1]+['3'], lambda a:a[:-1]+['01'],
                   lambda a:a[:-2]+['/tmp/foreign',a[-1]],
                   lambda a:a[:-3]+['/tmp/foreign',*a[-2:]]]:
        with pytest.raises(ValueError):
            gateway.authorize_command(shlex.join(change(shlex.split(command('refresh_status', version)))), literal=literal)


def test_refresh_status_does_not_read_inherited_native_stdin(monkeypatch):
    class NoRead:
        @property
        def buffer(self):
            raise AssertionError('read-only status must not consume the native message stream')
    monkeypatch.setattr(gateway.os, 'geteuid', lambda:0)
    monkeypatch.setattr(gateway.sys, 'argv', ['localcart-session-ssh.py'])
    monkeypatch.setattr(gateway.sys, 'stdin', NoRead())
    monkeypatch.setattr(gateway.signal, 'signal', lambda *args:None)
    monkeypatch.setattr(gateway.signal, 'alarm', lambda *args:None)
    monkeypatch.setattr(gateway, 'authorize_command', lambda command:('refresh_status',['fixed']))
    calls=[]
    monkeypatch.setattr(gateway, 'execute', lambda argv, raw:calls.append((argv,raw)) or 0)
    assert gateway.main() == 0
    assert calls == [(['fixed'],b'')]
