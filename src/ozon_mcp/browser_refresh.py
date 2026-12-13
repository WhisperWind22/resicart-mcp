"""Optional session-bootstrap policy. No browser import and no MCP tools here."""
from __future__ import annotations
import json
import math
import os
from pathlib import Path
import re
import signal
import stat
from contextlib import contextmanager
import subprocess
import sys
import time
import uuid

from .store_sessions import HOSTS, SSO_NAMES, normalize_snapshot, read_private
from .accounts.core import STORES as ACCOUNT_STORES

JOB_KEYS={'store','scope','context_id','account_consent','yandex_sso_consent'}
CODES=frozenset({'IMPORTED_UNVERIFIED','BROWSER_CANCELLED','BROWSER_SKIPPED','BROWSER_TIMEOUT',
 'BROWSER_DISABLED','BROWSER_CONFIG_INVALID','BROWSER_REQUEST_INVALID','BROWSER_BUSY',
 'BROWSER_START_FAILED','BROWSER_CAPTURE_FAILED','BROWSER_HELPER_UNAVAILABLE','BROWSER_ROOT_DENIED',
 'BROWSER_DEPENDENCY_MISSING','BROWSER_CLOSED','BROWSER_SESSION_UNAVAILABLE',
 'BROWSER_WRONG_PAGE','BROWSER_COOKIE_INVALID','BROWSER_WB_REQUEST_REQUIRED',
 'SESSION_SYNC_OUTCOME_UNKNOWN','SESSION_IMPORT_REJECTED','BROWSER_WORKER_FAILED'})
RELOAD=frozenset({'restart_required','new_account_reader_per_call','new_reader_per_request','native_live_reload'})
MAX_MESSAGE=65536


class RefreshError(ValueError):
    """Only fixed codes; never include URLs, cookies, headers or exception text."""


def validate_request(q):
    try:
        if (not isinstance(q,dict) or set(q)!={'version','operation','request_id','jobs'}
            or type(q['version']) is not int or q['version']!=1 or q['operation']!='browser_refresh'
            or str(uuid.UUID(q['request_id']))!=q['request_id']
            or not isinstance(q['jobs'],list) or not 1<=len(q['jobs'])<=13):raise ValueError
        seen=set()
        for j in q['jobs']:
            if (not isinstance(j,dict) or set(j)!=JOB_KEYS or j['store'] not in HOSTS
                or j['scope'] not in ('catalog','account') or not isinstance(j['context_id'],str)
                or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,31}',j['context_id'])
                or any(type(j[k]) is not bool for k in ('account_consent','yandex_sso_consent'))):raise ValueError
            if j['account_consent']!=(j['scope']=='account'):raise ValueError
            if j['scope']=='account' and j['store'] not in ACCOUNT_STORES:raise ValueError
            if j['yandex_sso_consent'] and (j['scope']!='account' or j['store']!='lavka'):raise ValueError
            # Both catalogue names target ONE root cookie file; don't replace it twice.
            key=('ozon' if j['store']=='ozon_fresh' else j['store'],j['scope'],j['context_id'])
            if key in seen:raise ValueError
            seen.add(key)
            if j['scope']=='catalog' and j['store'] in ('ozon','ozon_fresh') and j['context_id']!='home':raise ValueError
        return json.loads(json.dumps(q,allow_nan=False))
    except (ValueError,TypeError,KeyError,AttributeError):
        raise RefreshError('BROWSER_REQUEST_INVALID') from None


def validate_config(c):
    if not isinstance(c,dict) or c.get('enabled') is not True:raise RefreshError('BROWSER_DISABLED')
    allowed={'version','enabled','python','channel','timeout','proxy'}
    try:
        if set(c)-allowed or type(c['version']) is not int or c['version']!=1:raise ValueError
        p=c['python']
        if not isinstance(p,str) or not p.startswith('/') or '..' in Path(p).parts or any(ord(x)<32 for x in p):raise ValueError
        timeout=c.get('timeout',600);channel=c.get('channel','chromium')
        if type(timeout) is not int or not 60<=timeout<=900 or channel not in ('chromium','chrome','msedge'):raise ValueError
        proxy=c.get('proxy')
        if proxy is not None:
            m=re.fullmatch(r'socks5://127\.0\.0\.1:([1-9][0-9]{0,4})',proxy)
            if not m or int(m[1])>65535:raise ValueError
        return dict(c,timeout=timeout,channel=channel)
    except (KeyError,TypeError,ValueError):raise RefreshError('BROWSER_CONFIG_INVALID') from None


def clean_environment(*, browser=False):
    # The browser/driver do not need cloud keys, debug logging or proxy surprises.
    blocked=('TOKEN','SECRET','PASSWORD','API_KEY','ADMIN_KEY','CONTROL_PLANE','PROXY','DEBUG','PWDEBUG')
    if browser:blocked+=('SSH_AUTH_SOCK','GPG_AGENT_INFO')
    return {k:v for k,v in os.environ.items() if not any(x in k.upper() for x in blocked)}


def launch_options(c):
    args={'headless':False,'chromium_sandbox':True,'env':clean_environment(browser=True),'timeout':30000}
    if c['channel']!='chromium':args['channel']=c['channel']
    if c.get('proxy'):args['proxy']={'server':c['proxy']}
    return args


