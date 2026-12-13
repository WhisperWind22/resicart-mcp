import asyncio
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from urllib.parse import urlsplit

import pytest
from ozon_mcp import server_refresh as s
from ozon_mcp import server_refresh_runtime as r
from ozon_mcp import store_sessions as sessions
from test_server_refresh import config, job, put_seed, cookie


class FakeCDP:
    def __init__(self, owner):self.owner=owner
    async def send(self,method,params=None):
        self.owner.events.append(method)
        if method=='Target.getTargetInfo':return {'targetInfo':{'browserContextId':'fixture-context'}}
        if method=='Storage.setCookies':self.owner.seeded=params;return {}
        if method=='Browser.getVersion':return {'userAgent':'Fixture Agent'}
        if method=='Storage.getCookies':
            rows=[]
            for seeded in self.owner.seeded['cookies']:
                c=dict(seeded)
                if 'url' in c:c['domain']=urlsplit(c.pop('url')).hostname
                c['session']='expires' not in c
                c.setdefault('expires',-1)
                if self.owner.change and 'goto' in self.owner.events and c['name']=='session':c['value']='rotated'
                rows.append(c)
            return {'cookies':rows}
        raise AssertionError(method)
    async def detach(self):pass


class FakePage:
    url='https://www.ozon.ru/'
    def __init__(self,owner):self.owner=owner
    async def goto(self,url,**kw):
        self.url=url;self.owner.events.append('goto')
        if self.owner.failure:raise RuntimeError('SECRET_cookie=fixture')
        return type('Response',(),{'status':200})()
    async def title(self):return 'Fixture store'
    def is_closed(self):return False
    def locator(self,*args):return self
    @property
    def first(self):return self
    async def is_visible(self):return self.owner.interactive


class FakeContext:
    def __init__(self,owner):self.owner=owner
    async def new_page(self):return FakePage(self.owner)
    async def new_cdp_session(self,page):return FakeCDP(self.owner)
    async def route(self,pattern,handler):self.owner.route=handler
    def on(self,*args):pass
    async def storage_state(self,**kw):return {'cookies':[],'origins':[]}
    async def close(self):self.owner.events.append('context_closed')


class FakeBrowser:
    def __init__(self,change=True,interactive=False,failure=False):
        self.events=[];self.change=change;self.interactive=interactive;self.failure=failure
    async def new_context(self,**kw):self.options=kw;return FakeContext(self)
    async def close(self):self.events.append('browser_closed')


def test_actual_import_and_cleanup_with_synthetic_browser(tmp_path):
    now=time.time();path,_=put_seed(tmp_path,captured=now-3500)
    c=s.validate_config(config(tmp_path));browser=FakeBrowser()
    async def launch(c):return browser
    result=asyncio.run(r.refresh(c,c['jobs'][0],launch=launch))
    assert result['code']=='UPDATED_UNVERIFIED' and result['imported']
    assert sessions.read_private(path)['cookies'][0]['value']=='rotated'
    assert browser.events[-2:]==['context_closed','browser_closed']
    assert browser.options['service_workers']=='block'
    assert browser.seeded['browserContextId']=='fixture-context'
    assert not result['live_http_verified'] and result['reload_required']


@pytest.mark.parametrize('interactive,failure,code',[(True,False,'INTERACTIVE_AUTH_REQUIRED'),(False,True,'BROWSER_FAILED')])
def test_failure_does_not_touch_previous_session_and_closes(tmp_path,interactive,failure,code):
    now=time.time();path,_=put_seed(tmp_path,captured=now-3500);old=path.read_bytes()
    c=s.validate_config(config(tmp_path));browser=FakeBrowser(interactive=interactive,failure=failure)
    async def launch(c):return browser
    out=asyncio.run(r.refresh(c,c['jobs'][0],launch=launch))
    assert out['code']==code and path.read_bytes()==old
    assert browser.events[-2:]==['context_closed','browser_closed']
    assert 'SECRET' not in json.dumps(out)


def test_no_rotation_does_not_extend_local_ttl(tmp_path):
    now=time.time();path,_=put_seed(tmp_path,captured=now-3500);old=path.read_bytes()
    c=s.validate_config(config(tmp_path));browser=FakeBrowser(change=False)
    async def launch(c):return browser
    out=asyncio.run(r.refresh(c,c['jobs'][0],launch=launch,observation_seconds=.01))
    assert out['code']=='NO_CREDENTIAL_ROTATION' and path.read_bytes()==old


