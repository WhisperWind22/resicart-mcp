"""Short-lived, headed session-bootstrap worker; not a shopping browser transport."""
from __future__ import annotations
import asyncio
import html
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import uuid
import weakref
from urllib.parse import urlsplit

from . import browser_refresh as p
# Preserve the existing helper imports while sharing capture policy with the server.
from .browser_capture import (
    MAX_BODY, WB_HEADERS, WB_PATHS, cdp_cookies, strict_json, wb_snapshot, wb_url,
)
from .store_sessions import HOSTS


class BatchCancelled(Exception):pass


def control_html(store,*,message='Войдите в магазин в соседнем окне, пройдите проверку и выберите доставку. Затем вернитесь сюда.'):
    # Separate off-record context, no opener relationship with the merchant page.
    return '''<!doctype html><html lang="ru"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'">
<title>ResiCart — только обновление сессии</title><style>body{font:18px system-ui;max-width:720px;margin:4em auto;padding:1em}button{font:inherit;margin:1em .5em 0 0;padding:.6em}p{line-height:1.5}</style>
<h1>ResiCart: '''+html.escape(store)+'''</h1><p>'''+html.escape(message)+'''</p>
<p>Передаются cookies выбранного магазина; для каталога WB — один успешный запрос с заголовками. Корзина и заказы не изменяются помощником. Вход и CAPTCHA — вручную.</p>
<button id="capture">Передать сессию MCP</button><button id="skip">Пропустить магазин</button><button id="cancel">Закрыть и остановить</button>
<script>window.localcartAction=null;for(const action of ['capture','skip','cancel'])document.getElementById(action).onclick=()=>{window.localcartAction=action;};</script></html>'''


async def launch_browser(config):
    try:from playwright.async_api import async_playwright
    except ImportError:raise p.RefreshError('BROWSER_DEPENDENCY_MISSING') from None
    if hasattr(os,'geteuid') and os.geteuid()==0:raise p.RefreshError('BROWSER_ROOT_DENIED')
    driver=await async_playwright().start()
    try:browser=await driver.chromium.launch(**p.launch_options(config))
    except BaseException:
        await driver.stop();raise
    class OwnedBrowser:
        async def new_context(self,**kw):return await browser.new_context(**kw)
        async def close(self):
            try:await browser.close()
            finally:await driver.stop()
    return OwnedBrowser()


def deliver(snapshot,job,target_path):
    """Reuse fixed local/SSH importer. This does not run anything supplied by a web page."""
    if job['store']=='wildberries' and job['scope']=='catalog':
        script=Path(__file__).resolve().parents[2]/'scripts/localcart-wb-sync.py'
        spec=importlib.util.spec_from_file_location('localcart_wb_refresh_sync',script)
        module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        # The established importer validates Bearer/guest modes, expiry and SHA binding.
        module.normalize_capture(snapshot,job['context_id'])
        with tempfile.TemporaryDirectory(prefix='localcart-refresh-',dir=Path(tempfile.gettempdir()).resolve()) as d:
            path=Path(d)/'capture.json'
            fd=os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
            with os.fdopen(fd,'wb') as f:f.write(module.encode(snapshot))
            return module.sync_capture(path,context=job['context_id'],config_path=target_path)
    from .store_native import handle
    return handle(dict(version=1,operation='import_store',request_id=str(uuid.uuid4()),
                       context_id=job['context_id'],snapshot=snapshot),config_path=target_path)


def receipt_result(job,receipt):
    if not isinstance(receipt,dict):return p.result(job,'SESSION_SYNC_OUTCOME_UNKNOWN',imported=None)
    if receipt.get('imported') is True and receipt.get('live_verified') is False and receipt.get('reload_strategy') in p.RELOAD and not receipt.get('error') and (receipt.get('reload_strategy')!='native_live_reload' or job['scope']=='catalog'):
        return p.result(job,'IMPORTED_UNVERIFIED',imported=True,reload_strategy=receipt['reload_strategy'])
    return p.result(job,'SESSION_IMPORT_REJECTED' if receipt.get('imported') is False else 'SESSION_SYNC_OUTCOME_UNKNOWN',
                    imported=False if receipt.get('imported') is False else None)


