"""Explicit, buyer-bound browser history imports for Lavka and Wildberries. No network or browser control."""
from __future__ import annotations

from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import time
import uuid
from urllib.parse import quote

from .accounts.core import AccountError, LABEL, canonical, digest, validate_history
from .accounts.lavka_history import PATH, require_uid
from .accounts.runtime import Runtime, load_session
from .store_native import run_receiver, trusted_target, load_target
from .store_sessions import read_private, save_private

MAX_BYTES = 256 * 1024
TTL = 120
SOURCE = 'https://lavka.yandex.ru/history'
OPERATIONS = frozenset({'history_browser_prepare', 'history_browser_import', 'history_browser_receipt', 'history_browser_bind'})
SNAPSHOT_KEYS = {'version', 'store', 'account', 'capture_id', 'nonce', 'session_sha256',
                 'buyer_fingerprint', 'captured_at', 'source_url', 'source_path',
                 'incognito', 'orders', 'rows'}
NETWORK_KIND = 'lavka_history_response'
NETWORK_RECEIPT_KEYS = {'snapshot_version', 'captured_at', 'source_kind'}
SSR_KIND = 'lavka_ssr_initial'
SSR_KEYS = {'source_kind', 'source_updated_at_ms', 'document_time_origin_ms'}
WB_SOURCE = 'https://www.wildberries.ru/lk/myorders/archive'
WB_PATH = '/api/v1/shopper/api/v2/purchases/list'
WB_KEYS = {'source_kind', 'source_requested_at', 'document_time_origin_ms', 'config_revision'}
WB_RECEIPT_KEYS = WB_KEYS | {'snapshot_version', 'captured_at'}
WB_UNKNOWN_KEYS = {'unknown_order_lines'}
PROFILE_VERSIONS = {'lavka': (5, 6), 'wildberries': (7,)}
BIND_KEYS = {'version', 'request_id', 'store', 'account', 'buyer_fingerprint', 'config_revision',
             'bound', 'live_verified', 'authenticated_verified'}
SSR_RECEIPT_KEYS = SSR_KEYS | {'snapshot_version', 'captured_at'}
PREPARE_KEYS = {'version', 'request_id', 'store', 'account', 'nonce', 'session_sha256',
                'buyer_fingerprint', 'prepared_at', 'valid_until', 'live_verified', 'authenticated_verified'}
RECEIPT_KEYS = {'version', 'request_id', 'store', 'account', 'capture_id', 'snapshot_sha256',
                'rows', 'orders', 'source', 'imported', 'live_verified', 'authenticated_verified'}
ERRORS = frozenset({'NATIVE_REQUEST_INVALID', 'BROWSER_HISTORY_TOO_LARGE', 'BROWSER_HISTORY_INVALID',
    'BROWSER_HISTORY_BINDING_CHANGED', 'BROWSER_HISTORY_DISABLED', 'BROWSER_HISTORY_PREPARE_EXPIRED',
    'BROWSER_HISTORY_NONCE_INVALID', 'BROWSER_HISTORY_CAPTURE_CONFLICT', 'BROWSER_HISTORY_RECEIPT_NOT_FOUND',
    'BROWSER_HISTORY_OUTCOME_UNKNOWN', 'SESSION_IMPORT_BUSY', 'SESSION_EXPIRED',
    'BROWSER_HISTORY_NOT_PREPARED', 'BROWSER_HISTORY_SOURCE_EXPIRED', 'BUYER_BINDING_CONFLICT'})


def _uuid(value):
    try:
        if not isinstance(value, str) or str(uuid.UUID(value)) != value:
            raise ValueError
        return value
    except ValueError:
        raise AccountError('BROWSER_HISTORY_INVALID') from None


def _hash(value):
    if not isinstance(value, str) or not re.fullmatch('[0-9a-f]{64}', value):
        raise AccountError('BROWSER_HISTORY_INVALID')
    return value


def _account(store, account):
    if store not in ('lavka', 'wildberries') or not isinstance(account, str) or not LABEL.fullmatch(account):
        raise AccountError('BROWSER_HISTORY_INVALID')


def _ssr_structure(value):
    if value['source_kind'] != SSR_KIND:
        raise AccountError('BROWSER_HISTORY_INVALID')
    for field in ('source_updated_at_ms', 'document_time_origin_ms'):
        number = value[field]
        if type(number) not in (int, float) or not math.isfinite(number) or number <= 0:
            raise AccountError('BROWSER_HISTORY_INVALID')


