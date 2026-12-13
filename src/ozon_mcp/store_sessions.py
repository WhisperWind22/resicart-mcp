"""Explicit store snapshots for Native Messaging; no browser/profile or network access."""
from __future__ import annotations
import json
import hashlib
from contextlib import contextmanager, nullcontext
import math
import os
from pathlib import Path
import re
import stat
import tempfile
import time
from .accounts.core import AccountError, LABEL, STORES as ACCOUNT_STORES, canonical, private_directory

HOSTS = {
 'ozon': ('ozon.ru','www.ozon.ru'), 'ozon_fresh': ('ozon.ru','www.ozon.ru'),
 'wildberries': ('wildberries.ru','www.wildberries.ru'), 'lamoda': ('lamoda.ru','www.lamoda.ru'),
 'lavka': ('lavka.yandex.ru',), 'samokat': ('samokat.ru','www.samokat.ru','web.samokat.ru'),
 'kuper': ('kuper.ru','www.kuper.ru','web.kuper.ru'), 'lenta': ('lenta.com','www.lenta.com'),
 'perekrestok': ('perekrestok.ru','www.perekrestok.ru'), 'pyaterochka': ('5ka.ru','www.5ka.ru'),
 'magnit': ('magnit.ru','www.magnit.ru','dostavka.magnit.ru'),
 'dixy': ('dixy.ru','www.dixy.ru','dostavka.dixy.ru'), 'aliexpress': ('aliexpress.ru','www.aliexpress.ru')}
SSO_NAMES = frozenset({'Session_id','sessionid2','yandexuid','L'})
FIELDS = {'version','store','context_id','scope','incognito','captured_at','account_consent',
          'yandex_sso_consent','user_agent','cookies'}
OPTIONAL_FIELDS = {'browser_source','lenta_catalog'}
COOKIE_FIELDS = {'name','value','domain','path','secure','httpOnly','hostOnly','sameSite','session','expires','partitionKey'}
MAX_BYTES = 512 * 1024
IMPORT_ERRORS = frozenset({
    'SNAPSHOT_SCHEMA_INVALID','SNAPSHOT_TOO_LARGE','STORE_SCOPE_INVALID','CONTEXT_INVALID',
    'INCOGNITO_REQUIRED','BROWSER_SOURCE_INVALID','BROWSER_SOURCE_MISMATCH','CONSENT_REQUIRED',
    'ACCOUNT_CONSENT_REQUIRED','SSO_CONSENT_INVALID','WB_REQUEST_CAPTURE_REQUIRED',
    'CAPTURE_TIME_INVALID','USER_AGENT_INVALID','COOKIES_INVALID','COOKIE_SCHEMA_INVALID',
    'COOKIE_NAME_INVALID','COOKIE_DOMAIN_DENIED','COOKIE_VALUE_INVALID','COOKIE_PATH_INVALID',
    'COOKIE_FLAG_INVALID','COOKIE_HOST_INVALID','COOKIE_PARTITION_DENIED',
    'COOKIE_NAMESPACE_COLLISION','COOKIE_EXPIRY_INVALID','NO_LIVE_COOKIES',
    'PRIVATE_PATH_UNSAFE','PRIVATE_FILE_PERMISSIONS','PRIVATE_FILE_TOO_LARGE','PRIVATE_FILE_INVALID',
    'PRIVATE_DIRECTORY_PERMISSIONS','PRIVATE_STATE_INSIDE_GIT','USE_WSL_OR_POSIX',
    'ADDRESS_STATE_INVALID','ADDRESS_STATE_STALE','ADDRESS_STATE_PENDING','ADDRESS_STATE_LOCK_TIMEOUT',
    'OZON_ROOT_HOME_ONLY','CATALOG_RELOAD_POLICY_INVALID','OZON_HISTORY_BUYER_MISMATCH','SESSION_IMPORT_BUSY','SOURCE_CHANGED',
    'SESSION_IMPORT_REJECTED','SESSION_IMPORT_FINALIZE_FAILED','SESSION_SYNC_OUTCOME_UNKNOWN',
})


class SnapshotImportError(AccountError):
    """A value-free error and the last confirmed phase of the destination write."""
    def __init__(self, code, *, imported):
        super().__init__(code)
        self.imported = imported


