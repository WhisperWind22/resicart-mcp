import asyncio
import importlib
import json
from pathlib import Path
import uuid
import pytest
from ozon_mcp import browser_refresh as policy


def runtime():
    assert importlib.util.find_spec('ozon_mcp.browser_refresh_runtime'), 'browser worker is missing'
    return importlib.import_module('ozon_mcp.browser_refresh_runtime')


def job(store='ozon'):
    return dict(store=store,scope='catalog',context_id='home',account_consent=False,yandex_sso_consent=False)


def request(jobs=None):
    return dict(version=1,operation='browser_refresh',request_id=str(uuid.uuid4()),jobs=jobs or [job()])


def test_worker_has_no_http_shopping_transport():
    m=runtime();p=Path(m.__file__).read_text()
    for banned in ['requests.get','httpx','fetch(', 'add_to_cart', 'place_order','launch_persistent_context','storage_state(']:assert banned not in p


def test_wb_snapshot_is_one_successful_exact_request():
    m=runtime();headers={'authorization':'Bearer fixture-abcdefgh123456','deviceid':'device-fixture',
      'x-userid':'1234','x-spa-version':'1.2.3','user-agent':'Fixture','cookie':'a=fixture','unrelated':'not-exported'}
    path='/__internal/u-search/exactmatch/ru/common/v18/search'
    q=m.wb_snapshot('https://www.wildberries.ru'+path+'?dest=-1&query=private',200,'text/plain',headers,b'{"products":[]}',100,now=110)
    assert q['captured_at']==100 and q['dest']=='-1'
    assert 'query' not in json.dumps(q) and 'unrelated' not in q['headers']
    for url,status,body in [('https://evil.test'+path+'?dest=-1',200,b'{"products":[]}'),
      ('https://www.wildberries.ru'+path+'?dest=-1',498,b'{"products":[]}'),
      ('https://www.wildberries.ru'+path+'?dest=-1',200,b'{"captcha":true}'),
      ('https://www.wildberries.ru'+path+'?dest=-1',200,b'{"products":[],"products":[1]}')]:
        with pytest.raises(policy.RefreshError):m.wb_snapshot(url,status,'text/plain',headers,body,100,now=110)


@pytest.mark.parametrize('data',[b'{"products":NaN}',b'{"products":[]}',b'{"data":{"products":[]}}'])
def test_wb_capture_never_renews_request_timestamp(data):
    m=runtime()
    with pytest.raises(policy.RefreshError):m.wb_snapshot('https://www.wildberries.ru/__internal/u-card/cards/v4/detail?dest=-1',200,'application/json',{},data,10,now=1000)


def test_isolated_control_page_escapes_strings():
    m=runtime();s=m.control_html('ozon',message='<script>private</script>')
    assert '<script>private</script>' not in s and '&lt;script&gt;' in s
    assert 'Content-Security-Policy' in s and 'connect-src' in s


def test_sequential_jobs_close_browser_after_partial_failure():
    m=runtime();calls=[]
    class Browser:
        async def close(self):calls.append('close')
    async def factory(config):calls.append('launch');return Browser()
    async def refresh(browser,j,target,deadline):
        calls.append(j['store'])
        if j['store']=='lavka':raise policy.RefreshError('BROWSER_CAPTURE_FAILED')
        return policy.result(j,'IMPORTED_UNVERIFIED',imported=True,reload_strategy='restart_required')
    q=request([job('ozon'),job('lavka'),job('lamoda')])
    out=asyncio.run(m.run(q,{'timeout':60},None,launch=factory,refresh=refresh))
    assert calls==['launch','ozon','lavka','lamoda','close']
    assert [r['imported'] for r in out['results']]==[True,False,True] and out['browser_closed']
    policy.validate_report(out,q)


def test_cancel_skips_remaining_jobs_and_closes():
    m=runtime();calls=[]
    class Browser:
        async def close(self):calls.append('closed')
    async def factory(config):return Browser()
    async def refresh(*args):raise m.BatchCancelled()
    out=asyncio.run(m.run(request([job('ozon'),job('lamoda')]),{'timeout':60},None,launch=factory,refresh=refresh))
    assert calls==['closed'] and all(r['code']=='BROWSER_CANCELLED' for r in out['results'])


def test_launch_failure_does_not_leak_exception_text():
    m=runtime()
    async def factory(config):raise RuntimeError('private_cookie=SECRET')
    out=asyncio.run(m.run(request(),{'timeout':60},None,launch=factory))
    assert 'SECRET' not in json.dumps(out) and out['results'][0]['code']=='BROWSER_START_FAILED'