def _ssr_fresh(value, observed_at):
    if value['version'] == 6:
        if not observed_at - TTL <= value['captured_at'] <= observed_at + 30:
            raise AccountError('BROWSER_HISTORY_SOURCE_EXPIRED')
        return
    if value['version'] not in (2, 3, 4, 5, 7):
        return
    if value['version'] in (3, 4, 7):
        # A fresh network response can come from an old, unchanged archive tab.
        # Its document origin identifies that tab; it is not response freshness.
        origin = value['document_time_origin_ms'] / 1000
        if origin > min(observed_at, value['source_requested_at'], value['captured_at']) + 30:
            raise AccountError('BROWSER_HISTORY_SOURCE_EXPIRED')
        fields = ('source_requested_at',)
    else:
        fields = ('source_updated_at_ms', 'document_time_origin_ms')
    for field in fields:
        source_at = value[field] / (1 if field == 'source_requested_at' else 1000)
        if not observed_at - TTL <= source_at <= min(observed_at, value['captured_at']) + 30:
            raise AccountError('BROWSER_HISTORY_SOURCE_EXPIRED')


def _ssr_receipt(value):
    if value['version'] == 6:
        return {'snapshot_version': 6, 'captured_at': value['captured_at'],
                'source_kind': NETWORK_KIND, 'browser_source': 'profile'}
    if value['version'] in (3, 4, 7):
        return {'snapshot_version': value['version'], 'captured_at': value['captured_at'],
                **{key: value[key] for key in WB_KEYS | (WB_UNKNOWN_KEYS if value['version'] in (4, 7) else set())},
                **({'browser_source': 'profile'} if value['version'] == 7 else {})}
    return ({'snapshot_version': value['version'], 'captured_at': value['captured_at'],
             **{key: value[key] for key in SSR_KEYS},
             **({'browser_source': 'profile'} if value['version'] == 5 else {})}
            if value['version'] in (2, 5) else {})


def normalize(snapshot):
    """Validate structure only; an exact committed replay may outlive its nonce."""
    try:
        if len(canonical(snapshot).encode()) > MAX_BYTES:
            raise AccountError('BROWSER_HISTORY_TOO_LARGE')
        profile = isinstance(snapshot, dict) and snapshot.get('version') in (5, 6, 7)
        ssr = isinstance(snapshot, dict) and snapshot.get('version') in (2, 5)
        wb = isinstance(snapshot, dict) and snapshot.get('version') in (3, 4, 7)
        unknown_orders = wb and snapshot['version'] in (4, 7)
        if wb and snapshot.get('source_url') == 'https://wildberries.ru/lk/myorders/archive':
            snapshot = {**snapshot, 'source_url': WB_SOURCE}
        if (not isinstance(snapshot, dict) or set(snapshot) != SNAPSHOT_KEYS | (WB_KEYS if wb else SSR_KEYS if ssr else set()) | (WB_UNKNOWN_KEYS if unknown_orders else set()) | ({'source_kind'} if snapshot.get('version') == 6 else set()) | ({'browser_source'} if profile else set())
                or type(snapshot['version']) is not int or snapshot['version'] not in (1, 2, 3, 4, 5, 6, 7)
                or snapshot['incognito'] is not (not profile)
                or (profile and snapshot['browser_source'] != 'profile') or snapshot['source_url'] != (WB_SOURCE if wb else SOURCE)
                or snapshot['source_path'] != (WB_PATH if wb else '/history' if ssr else PATH)):
            raise ValueError
        if snapshot['store'] != ('wildberries' if wb else 'lavka'):
            raise ValueError
        if wb:
            _hash(snapshot['config_revision'])
            if snapshot['source_kind'] != 'wb_purchases':
                raise ValueError
            for field in ('source_requested_at', 'document_time_origin_ms'):
                if type(snapshot[field]) not in (int, float) or not math.isfinite(snapshot[field]) or snapshot[field] <= 0:
                    raise ValueError
        if snapshot['version'] == 6 and snapshot['source_kind'] != NETWORK_KIND:
            raise ValueError
        if ssr:
            _ssr_structure(snapshot)
        _account(snapshot['store'], snapshot['account'])
        _uuid(snapshot['capture_id']);_uuid(snapshot['nonce'])
        _hash(snapshot['session_sha256']);_hash(snapshot['buyer_fingerprint'])
        if (type(snapshot['captured_at']) not in (int, float) or not math.isfinite(snapshot['captured_at'])
                or snapshot['captured_at'] <= 0 or type(snapshot['orders']) is not int
                or not 0 <= snapshot['orders'] <= (1000 if wb else 20 if ssr else 21) or not isinstance(snapshot['rows'], list)
                or len(snapshot['rows']) > 1000):
            raise ValueError
        rows = [validate_history(row, allow_unknown_order=unknown_orders) for row in snapshot['rows']]
        if len({row['line_id'] if wb else (row['order_id'], row['line_id']) for row in rows}) != len(rows):
            raise ValueError
        if len({row['order_id'] for row in rows if row['order_id'] is not None}) != snapshot['orders']:
            raise ValueError
        if unknown_orders and (type(snapshot['unknown_order_lines']) is not int
                or snapshot['unknown_order_lines'] != sum(row['order_id'] is None for row in rows)):
            raise ValueError
        return json.loads(canonical(snapshot))
    except AccountError as exc:
        if str(exc) == 'BROWSER_HISTORY_TOO_LARGE':
            raise
        raise AccountError('BROWSER_HISTORY_INVALID') from None
    except (TypeError, ValueError, KeyError, RecursionError):
        raise AccountError('BROWSER_HISTORY_INVALID') from None


