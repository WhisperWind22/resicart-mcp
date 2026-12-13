"""Offline tests; never use private accounts or contact merchant endpoints."""
import importlib
import json
import time
import uuid
from pathlib import Path
import pytest


def module():
    spec=importlib.util.find_spec('ozon_mcp.browser_refresh')
    assert spec is not None, 'optional browser-refresh module must exist'
    return importlib.import_module('ozon_mcp.browser_refresh')


def job(store='ozon',scope='catalog'):
    return dict(store=store,scope=scope,context_id='home',account_consent=scope=='account',yandex_sso_consent=False)


def request(jobs=None):
    return dict(version=1,operation='browser_refresh',request_id=str(uuid.uuid4()),jobs=jobs or [job()])


def cookie(domain='.ozon.ru', **changes):
    return dict(name='fixture',value='PRIVATE_COOKIE',domain=domain,path='/',secure=True,httpOnly=True,session=True,expires=-1,**changes)


def test_optional_module():
    assert module().validate_request(request())['jobs']==[job()]


@pytest.mark.parametrize('change',[
 {'operation':'run_shell'},{'version':True},{'request_id':'bad'}, {'url':'https://evil.test/'},
 {'jobs':[]},{'jobs':[job(),job()]}, {'jobs':[job('ozon'),job('ozon_fresh')]},
 {'jobs':[dict(job(),store='../../private')]}, {'jobs':[dict(job(),context_id='../secret')]},
 {'jobs':[dict(job(scope='account'),account_consent=False)]},
 {'jobs':[job('samokat','account')]}, {'jobs':[dict(job(),yandex_sso_consent=True)]},
 {'jobs':[dict(job(),profile='/home/user/.config/chrome')]},
])
def test_invalid_requests_rejected(change):
    m=module()
    with pytest.raises(m.RefreshError):m.validate_request(dict(request(),**change))


def test_cdp_cookie_projection_keeps_partition_and_drops_unrelated():
    m=module(); raw=[cookie(),cookie('.other.test')]
    snap=m.cookie_snapshot(job(),raw,'Fixture Browser',now=time.time())
    assert len(snap['cookies'])==1 and snap['incognito'] is True
    assert snap['cookies'][0]['expires'] is None
    p={'topLevelSite':'https://ozon.ru','hasCrossSiteAncestor':False}
    snap=m.cookie_snapshot(job(),[cookie(partitionKey=p)],'Fixture Browser')
    assert snap['cookies'][0]['partitionKey']==p
    assert 'valid_until' not in snap  # existing importer owns envelope lifetime


@pytest.mark.parametrize('part',[{'topLevelSite':'https://evil.test','hasCrossSiteAncestor':False},
 {'topLevelSite':'https://ozon.ru'},'https://ozon.ru',None])
def test_partition_never_guessed(part):
    m=module()
    with pytest.raises(m.RefreshError):m.cookie_snapshot(job(),[cookie(partitionKey=part)],'Fixture Browser')


def test_shared_yandex_consent():
    m=module(); raw=[dict(cookie('.yandex.ru'),name='Session_id'),dict(cookie('.yandex.ru'),name='unrelated'),cookie('lavka.yandex.ru')]
    assert len(m.cookie_snapshot(job('lavka','account'),raw,'Fixture Browser')['cookies'])==1
    j=dict(job('lavka','account'),yandex_sso_consent=True)
    assert len(m.cookie_snapshot(j,raw,'Fixture Browser')['cookies'])==2


def test_worker_config_is_opt_in_no_user_command_or_profile():
    m=module()
    for c in [{},dict(version=1,enabled=False,python='/usr/bin/python3'),
              dict(version=1,enabled=True,python='/usr/bin/python3',profile='/tmp/normal'),
              dict(version=1,enabled=True,python='python3'),
              dict(version=1,enabled=True,python='/usr/bin/python3',timeout=9999)]:
        with pytest.raises(m.RefreshError):m.validate_config(c)
    c=m.validate_config(dict(version=1,enabled=True,python='/usr/bin/python3'))
    assert c['timeout']==600 and c['channel']=='chromium'


def test_launch_config_keeps_sandbox_and_no_debug_port():
    m=module(); args=m.launch_options(m.validate_config(dict(version=1,enabled=True,python='/usr/bin/python3')))
    assert args['headless'] is False and args['chromium_sandbox'] is True
    assert 'args' not in args and 'executable_path' not in args


def test_receipts_strictly_value_free():
    m=module(); q=request()
    report=m.empty_report(q,'BROWSER_CANCELLED',closed=True)
    assert m.validate_report(report,q)==report
    for mutate in [lambda r:r.update(cookie='SECRET'),lambda r:r['results'][0].update(token='SECRET'),
                   lambda r:r['results'][0].update(live_verified=True),
                   lambda r:r['results'][0].update(code='PRIVATE_COOKIE')]:
        r=json.loads(json.dumps(report));mutate(r)
        with pytest.raises(m.RefreshError):m.validate_report(r,q)


