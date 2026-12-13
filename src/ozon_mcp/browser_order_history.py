"""Explicit normal-profile order captures for Ozon/Lamoda; no retailer I/O."""
import json
import math
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import time
from urllib.parse import quote
import uuid

from .accounts.core import AccountError,LABEL,canonical,digest
from .accounts.runtime import load_session
from .store_sessions import save_private

VERSIONS={'ozon':8,'lamoda':9}
KINDS={'ozon':'ozon_browser_rendered_snapshot','lamoda':'lamoda_orders'}
CACHES=frozenset({'network','service_worker','disk_cache','memory_cache','unknown'})
MAX_BYTES=256*1024
TTL=120
SNAPSHOT_KEYS=frozenset({'version','store','account','capture_id','nonce','session_sha256','buyer_fingerprint',
 'config_revision','captured_at','source_kind','source_requested_at','document_time_origin_ms','browser_source',
 'incognito','source_server_freshness','source_cache','projection'})
RECEIPT_METADATA=frozenset({'snapshot_version','browser_source','source_kind','source_requested_at',
 'document_time_origin_ms','captured_at','config_revision','source_server_freshness','source_cache'})


def is_order_request(message):
    if not isinstance(message,dict):return False
    value=message.get('snapshot') if message.get('operation')=='history_browser_import' else message
    return isinstance(value,dict) and isinstance(value.get('store'),str) and value['store'] in VERSIONS


def _legacy():
    from . import browser_history
    return browser_history


def _account(store,account):
    if not isinstance(store,str) or store not in VERSIONS or not isinstance(account,str) or not LABEL.fullmatch(account):
        raise AccountError('BROWSER_HISTORY_INVALID')


def _runtime(config_root,state_root,account,store):
    return _legacy()._runtime(config_root,state_root,account,store)


def _rows(value):
    if value['store']=='ozon':from .accounts.ozon_browser_history import rows_from_projection
    else:from .accounts.lamoda_browser_history import rows_from_projection
    return rows_from_projection(value['projection'])


def _number(value):
    if type(value) not in (int,float) or not math.isfinite(value) or value<=0:
        raise AccountError('BROWSER_HISTORY_INVALID')


def normalize(value):
    h=_legacy()
    try:
        if len(canonical(value).encode())>MAX_BYTES:raise AccountError('BROWSER_HISTORY_TOO_LARGE')
        if not isinstance(value,dict) or set(value)!=SNAPSHOT_KEYS:raise ValueError
        _account(value['store'],value['account'])
        if (type(value['version']) is not int or value['version']!=VERSIONS[value['store']]
                or value['browser_source']!='profile' or value['incognito'] is not False
                or value['source_kind']!=KINDS[value['store']] or value['source_server_freshness']!='unknown'
                or not isinstance(value['source_cache'],str) or value['source_cache'] not in CACHES):raise ValueError
        for key in ('capture_id','nonce'):h._uuid(value[key])
        for key in ('session_sha256','buyer_fingerprint','config_revision'):h._hash(value[key])
        for key in ('captured_at','source_requested_at','document_time_origin_ms'):_number(value[key])
        if value['source_requested_at']>value['captured_at']:raise ValueError
        rows=_rows(value)
        if len(rows)>1000 or len({(r['order_id'],r['line_id'])for r in rows})!=len(rows):raise ValueError
        return json.loads(canonical(value))
    except AccountError as exc:
        if str(exc)=='BROWSER_HISTORY_TOO_LARGE':raise
        raise AccountError('BROWSER_HISTORY_INVALID') from None
    except (ValueError,KeyError,TypeError,UnicodeError,RecursionError):
        raise AccountError('BROWSER_HISTORY_INVALID') from None