def read_private(path, limit=MAX_BYTES):
    path=Path(path).absolute()
    if '..' in path.parts or any(p.is_symlink() for p in (path,*path.parents)):
        raise AccountError('PRIVATE_PATH_UNSAFE')
    try:
        # Check the opened descriptor before reading; a FIFO must not wait for a writer.
        fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(fd,'rb') as f:
            info=os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077:
                raise AccountError('PRIVATE_FILE_PERMISSIONS')
            raw=f.read(limit+1)
        if len(raw)>limit:raise AccountError('PRIVATE_FILE_TOO_LARGE')
        def unique(pairs):
            d={}
            for k,v in pairs:
                if k in d:raise ValueError
                d[k]=v
            return d
        return json.loads(raw,object_pairs_hook=unique,parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except AccountError:raise
    except (OSError,ValueError,UnicodeError,RecursionError):raise AccountError('PRIVATE_FILE_INVALID') from None


def save_private(path, value, *, backup=False):
    path=Path(path);private_directory(path.parent)
    raw=(canonical(value)+'\n').encode()
    if len(raw)>MAX_BYTES:raise AccountError('SNAPSHOT_TOO_LARGE')
    if path.exists() or path.is_symlink():
        previous=read_private(path)
        if backup:save_private(path.with_name(path.name+'.previous'),previous)
    fd,temp=tempfile.mkstemp(prefix='.session-',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as f:
            os.fchmod(f.fileno(),0o600);f.write(raw);f.flush();os.fsync(f.fileno())
        os.replace(temp,path)
    finally:
        try:os.unlink(temp)
        except FileNotFoundError:pass


def normalize_snapshot(data, *, now=None):
    now=time.time() if now is None else now
    if (not isinstance(data,dict) or not FIELDS<=set(data) or set(data)-FIELDS-OPTIONAL_FIELDS
            or type(data['version']) is not int or data['version']!=1):
        raise AccountError('SNAPSHOT_SCHEMA_INVALID')
    store,scope,context=data['store'],data['scope'],data['context_id']
    if not isinstance(store,str) or store not in HOSTS or scope not in ('catalog','account'):
        raise AccountError('STORE_SCOPE_INVALID')
    if not isinstance(context,str) or not LABEL.fullmatch(context):raise AccountError('CONTEXT_INVALID')
    if 'browser_source' in data:
        source=data['browser_source']
        if source not in ('profile','incognito') or type(data['incognito']) is not bool:
            raise AccountError('BROWSER_SOURCE_INVALID')
        if data['incognito'] is not (source=='incognito'):
            raise AccountError('BROWSER_SOURCE_MISMATCH')
    else:
        # Older callers have not opted into copying the current normal profile.
        regular_ozon = (data['incognito'] is False and store == 'ozon'
                        and scope == 'catalog' and context == 'home')
        if data['incognito'] is not True and not regular_ozon:raise AccountError('INCOGNITO_REQUIRED')
    if type(data['account_consent']) is not bool or type(data['yandex_sso_consent']) is not bool:
        raise AccountError('CONSENT_REQUIRED')
    if (scope=='account' and (store not in ACCOUNT_STORES or not data['account_consent'])
            or scope=='catalog' and data['account_consent']):raise AccountError('ACCOUNT_CONSENT_REQUIRED')
    if data['yandex_sso_consent'] and (store!='lavka' or scope!='account'):
        raise AccountError('SSO_CONSENT_INVALID')
    if store=='wildberries' and scope=='catalog':raise AccountError('WB_REQUEST_CAPTURE_REQUIRED')
    captured=data['captured_at']
    if type(captured) not in (int,float) or not math.isfinite(captured) or not now-300<=captured<=now+30:
        raise AccountError('CAPTURE_TIME_INVALID')
    ua=data['user_agent']
    if not isinstance(ua,str) or not 1<=len(ua)<=512 or any(ord(c)<32 or ord(c)>126 for c in ua):
        raise AccountError('USER_AGENT_INVALID')
    lenta_until=None
    if 'lenta_catalog' in data:
        try:
            if store!='lenta' or scope!='catalog' or context!='home':raise ValueError
            from .lenta_session import validate
            lenta_until=validate(data['lenta_catalog'],captured,now=now)
        except (ValueError,TypeError,KeyError):raise AccountError('SNAPSHOT_SCHEMA_INVALID') from None
    values=data['cookies']
    if not isinstance(values,list) or not 1<=len(values)<=512:raise AccountError('COOKIES_INVALID')
    allowed={d for h in HOSTS[store] for d in (h,'.'+h)}
    out=[];seen=set();projection=set()
    for c in values:
        if not isinstance(c,dict) or set(c)-COOKIE_FIELDS:raise AccountError('COOKIE_SCHEMA_INVALID')
        name,value,domain,path=(c.get(k) for k in ('name','value','domain','path'))
        if not isinstance(name,str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]{1,1024}",name):
            raise AccountError('COOKIE_NAME_INVALID')
        if domain not in allowed and not (data['yandex_sso_consent'] and domain=='.yandex.ru' and name in SSO_NAMES):
            raise AccountError('COOKIE_DOMAIN_DENIED')
        if not isinstance(value,str) or len(value)>16384 or any(ord(x)<32 or ord(x)==127 for x in value):
            raise AccountError('COOKIE_VALUE_INVALID')
        if not isinstance(path,str) or not path.startswith('/') or len(path)>2048 or any(ord(x)<32 or ord(x)==127 for x in path):
            raise AccountError('COOKIE_PATH_INVALID')
        if any(type(c.get(k)) is not bool for k in ('secure','httpOnly','hostOnly','session')):
            raise AccountError('COOKIE_FLAG_INVALID')
        if c.get('sameSite') not in ('no_restriction','lax','strict','unspecified'):raise AccountError('COOKIE_FLAG_INVALID')
        if c['hostOnly'] and domain.startswith('.'):raise AccountError('COOKIE_HOST_INVALID')
        partition=c.get('partitionKey')
        if 'partitionKey' in c:
            if (store not in ('ozon','ozon_fresh') or not c['secure'] or not isinstance(partition,dict)
                    or set(partition)!={'topLevelSite','hasCrossSiteAncestor'}
                    or partition['topLevelSite']!='https://ozon.ru' or partition['hasCrossSiteAncestor'] is not False):
                raise AccountError('COOKIE_PARTITION_DENIED')
        key=(domain,path,name,canonical(partition)); projected=(domain.lstrip('.'),path,name)
        if key in seen or projected in projection:raise AccountError('COOKIE_NAMESPACE_COLLISION')
        seen.add(key);projection.add(projected)
        expiry=c.get('expires')
        if c['session']:
            if expiry is not None:raise AccountError('COOKIE_EXPIRY_INVALID')
        elif type(expiry) not in (int,float) or not math.isfinite(expiry) or expiry<=0:
            raise AccountError('COOKIE_EXPIRY_INVALID')
        elif expiry<=now:continue
        row=dict(c);row['expires']=None if c['session'] else expiry
        out.append(row)
    if not out:raise AccountError('NO_LIVE_COOKIES')
    result=dict(data,cookies=out,valid_until=lenta_until if lenta_until is not None else captured+3600,session_scope='unknown',authenticated_verified=False)
    if len(canonical(result).encode())>MAX_BYTES:raise AccountError('SNAPSHOT_TOO_LARGE')
    return result


@contextmanager
def _ozon_catalog_import(path):
    """Serialize base replacement with MCP address operations, without using old TTL."""
    from . import address_state as state
    from .http_transport import BrowserError
    folder=Path(os.environ.get('OZON_ADDRESS_STATE_DIR') or path.parent/'address-state')
    if not folder.exists() and not folder.is_symlink():
        if os.environ.get('OZON_ADDRESS_STATE_DIR'):raise AccountError('ADDRESS_STATE_INVALID')
        yield None
        return
    try:
        if not folder.is_absolute() or folder.resolve(strict=True)!=folder:
            raise AccountError('ADDRESS_STATE_INVALID')
        directory=os.open(folder,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            info=os.fstat(directory)
            if info.st_uid!=os.getuid() or stat.S_IMODE(info.st_mode)!=0o700:
                raise AccountError('ADDRESS_STATE_INVALID')
            lock=os.open('lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600,dir_fd=directory)
            try:
                state._private_file(lock)
                import fcntl
                deadline=time.monotonic()+20
                while True:
                    try:
                        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if time.monotonic()>=deadline:raise AccountError('ADDRESS_STATE_LOCK_TIMEOUT')
                        time.sleep(.05)
                try:raw=state._read(os.open('state.json',os.O_RDONLY|os.O_NOFOLLOW,dir_fd=directory))
                except FileNotFoundError:raw=None
                if raw is not None:
                    # Validate the old binding, not its expired session's usability.
                    old=state._read(os.open(path,os.O_RDONLY|os.O_NOFOLLOW))
                    doc=state._validate(raw,hashlib.sha256(old).hexdigest())
                    if doc['status']!='verified':raise AccountError('ADDRESS_STATE_PENDING')
                yield (directory,raw)
            finally:os.close(lock)
        finally:os.close(directory)
    except BrowserError as exc:
        raise AccountError(str(exc).split(':',1)[0]) from None
    except (OSError,ImportError):
        raise AccountError('ADDRESS_STATE_INVALID') from None


def _save_catalog(path,output,held):
    directory,raw=held if held is not None else (None,None)
    changed=raw is not None and path.read_bytes()!=(canonical(output)+'\n').encode()
    save_private(path,output,backup=True)
    if changed:
        # Commit the base first: an interrupted retirement remains stale/fail-closed.
        try:
            parent=os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
            try:os.fsync(parent)
            finally:os.close(parent)
            import secrets
            archive='state.json.retired-'+secrets.token_hex(16)
            os.rename('state.json',archive,src_dir_fd=directory,dst_dir_fd=directory)
            os.fsync(directory)
        except OSError:
            raise AccountError('SESSION_SYNC_OUTCOME_UNKNOWN') from None


def import_snapshot(data, root, *, expected_digest=None):
    # False means no destination save was attempted. Once a save begins, any
    # lost/failed return is uncertain; it may follow a completed atomic replace.
    # A failure after a confirmed save (e.g. lock cleanup) must not invite retry.
    imported=False
    try:
        value=normalize_snapshot(data);root=private_directory(root)
        store,scope,context=value['store'],value['scope'],value['context_id']
        if scope=='account':
            base=root
            for part in ('accounts',store,context):base=private_directory(base/part)
            path=base/'session.json';output=value
        elif store in ('ozon','ozon_fresh'):
            if context!='home':raise AccountError('OZON_ROOT_HOME_ONLY')
            path=root/'ozon-cookies.json'
            output={'store':'ozon','cookies':value['cookies'],'valid_until':value['valid_until'],
                    'imported_at':value['captured_at'],'user_agent':value['user_agent'],
                    'session_scope':'unknown','source':'explicit_native_import'}
        else:
            base=private_directory(private_directory(root/'contexts')/context)
            path=base/f'{store}-cookies.json'
            output={'version':2,'store':store,'context_id':context,'cookies':value['cookies'],
                    'valid_until':value['valid_until'],'captured_at':value['captured_at']}
            if store in ('lamoda','lavka','aliexpress'):output['user_agent']=value['user_agent']
            if store=='lenta' and 'lenta_catalog' in value:
                output.update(version=3,user_agent=value['user_agent'],lenta_catalog=value['lenta_catalog'])
        if scope=='account':
            from .account_session_lock import account_lock_path
            lock=account_lock_path(root,store,context)
        else:lock=path.parent/('.'+path.name+'.import-lock')
        try:lock.mkdir(mode=0o700)
        except FileExistsError:raise AccountError('SESSION_IMPORT_BUSY') from None
        try:
            reload_strategy='new_account_reader_per_call'
            if scope=='catalog':
                from .catalog_reader_policy import reload_strategy as catalog_strategy
                reload_strategy=catalog_strategy(root)
            guard=_ozon_catalog_import(path) if scope=='catalog' and store in ('ozon','ozon_fresh') else nullcontext()
            with guard as held:
                # Server renewal may race an explicit browser import. Never overwrite a newer session.
                if expected_digest is not None:
                    from .accounts.core import digest
                    if (not isinstance(expected_digest,str) or not re.fullmatch('[0-9a-f]{64}',expected_digest)
                            or not path.exists() or digest(read_private(path))!=expected_digest):
                        raise AccountError('SOURCE_CHANGED')
                if path.exists() or path.is_symlink():
                    previous=read_private(path)
                    if isinstance(previous,list) and scope=='catalog' and store in ('ozon','ozon_fresh'):
                        previous={}  # The supported legacy Ozon export has no capture timestamp.
                    elif not isinstance(previous,dict):raise AccountError('PRIVATE_FILE_INVALID')
                    stamp_key='imported_at' if scope=='catalog' and store in ('ozon','ozon_fresh') else 'captured_at'
                    if stamp_key=='imported_at' and stamp_key not in previous:stamp_key='captured_at'
                    if stamp_key in previous:
                        stamp=previous[stamp_key]
                        if type(stamp) not in (int,float) or not math.isfinite(stamp) or stamp<=0:
                            raise AccountError('PRIVATE_FILE_INVALID')
                        if stamp>value['captured_at'] or stamp==value['captured_at'] and previous!=output:
                            raise AccountError('SOURCE_CHANGED')
                if scope=='account' and store=='ozon':
                    config_path=path.parent/'config.json'
                    if config_path.exists() or config_path.is_symlink():
                        from .accounts.runtime import load_config,history_identity
                        history_identity(load_config(config_path,store,context),output,live=True)
                imported=None
                if scope=='catalog' and store in ('ozon','ozon_fresh'):_save_catalog(path,output,held)
                else:save_private(path,output,backup=True)
                imported=True
        finally:lock.rmdir()
    except Exception as exc:
        code=str(exc) if isinstance(exc,AccountError) else None
        if code not in IMPORT_ERRORS:
            code=('SESSION_IMPORT_REJECTED' if imported is False else
                  'SESSION_IMPORT_FINALIZE_FAILED' if imported is True else 'SESSION_SYNC_OUTCOME_UNKNOWN')
        raise SnapshotImportError(code,imported=imported) from None
    return {'imported':True,'store':store,'scope':scope,'context_id':context,
            'live_verified':False,'authenticated_verified':False,
            'reload_strategy':reload_strategy,
            'address_verification_required':scope=='catalog' and store in ('ozon','ozon_fresh')}