def test_cookie_capture_runs_in_own_context_and_imports_once(monkeypatch):
    m=runtime();events=[];snapshots=[]
    class CDP:
        async def send(self,method,params=None):
            events.append((method,params))
            if method=='Target.getTargetInfo':return {'targetInfo':{'browserContextId':'fresh-offrecord-context'}}
            if method=='Browser.getVersion':return {'userAgent':'Fixture Chromium'}
            return {'cookies':[dict(name='fixture',value='PRIVATE',domain='.ozon.ru',path='/',httpOnly=True,secure=True,session=True,expires=-1)]}
        async def detach(self):events.append('detached')
    class Page:
        def __init__(self,control):self.control=control;self.url='about:blank'
        async def route(self,*a):events.append('control_route')
        async def set_content(self,content):assert 'PRIVATE' not in content
        async def goto(self,url,**kw):self.url=url
        async def bring_to_front(self):pass
        def is_closed(self):return False
        async def evaluate(self,code):return 'capture' if code=='window.localcartAction' else None
    class Context:
        def __init__(self,control):self.control=control
        async def new_page(self):return Page(self.control)
        async def new_cdp_session(self,page):return CDP()
        async def close(self):events.append(('closed',self.control))
    class Browser:
        def __init__(self):self.n=0
        async def new_context(self,**kw):
            assert kw=={'accept_downloads':False};self.n+=1;return Context(self.n==1)
    def deliver(snapshot,j,target):
        snapshots.append(snapshot);return {'imported':True,'live_verified':False,'reload_strategy':'restart_required'}
    monkeypatch.setattr(m,'deliver',deliver)
    r=asyncio.run(m.refresh_one(Browser(),job(),None,__import__('time').monotonic()+1))
    assert r['imported'] is True and len(snapshots)==1
    assert ('Storage.getCookies',{'browserContextId':'fresh-offrecord-context'}) in events
    assert events[-2:]==[('closed',False),('closed',True)]
    assert 'PRIVATE' not in json.dumps(r)


def test_lost_import_response_has_no_retry(monkeypatch):
    m=runtime();j=job()
    assert m.receipt_result(j,{'imported':None,'error':'SECRET'})['imported'] is None
    assert 'SECRET' not in json.dumps(m.receipt_result(j,{'imported':None,'error':'SECRET'}))
    assert m.receipt_result(j,{'imported':False})['code']=='SESSION_IMPORT_REJECTED'


def test_cdp_unknown_context_never_reads_default_profile():
    m=runtime();calls=[]
    class CDP:
        async def send(self,method,params=None):calls.append(method);return {'targetInfo':{}}
        async def detach(self):pass
    class Context:
        async def new_cdp_session(self,page):return CDP()
    with pytest.raises(policy.RefreshError):asyncio.run(m.cdp_cookies(Context(),object()))
    assert calls==['Target.getTargetInfo']


def test_runtime_imports_no_playwright_until_launch():
    import subprocess,sys
    code="import sys;import ozon_mcp.browser_refresh_runtime;assert not any(x.startswith('playwright') for x in sys.modules)"
    assert subprocess.run([sys.executable,'-c',code],capture_output=True).returncode==0


def test_unexpected_batch_error_preserves_receipts_and_close_state():
    m=runtime();calls=[]
    class Browser:
        async def close(self):calls.append('closed')
    async def factory(config):return Browser()
    async def refresh(browser,j,target,deadline):
        if j['store']=='lavka':raise RuntimeError('SECRET')
        return policy.result(j,'IMPORTED_UNVERIFIED',imported=True,reload_strategy='restart_required')
    q=request([job('ozon'),job('lavka'),job('lamoda')])
    out=asyncio.run(m.run(q,{'timeout':60},None,launch=factory,refresh=refresh))
    assert out['results'][0]['imported'] is True
    assert out['results'][1]['code']=='BROWSER_CAPTURE_FAILED'
    assert out['browser_closed'] is True and calls==['closed']
    assert 'SECRET' not in json.dumps(out)


def test_native_live_reload_catalog_import_success_survives_worker_report_roundtrip():
    m=runtime();j=job()
    receipt={'imported':True,'live_verified':False,'authenticated_verified':False,'reload_strategy':'native_live_reload'}
    result=m.receipt_result(j,receipt)
    assert result['code']=='IMPORTED_UNVERIFIED' and result['imported'] is True
    assert result['reload_strategy']=='native_live_reload'
    q=dict(version=1,operation='browser_refresh',request_id=str(uuid.uuid4()),jobs=[j])
    report=dict(version=1,request_id=q['request_id'],browser_closed=True,results=[result])
    assert policy.validate_report(report,q)==report
    assert result['authenticated_verified'] is result['live_verified'] is False


def test_account_worker_receipt_cannot_claim_catalog_native_reload():
    m=runtime();j=dict(job(),scope='account',account_consent=True,context_id='primary')
    result=m.receipt_result(j,{'imported':True,'live_verified':False,'reload_strategy':'native_live_reload'})
    assert result['imported'] is None and result['code']=='SESSION_SYNC_OUTCOME_UNKNOWN'
    q=dict(version=1,operation='browser_refresh',request_id=str(uuid.uuid4()),jobs=[j])
    row=policy.result(j,'IMPORTED_UNVERIFIED',imported=True,reload_strategy='native_live_reload')
    with pytest.raises(policy.RefreshError,match='^BROWSER_WORKER_FAILED$'):
        policy.validate_report(dict(version=1,request_id=q['request_id'],browser_closed=True,results=[row]),q)
