"""Explicit Dixy NEW-guest renewal. No timer or MCP tool is registered.

Private dixy-refresh.json pins the already approved address, coordinate witness
and existing proxy. refresh stages a new guest; publish is a separate local CAS.
Unfinished intent blocks another guest/address POST, including after a restart.
"""
from __future__ import annotations
from contextlib import ExitStack, contextmanager
import argparse
import fcntl
import json
import math
import os
from pathlib import Path
import re
import stat
import time
from types import SimpleNamespace
from urllib.parse import urlencode
import uuid

from . import dixy_native as native, store_gate, dixy_control
from .accounts.core import digest, private_directory
from .addressed_catalog import cookie_jar
from .grocery import StoreError, private_json
from .store_sessions import save_private
from .store_proxy import session_options, store_proxy

_ERRORS={'DIXY_REFRESH_STORE_UNVERIFIED','DIXY_REFRESH_NO_PRODUCTS','DIXY_REFRESH_NOT_FRESH_GUEST',
         'DIXY_CONTROL_BUSY','DIXY_CONTROL_INVALID','DIXY_CONTROL_RECOVERY_REQUIRED',
         'DIXY_REFRESH_BUSY','DIXY_REFRESH_UNFINISHED','DIXY_REFRESH_OUTCOME_UNKNOWN',
         'DIXY_REFRESH_ACTIVE_CONTEXT_CHANGED','DIXY_REFRESH_POLICY_CHANGED','DIXY_REFRESH_POLICY_INVALID',
         'DIXY_REFRESH_ADDRESS_NOT_APPROVED','DIXY_REFRESH_STATE_INVALID','DIXY_REFRESH_IDENTITY_MISMATCH',
         'DIXY_REFRESH_NOT_VERIFIED','DIXY_REFRESH_REQUEST_ID_REQUIRED','SESSION_CHANGED_RECONNECT_CONTEXT',
         'DIXY_SELECTED_ADDRESS_UNVERIFIED','DIXY_DELIVERY_MODE_UNVERIFIED','DIXY_CATALOG_DEPOT_MISMATCH',
         'DIXY_SEARCH_SCHEMA_CHANGED','DIXY_PRODUCT_SCHEMA_CHANGED','DIXY_PRICE_SCHEMA_CHANGED',
         'HTTP_ONLY_BLOCKED','CHALLENGE_REQUIRED','HTTP_REQUEST_FAILED','RESPONSE_TOO_LARGE',
         'REQUEST_BUDGET_EXCEEDED','UPSTREAM_ERROR','INVALID_RESPONSE_ENCODING','INVALID_JSON',
         'COOKIE_DOMAIN_DENIED','SESSION_EXPIRED','SESSION_INVALID','SESSION_IMPORT_BUSY'}


def _failure(exc):
    code=str(exc).split(':',1)[0] if isinstance(exc,StoreError) else ''
    return code if code in _ERRORS else 'DIXY_REFRESH_FAILED'


def _save(path, value):
    save_private(path, value)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)