def test_stored_origin_state_rejects_other_store_and_new_source(tmp_path):
    c=s.validate_config(config(tmp_path));j=c['jobs'][0]
    p=Path(c['state_dir'])/(s.job_key(j)+'.browser-state.json')
    sessions.save_private(p,{'source_digest':'a'*64,'origins':[{'origin':'https://evil.test','localStorage':[]}]})
    assert r.load_origins(c,j,'a'*64)==[]
    sessions.save_private(p,{'source_digest':'a'*64,'origins':[{'origin':'https://www.ozon.ru','localStorage':[{'name':'fixture','value':'value'}]}]})
    assert len(r.load_origins(c,j,'a'*64))==1
    assert r.load_origins(c,j,'b'*64)==[]


def test_local_storage_not_sent_to_mcp_and_bound_to_saved_cookie(tmp_path):
    c=s.validate_config(config(tmp_path));j=c['jobs'][0];path,raw=put_seed(tmp_path)
    r.save_origins(c,j,{'origins':[{'origin':'https://www.ozon.ru','localStorage':[{'name':'fixture','value':'private-storage-value'}]}]},s.digest(raw))
    assert 'private-storage-value' not in path.read_text()
    assert 'private-storage-value' in json.dumps(r.load_origins(c,j,s.digest(raw)))


def test_runtime_root_denied_before_playwright():
    if os.geteuid()!=0:pytest.skip('root-specific refusal')
    with pytest.raises(s.ServerRefreshError,match='ROOT_DENIED'):
        asyncio.run(r.launch({}))


def test_real_supervisor_timeout_kills_grandchild(tmp_path):
    # Supervise a local dummy process tree, never Chromium or a merchant.
    script=tmp_path/'fixture.py';pidfile=tmp_path/'child.pid'
    script.write_text("import subprocess,sys,time\np=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'])\nopen(sys.argv[1],'w').write(str(p.pid))\ntime.sleep(60)\n")
    def popen(command,**kw):return subprocess.Popen([sys.executable,str(script),str(pidfile)],**kw)
    c=s.validate_config(config(tmp_path));c['timeout']=-8
    out=s.supervise(c,c['jobs'][0],popen=popen)
    assert out['code']=='IMPORT_OUTCOME_UNKNOWN' and out['imported'] is None
    pid=int(pidfile.read_text())
    for _ in range(30):
        statpath=Path(f'/proc/{pid}/stat')
        try:
            state=statpath.read_text().split()[2]
        except (FileNotFoundError,ProcessLookupError):
            break  # The child can disappear while /proc is being read.
        if state=='Z':break
        time.sleep(.01)
    else:pytest.fail('grandchild still running')


def test_real_worker_has_no_tty_requirement_and_refuses_root_safely(tmp_path):
    if os.geteuid()!=0:pytest.skip('root-specific subprocess refusal')
    c=s.validate_config(config(tmp_path));j=c['jobs'][0];put_seed(tmp_path,captured=time.time()-3500)
    out=s.supervise(c,j)
    assert out['code']=='ROOT_DENIED' and out['imported'] is False


def test_concurrent_manual_import_after_publish_cannot_receive_previous_origin_state(tmp_path, monkeypatch):
    now=time.time();path,_=put_seed(tmp_path,captured=now-3500)
    c=s.validate_config(config(tmp_path));j=c['jobs'][0];browser=FakeBrowser()
    async def launch(c):return browser
    original=r.import_snapshot
    def import_then_replace(candidate, root, **options):
        receipt=original(candidate,root,**options)
        newer=sessions.read_private(path)
        newer['cookies'][0]['value']='NEW_ACCOUNT_SESSION'
        newer['imported_at']+=1
        sessions.save_private(path,newer)
        return receipt
    monkeypatch.setattr(r,'import_snapshot',import_then_replace)
    result=asyncio.run(r.refresh(c,j,launch=launch))
    assert result['imported'] is True
    assert not (Path(c['state_dir'])/(s.job_key(j)+'.browser-state.json')).exists()
