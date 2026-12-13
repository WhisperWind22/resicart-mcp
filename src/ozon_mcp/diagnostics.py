"""Bounded, best-effort metadata log. No bodies, headers, tokens or raw errors."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import stat
import time
import uuid
from urllib.parse import urljoin, urlsplit

from .session_probe import CODES as PROBE_CODES
from .store_sessions import IMPORT_ERRORS, HOSTS as STORE_HOSTS

MAX_EVENTS = 500
EXPORT_EVENTS = 200
MAX_BYTES = 512 * 1024
WRITE_LOCK_WAIT_SECONDS = 0.25
HOSTS = frozenset({'www.ozon.ru', 'lavka.yandex.ru', 'passport.yandex.ru', 'passport.yandex.com',
                   'id.yandex.ru', 'smartcaptcha.yandexcloud.net', 'yandex.ru', 'www.lamoda.ru', 'lamoda.ru', 'other'})
SEGMENTS = frozenset(('api v1 v2 v3 v4 providers address suggest-search suggest-geocode-location '
    'startup search lavka service-info supermarket catalog grocery category good product '
    'showcaptcha checkcaptcha captcha smartcaptcha auth login authorize passport '
    'cart retrieve update orders history list order-log geo geocode submit '
    'composer-api.bx entrypoint-api.bx page json modal addressbook').split())
COMPONENTS = frozenset({'ozon_http', 'lavka_redirect', 'store_gate', 'account_http', 'native', 'runtime_control', 'fashion_http', 'addressed_http', 'server_refresh'})
EVENTS = frozenset({'redirect', 'cooldown_started', 'cooldown_blocked', 'native_result', 'control_result', 'response_refused', 'http_response', 'partitioned_cookie_refused'})
QUERY_KEYS = frozenset(('url __rr page_changed text from_global deny_category_prediction sorting '
    'currency_price page brand seller delivery notcontain newfeatures category_was_predicted brand_was_predicted '
    'miniapp category other').split())
STORES = frozenset(('ozon ozon_fresh wildberries lamoda lavka samokat aliexpress kuper '
                    'lenta perekrestok pyaterochka magnit dixy all unknown').split())
OPERATIONS = frozenset(('catalog_guard_reserve catalog_guard_import catalog_guard_reconcile import_wb import_store import_browser_catalog browser_catalog_receipt import_wb_browser_catalog wb_browser_catalog_receipt import_kuper_browser_catalog kuper_browser_catalog_receipt import_samokat_browser_catalog samokat_browser_catalog_receipt import_perekrestok_browser_catalog perekrestok_browser_catalog_receipt import_pyaterochka_browser_catalog pyaterochka_browser_catalog_receipt import_lenta_browser_catalog lenta_browser_catalog_receipt refresh_status browser_refresh '
    'history_browser_bind history_browser_prepare history_browser_import history_browser_receipt '
    'reset_cooldown restart_mcp dixy_refresh_tick probe_store point store search card sizes reviews history order unknown').split())
DIXY_CODES = frozenset(('DIXY_AUTO_BUSY DIXY_AUTO_FAILED DIXY_AUTO_POLICY_INVALID DIXY_AUTO_SESSION_INVALID '
    'DIXY_CONTROL_BUSY DIXY_CONTROL_INVALID DIXY_CONTROL_RECOVERY_REQUIRED DIXY_RECOVERY_REQUIRED '
    'DIXY_REFRESH_BUSY DIXY_REFRESH_FAILED DIXY_REFRESH_OUTCOME_UNKNOWN DIXY_REFRESH_UNFINISHED DIXY_REFRESH_REQUEST_ID_REQUIRED '
    'DIXY_REFRESH_ACTIVE_CONTEXT_CHANGED DIXY_REFRESH_POLICY_CHANGED DIXY_REFRESH_POLICY_INVALID '
    'DIXY_REFRESH_ADDRESS_NOT_APPROVED DIXY_REFRESH_STATE_INVALID DIXY_REFRESH_IDENTITY_MISMATCH '
    'DIXY_REFRESH_NOT_VERIFIED DIXY_REFRESH_NOT_FRESH_GUEST DIXY_REFRESH_NO_PRODUCTS DIXY_REFRESH_STORE_UNVERIFIED '
    'DIXY_CATALOG_DEPOT_MISMATCH DIXY_DELIVERY_MODE_UNVERIFIED DIXY_PRICE_SCHEMA_CHANGED '
    'DIXY_PRODUCT_SCHEMA_CHANGED DIXY_SEARCH_SCHEMA_CHANGED DIXY_SELECTED_ADDRESS_UNVERIFIED '
    'HTTP_ONLY_BLOCKED HTTP_REQUEST_FAILED INVALID_JSON INVALID_RESPONSE_ENCODING '
    'REQUEST_BUDGET_EXCEEDED RESPONSE_TOO_LARGE SESSION_CHANGED_RECONNECT_CONTEXT').split())
CODES = frozenset(('FOLLOW UNKNOWN SUCCESS FAILED CHALLENGE CHALLENGE_REQUIRED INVALID_PRODUCT '
    'BROWSER_CATALOG_RECEIPT_UNCONFIRMED BROWSER_CATALOG_INVALID BROWSER_CATALOG_FENCE_PENDING BROWSER_CATALOG_FENCE_UNAVAILABLE BROWSER_CATALOG_GUARD_REQUIRED GUARD_PREPARED FENCE_CLEAR '
    'SESSION_REAUTH_REQUIRED SESSION_IDENTITY_CHANGED STORE_COOLDOWN ACCOUNT_COOLDOWN ACCOUNT_ACCESS_BLOCKED '
    'LAVKA_REDIRECT_UNSUPPORTED LAVKA_REDIRECT_MISSING_LOCATION LAVKA_REDIRECT_DENIED '
    'LAVKA_REDIRECT_WRITE_DENIED LAVKA_REDIRECT_LOOP LAVKA_REDIRECT_LIMIT '
    'COOLDOWN_RESET_SCHEDULED MCP_RESTARTED CONTROL_NOT_CONFIGURED CONTROL_CONFIG_INVALID '
    'CONTROL_BUSY CONTROL_FAILED CONTROL_OUTCOME_UNKNOWN NATIVE_REQUEST_INVALID SESSION_TARGET_INVALID '
    'WB_NATIVE_MESSAGE_INVALID WB_NATIVE_INPUT_INVALID WB_NATIVE_INVALID_REQUEST '
    'WB_NATIVE_MESSAGE_SIZE WB_NATIVE_INVALID_RECEIPT WB_SYNC_OUTCOME_UNKNOWN WB_SYNC_COMMAND_DENIED '
    'SESSION_SYNC_OUTCOME_UNKNOWN SESSION_IMPORT_REJECTED SESSION_IMPORT_BUSY '
    'NATIVE_IMPORT_REJECTED NATIVE_IMPORT_CHECK_FAILED NATIVE_IMPORT_OUTCOME_UNKNOWN').split()) | frozenset(
        'HTTP_'+str(n) for n in range(100, 600)) | PROBE_CODES | IMPORT_ERRORS | DIXY_CODES


def _enum(value, choices, default):
    return value if isinstance(value, str) and value in choices else default


def _request_id(value):
    if not isinstance(value, str) or len(value) != 36:
        return False
    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


def safe_url(value, base=None):
    """Keep known route words only; dynamic path components and every query value disappear."""
    if isinstance(value, dict):
        path = value.get('path')
        if (not isinstance(path, str) or len(path) > 180 or not path.startswith('/')
                or any(p not in SEGMENTS | {':redacted', ''} for p in path.split('/'))):
            path = '/:redacted'
        return {'scheme': _enum(value.get('scheme'), {'https', 'http', 'other'}, 'other'),
                'host': _enum(value.get('host'), HOSTS, 'other'), 'path': path,
                'query_present': value.get('query_present') is True,
                'fragment_present': value.get('fragment_present') is True}
    empty = {'scheme': 'other', 'host': 'other', 'path': '/:redacted',
             'query_present': False, 'fragment_present': False}
    if not isinstance(value, str) or not value or len(value) > 4096:
        return empty
    try:
        u = urlsplit(urljoin(base, value) if base else value)
        segments = u.path.split('/')[1:13]
        path = '/' + '/'.join(p if p in SEGMENTS or p == '' else ':redacted' for p in segments)
        return {'scheme': _enum(u.scheme, {'https', 'http'}, 'other'),
                'host': _enum(u.hostname, HOSTS, 'other'), 'path': path[:180],
                'query_present': bool(u.query), 'fragment_present': bool(u.fragment)}
    except (ValueError, TypeError):
        return empty


def sanitize_event(value):
    if not isinstance(value, dict):
        return None
    component = _enum(value.get('component'), COMPONENTS, None)
    event = _enum(value.get('event'), EVENTS, None)
    timestamp = value.get('timestamp_ms')
    if component is None or event is None or type(timestamp) is not int or not 0 <= timestamp <= 8640000000000000:
        return None
    result = {'timestamp_ms': timestamp, 'component': component, 'event': event,
              'store': _enum(value.get('store'), STORES, 'unknown'),
              'code': _enum(value.get('code'), CODES, 'UNKNOWN')}
    if component == 'server_refresh' and event == 'partitioned_cookie_refused':
        for key in ('secure', 'httponly', 'request_permitted'):
            result[key] = value.get(key) is True
        result['samesite'] = _enum(value.get('samesite'), {'none', 'lax', 'strict', 'missing', 'invalid'}, 'invalid')
        result['domain_scope'] = _enum(value.get('domain_scope'), {'hostonly', 'store', 'parent', 'foreign', 'invalid'}, 'invalid')
        return result
    if _request_id(value.get('request_id')):
        result['request_id'] = value['request_id']
    for key, maximum in (('pid', 2**32), ('status', 599), ('hop', 100), ('seconds', 86400),
                         ('body_bytes', 4*1024*1024), ('elapsed_ms', 120000), ('ua_major', 999)):
        number = value.get(key)
        if type(number) is int and 0 <= number <= maximum:
            result[key] = number
    if value.get('method') in ('GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'):
        result['method'] = value['method']
    if 'operation' in value:
        result['operation'] = _enum(value['operation'], OPERATIONS, 'unknown')
    if (component == 'runtime_control' and event == 'control_result'
            and result['store'] == 'dixy' and result.get('operation') == 'dixy_refresh_tick'):
        outcome = _enum(value.get('outcome'), {'published', 'deferred', 'requires_action'}, None)
        if outcome is not None:
            result['outcome'] = outcome
    for key in ('imported', 'ok', 'auth_context_present', 'location_present'):
        if key in value and (value[key] is None or type(value[key]) is bool):
            result[key] = value[key]
    if 'body_kind' in value:
        result['body_kind'] = _enum(value['body_kind'], {'empty', 'json', 'html', 'other'}, 'other')
    if 'content_kind' in value:
        result['content_kind'] = _enum(value['content_kind'], {'json', 'html', 'other'}, 'other')
    if component == 'fashion_http' and result['store'] == 'aliexpress' and event == 'response_refused' and result['code'] == 'INVALID_PRODUCT':
        for key, allowed in (
            ('ali_stage', {'id', 'url'}),
            ('ali_value_type', {'str', 'int', 'float', 'bool', 'null', 'list', 'dict', 'other'}),
            ('ali_route_shape', {'not_applicable', 'not_string', 'ali_prefixed', 'ali_numeric', 'ali_other_path', 'relative_prefixed', 'relative_numeric', 'relative_other', 'foreign_origin', 'invalid'}),
        ):
            result[key] = _enum(value.get(key), allowed, 'other' if key == 'ali_value_type' else 'invalid')
    for key in ('source', 'target'):
        if key in value:
            result[key] = safe_url(value[key])
    for key in ('source_params', 'target_params', 'changed_params', 'outer_changed_params'):
        names = value.get(key)
        if isinstance(names, list) and len(names) <= 32:
            result[key] = sorted({_enum(name, QUERY_KEYS, 'other') for name in names})
    return result


def partitioned_cookie_refused(headers, request_url, store, request_permitted, *, root=None):
    """Bounded attribute-only metadata; never retain the initial cookie pair."""
    try:
        host = urlsplit(request_url).hostname if isinstance(request_url, str) and len(request_url) <= 4096 else None
        if not isinstance(headers, list):
            return
        emitted = 0
        for header in headers[:256]:
            if not isinstance(header, dict) or not isinstance(header.get('name'), str) or header['name'].casefold() != 'set-cookie':
                continue
            raw = header.get('value')
            if not isinstance(raw, str) or len(raw) > 8192:
                continue
            parts = raw.split(';')
            if len(parts) > 65:
                continue
            attrs = [part.strip().partition('=') for part in parts[1:]]
            if not any(key.casefold() == 'partitioned' for key, _, _ in attrs):
                continue
            same = [value.strip().casefold() for key, sep, value in attrs if key.casefold() == 'samesite']
            samesite = 'missing' if not same else same[0] if len(same) == 1 and same[0] in {'none', 'lax', 'strict'} else 'invalid'
            domains = [value.strip().lower() for key, _, value in attrs if key.casefold() == 'domain']
            scope = 'hostonly'
            if domains:
                domain = domains[0].removeprefix('.')
                valid = (len(domains) == 1 and len(domain) <= 253 and re.fullmatch(
                    r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+', domain))
                scope = ('invalid' if not valid else 'store' if domain in STORE_HOSTS.get(store, ())
                         else 'parent' if host and host.endswith('.' + domain) else 'foreign')
            record('partitioned_cookie_refused', root=root, component='server_refresh', store=store,
                   code='COOKIE_PARTITION_DENIED', secure=any(k.casefold() == 'secure' and not sep for k, sep, _ in attrs),
                   httponly=any(k.casefold() == 'httponly' and not sep for k, sep, _ in attrs),
                   request_permitted=request_permitted is True, samesite=samesite, domain_scope=scope)
            emitted += 1
            if emitted == 4:
                break
    except Exception:
        pass


def log_directory(root=None):
    if root is None and os.environ.get('LOCALCART_DIAGNOSTICS_DIR'):
        return Path(os.environ['LOCALCART_DIAGNOSTICS_DIR'])
    if root is None:
        root = os.environ.get('SHOPPING_CONFIG_DIR') or str(
            Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home()/'.config')))/'ozon-mcp')
    return Path(root)/'diagnostics'


@contextmanager
def _open_log(root, *, write=False):
    import fcntl
    folder = log_directory(root)
    if not folder.is_absolute() or '..' in folder.parts or any(p.is_symlink() for p in (folder, *folder.parents)):
        raise OSError('unsafe log directory')
    if write:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fd = None
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise OSError('private log directory required')
        flags = (os.O_RDWR | os.O_CREAT) if write else os.O_RDONLY
        fd = os.open('events.jsonl', flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
            raise OSError('private regular log required')
        # Brief concurrent exports/probes must not silently discard an import event.
        # Keep readers immediate and bound writers even when a lock holder is stuck.
        deadline = time.monotonic() + (WRITE_LOCK_WAIT_SECONDS if write else 0)
        while True:
            try:
                fcntl.flock(fd, (fcntl.LOCK_EX if write else fcntl.LOCK_SH) | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                remaining = deadline - time.monotonic()
                if not write or remaining <= 0:
                    raise
                time.sleep(min(0.005, remaining))
        yield fd
    finally:
        if fd is not None:
            os.close(fd)
        os.close(directory)


def _read(fd):
    size = os.fstat(fd).st_size
    os.lseek(fd, max(0, size-MAX_BYTES), os.SEEK_SET)
    raw = os.read(fd, MAX_BYTES)
    if size > MAX_BYTES:
        raw = raw.partition(b'\n')[2]
    events, invalid = [], 0
    for line in raw.splitlines():
        try:
            event = sanitize_event(json.loads(line))
            if event is None:
                raise ValueError
            events.append(event)
        except (ValueError, TypeError, RecursionError):
            invalid += 1
    return events, invalid, size > MAX_BYTES


def record(event, *, root=None, **fields):
    """Never propagate a logging failure to shopping, even on a read-only/full disk."""
    try:
        row = sanitize_event({**fields, 'event': event, 'timestamp_ms': int(time.time()*1000), 'pid': os.getpid()})
        if row is None:
            return False
        with _open_log(root, write=True) as fd:
            events, _, _ = _read(fd)
            events = [*events, row][-MAX_EVENTS:]
            raw = b''.join(json.dumps(e, separators=(',', ':'), ensure_ascii=True).encode()+b'\n' for e in events)
            while len(raw) > MAX_BYTES:
                raw = raw.partition(b'\n')[2]
            os.lseek(fd, 0, os.SEEK_SET)
            view = memoryview(raw)
            while view:
                count = os.write(fd, view)
                if not count:
                    raise OSError('log write failed')
                view = view[count:]
            os.ftruncate(fd, len(raw))
        return True
    except Exception:
        return False


def read_log(root=None):
    """Read-only export; validate again even though our own writer uses a fixed schema."""
    try:
        with _open_log(root) as fd:
            rows, invalid, clipped = _read(fd)
        return {'status': 'partial' if invalid else 'ok', 'events': rows[-EXPORT_EVENTS:],
                'truncated': clipped or len(rows) > EXPORT_EVENTS or len(rows) >= MAX_EVENTS,
                'invalid_records': invalid}
    except FileNotFoundError:
        return {'status': 'missing', 'events': [], 'truncated': False, 'invalid_records': 0}
    except BlockingIOError:
        return {'status': 'busy', 'events': [], 'truncated': False, 'invalid_records': 0}
    except Exception:
        return {'status': 'unavailable', 'events': [], 'truncated': False, 'invalid_records': 0}


def native_result(message, result, *, root=None):
    """Only metadata; never retain a snapshot, context name or exception text."""
    if not isinstance(message, dict) or message.get('operation') == 'collect_diagnostics':
        return
    if not isinstance(result, dict):
        return
    snapshot = message.get('snapshot')
    store = message.get('store') or (snapshot.get('store') if isinstance(snapshot, dict) else None)
    if message.get('operation') == 'import_wb':
        store = 'wildberries'
    elif message.get('operation') in ('import_kuper_browser_catalog','kuper_browser_catalog_receipt'):
        store = 'kuper'
    elif message.get('operation') in ('import_samokat_browser_catalog','samokat_browser_catalog_receipt'):
        store = 'samokat'
    elif message.get('operation') in ('import_perekrestok_browser_catalog','perekrestok_browser_catalog_receipt'):
        store = 'perekrestok'
    elif message.get('operation') in ('import_pyaterochka_browser_catalog','pyaterochka_browser_catalog_receipt'):
        store = 'pyaterochka'
    elif message.get('operation') in ('import_lenta_browser_catalog','lenta_browser_catalog_receipt'):
        store = 'lenta'
    outcome = result.get('imported') if 'imported' in result else result.get('ok')
    fallback = 'SUCCESS' if outcome is True else 'FAILED' if outcome is False else 'UNKNOWN'
    record('native_result', root=root, component='native', operation=message.get('operation'),
           store=store, imported=result.get('imported'), ok=result.get('ok'),
           request_id=message.get('request_id'),
           code=result.get('code', result.get('error', fallback)))