@contextmanager
def _locked(context, root):
    folder = private_directory(native._folder(context, root))
    state = private_directory(folder / 'dixy-refresh')
    fd = os.open(state/'lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_nlink != 1:
            raise StoreError('DIXY_REFRESH_STATE_INVALID')
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise StoreError('DIXY_REFRESH_BUSY') from None
        yield folder, state
    finally: os.close(fd)


def _read(path):
    return private_json(path, 512*1024) if path.exists() or path.is_symlink() else None


@contextmanager
def _import_locked(folder):
    # Use the importer's exact lock, so CAS and both replacements exclude it.
    lock=folder/'.dixy-cookies.json.import-lock'
    try:lock.mkdir(mode=0o700)
    except FileExistsError:raise StoreError('SESSION_IMPORT_BUSY') from None
    try:yield
    finally:lock.rmdir()


def _policy(folder, context, *, allow_partial=False):
    p = private_json(folder/'dixy-refresh.json', 32768)
    if (set(p) != {'version','context_id','address','lon','lat','coordinate_witness','proxy'}
            or type(p['version']) is not int or p['version'] != 1 or p['context_id'] != context
            or not isinstance(p['address'],str) or not 8 <= len(p['address']) <= 300
            or not re.search('[0-9]',p['address']) or any(ord(c)<32 for c in p['address'])
            or p['proxy'] != store_proxy() or p['proxy'] is None):
        raise StoreError('DIXY_REFRESH_POLICY_INVALID')
    for key, bound in (('lon',180),('lat',90)):
        if type(p[key]) not in (int,float) or not math.isfinite(p[key]) or not -bound <= p[key] <= bound:
            raise StoreError('DIXY_REFRESH_POLICY_INVALID')
    w = p['coordinate_witness']
    if (not isinstance(w,dict) or set(w) != {'source','address','observed_at','sha256'}
            or w['source'] != 'lavka_exact_house' or w['address'] != p['address']
            or type(w['observed_at']) not in (int,float) or not math.isfinite(w['observed_at'])
            or not 0 < w['observed_at'] <= time.time()+30
            or not isinstance(w['sha256'],str) or not re.fullmatch('[a-f0-9]{64}',w['sha256'])):
        raise StoreError('DIXY_REFRESH_POLICY_INVALID')
    active = private_json(folder/'dixy-native.json',32768)
    if (set(active) != native._PROFILE_KEYS or active['store'] != 'dixy' or active['context_id'] != context
            or active['mode'] != 'delivery' or active['source'] != 'guest_catalog_selection'
            or native.courier.canonical_address(active['address']) != native.courier.canonical_address(p['address'])):
        raise StoreError('DIXY_REFRESH_ADDRESS_NOT_APPROVED')
    old = private_json(folder/'dixy-cookies.json',512*1024)
    if (old.get('store') != 'dixy' or old.get('context_id') != context
            or (not allow_partial and active['session_revision'] != digest(old))):
        raise StoreError('SESSION_CHANGED_RECONNECT_CONTEXT')
    return p, old, active


def _snapshot(session, context, created):
    values=[]
    for c in session.cookies.jar:
        if c.expires is not None and c.expires <= time.time(): continue
        is_session = c.discard or c.expires is None
        values.append({'name':c.name,'value':c.value,'domain':c.domain,'path':c.path or '/',
                       'hostOnly':not c.domain_specified,'secure':bool(c.secure),
                       'httpOnly':c.has_nonstandard_attr('HttpOnly'),'session':is_session,
                       'expires':None if is_session else min(c.expires,created+3600)})
    result={'version':2,'store':'dixy','context_id':context,'captured_at':created,
            'valid_until':created+3600,'cookies':values}
    # Shared validator checks first-party domains/flags/expiry before persistence.
    from http.cookiejar import CookieJar
    cookie_jar(SimpleNamespace(store='dixy',session=result),CookieJar())
    return result


class _Transport:
    def __init__(self, session, created):
        self.session=session;self.created=created;self.deadline=time.monotonic()+90
    def request(self, method, url, data=None):
        if url not in (native.ORIGIN+'/',native.CATALOG,native.SEARCH,
                       native.ORIGIN+'/ajax/ajax.php') and not url.startswith(native.SEARCH+'?block=quickSearch&searchQuery='):
            raise StoreError('ENDPOINT_DENIED')
        if method=='POST':
            action=data.get('action') if isinstance(data,dict) else None
            keys={'action','lat','lon','isDelivery'} if action=='getNearestStore' else {'action','isDelivery','store_id','coords','address'}
            if url!=native.ORIGIN+'/ajax/ajax.php' or action not in ('getNearestStore','saveStore') or set(data)!=keys:
                raise StoreError('ENDPOINT_DENIED')
        elif method!='GET' or data is not None:raise StoreError('ENDPOINT_DENIED')
        store_gate.check('dixy')
        remaining=self.deadline-time.monotonic()
        if remaining<=0 or not self.created-30 <= time.time() < self.created+3600:
            raise StoreError('REQUEST_BUDGET_EXCEEDED')
        body=bytearray();overflow=False
        def collect(chunk):
            nonlocal overflow
            if len(body)+len(chunk)>native.MAX_BYTES:overflow=True;return 0xFFFFFFFF
            body.extend(chunk);return len(chunk)
        kwargs=dict(headers={'Accept-Language':'ru-RU,ru;q=0.9','Referer':native.ORIGIN+'/'},
                    verify=True,allow_redirects=False,timeout=min(20,remaining),content_callback=collect)
        if data is not None:kwargs['data']=data
        try:r=self.session.request(method,url,**kwargs)
        except Exception:raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'HTTP_REQUEST_FAILED') from None
        if overflow:raise StoreError('RESPONSE_TOO_LARGE')
        code=r.status_code
        if code in (401,403,429) or 300<=code<400:
            store_gate.refuse('dixy',f'HTTP_{code}',r.headers.get('retry-after'));raise StoreError('HTTP_ONLY_BLOCKED')
        if code!=200:raise StoreError('UPSTREAM_ERROR')
        try:text=body.decode('utf-8',errors='strict')
        except UnicodeError:raise StoreError('INVALID_RESPONSE_ENCODING') from None
        if store_gate.is_challenge(text) or (text.lstrip().startswith('<') and 'js-challenge-loader' in text):
            store_gate.refuse('dixy','CHALLENGE');raise StoreError('CHALLENGE_REQUIRED')
        return text