def _runtime(config_root, state_root, account, store='lavka'):
    return Runtime(config_root, Path(state_root)/'localcart-accounts',
                   store=store, account=account, mode='history', backend='live')


def _binding(runtime, *, fresh=True):
    try:
        config = runtime.configuration()
        if config['live_access'] is not True:
            raise AccountError('BROWSER_HISTORY_DISABLED')
        if runtime.store == 'wildberries':
            if config['adapter'].get('history_transport') != 'browser_purchases':
                raise AccountError('BROWSER_HISTORY_DISABLED')
            buyer = _hash(config['adapter'].get('buyer_fingerprint'))
        else:
            buyer = digest(['lavka', require_uid(config['adapter'])])
        snapshot = load_session(runtime.config_base/'session.json', runtime.store, runtime.account, live=fresh)
        return digest(snapshot), buyer, snapshot['valid_until'], digest(config)
    except AccountError as exc:
        if str(exc) in ('SESSION_EXPIRED', 'BROWSER_HISTORY_DISABLED'):
            raise
        raise AccountError('BROWSER_HISTORY_BINDING_CHANGED') from None
    except OSError:
        raise AccountError('BROWSER_HISTORY_BINDING_CHANGED') from None


def _profile_source(runtime, session_sha256, snapshot_version):
    snapshot = load_session(runtime.config_base/'session.json', runtime.store, runtime.account, live=True)
    if (digest(snapshot) != session_sha256 or snapshot_version not in PROFILE_VERSIONS.get(runtime.store, ())
            or snapshot.get('browser_source') != 'profile'
            or snapshot.get('incognito') is not False):
        raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')


def _tables(db):
    db.execute('''CREATE TABLE IF NOT EXISTS browser_history_preparations (
        store TEXT, account TEXT, request_id TEXT, nonce TEXT UNIQUE,
        session_sha256 TEXT, buyer_fingerprint TEXT, prepared_at REAL, valid_until REAL,
        consumed_capture_id TEXT, PRIMARY KEY(store,account,request_id))''')
    if 'config_revision' not in {r[1] for r in db.execute('PRAGMA table_info(browser_history_preparations)')}:
        db.execute('ALTER TABLE browser_history_preparations ADD COLUMN config_revision TEXT')
    for column, sql_type in (('snapshot_version', 'INTEGER'), ('browser_source', 'TEXT')):
        if column not in {r[1] for r in db.execute('PRAGMA table_info(browser_history_preparations)')}:
            db.execute(f'ALTER TABLE browser_history_preparations ADD COLUMN {column} {sql_type}')
    db.execute('''CREATE TABLE IF NOT EXISTS browser_history_receipts (
        store TEXT, account TEXT, capture_id TEXT, snapshot_sha256 TEXT,
        buyer_fingerprint TEXT, receipt TEXT, created_at REAL,
        PRIMARY KEY(store,account,capture_id))''')