def _binding(runtime,*,fresh=True):
    try:
        c=runtime.configuration()
        if c['live_access'] is not True:raise AccountError('BROWSER_HISTORY_DISABLED')
        s=load_session(runtime.config_base/'session.json',runtime.store,runtime.account,live=fresh)
        if s.get('browser_source')!='profile' or s.get('incognito') is not False:
            raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        if runtime.store=='ozon':
            from .accounts.ozon_identity import binding,buyer_fingerprint
            buyer=binding(c['adapter'])
            if buyer is None or buyer_fingerprint(s,runtime.account,live=fresh)!=buyer:
                raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        else:
            adapter=c['adapter']
            if (set(adapter)!={'history_transport','buyer_fingerprint'} or adapter['history_transport']!='browser_orders'):
                raise AccountError('BROWSER_HISTORY_DISABLED')
            buyer=_legacy()._hash(adapter['buyer_fingerprint'])
        return digest(s),buyer,s['valid_until'],digest(c)
    except AccountError as exc:
        if str(exc) in ('SESSION_EXPIRED','BROWSER_HISTORY_DISABLED'):raise
        raise AccountError('BROWSER_HISTORY_BINDING_CHANGED') from None
    except (OSError,TypeError,KeyError):raise AccountError('BROWSER_HISTORY_BINDING_CHANGED') from None


def _fresh(value,token,now):
    if (token['valid_until']<=now or not token['prepared_at']-30<=value['captured_at']<=token['valid_until']
            or not now-TTL<=value['captured_at']<=now+30):
        raise AccountError('BROWSER_HISTORY_PREPARE_EXPIRED')
    if (value['source_requested_at']<token['prepared_at']-30
            or not now-TTL<=value['source_requested_at']<=min(now,value['captured_at'])+30
            or value['document_time_origin_ms']/1000>min(now,value['source_requested_at'],value['captured_at'])+30):
        raise AccountError('BROWSER_HISTORY_SOURCE_EXPIRED')
    # Lamoda's buyer witness comes from this document bootstrap, not a proven
    # identity cookie. An old tab cannot attest to the current imported buyer.
    if value['version']==9 and value['document_time_origin_ms']/1000<max(token['prepared_at']-30,now-TTL):
        raise AccountError('BROWSER_HISTORY_SOURCE_EXPIRED')