def _new_session(factory):
    if factory is None:
        from curl_cffi.requests import Session
        factory=lambda:Session(impersonate='chrome',trust_env=False,verify=True,**session_options())
    session=factory()
    if list(session.cookies.jar):session.close();raise StoreError('DIXY_REFRESH_NOT_FRESH_GUEST')
    return session


def _verify(transport, profile, stage=lambda _:None):
    stage('verify_address_before')
    native._verify_address(transport.request('GET',native.CATALOG),profile)
    query='молоко'
    stage('verify_products')
    data=native.dc.strict_json(transport.request('GET',native.SEARCH+'?'+urlencode({'block':'quickSearch','searchQuery':query})))
    if not native._items(data,query,profile):raise StoreError('DIXY_REFRESH_NO_PRODUCTS')
    stage('verify_address_after')
    native._verify_address(transport.request('GET',native.CATALOG),profile)


def _refresh(context='home', *, root=None, session_factory=None, lease):
    """Stage one new guest only. Existing runtime profile/cookies are not modified."""
    with ExitStack() as stack:
        try:
            folder,state=stack.enter_context(_locked(context,root))
            previous=_read(state/'attempt.json')
            if previous and previous.get('status')!='published':return {'status':'requires_action','code':'DIXY_REFRESH_UNFINISHED'}
            policy,old,active=_policy(folder,context)
        except Exception:
            lease.complete()  # Only local readiness was rechecked; no HTTP is possible here.
            raise
        store_gate.check('dixy')
        created=time.time()  # Fresh guest creation anchor, before bootstrap/selection/verification.
        attempt={'version':1,'request_id':str(uuid.uuid4()),'status':'preparing','created_at':created,
                 'valid_until':created+3600,'context_id':context,'policy_sha256':digest(policy),
                 'baseline_cookies':digest(old),'baseline_profile':digest(active),'stage':'bootstrap'}
        _save(state/'attempt.json',attempt)
        session=None;checkpoint=None
        try:
            session=_new_session(session_factory);transport=_Transport(session,created)
            transport.request('GET',native.ORIGIN+'/')
            attempt['stage']='lookup_store'
            point=native.dc.strict_json(transport.request('POST',native.ORIGIN+'/ajax/ajax.php',
                  {'action':'getNearestStore','lat':str(policy['lat']),'lon':str(policy['lon']),'isDelivery':'true'}))
            identity=point.get('store_id',point.get('ID')) if isinstance(point,dict) else None
            address=point.get('ADDRESS') if isinstance(point,dict) else None
            if (type(identity) not in (int,str) or not re.fullmatch('[1-9][0-9]{0,15}',str(identity))
                    or not isinstance(address,str) or not 8<=len(address)<=500 or any(ord(c)<32 for c in address)):
                raise StoreError('DIXY_REFRESH_STORE_UNVERIFIED')
            profile={**active,'depot_id':str(identity),'depot_address':address}
            checkpoint={'version':1,'request_id':attempt['request_id'],'verified':False,
                        'snapshot':_snapshot(session,context,created),'profile':profile}
            checkpoint['profile']['session_revision']=digest(checkpoint['snapshot'])
            _save(state/'candidate.json',checkpoint)
            attempt.update(status='pending',stage='select_address');_save(state/'attempt.json',attempt)  # fsync before the only address POST.
            transport.request('POST',native.ORIGIN+'/ajax/ajax.php',{'action':'saveStore','isDelivery':'true',
                'store_id':str(identity),'coords':str(policy['lon'])+','+str(policy['lat']),'address':policy['address']})
            _verify(transport,profile,lambda name:attempt.update(stage=name))
            checkpoint.update(snapshot=_snapshot(session,context,created),verified=True)
            checkpoint['profile']['session_revision']=digest(checkpoint['snapshot'])
            _save(state/'candidate.json',checkpoint)
            attempt.update(status='verified',stage='verified');_save(state/'attempt.json',attempt)
            return {'status':'verified','request_id':attempt['request_id'],'valid_until':created+3600,'published':False}
        except Exception as exc:
            # Keep the exact guest for explicit read-only reconciliation, never another POST.
            if session is not None and checkpoint is not None:
                checkpoint['snapshot']=_snapshot(session,context,created)
                checkpoint['profile']['session_revision']=digest(checkpoint['snapshot'])
                _save(state/'candidate.json',checkpoint)
            attempt.update(status='unknown',code=_failure(exc));_save(state/'attempt.json',attempt)
            return {'status':'requires_action','code':'DIXY_REFRESH_OUTCOME_UNKNOWN','request_id':attempt['request_id']}
        finally:
            if session is not None:session.close()