def cookie_rows(job,cookies):
    """Convert only the selected store's CDP cookies without inventing scope."""
    try:
        domain_allow={d for h in HOSTS[job['store']] for d in (h,'.'+h)}
        out=[]
        for c in cookies:
            domain=c.get('domain');name=c.get('name')
            if domain not in domain_allow and not (job['yandex_sso_consent'] and domain=='.yandex.ru' and name in SSO_NAMES):continue
            if c.get('partitionKeyOpaque'):raise ValueError
            row={k:c[k] for k in ('name','value','domain','path','secure','httpOnly','session')}
            row['hostOnly']=not domain.startswith('.')
            row['sameSite']={'None':'no_restriction','Lax':'lax','Strict':'strict',None:'unspecified'}[c.get('sameSite')]
            row['expires']=None if c['session'] else c['expires']
            if 'partitionKey' in c:row['partitionKey']=c['partitionKey']
            out.append(row)
        return out
    except Exception:raise RefreshError('BROWSER_COOKIE_INVALID') from None


def cookie_snapshot(job,cookies,user_agent,*,now=None):
    """Convert real CDP metadata using the same store policy as native import."""
    now=time.time() if now is None else now
    try:
        out=cookie_rows(job,cookies)
        snapshot=dict(version=1,store=job['store'],scope=job['scope'],context_id=job['context_id'],
            account_consent=job['account_consent'],yandex_sso_consent=job['yandex_sso_consent'],
            incognito=True,captured_at=now,user_agent=user_agent,cookies=out)
        normalize_snapshot(snapshot,now=now)  # Same allowlist and lifetime as extension.
        return snapshot
    except Exception:raise RefreshError('BROWSER_COOKIE_INVALID') from None


def result(job,code,*,imported=False,reload_strategy=None):
    return {k:job[k] for k in ('store','scope','context_id')}|dict(imported=imported,code=code,
       live_verified=False,authenticated_verified=False,reload_strategy=reload_strategy)


def empty_report(q,code,*,closed=False,unknown=False):
    return dict(version=1,request_id=q['request_id'],browser_closed=closed,
                results=[result(j,code,imported=None if unknown else False) for j in q['jobs']])


def validate_report(r,q):
    try:
        if (not isinstance(r,dict) or set(r)!={'version','request_id','browser_closed','results'}
            or type(r['version']) is not int or r['version']!=1 or r['request_id']!=q['request_id']
            or type(r['browser_closed']) is not bool or not isinstance(r['results'],list)
            or len(r['results'])!=len(q['jobs'])):raise ValueError
        for row,j in zip(r['results'],q['jobs']):
            if not isinstance(row,dict) or set(row)!=set(result(j,'BROWSER_CANCELLED')):raise ValueError
            if any(row[k]!=j[k] for k in ('store','scope','context_id')):raise ValueError
            if row['imported'] is not None and type(row['imported']) is not bool:raise ValueError
            if (row['code'] not in CODES or row['live_verified'] is not False or row['authenticated_verified'] is not False
                or row['reload_strategy'] is not None and row['reload_strategy'] not in RELOAD):raise ValueError
            if row['reload_strategy']=='native_live_reload' and j['scope']!='catalog':raise ValueError
            if row['imported'] is True and (row['code']!='IMPORTED_UNVERIFIED' or row['reload_strategy'] not in RELOAD):raise ValueError
            if row['code']=='IMPORTED_UNVERIFIED' and row['imported'] is not True:raise ValueError
        return r
    except (ValueError,TypeError,KeyError):raise RefreshError('BROWSER_WORKER_FAILED') from None


def kill_group(process):
    """Kill descendants even if the Python worker has already exited."""
    if os.name=='posix':
        try:os.killpg(process.pid,signal.SIGKILL)
        except ProcessLookupError:pass
    elif process.poll() is None:process.kill()
    try:process.wait(timeout=5)
    except subprocess.TimeoutExpired:pass


def supervise(q,c,target_path,*,popen=subprocess.Popen):
    q=validate_request(q);c=validate_config(c)
    command=[c['python'],'-m','ozon_mcp.browser_refresh_runtime']
    env=clean_environment();env['PYTHONPATH']=str(Path(__file__).resolve().parents[1])
    wire=json.dumps({'request':q,'config':c,'target_config':str(target_path)},allow_nan=False).encode()
    p=None
    try:
        p=popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                start_new_session=True,env=env)
        stdout,_=p.communicate(wire,timeout=c['timeout']+10)
        if p.returncode or len(stdout)>MAX_MESSAGE:raise ValueError
        return validate_report(json.loads(stdout),q)
    except subprocess.TimeoutExpired:
        return empty_report(q,'SESSION_SYNC_OUTCOME_UNKNOWN',unknown=True)
    except Exception:
        return empty_report(q,'BROWSER_WORKER_FAILED',unknown=p is not None)
    finally:
        if p is not None:kill_group(p)


@contextmanager
def browser_lock(directory):
    from .accounts.core import private_directory
    import fcntl
    base=private_directory(directory)
    fd=os.open(base/'.browser-refresh.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
    try:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077:
            raise RefreshError('BROWSER_CONFIG_INVALID')
        try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise RefreshError('BROWSER_BUSY') from None
        yield
    finally:os.close(fd)


def handle(q,*,config_path=None,supervisor=supervise):
    """Called only by the origin-checked native host or local CLI, never an MCP tool."""
    q=validate_request(q)
    target=Path(config_path) if config_path else Path(os.environ.get('XDG_CONFIG_HOME',str(Path.home()/'.config')))/'ozon-mcp/session-target.json'
    try:
        cfg_path=target.with_name('browser-refresh.json')
        if any((p/'.git').exists() for p in cfg_path.absolute().parents):raise RefreshError('BROWSER_CONFIG_INVALID')
        c=validate_config(read_private(cfg_path,32768))
        with browser_lock(cfg_path.parent):
            return supervisor(q,c,target)
    except RefreshError as e:return empty_report(q,str(e))
    except Exception:return empty_report(q,'BROWSER_DISABLED')