def prepare(config_root,state_root,account,request_id,*,store,snapshot_version,browser_source,now=None):
    h=_legacy();_account(store,account);h._uuid(request_id)
    if type(snapshot_version) is not int or snapshot_version!=VERSIONS[store] or browser_source!='profile':
        raise AccountError('NATIVE_REQUEST_INVALID')
    now=time.time() if now is None else now;rt=_runtime(config_root,state_root,account,store)
    with h._session_fence(rt):
        binding=_binding(rt)
        with rt.service()as(service,_):
            if service.session_generation!=binding[0] or service.configuration_revision!=binding[3]:
                raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
            with service.db()as db:
                h._tables(db);db.execute('BEGIN IMMEDIATE')
                old=db.execute('SELECT * FROM browser_history_preparations WHERE store=? AND account=? AND request_id=?',
                    (store,account,request_id)).fetchone()
                if old is not None:
                    if (old['snapshot_version']!=snapshot_version or old['browser_source']!='profile'
                            or old['session_sha256']!=binding[0] or old['buyer_fingerprint']!=binding[1]
                            or old['config_revision']!=binding[3] or old['valid_until']<=now
                            or old['consumed_capture_id'] is not None):raise AccountError('BROWSER_HISTORY_PREPARE_EXPIRED')
                    nonce,prepared,until=old['nonce'],old['prepared_at'],old['valid_until']
                else:
                    nonce,prepared,until=str(uuid.uuid4()),now,min(now+TTL,binding[2])
                    if until<=now:raise AccountError('SESSION_EXPIRED')
                    db.execute('INSERT INTO browser_history_preparations (store,account,request_id,nonce,session_sha256,buyer_fingerprint,prepared_at,valid_until,config_revision,snapshot_version,browser_source) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                        (store,account,request_id,nonce,binding[0],binding[1],prepared,until,binding[3],snapshot_version,'profile'))
                if _binding(rt)!=binding:raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
    return dict(version=1,request_id=request_id,store=store,account=account,nonce=nonce,session_sha256=binding[0],
        buyer_fingerprint=binding[1],prepared_at=prepared,valid_until=until,config_revision=binding[3],
        snapshot_version=snapshot_version,browser_source='profile',live_verified=False,authenticated_verified=False)


def _metadata(value):
    return {key:value['version'] if key=='snapshot_version' else value[key] for key in RECEIPT_METADATA}


def import_snapshot(snapshot,config_root,state_root,*,now=None):
    value=normalize(snapshot);h=_legacy();rt=_runtime(config_root,state_root,value['account'],value['store'])
    clock=time.time if now is None else lambda:now
    rows=_rows(value);sha=digest(value);store,account=value['store'],value['account']
    with h._session_fence(rt):
        binding=_binding(rt)
        with rt.service()as(service,_):
            if service.session_generation!=binding[0] or service.configuration_revision!=binding[3]:
                raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
            with service.db()as db:
                h._tables(db);db.execute('BEGIN IMMEDIATE')
                old=h._receipt(db,account,value['capture_id'],store)
                if old is not None:
                    if old['snapshot_sha256']!=sha or old['buyer_fingerprint']!=binding[1]:
                        raise AccountError('BROWSER_HISTORY_CAPTURE_CONFLICT')
                    if _binding(rt)!=binding:raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
                    return json.loads(old['receipt'])
                if (binding[:2]!=(value['session_sha256'],value['buyer_fingerprint'])
                        or binding[3]!=value['config_revision']):raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
                token=db.execute('SELECT * FROM browser_history_preparations WHERE store=? AND account=? AND nonce=?',
                    (store,account,value['nonce'])).fetchone()
                if token is None:raise AccountError('BROWSER_HISTORY_NOT_PREPARED')
                if (token['snapshot_version']!=value['version'] or token['browser_source']!='profile'
                        or token['session_sha256']!=binding[0] or token['buyer_fingerprint']!=binding[1]
                        or token['config_revision']!=binding[3] or token['consumed_capture_id'] is not None):
                    raise AccountError('BROWSER_HISTORY_NONCE_INVALID')
                at=clock();_fresh(value,token,at)
                if _binding(rt)!=binding:raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
                service._import_history(db,rows,source='browser_export')
                result=dict(version=1,store=store,account=account,capture_id=value['capture_id'],snapshot_sha256=sha,
                    rows=len(rows),orders=len({r['order_id']for r in rows}),source='browser_export',imported=True,
                    live_verified=False,authenticated_verified=False,**_metadata(value))
                db.execute('INSERT INTO browser_history_receipts VALUES (?,?,?,?,?,?,?)',
                    (store,account,value['capture_id'],sha,binding[1],canonical(result),at))
                db.execute('UPDATE browser_history_preparations SET consumed_capture_id=? WHERE store=? AND account=? AND nonce=?',
                    (value['capture_id'],store,account,value['nonce']))
                if _binding(rt)!=binding:raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
                _fresh(value,token,clock())
    return result


def receipt(config_root,state_root,account,capture_id,*,store):
    h=_legacy();_account(store,account);h._uuid(capture_id);rt=_runtime(config_root,state_root,account,store)
    binding=_binding(rt,fresh=False);path=rt.state_base/'orders.sqlite3'
    if any(p.is_symlink()for p in (path,*path.parents)):raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
    try:info=path.lstat()
    except FileNotFoundError:raise AccountError('BROWSER_HISTORY_RECEIPT_NOT_FOUND') from None
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077:
        raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
    db=sqlite3.connect('file:'+quote(str(path),safe='/')+'?mode=ro',uri=True,timeout=3);db.row_factory=sqlite3.Row
    try:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='browser_history_receipts'").fetchone()is None:
            raise AccountError('BROWSER_HISTORY_RECEIPT_NOT_FOUND')
        old=h._receipt(db,account,capture_id,store)
        if old is None or old['buyer_fingerprint']!=binding[1]:raise AccountError('BROWSER_HISTORY_RECEIPT_NOT_FOUND')
        if _binding(rt,fresh=False)!=binding:raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        return json.loads(old['receipt'])
    finally:db.close()


def bind(config_root,state_root,account,buyer_fingerprint,*,store):
    h=_legacy();_account(store,account);h._hash(buyer_fingerprint);rt=_runtime(config_root,state_root,account,store)
    with h._session_fence(rt):
        c=rt.configuration();s=load_session(rt.config_base/'session.json',store,account,live=True);sha=digest(s)
        if (c['live_access']is not True or c['permissions'].get('cart_write') or c['permissions'].get('checkout')):
            raise AccountError('BROWSER_HISTORY_DISABLED')
        if s.get('browser_source')!='profile' or s.get('incognito')is not False:raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        if store=='ozon':
            if _binding(rt)[1]!=buyer_fingerprint:raise AccountError('BUYER_BINDING_CONFLICT')
            updated=c
        else:
            adapter={'history_transport':'browser_orders','buyer_fingerprint':buyer_fingerprint}
            if c['adapter'] not in ({},adapter):raise AccountError('BUYER_BINDING_CONFLICT')
            updated={**c,'adapter':adapter}
        def unchanged(expected):
            if rt.configuration()!=expected or digest(load_session(rt.config_base/'session.json',store,account,live=True))!=sha:
                raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        def checked(expected):
            unchanged(expected)
            if _binding(rt)[1]!=buyer_fingerprint:raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        unchanged(c)
        if updated!=c:
            try:
                save_private(rt.config_base/'config.json',updated,backup=True);checked(updated)
            except Exception:raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN') from None
        else:checked(c)
    return dict(version=1,store=store,account=account,buyer_fingerprint=buyer_fingerprint,config_revision=digest(updated),
        bound=True,live_verified=False,authenticated_verified=False)


def _request(message):
    h=_legacy()
    if not isinstance(message,dict):raise AccountError('NATIVE_REQUEST_INVALID')
    op=message.get('operation');base={'version','operation','request_id'}
    expected=base|({'snapshot'} if op=='history_browser_import' else {'store','account'}|
        ({'snapshot_version','browser_source'} if op=='history_browser_prepare' else {'capture_id'} if op=='history_browser_receipt'
         else {'buyer_fingerprint'} if op=='history_browser_bind' else set()))
    if not isinstance(op,str) or op not in h.OPERATIONS or set(message)!=expected or type(message['version'])is not int or message['version']!=1:
        raise AccountError('NATIVE_REQUEST_INVALID')
    h._uuid(message['request_id'])
    if op=='history_browser_import':value=normalize(message['snapshot']);store,account=value['store'],value['account']
    else:
        store,account=message['store'],message['account'];_account(store,account)
        if op=='history_browser_prepare' and (type(message['snapshot_version'])is not int
                or message['snapshot_version']!=VERSIONS[store] or message['browser_source']!='profile'):
            raise AccountError('NATIVE_REQUEST_INVALID')
        if op=='history_browser_bind':h._hash(message['buyer_fingerprint'])
        if op=='history_browser_receipt':h._uuid(message['capture_id'])
    if len(canonical(message).encode())>MAX_BYTES+4096:raise AccountError('BROWSER_HISTORY_TOO_LARGE')
    return op,store,account


def dispatch(message,config_root,state_root):
    op,store,account=_request(message)
    if op=='history_browser_import':result=import_snapshot(message['snapshot'],config_root,state_root)
    elif op=='history_browser_prepare':result=prepare(config_root,state_root,account,message['request_id'],store=store,
        snapshot_version=message['snapshot_version'],browser_source=message['browser_source'])
    elif op=='history_browser_bind':result=bind(config_root,state_root,account,message['buyer_fingerprint'],store=store)
    else:result=receipt(config_root,state_root,account,message['capture_id'],store=store)
    return {**result,'request_id':message['request_id']}


def handle(message,*,target=None,config_path=None,runner=subprocess.run):
    h=_legacy();result=dict(version=1,imported=False,live_verified=False,authenticated_verified=False);sent=False
    try:
        op,store,account=_request(message);request=message['request_id'];result.update(request_id=request,store=store,account=account)
        if op=='history_browser_import':result['capture_id']=message['snapshot']['capture_id']
        if op=='history_browser_receipt':result['capture_id']=message['capture_id']
        if target is None:target=h.load_target(config_path,account=True)
        h.trusted_target(target);sent=True
        completed=h.run_receiver(message,target,h.RECEIVER,runner,include_state_dir=True)
        if len(completed.stdout)>4096:raise ValueError
        from .store_native import _json
        reply=_json(completed.stdout)
        if completed.returncode!=0:
            if isinstance(reply,dict) and set(reply)=={'error'} and reply['error']in h.ERRORS:
                result.update(error=reply['error'],imported=None if reply['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' else False)
                return result
            raise ValueError
        expected=(h.BIND_KEYS if op=='history_browser_bind' else h.PREPARE_KEYS|{'config_revision','snapshot_version','browser_source'}
            if op=='history_browser_prepare' else h.RECEIPT_KEYS|RECEIPT_METADATA)
        if (not isinstance(reply,dict) or set(reply)!=expected or type(reply['version'])is not int or reply['version']!=1
                or reply['request_id']!=request or reply['store']!=store or reply['account']!=account
                or reply['live_verified']is not False or reply['authenticated_verified']is not False):raise ValueError
        h._hash(reply['config_revision'])
        if op=='history_browser_bind':
            if reply['bound']is not True or reply['buyer_fingerprint']!=message['buyer_fingerprint']:raise ValueError
        else:
            if type(reply['snapshot_version'])is not int or reply['snapshot_version']!=VERSIONS[store] or reply['browser_source']!='profile':raise ValueError
            if op=='history_browser_prepare':
                h._uuid(reply['nonce']);h._hash(reply['session_sha256']);h._hash(reply['buyer_fingerprint'])
                _number(reply['prepared_at']);_number(reply['valid_until'])
                if not reply['prepared_at']<reply['valid_until']<=reply['prepared_at']+TTL:raise ValueError
            else:
                h._hash(reply['snapshot_sha256'])
                if (reply['capture_id']!=result['capture_id'] or reply['imported']is not True or reply['source']!='browser_export'
                        or type(reply['rows'])is not int or not 0<=reply['rows']<=1000 or type(reply['orders'])is not int
                        or not 0<=reply['orders']<=reply['rows'] or reply['source_kind']!=KINDS[store]
                        or reply['source_server_freshness']!='unknown' or not isinstance(reply['source_cache'],str)
                        or reply['source_cache']not in CACHES):raise ValueError
                for key in ('captured_at','source_requested_at','document_time_origin_ms'):_number(reply[key])
                if reply['source_requested_at']>reply['captured_at']:raise ValueError
                if op=='history_browser_import':
                    value=normalize(message['snapshot']);rows=_rows(value)
                    if (reply['snapshot_sha256']!=digest(value) or reply['rows']!=len(rows)
                            or reply['orders']!=len({r['order_id']for r in rows})
                            or any(reply[k]!=v for k,v in _metadata(value).items())):raise ValueError
        return reply
    except Exception as exc:
        code=str(exc);result.update(error='BROWSER_HISTORY_OUTCOME_UNKNOWN' if sent else code if code in h.ERRORS else 'NATIVE_REQUEST_INVALID',
            imported=None if sent else False)
        return result