def _candidate(state, attempt, request_id):
    if not attempt or attempt.get('request_id')!=request_id:raise StoreError('DIXY_REFRESH_IDENTITY_MISMATCH')
    if not time.time()<attempt['valid_until']:raise StoreError('SESSION_EXPIRED')
    value=private_json(state/'candidate.json',512*1024)
    if value.get('request_id')!=request_id or value.get('version')!=1:raise StoreError('DIXY_REFRESH_IDENTITY_MISMATCH')
    snap=value['snapshot']
    profile=value['profile']
    if (snap.get('version')!=2 or snap.get('store')!='dixy' or snap.get('context_id')!=attempt['context_id']
            or set(profile)!=native._PROFILE_KEYS or profile['store']!='dixy' or profile['context_id']!=attempt['context_id']
            or profile['mode']!='delivery' or profile['source']!='guest_catalog_selection'
            or profile['session_revision']!=digest(snap)):
        raise StoreError('DIXY_REFRESH_IDENTITY_MISMATCH')
    if (snap.get('captured_at')!=attempt['created_at'] or snap.get('valid_until')!=attempt['valid_until']
            or attempt['valid_until']!=attempt['created_at']+3600 or not time.time()<attempt['valid_until']):
        raise StoreError('SESSION_EXPIRED')
    return value


def _target(value, policy):
    if native.courier.canonical_address(value['profile']['address'])!=native.courier.canonical_address(policy['address']):
        raise StoreError('DIXY_REFRESH_ADDRESS_NOT_APPROVED')


def _reconcile(request_id, context='home', *, root=None, session_factory=None, lease):
    """Explicit exact-guest GETs only; no new guest/selection POST or time renewal."""
    with ExitStack() as stack:
        try:
            folder,state=stack.enter_context(_locked(context,root))
            attempt=_read(state/'attempt.json');value=_candidate(state,attempt,request_id)
            policy,_,_=_policy(folder,context)
            if digest(policy)!=attempt['policy_sha256']:raise StoreError('DIXY_REFRESH_POLICY_CHANGED')
            _target(value,policy)
        except Exception:
            lease.complete()  # A local mismatch must not manufacture an unknown HTTP outcome.
            raise
        store_gate.check('dixy');session=_new_session(session_factory)
        try:
            cookie_jar(SimpleNamespace(store='dixy',session=value['snapshot']),session.cookies.jar)
            _verify(_Transport(session,attempt['created_at']),value['profile'],lambda name:attempt.update(stage=name))
            value['snapshot']=_snapshot(session,context,attempt['created_at'])
            value['profile']['session_revision']=digest(value['snapshot']);value['verified']=True
            _save(state/'candidate.json',value);attempt['status']='verified';_save(state/'attempt.json',attempt)
            return {'status':'verified','request_id':request_id,'valid_until':attempt['valid_until'],'published':False}
        except Exception as exc:
            attempt.update(status='unknown',code=_failure(exc));_save(state/'attempt.json',attempt)
            return {'status':'requires_action','code':attempt['code'],'request_id':request_id}
        finally:session.close()


def refresh(context='home', *, root=None, session_factory=None):
    # Validate local readiness before recording an HTTP intent. Rechecked under the
    # existing refresh lock in _refresh, so a racing caller still cannot replay POST.
    with _locked(context, root) as (folder, state):
        previous = _read(state / 'attempt.json')
        if previous and previous.get('status') != 'published':
            return {'status': 'requires_action', 'code': 'DIXY_REFRESH_UNFINISHED'}
        _policy(folder, context)
    with dixy_control.operation(root=folder.parents[1]) as lease:
        result = _refresh(context, root=root, session_factory=session_factory, lease=lease)
        if (result.get('status') == 'verified'
                or result.get('code') == 'DIXY_REFRESH_UNFINISHED'):
            lease.complete()  # A racing local intent stopped _refresh before any HTTP.
        return result


