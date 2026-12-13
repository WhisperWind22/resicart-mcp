"""Local per-target catalog import custody, shared by Chrome split contexts.

Only capture identity is persisted. A lost reply never authorizes another send;
read-only exact receipt reconciliation is the sole way to release custody.
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import tempfile
import time
import uuid

from . import browser_catalog, session_target
from .wb_capture import private_directory

LABEL = re.compile(r'^[a-z0-9][a-z0-9_-]{0,31}$')
STORES = {'lamoda': ('import_browser_catalog', 'browser_catalog_receipt'),
          'wildberries': ('import_wb_browser_catalog', 'wb_browser_catalog_receipt')}
MAX_LEGACY = 128


def _identity(value):
    if (not isinstance(value, dict) or set(value) != {'capture_id', 'captured_at'}
            or not isinstance(value['capture_id'], str)
            or type(value['captured_at']) not in (int, float)
            or not math.isfinite(value['captured_at']) or value['captured_at'] <= 0):
        raise ValueError('invalid identity')
    if str(uuid.UUID(value['capture_id'])) != value['capture_id']:
        raise ValueError('invalid identity')
    return dict(value)


def _load(path, target_hash):
    if not path.exists() and not path.is_symlink():
        return {'version': 1, 'target_hash': target_hash, 'pending': None, 'resolved': [], 'high_water': 0}
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077 or st.st_nlink != 1:
            raise ValueError('invalid custody')
        raw = f.read(65537)
    if len(raw) > 65536:
        raise ValueError('invalid custody')
    value = json.loads(raw)
    if (not isinstance(value, dict) or set(value) != {'version','target_hash','pending','resolved','high_water'}
            or type(value['version']) is not int or value['version'] != 1
            or value['target_hash'] != target_hash or not isinstance(value['resolved'], list)
            or len(value['resolved']) > MAX_LEGACY or type(value['high_water']) not in (int, float)
            or not math.isfinite(value['high_water']) or value['high_water'] < 0):
        raise ValueError('invalid custody')
    if value['pending'] is not None:
        pending=value['pending']
        if (not isinstance(pending,dict) or set(pending) != {'identity','ticket','phase','until'}
                or pending['phase'] not in ('prepared','dispatching') or not isinstance(pending['ticket'],str)
                or str(uuid.UUID(pending['ticket'])) != pending['ticket']
                or type(pending['until']) not in (int,float) or not math.isfinite(pending['until']) or pending['until'] < 0):
            raise ValueError('invalid custody')
        if _identity(pending['identity'])['captured_at'] > value['high_water']:
            raise ValueError('invalid custody')
    for item in value['resolved']:
        _identity(item)
    return value


def _save(path, state):
    fd, temporary = tempfile.mkstemp(prefix='.catalog-guard-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(state, f, separators=(',', ':'), allow_nan=False)
            f.flush(); os.fsync(f.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try: os.fsync(directory)
        finally: os.close(directory)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)


def _receipt_matches(value, expected, store, context, request_id):
    return (isinstance(value, dict) and set(value)=={'version','request_id','imported','live_verified','store','context_id','captured_at','valid_until','capture_id','snapshot_sha256','items'}
            and type(value.get('version')) is int and value['version']==1 and value.get('request_id')==request_id
            and value.get('imported') is True
            and value.get('store') == store and value.get('context_id') == context
            and value.get('capture_id') == expected['capture_id']
            and type(value.get('captured_at')) in (int, float)
            and value.get('captured_at') == expected['captured_at']
            and type(value.get('valid_until')) in (int, float)
            and value.get('valid_until') == expected['captured_at'] + 600
            and value.get('live_verified') is False
            and type(value.get('items')) is int and 1 <= value['items'] <= 100
            and isinstance(value.get('snapshot_sha256'), str)
            and re.fullmatch(r'[0-9a-f]{64}', value['snapshot_sha256']) is not None)


def handle(message, *, config_path=None, root=None, delegate=None, validate_snapshot=None):
    """Reserve, send, or reconcile using private durable per-target custody."""
    request_id = message.get('request_id') if isinstance(message, dict) else None
    result = {'version': 1, 'request_id': '', 'imported': False, 'live_verified': False}
    try:
        if not isinstance(message, dict) or message.get('version') != 1 or type(message.get('version')) is not int:
            raise ValueError('schema')
        operation, store, context = message.get('operation'), message.get('store'), message.get('context_id')
        keys = {'version','operation','request_id','store','context_id'}
        if operation == 'catalog_guard_reserve': keys |= {'legacy','identity'}
        elif operation == 'catalog_guard_reconcile': keys.add('legacy')
        elif operation == 'catalog_guard_import': keys |= {'snapshot','ticket'}
        else: raise ValueError('schema')
        if (set(message) != keys or store not in STORES or not isinstance(context, str) or not LABEL.fullmatch(context)
                or not isinstance(request_id, str) or str(uuid.UUID(request_id)) != request_id):
            raise ValueError('schema')
        result['request_id']=request_id
        result.update(store=store, context_id=context)
        legacy = message.get('legacy', [])
        if not isinstance(legacy,list) or len(legacy)>MAX_LEGACY: raise ValueError('legacy')
        legacy = [_identity(item) for item in legacy]
        target = session_target.load(config_path) if root is None else {'fixture': True}
        target_hash = hashlib.sha256(json.dumps(target, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        base = (Path(config_path).absolute().parent if config_path is not None else
                Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home()/'.config'))) / 'ozon-mcp') if root is None else Path(root)
        directory = base / 'catalog-guard'
        if any((p / '.git').exists() for p in (directory, *directory.parents)):
            raise ValueError('invalid directory')
        private_directory(directory)
        path = directory / f'{store}-{context}.json'
        lock_path = directory / f'{store}-{context}.lock'
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077 or st.st_nlink != 1:
                raise ValueError('invalid lock')
            deadline = time.monotonic() + 10
            while True:
                try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); break
                except BlockingIOError:
                    if time.monotonic() >= deadline: raise ValueError('busy')
                    time.sleep(.02)
            state = _load(path, target_hash)
            call = delegate or (lambda inner: browser_catalog.handle(inner, target=target))
            def reconcile(identity):
                inner = {'version': 1, 'operation': STORES[store][1], 'request_id': str(uuid.uuid4()),
                         'context_id': context, 'capture_id': identity['capture_id']}
                return _receipt_matches(call(inner), identity, store, context, inner['request_id'])
            pending=state['pending']
            if operation != 'catalog_guard_import' and pending is not None:
                # An expired prepared ticket has never dispatched. Revocation is durable;
                # late imports cannot match a newer ticket. Dispatching never expires.
                clear = (pending['phase']=='prepared' and time.time()>=pending['until']) or (
                    pending['phase']=='dispatching' and reconcile(pending['identity']))
                if not clear:
                    result.update(error='BROWSER_CATALOG_FENCE_PENDING'); return result
                state['pending'] = None; _save(path, state)
            for item in legacy:
                if item in state['resolved']: continue
                if len(state['resolved']) >= MAX_LEGACY or not reconcile(item):
                    result.update(error='BROWSER_CATALOG_FENCE_PENDING'); return result
                state['resolved'].append(item); _save(path, state)
            if operation == 'catalog_guard_reconcile':
                result.update(status='clear',code='FENCE_CLEAR'); return result
            if operation == 'catalog_guard_reserve':
                identity=_identity(message['identity'])
                if (identity['captured_at'] <= state['high_water'] or
                        identity['captured_at'] > time.time()+30 or identity['captured_at'] < time.time()-600):
                    result.update(error='BROWSER_CATALOG_FENCE_PENDING'); return result
                ticket=str(uuid.uuid4());until=time.time()+30
                state['high_water']=identity['captured_at']
                state['pending']={'identity':identity,'ticket':ticket,'phase':'prepared','until':until}
                _save(path,state)
                result.update(status='prepared',code='GUARD_PREPARED',ticket=ticket,until=until,identity=identity);return result
            snapshot = (validate_snapshot or (lambda value: browser_catalog.normalize(value, importing=True)))(message['snapshot'])
            if snapshot.get('store') != store or snapshot.get('context_id') != context:
                raise ValueError('snapshot mismatch')
            identity = _identity({key: snapshot[key] for key in ('capture_id','captured_at')})
            if (not pending or pending['phase']!='prepared' or pending['identity']!=identity
                    or message['ticket']!=pending['ticket'] or time.time()>=pending['until']):
                result.update(error='BROWSER_CATALOG_FENCE_PENDING'); return result
            pending['phase']='dispatching';_save(path,state)
            inner = {'version':1, 'operation':STORES[store][0], 'request_id':request_id,
                     'context_id':context, 'snapshot':snapshot}
            result['imported'] = None
            return call(inner)
        finally:
            os.close(fd)
    except Exception:
        result['error'] = 'SESSION_SYNC_OUTCOME_UNKNOWN' if result['imported'] is None else 'BROWSER_CATALOG_FENCE_UNAVAILABLE'
        return result