def test_browser_not_imported_by_plain_validation():
    import subprocess,sys
    p=subprocess.run([sys.executable,'-c',"import sys;import ozon_mcp.browser_refresh; assert 'playwright' not in sys.modules"],capture_output=True)
    assert p.returncode==0


def test_optional_host_disabled_without_private_config(tmp_path):
    m=module();q=request()
    r=m.handle(q,config_path=tmp_path/'session-target.json',supervisor=lambda *_:pytest.fail('launched'))
    assert r['results'][0]['code']=='BROWSER_DISABLED'


def test_concurrent_fallback_is_blocked(tmp_path):
    m=module();cfg=tmp_path/'browser-refresh.json';tmp_path.chmod(0o700)
    cfg.write_text(json.dumps(dict(version=1,enabled=True,python='/usr/bin/python3')));cfg.chmod(0o600)
    import fcntl,os
    fd=os.open(tmp_path/'.browser-refresh.lock',os.O_CREAT|os.O_RDWR,0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        r=m.handle(request(),config_path=tmp_path/'session-target.json',supervisor=lambda *_:pytest.fail('concurrent browser'))
        assert r['results'][0]['code']=='BROWSER_BUSY'
    finally:os.close(fd)


def test_native_origin_is_checked_before_browser_dispatch(tmp_path):
    import io,struct
    path=Path(__file__).parents[1]/'scripts/localcart-wb-native.py'
    spec=importlib.util.spec_from_file_location('refresh_native_test',path)
    native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)
    extension='a'*32;q=request();raw=json.dumps(q).encode();out=io.BytesIO()
    assert native.serve(extension,'chrome-extension://'+'b'*32+'/',io.BytesIO(struct.pack('=I',len(raw))+raw),out)==2
    assert json.loads(out.getvalue()[4:])['error']=='WB_NATIVE_ORIGIN_DENIED'


def test_native_dispatch_no_browser_dependencies_by_default(tmp_path):
    path=Path(__file__).parents[1]/'scripts/localcart-wb-native.py'
    spec=importlib.util.spec_from_file_location('refresh_native_disabled_test',path)
    native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)
    r=native.handle(request(),config_path=tmp_path/'session-target.json')
    assert r.get('results',[{}])[0].get('code')=='BROWSER_DISABLED'


def test_ssh_agent_available_to_importer_but_not_browser(monkeypatch):
    m=module();monkeypatch.setenv('SSH_AUTH_SOCK','/tmp/fixture-agent');monkeypatch.setenv('OPENAI_API_KEY','fixture-key')
    assert m.clean_environment().get('SSH_AUTH_SOCK')=='/tmp/fixture-agent'
    assert 'SSH_AUTH_SOCK' not in m.launch_options({'channel':'chromium'})['env']
    assert 'OPENAI_API_KEY' not in m.clean_environment()


def test_supervisor_rejects_secret_stdout_and_kills_worker(monkeypatch):
    m=module();events=[]
    class Process:
        pid=999999999;returncode=0
        def communicate(self,data,timeout):events.append(('send',json.loads(data)['request']['operation']));return b'{"cookie":"SECRET"}',None
        def wait(self,timeout):events.append(('wait',timeout))
    monkeypatch.setattr(m.os,'killpg',lambda pid,sig:events.append(('kill',pid)))
    r=m.supervise(request(),dict(version=1,enabled=True,python='/usr/bin/python3'),Path('/private/target.json'),popen=lambda *a,**kw:Process())
    assert r['results'][0]['imported'] is None and 'SECRET' not in json.dumps(r)
    assert ('kill',999999999) in events


def test_supervisor_timeout_never_repeats(monkeypatch):
    import subprocess
    m=module();calls=[]
    class Process:
        pid=999999999
        def communicate(self,*a,**kw):raise subprocess.TimeoutExpired('fixture',1)
        def wait(self,timeout):pass
    monkeypatch.setattr(m.os,'killpg',lambda *a:None)
    def factory(*a,**k):calls.append(a);return Process()
    r=m.supervise(request(),dict(version=1,enabled=True,python='/usr/bin/python3'),Path('/private/target.json'),popen=factory)
    assert len(calls)==1 and r['results'][0]['code']=='SESSION_SYNC_OUTCOME_UNKNOWN'


def test_supervisor_real_subprocess_receipt(tmp_path):
    import subprocess,sys
    m=module();q=request()
    source="import json,sys; w=json.load(sys.stdin); from ozon_mcp.browser_refresh import empty_report; print(json.dumps(empty_report(w['request'],'BROWSER_CANCELLED',closed=True)))"
    def factory(command,**kwargs):
        assert command[1:]==['-m','ozon_mcp.browser_refresh_runtime'] and kwargs['start_new_session']
        return subprocess.Popen([sys.executable,'-c',source],**kwargs)
    r=m.supervise(q,dict(version=1,enabled=True,python=sys.executable),tmp_path/'target.json',popen=factory)
    assert r['browser_closed'] is True and r['results'][0]['imported'] is False