@contextmanager
def _session_fence(runtime):
    # Same mutex as store_sessions.import_snapshot, outside read-only config
    # when the trusted native launcher and fixed receiver enable a shared root.
    from .account_session_lock import account_lock_path
    lock = account_lock_path(runtime.config_base.parents[2],runtime.store,runtime.account)
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise AccountError('SESSION_IMPORT_BUSY') from None
    except OSError:
        raise AccountError('BROWSER_HISTORY_BINDING_CHANGED') from None
    try:
        yield
    finally:
        lock.rmdir()


def prepare(config_root, state_root, account, request_id, *, now=None, store='lavka',
            snapshot_version=None, browser_source=None):
    _account(store, account);_uuid(request_id)
    profile = snapshot_version is not None or browser_source is not None
    if profile and (type(snapshot_version) is not int
                    or snapshot_version not in PROFILE_VERSIONS.get(store, ()) or browser_source != 'profile'):
        raise AccountError('NATIVE_REQUEST_INVALID')
    now = time.time() if now is None else now
    runtime = _runtime(config_root, state_root, account, store)
    with runtime.service() as (service, _):
        session_sha256, buyer_fingerprint, session_until, config_revision = _binding(runtime)
        if profile:
            _profile_source(runtime, session_sha256, snapshot_version)
        if (service.session_generation != session_sha256
                or service.configuration_revision != config_revision):
            raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        with service.db() as db:
            _tables(db)
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT * FROM browser_history_preparations WHERE store=? AND account=? AND request_id=?',
                             (store, account, request_id)).fetchone()
            if old is not None:
                if (old['snapshot_version'] != snapshot_version or old['browser_source'] != browser_source
                        or old['session_sha256'] != session_sha256 or old['buyer_fingerprint'] != buyer_fingerprint
                        or (store == 'wildberries' and old['config_revision'] != config_revision)
                        or old['valid_until'] <= now or old['consumed_capture_id'] is not None):
                    raise AccountError('BROWSER_HISTORY_PREPARE_EXPIRED')
                nonce, prepared_at, valid_until = old['nonce'], old['prepared_at'], old['valid_until']
            else:
                nonce, prepared_at, valid_until = str(uuid.uuid4()), now, min(now + TTL, session_until)
                if valid_until <= now:
                    raise AccountError('SESSION_EXPIRED')
                db.execute('INSERT INTO browser_history_preparations (store,account,request_id,nonce,session_sha256,buyer_fingerprint,prepared_at,valid_until,config_revision,snapshot_version,browser_source) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                           (store, account, request_id, nonce, session_sha256, buyer_fingerprint, prepared_at, valid_until, config_revision, snapshot_version, browser_source))
    return {'version': 1, 'request_id': request_id, 'store': store, 'account': account,
            'nonce': nonce, 'session_sha256': session_sha256, 'buyer_fingerprint': buyer_fingerprint,
            'prepared_at': prepared_at, 'valid_until': valid_until,
            'live_verified': False, 'authenticated_verified': False,
            **({'config_revision': config_revision} if store == 'wildberries' else {}),
            **({'snapshot_version': snapshot_version, 'browser_source': 'profile'} if profile else {})}


def _receipt(db, account, capture_id, store='lavka'):
    return db.execute('SELECT * FROM browser_history_receipts WHERE store=? AND account=? AND capture_id=?',
                      (store, account, capture_id)).fetchone()


def import_snapshot(snapshot, config_root, state_root, *, now=None):
    value = normalize(snapshot)
    clock = time.time if now is None else lambda: now
    account, store = value['account'], value['store']
    runtime = _runtime(config_root, state_root, account, store)
    snapshot_sha256 = digest(value)
    # No file rotation can occur between binding validation and the history commit.
    with _session_fence(runtime):
        binding = _binding(runtime)
        if value['version'] in (5, 6, 7):
            _profile_source(runtime, binding[0], value['version'])
        with runtime.service() as (service, _):
            if (service.session_generation != binding[0]
                    or service.configuration_revision != binding[3]):
                raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
            with service.db() as db:
                _tables(db)
                db.execute('BEGIN IMMEDIATE')
                old = _receipt(db, account, value['capture_id'], store)
                if old is not None:
                    if old['snapshot_sha256'] != snapshot_sha256 or old['buyer_fingerprint'] != binding[1]:
                        raise AccountError('BROWSER_HISTORY_CAPTURE_CONFLICT')
                    return json.loads(old['receipt'])
                if (binding[:2] != (value['session_sha256'], value['buyer_fingerprint'])
                        or _binding(runtime) != binding
                        or (store == 'wildberries' and value['config_revision'] != binding[3])):
                    raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
                token = db.execute('SELECT * FROM browser_history_preparations WHERE store=? AND account=? AND nonce=?',
                                   (store, account, value['nonce'])).fetchone()
                if token is None:
                    raise AccountError('BROWSER_HISTORY_NOT_PREPARED')
                if (token['snapshot_version'] != (value['version'] if value['version'] in (5, 6, 7) else None)
                        or token['browser_source'] != ('profile' if value['version'] in (5, 6, 7) else None)
                        or token['session_sha256'] != binding[0] or token['buyer_fingerprint'] != binding[1]
                        or (store == 'wildberries' and token['config_revision'] != binding[3])
                        or token['consumed_capture_id'] is not None):
                    raise AccountError('BROWSER_HISTORY_NONCE_INVALID')
                observed_at = clock()
                capture_lower = token['prepared_at'] - (30 if value['version'] in (5, 6, 7) else 0)
                if (token['valid_until'] <= observed_at or not capture_lower <= value['captured_at'] <= token['valid_until']
                        or not observed_at - TTL <= value['captured_at'] <= observed_at + 30):
                    raise AccountError('BROWSER_HISTORY_PREPARE_EXPIRED')
                _ssr_fresh(value, observed_at)
                if store == 'wildberries' and value['source_requested_at'] < token['prepared_at'] - (30 if value['version'] == 7 else 0):
                    raise AccountError('BROWSER_HISTORY_SOURCE_EXPIRED')
                service._import_history(db, value['rows'], source='browser_export')
                receipt = {'version': 1, 'store': store, 'account': account,
                           'capture_id': value['capture_id'], 'snapshot_sha256': snapshot_sha256,
                           'rows': len(value['rows']), 'orders': value['orders'], 'source': 'browser_export',
                           'imported': True, 'live_verified': False, 'authenticated_verified': False,
                           **_ssr_receipt(value)}
                db.execute('INSERT INTO browser_history_receipts VALUES (?,?,?,?,?,?,?)',
                           (store, account, value['capture_id'], snapshot_sha256, binding[1], canonical(receipt), observed_at))
                db.execute('UPDATE browser_history_preparations SET consumed_capture_id=? WHERE store=? AND account=? AND nonce=?',
                           (value['capture_id'], store, account, value['nonce']))
                if _binding(runtime) != binding:
                    raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
                final_at = clock()
                _ssr_fresh(value, final_at)
                if token['valid_until'] <= final_at:
                    raise AccountError('BROWSER_HISTORY_PREPARE_EXPIRED')
    return receipt


def receipt(config_root, state_root, account, capture_id, *, store='lavka'):
    _account(store, account);_uuid(capture_id)
    runtime = _runtime(config_root, state_root, account, store)
    # Read-only reconciliation remains possible after the capture/session expires.
    binding = _binding(runtime, fresh=False)
    path = runtime.state_base/'orders.sqlite3'
    try:
        info = path.lstat()
    except FileNotFoundError:
        raise AccountError('BROWSER_HISTORY_RECEIPT_NOT_FOUND') from None
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
    db = sqlite3.connect('file:' + quote(str(path), safe='/') + '?mode=ro', uri=True, timeout=3)
    db.row_factory = sqlite3.Row
    try:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='browser_history_receipts'").fetchone() is None:
            raise AccountError('BROWSER_HISTORY_RECEIPT_NOT_FOUND')
        old = _receipt(db, account, capture_id, store)
        if old is None or old['buyer_fingerprint'] != binding[1]:
            raise AccountError('BROWSER_HISTORY_RECEIPT_NOT_FOUND')
        if _binding(runtime, fresh=False)[1] != binding[1]:
            raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        return json.loads(old['receipt'])
    finally:
        db.close()


def bind(config_root, state_root, account, buyer_fingerprint):
    """Explicitly bind an imported WB account to a hash; no authentication claim."""
    _account('wildberries', account);_hash(buyer_fingerprint)
    runtime = _runtime(config_root, state_root, account, 'wildberries')
    with _session_fence(runtime):
        session_hash = digest(load_session(runtime.config_base/'session.json', 'wildberries', account, live=True))
        path = runtime.config_base/'config.json'
        original_config = None
        if path.exists() or path.is_symlink():
            config = runtime.configuration()
            original_config = config
            adapter = config['adapter']
            if adapter.get('buyer_fingerprint') not in (None, buyer_fingerprint):
                raise AccountError('BUYER_BINDING_CONFLICT')
            if config['live_access'] is not True or config['permissions'].get('cart_write') or config['permissions'].get('checkout'):
                raise AccountError('BROWSER_HISTORY_DISABLED')
            config = {**config, 'adapter': {'history_transport': 'browser_purchases', 'buyer_fingerprint': buyer_fingerprint}}
        else:
            config = {'version': 1, 'store': 'wildberries', 'account': account, 'live_access': True,
                      'permissions': {'cart_write': False, 'checkout': False},
                      'adapter': {'history_transport': 'browser_purchases', 'buyer_fingerprint': buyer_fingerprint}}
        # Both bind and session import serialize on this same account fence.
        if digest(load_session(runtime.config_base/'session.json', 'wildberries', account, live=True)) != session_hash:
            raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        if original_config is None:
            if path.exists() or path.is_symlink():
                raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        elif runtime.configuration() != original_config:
            raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        # save_private uses atomic replacement; avoid touching an exact existing binding.
        if original_config != config:
            save_private(path, config)
        if (runtime.configuration() != config
                or digest(load_session(runtime.config_base/'session.json', 'wildberries', account, live=True)) != session_hash):
            raise AccountError('BROWSER_HISTORY_BINDING_CHANGED')
        revision = digest(config)
    return {'version': 1, 'store': 'wildberries', 'account': account, 'buyer_fingerprint': buyer_fingerprint,
            'config_revision': revision, 'bound': True, 'live_verified': False, 'authenticated_verified': False}


def _request_keys(operation, message=None):
    profile_keys = set()
    if operation == 'history_browser_prepare' and message and ('snapshot_version' in message or 'browser_source' in message):
        if (not isinstance(message.get('store'), str) or type(message.get('snapshot_version')) is not int
                or message['snapshot_version'] not in PROFILE_VERSIONS.get(message.get('store'), ()) or message.get('browser_source') != 'profile'):
            raise AccountError('NATIVE_REQUEST_INVALID')
        profile_keys = {'snapshot_version', 'browser_source'}
    if operation == 'history_browser_import':
        return {'version', 'operation', 'request_id', 'snapshot'}
    return {'version', 'operation', 'request_id', 'store', 'account'} | profile_keys | (
        {'capture_id'} if operation == 'history_browser_receipt' else
        {'buyer_fingerprint'} if operation == 'history_browser_bind' else set())


def dispatch(message, config_root, state_root):
    from . import browser_order_history
    if browser_order_history.is_order_request(message):
        return browser_order_history.dispatch(message,config_root,state_root)
    if not isinstance(message, dict):
        raise AccountError('NATIVE_REQUEST_INVALID')
    operation = message.get('operation')
    keys = _request_keys(operation, message)
    if (set(message) != keys or type(message.get('version')) is not int
            or message['version'] != 1 or operation not in OPERATIONS):
        raise AccountError('NATIVE_REQUEST_INVALID')
    _uuid(message['request_id'])
    if operation == 'history_browser_import':
        result = import_snapshot(message['snapshot'], config_root, state_root)
    else:
        _account(message['store'], message['account'])
        if operation == 'history_browser_bind':
            if message['store'] != 'wildberries':
                raise AccountError('NATIVE_REQUEST_INVALID')
            result = bind(config_root, state_root, message['account'], message['buyer_fingerprint'])
        else:
            result = (prepare(config_root, state_root, message['account'], message['request_id'], store=message['store'],
                              snapshot_version=message.get('snapshot_version'), browser_source=message.get('browser_source'))
                  if operation == 'history_browser_prepare' else
                  receipt(config_root, state_root, message['account'], message['capture_id'], store=message['store']))
    return {**result, 'request_id': message['request_id']}


RECEIVER = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from ozon_mcp.browser_history import dispatch,MAX_BYTES,ERRORS
from ozon_mcp.accounts.core import AccountError
try:
 raw=sys.stdin.buffer.read(MAX_BYTES+4097)
 if len(raw)>MAX_BYTES+4096:raise AccountError('BROWSER_HISTORY_TOO_LARGE')
 def unique(pairs):
  result={}
  for k,v in pairs:
   if k in result:raise ValueError()
   result[k]=v
  return result
 message=json.loads(raw,object_pairs_hook=unique,parse_constant=lambda _:(_ for _ in ()).throw(ValueError()))
 result=dispatch(message,Path(sys.argv[2]),Path(sys.argv[3]))
 print(json.dumps(result))
except AccountError as exc:
 code=str(exc)
 print(json.dumps({'error':code if code in ERRORS else 'BROWSER_HISTORY_INVALID'}))
 sys.exit(2)
except Exception:
 print(json.dumps({'error':'BROWSER_HISTORY_OUTCOME_UNKNOWN'}))
 sys.exit(2)
'''


def handle(message, *, target=None, config_path=None, runner=subprocess.run):
    """Native boundary: destination/config/state paths come only from the paired target."""
    from . import browser_order_history
    if browser_order_history.is_order_request(message):
        return browser_order_history.handle(message,target=target,config_path=config_path,runner=runner)
    result = {'version': 1, 'imported': False, 'live_verified': False, 'authenticated_verified': False}
    dispatched = False
    try:
        # Validate the exact request schema before invoking a receiver.
        operation = message.get('operation') if isinstance(message, dict) else None
        keys = _request_keys(operation, message)
        if (not isinstance(message, dict) or set(message) != keys or type(message.get('version')) is not int
                or message['version'] != 1 or operation not in OPERATIONS):
            raise AccountError('NATIVE_REQUEST_INVALID')
        request_id = _uuid(message['request_id'])
        if operation == 'history_browser_import':
            value = normalize(message['snapshot'])
            store, account = value['store'], value['account']
            result['capture_id'] = value['capture_id']
        else:
            store, account = message['store'], message['account']
            _account(store, account)
            if operation == 'history_browser_bind':
                if store != 'wildberries':
                    raise AccountError('NATIVE_REQUEST_INVALID')
                _hash(message['buyer_fingerprint'])
            if operation == 'history_browser_receipt':
                result['capture_id'] = _uuid(message['capture_id'])
        result.update(request_id=request_id, store=store, account=account)
        if len(canonical(message).encode()) > MAX_BYTES + 4096:
            raise AccountError('BROWSER_HISTORY_TOO_LARGE')
        if target is None:
            target = load_target(config_path, account=True)
        trusted_target(target)
        dispatched = True
        completed = run_receiver(message, target, RECEIVER, runner, include_state_dir=True)
        if len(completed.stdout) > 4096:
            raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        reply = json.loads(completed.stdout)
        if completed.returncode != 0:
            if isinstance(reply, dict) and set(reply) == {'error'} and reply['error'] in ERRORS:
                result['error'] = reply['error']
                result['imported'] = None if reply['error'] == 'BROWSER_HISTORY_OUTCOME_UNKNOWN' else False
                return result
            raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        profile_reply = isinstance(reply, dict) and reply.get('snapshot_version') in (5, 6, 7)
        network_reply = isinstance(reply, dict) and reply.get('snapshot_version') == 6
        ssr_reply = isinstance(reply, dict) and reply.get('snapshot_version') in (2, 5)
        wb_reply = isinstance(reply, dict) and reply.get('snapshot_version') in (3, 4, 7)
        unknown_orders_reply = wb_reply and reply['snapshot_version'] in (4, 7)
        expected = (BIND_KEYS if operation == 'history_browser_bind' else
                    PREPARE_KEYS | ({'config_revision'} if store == 'wildberries' else set()) | ({'snapshot_version', 'browser_source'} if message.get('snapshot_version') in (5, 6, 7) else set()) if operation == 'history_browser_prepare' else
                    RECEIPT_KEYS | (WB_RECEIPT_KEYS if wb_reply else SSR_RECEIPT_KEYS if ssr_reply else NETWORK_RECEIPT_KEYS if network_reply else set()) | (WB_UNKNOWN_KEYS if unknown_orders_reply else set()) | ({'browser_source'} if profile_reply else set()))
        if (not isinstance(reply, dict) or set(reply) != expected or type(reply['version']) is not int or reply['version'] != 1
                or reply['request_id'] != request_id or reply['store'] != store or reply['account'] != account
                or reply['live_verified'] is not False or reply['authenticated_verified'] is not False):
            raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        if profile_reply and (reply['snapshot_version'] not in PROFILE_VERSIONS.get(store, ()) or type(reply['snapshot_version']) is not int
                              or reply.get('browser_source') != 'profile'):
            raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        if operation == 'history_browser_prepare' and message.get('snapshot_version') in (5, 6, 7) and (not profile_reply or reply['snapshot_version'] != message['snapshot_version']):
            raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        if operation == 'history_browser_bind':
            _hash(reply['config_revision']);_hash(reply['buyer_fingerprint'])
            if reply['bound'] is not True or reply['buyer_fingerprint'] != message['buyer_fingerprint']:
                raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        elif operation == 'history_browser_prepare':
            if store == 'wildberries':
                _hash(reply['config_revision'])
            _uuid(reply['nonce']);_hash(reply['session_sha256']);_hash(reply['buyer_fingerprint'])
            if (type(reply['prepared_at']) not in (int, float) or not math.isfinite(reply['prepared_at'])
                    or type(reply['valid_until']) not in (int, float) or not math.isfinite(reply['valid_until'])
                    or not reply['prepared_at'] < reply['valid_until'] <= reply['prepared_at'] + TTL):
                raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        else:
            if wb_reply != (store == 'wildberries'):
                raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
            if (reply['capture_id'] != result['capture_id'] or reply['imported'] is not True
                    or reply['source'] != 'browser_export' or type(reply['rows']) is not int or not 0 <= reply['rows'] <= 1000
                    or type(reply['orders']) is not int or not 0 <= reply['orders'] <= (1000 if wb_reply else 20 if ssr_reply else 21)):
                raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
            _hash(reply['snapshot_sha256'])
            if wb_reply:
                if store != 'wildberries' or type(reply['snapshot_version']) is not int or reply['source_kind'] != 'wb_purchases':
                    raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
                if unknown_orders_reply and (type(reply['unknown_order_lines']) is not int
                        or not 0 <= reply['unknown_order_lines'] <= reply['rows']
                        or reply['orders'] > reply['rows'] - reply['unknown_order_lines']):
                    raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
                _hash(reply['config_revision'])
                for key in ('captured_at', 'source_requested_at', 'document_time_origin_ms'):
                    if type(reply[key]) not in (int, float) or not math.isfinite(reply[key]) or reply[key] <= 0:
                        raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
            if network_reply:
                if (type(reply['captured_at']) not in (int, float) or not math.isfinite(reply['captured_at'])
                        or reply['captured_at'] <= 0 or reply['source_kind'] != NETWORK_KIND):
                    raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
            if ssr_reply:
                if (type(reply['snapshot_version']) is not int or type(reply['captured_at']) not in (int, float)
                        or not math.isfinite(reply['captured_at']) or reply['captured_at'] <= 0):
                    raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
                _ssr_structure(reply)
            if operation == 'history_browser_import' and (
                    reply['snapshot_sha256'] != digest(value) or reply['rows'] != len(value['rows'])
                    or reply['orders'] != value['orders'] or ssr_reply != (value['version'] in (2, 5))
                    or profile_reply != (value['version'] in (5, 6, 7))
                    or network_reply != (value['version'] == 6)
                    or (network_reply and any(reply.get(key) != expected_value for key, expected_value in _ssr_receipt(value).items()))
                    or wb_reply != (value['version'] in (3, 4, 7))
                    or (wb_reply and any(reply.get(key) != expected_value for key, expected_value in _ssr_receipt(value).items()))
                    or (ssr_reply and any(reply[key] != _ssr_receipt(value)[key] for key in SSR_RECEIPT_KEYS | ({'browser_source'} if profile_reply else set())))):
                raise AccountError('BROWSER_HISTORY_OUTCOME_UNKNOWN')
        return reply
    except Exception as exc:
        code = str(exc)
        result['error'] = 'BROWSER_HISTORY_OUTCOME_UNKNOWN' if dispatched else code if code in ERRORS else 'NATIVE_REQUEST_INVALID'
        result['imported'] = None if dispatched else False
        return result