async def refresh_one(browser,job,target_path,deadline):
    control_context=None;merchant_context=None;pending=set();capture=None;dispatched=False
    starts=weakref.WeakKeyDictionary()
    try:
        control_context=await browser.new_context(accept_downloads=False)
        control=await control_context.new_page()
        async def no_remote(route):await route.abort()
        await control.route('**/*',no_remote)
        await control.set_content(control_html(job['store']+' / '+job['scope']+' / '+job['context_id']))
        merchant_context=await browser.new_context(accept_downloads=False)
        page=await merchant_context.new_page()
        is_wb=job['store']=='wildberries' and job['scope']=='catalog'
        if is_wb:
            def started(req):
                if req.method=='GET' and wb_url(req.url):starts[req]=time.time()
            async def observed(response):
                nonlocal capture
                req=response.request
                if req not in starts or req.method!='GET' or not wb_url(req.url) or response.status!=200:return
                try:
                    h=await response.all_headers()
                    if 'content-length' in h and int(h['content-length'])>MAX_BODY:return
                    payload=wb_snapshot(req.url,response.status,h.get('content-type',''),
                       await req.all_headers(),await response.body(),starts[req])
                    capture=payload
                except Exception:pass  # A challenge does not terminate a valid later capture.
            def response_seen(response):
                if not pending and response.request in starts:
                    task=asyncio.create_task(observed(response));pending.add(task);task.add_done_callback(pending.discard)
            merchant_context.on('request',started);merchant_context.on('response',response_seen)
        try:await page.goto('https://'+HOSTS[job['store']][-1]+'/',wait_until='domcontentloaded',timeout=30000)
        except Exception:
            await control.set_content(control_html(job['store']+' / '+job['scope']+' / '+job['context_id'],message='Начальная страница не загрузилась. Попробуйте открыть магазин вручную в его окне или пропустите.'))
        await page.bring_to_front()
        while time.monotonic()<deadline:
            if control.is_closed() or page.is_closed():return p.result(job,'BROWSER_CLOSED')
            if control.url!='about:blank':raise p.RefreshError('BROWSER_WRONG_PAGE')
            action=await control.evaluate('window.localcartAction')
            if action in ('skip','cancel'):
                if action=='cancel':raise BatchCancelled()
                return p.result(job,'BROWSER_SKIPPED')
            if action!='capture':await asyncio.sleep(.25);continue
            await control.evaluate('window.localcartAction=null')
            try:
                u=urlsplit(page.url)
                if u.scheme!='https' or u.netloc not in HOSTS[job['store']]:raise p.RefreshError('BROWSER_WRONG_PAGE')
                if is_wb:
                    if capture is None or not time.time()-60<=capture['captured_at']<=time.time()+30:
                        raise p.RefreshError('BROWSER_WB_REQUEST_REQUIRED')
                    snapshot=capture
                else:
                    cookies,agent=await cdp_cookies(merchant_context,page)
                    snapshot=p.cookie_snapshot(job,cookies,agent)
            except Exception as exc:
                code=str(exc) if isinstance(exc,p.RefreshError) and str(exc) in p.CODES else 'BROWSER_CAPTURE_FAILED'
                await control.set_content(control_html(job['store']+' / '+job['scope']+' / '+job['context_id'],message='Снимок не готов: '+code+'. Для WB выполните новый поиск. Затем повторите подтверждение.'))
                continue
            # A second explicit click is not allowed after dispatch, even on a lost reply.
            dispatched=True
            await control.set_content(control_html(job['store']+' / '+job['scope']+' / '+job['context_id'],message='Передача на настроенный MCP-хост. Не повторяйте импорт.'))
            r=await asyncio.to_thread(deliver,snapshot,job,target_path)
            snapshot=None;capture=None
            return receipt_result(job,r)
        return p.result(job,'BROWSER_TIMEOUT')
    except BatchCancelled:raise
    except BaseException as exc:
        if isinstance(exc,asyncio.CancelledError):raise
        return p.result(job,'SESSION_SYNC_OUTCOME_UNKNOWN' if dispatched else 'BROWSER_CAPTURE_FAILED',imported=None if dispatched else False)
    finally:
        capture=None
        for task in tuple(pending):task.cancel()
        if pending:await asyncio.gather(*pending,return_exceptions=True)
        for context in (merchant_context,control_context):
            if context:
                try:await asyncio.wait_for(context.close(),5)
                except Exception:pass


async def run(q,c,target_path,*,launch=launch_browser,refresh=refresh_one):
    q=p.validate_request(q);report=p.empty_report(q,'BROWSER_CANCELLED');browser=None
    try:
        deadline=time.monotonic()+c['timeout']
        browser=await launch(c)
        for index,job in enumerate(q['jobs']):
            remaining=deadline-time.monotonic()
            if remaining<=0:break
            try:report['results'][index]=await asyncio.wait_for(refresh(browser,job,target_path,deadline),remaining)
            except BatchCancelled:break
            except asyncio.TimeoutError:
                report['results'][index]=p.result(job,'SESSION_SYNC_OUTCOME_UNKNOWN',imported=None);break
            except p.RefreshError as e:report['results'][index]=p.result(job,str(e) if str(e) in p.CODES else 'BROWSER_CAPTURE_FAILED')
        return report
    except Exception as e:
        code=str(e) if isinstance(e,p.RefreshError) and str(e) in p.CODES else ('BROWSER_START_FAILED' if browser is None else 'BROWSER_CAPTURE_FAILED')
        for index,row in enumerate(report['results']):
            if row['code']=='BROWSER_CANCELLED':report['results'][index]=p.result(q['jobs'][index],code)
        return report
    finally:
        if browser:
            try:
                await asyncio.wait_for(browser.close(),5);report['browser_closed']=True
            except Exception:pass


def main():
    os.umask(0o077)
    try:
        raw=sys.stdin.buffer.read(p.MAX_MESSAGE+1)
        if len(raw)>p.MAX_MESSAGE:raise ValueError
        wire=strict_json(raw)
        if set(wire)!={'request','config','target_config'}:raise ValueError
        request=p.validate_request(wire['request']);config=p.validate_config(wire['config'])
        target=Path(wire['target_config'])
        if not target.is_absolute() or '..' in target.parts:raise ValueError
        report=asyncio.run(run(request,config,target))
        print(json.dumps(p.validate_report(report,request),allow_nan=False))
        return 0
    except Exception:return 2  # Parent emits a fixed code; never print a traceback.


if __name__=='__main__':raise SystemExit(main())