def reconcile(request_id, context='home', *, root=None, session_factory=None):
    with _locked(context, root) as (folder, state):
        attempt = _read(state / 'attempt.json')
        value = _candidate(state, attempt, request_id)
        policy, _, _ = _policy(folder, context)
        if digest(policy) != attempt['policy_sha256']:
            raise StoreError('DIXY_REFRESH_POLICY_CHANGED')
        _target(value, policy)
    with dixy_control.operation(root=folder.parents[1]) as lease:
        result = _reconcile(request_id, context, root=root, session_factory=session_factory, lease=lease)
        if result.get('status') == 'verified':
            lease.complete()
        return result


def publish(request_id, context='home', *, root=None):
    """Publish exact verified bytes locally. Interrupted pair updates fail closed."""
    with _locked(context,root) as (folder,state), _import_locked(folder):
        attempt=_read(state/'attempt.json');value=_candidate(state,attempt,request_id)
        if attempt['status'] not in ('verified','publishing','published') or value.get('verified') is not True:
            raise StoreError('DIXY_REFRESH_NOT_VERIFIED')
        policy,_,_=_policy(folder,context,allow_partial=True)
        if digest(policy)!=attempt['policy_sha256']:raise StoreError('DIXY_REFRESH_POLICY_CHANGED')
        _target(value,policy)
        pairs=(('dixy-cookies.json',value['snapshot'],'baseline_cookies'),('dixy-native.json',value['profile'],'baseline_profile'))
        for name,data,key in pairs:
            if digest(private_json(folder/name,512*1024)) not in (attempt[key],digest(data)):
                raise StoreError('DIXY_REFRESH_ACTIVE_CONTEXT_CHANGED')
        attempt['status']='publishing';_save(state/'attempt.json',attempt)
        for name,data,_ in pairs:_save(folder/name,data)
        attempt['status']='published';_save(state/'attempt.json',attempt)
        return {'status':'published','request_id':request_id,'valid_until':attempt['valid_until']}


def prune(context='home', *, root=None):
    """Redact only an expired checkpoint; retain its terminal/UNKNOWN intent."""
    if not (native._folder(context,root)/'dixy-refresh').exists():return 0
    with _locked(context,root) as (_,state):
        attempt=_read(state/'attempt.json');value=_read(state/'candidate.json')
        if not attempt or not value or 'snapshot' not in value:return 0
        snap=value['snapshot'];profile=value.get('profile')
        if (not isinstance(snap,dict) or not isinstance(profile,dict) or set(profile)!=native._PROFILE_KEYS
                or type(value.get('version')) is not int or value['version']!=1
                or type(snap.get('version')) is not int or snap['version']!=2
                or not isinstance(value.get('request_id'),str)
                or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',value['request_id'])
                or snap.get('store')!='dixy' or snap.get('context_id')!=context
                or profile.get('store')!='dixy' or profile.get('context_id')!=context
                or profile.get('session_revision')!=digest(snap)):
            return 0
        created=snap.get('captured_at');until=snap.get('valid_until')
        same=value['request_id']==attempt.get('request_id')
        # A failed new bootstrap can leave the previous published checkpoint.
        # Redact it only when the new intent pins that exact pair as its baseline.
        if (not same and (value.get('verified') is not True
                or digest(snap)!=attempt.get('baseline_cookies')
                or digest(profile)!=attempt.get('baseline_profile'))):return 0
        if (type(created) not in (int,float)
                or type(until) not in (int,float) or not math.isfinite(created) or not math.isfinite(until)
                or not 0<created<until<=created+3600 or (same and until!=attempt.get('valid_until'))
                or until>time.time()):return 0
        _save(state/'candidate.json',{'version':1,'request_id':value['request_id'],
              'credentials_expired_at':until,'snapshot_sha256':digest(snap),
              'profile_sha256':digest(value.get('profile')),'verified':value.get('verified') is True})
        return 1


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation',choices=('refresh','reconcile','publish','prune'))
    parser.add_argument('--context',default='home');parser.add_argument('--request-id')
    args=parser.parse_args()
    try:
        if args.operation=='prune':result={'status':'pruned','removed':prune(args.context)}
        elif args.operation=='refresh':result=refresh(args.context)
        elif not args.request_id:raise StoreError('DIXY_REFRESH_REQUEST_ID_REQUIRED')
        elif args.operation=='reconcile':result=reconcile(args.request_id,args.context)
        else:result=publish(args.request_id,args.context)
    except Exception as exc:result={'status':'requires_action','code':_failure(exc)}
    print(json.dumps(result))
    return 0 if result.get('status') in ('verified','published','pruned') else 1


if __name__=='__main__':raise SystemExit(main())
