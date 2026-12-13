"""Bounded, read-only checks of saved catalog sessions on the paired host.

A successful probe is NOT an import receipt, authentication/address proof or a
health check of the already-running MCP/container. No URLs or credentials are
accepted from the browser. Retailer responses never leave this process.
"""
from __future__ import annotations

from contextlib import contextmanager, suppress
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import time
import uuid

STORES = frozenset('ozon wildberries lavka lamoda aliexpress samokat kuper lenta perekrestok pyaterochka magnit dixy'.split())
SUPPORTED = frozenset({'ozon', 'wildberries', 'lavka', 'lamoda', 'aliexpress'})
FIELDS = {'version', 'operation', 'request_id', 'store', 'scope', 'context_id'}
LABEL = re.compile(r'[a-z0-9][a-z0-9_-]{0,31}')
CODES = frozenset('PROBE_OK PROBE_UNSUPPORTED PROBE_INVALID_REQUEST PROBE_CONFIG_INVALID '
    'PROBE_CONFIG_REQUIRED PROBE_BUSY PROBE_RATE_LIMITED PROBE_TIMEOUT PROBE_REPLY_INVALID PROBE_FAILED '
    'SESSION_MISSING SESSION_EXPIRED SESSION_CHANGED_DURING_PROBE SESSION_REAUTH_REQUIRED '
    'CHALLENGE_REQUIRED ACCESS_BLOCKED STORE_COOLDOWN UPSTREAM_ERROR SESSION_INVALID '
    'DEPENDENCY_MISSING'.split())
ENVIRONMENT = frozenset({'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SSH_AUTH_SOCK',
                         'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'})
# Keep the saved settings grammar compatible with the stdlib-only native launcher.
OZON_SETTINGS = frozenset({'OZON_EXPECT_CITY', 'OZON_EXPECT_ADDRESS', 'OZON_USER_AGENT',
    'OZON_MIN_INTERVAL', 'OZON_IMPERSONATE', 'OZON_FRESH_ENABLED',
    'OZON_ADDRESS_SWITCH_ENABLED', 'OZON_CATALOG_ADDRESS_CHECK_ENABLED', 'LAVKA_DEFAULT_ADDRESS'})
RECEIVER = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from ozon_mcp.session_probe import receive_raw
print(json.dumps(receive_raw(sys.stdin.buffer.read(4097),Path(sys.argv[2])),separators=(',',':')))
'''


class ProbeError(ValueError):
    pass


def _number(value):
    return type(value) in (int, float) and math.isfinite(value) and 0 <= value < 1e12


def _uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except (ValueError, AttributeError):
        return False


def validate(message):
    if (not isinstance(message, dict) or set(message) != FIELDS
            or type(message['version']) is not int or message['version'] != 1
            or message['operation'] != 'probe_store' or not _uuid(message['request_id'])
            or not isinstance(message['store'], str) or message['store'] not in STORES
            or message['scope'] not in ('catalog', 'account')
            or not isinstance(message['context_id'], str) or not LABEL.fullmatch(message['context_id'])
            or message['store'] == 'ozon' and message['scope'] == 'catalog' and message['context_id'] != 'home'):
        raise ProbeError('PROBE_INVALID_REQUEST')
    return message


def receipt(message, *, code='PROBE_FAILED', ok=None, now=None, captured=None, retry=0):
    source = message if isinstance(message, dict) else {}
    store = source.get('store'); scope = source.get('scope'); context = source.get('context_id')
    return {'version': 1, 'operation': 'probe_store',
            'request_id': source.get('request_id') if _uuid(source.get('request_id')) else '',
            'store': store if isinstance(store, str) and store in STORES else 'lavka',
            'scope': scope if isinstance(scope, str) and scope in ('catalog', 'account') else 'catalog',
            'context_id': context if isinstance(context, str) and LABEL.fullmatch(context) else 'home',
            'ok': ok, 'code': code, 'checked_at': time.time() if now is None else now,
            'session_captured_at': captured, 'retry_after_seconds': max(0, min(86400, int(retry))),
            'live_verified': ok is True, 'import_verified': False, 'authenticated_verified': False,
            'address_verified': False, 'runtime_verified': False, 'check_scope': 'paired_host_new_reader'}


def _json(raw):
    def unique(pairs):
        out = {}
        for key, value in pairs:
            if key in out:
                raise ValueError
            out[key] = value
        return out
    return json.loads(raw, object_pairs_hook=unique,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))


def _private_path(path):
    if (not path.is_absolute() or '..' in path.parts
            or any(p.is_symlink() for p in (path, *path.parents))):
        raise ProbeError('PROBE_CONFIG_INVALID')


def _private_bytes(path, limit=512*1024):
    _private_path(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ProbeError('PROBE_CONFIG_INVALID')
        raw = stream.read(limit+1)
    if len(raw) > limit:
        raise ProbeError('PROBE_CONFIG_INVALID')
    return raw


def _read_private(path, limit=512*1024):
    raw = _private_bytes(path, limit)
    return _json(raw), hashlib.sha256(raw).digest()


def _ozon_environment(root):
    try:
        text = _private_bytes(root/'ozon.env', 65536).decode('utf-8')
    except FileNotFoundError:
        raise ProbeError('PROBE_CONFIG_REQUIRED') from None
    except (OSError, UnicodeError):
        raise ProbeError('PROBE_CONFIG_INVALID') from None
    settings = {}
    if '\r' in text or '\x00' in text:
        raise ProbeError('PROBE_CONFIG_INVALID')
    for line in text.split('\n'):
        if not line or line.startswith('#'):
            continue
        key, sep, value = line.partition('=')
        if (not sep or key not in OZON_SETTINGS or key in settings or value.startswith(('"', "'"))
                or key.endswith('_ENABLED') and value not in ('0', '1')):
            raise ProbeError('PROBE_CONFIG_INVALID')
        settings[key] = value
    if not settings.get('OZON_EXPECT_CITY', '').strip():
        raise ProbeError('PROBE_CONFIG_INVALID')
    if settings.get('OZON_ADDRESS_SWITCH_ENABLED') == '1':
        folder = root/'address-state'
        _private_path(folder)
        try:
            info = folder.stat()
        except OSError:
            raise ProbeError('PROBE_CONFIG_INVALID') from None
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ProbeError('PROBE_CONFIG_INVALID')
        settings['OZON_ADDRESS_STATE_DIR'] = str(folder)
    for key in list(os.environ):
        if key.startswith('OZON_'):
            os.environ.pop(key)
    os.environ.update(settings)


def _snapshot(root, message, now):
    path = root/'ozon-cookies.json' if message['store'] == 'ozon' else root/'contexts'/message['context_id']/(message['store']+'-cookies.json')
    try:
        data, digest = _read_private(path)
    except FileNotFoundError:
        raise ProbeError('SESSION_MISSING') from None
    if not isinstance(data, dict):
        raise ProbeError('SESSION_INVALID')
    captured = data.get('captured_at', data.get('imported_at'))
    until = data.get('valid_until')
    if not _number(captured) or not _number(until) or captured > now+30 or until > captured+3600:
        raise ProbeError('SESSION_INVALID')
    if until <= now:
        raise ProbeError('SESSION_EXPIRED')
    return captured, digest


@contextmanager
def _probe_lock(root, store):
    import fcntl
    folder = root/'runtime-control'
    _private_path(folder)
    if any((p/'.git').exists() for p in (root, *root.parents)):
        raise ProbeError('PROBE_CONFIG_INVALID')
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = folder.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ProbeError('PROBE_CONFIG_INVALID')
    fd = os.open(folder/('probe-'+store+'.json'), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
            raise ProbeError('PROBE_CONFIG_INVALID')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ProbeError('PROBE_BUSY') from None
        raw = os.read(fd, 1025)
        state = _json(raw) if raw else {'last_at': 0, 'blocked_until': 0}
        if (len(raw) > 1024 or not isinstance(state, dict) or set(state) != {'last_at', 'blocked_until'}
                or not all(_number(v) for v in state.values())):
            raise ProbeError('PROBE_CONFIG_INVALID')
        def save():
            raw = json.dumps(state, separators=(',', ':')).encode()
            os.lseek(fd, 0, os.SEEK_SET)
            if os.write(fd, raw) != len(raw):
                raise OSError
            os.ftruncate(fd, len(raw)); os.fsync(fd)
        yield state, save
    finally:
        os.close(fd)


def _recent_gate(root, store, now):
    # Existing readers log refusals from their own processes. Do not mistake a
    # fresh probe process's empty in-memory gate for proof that no gate exists.
    from .diagnostics import read_log
    log = read_log(root)
    if log['status'] in ('busy', 'unavailable'):
        raise ProbeError('PROBE_BUSY')
    until = 0
    for row in log['events']:
        if row.get('store') == store and row.get('event') in ('cooldown_started', 'cooldown_blocked'):
            stamp = row.get('timestamp_ms'); seconds = row.get('seconds')
            if type(stamp) is int and type(seconds) is int:
                until = max(until, stamp/1000 + seconds)
    return max(0, min(86400, math.ceil(until-now)))


def _transport(root):
    """A fresh receiver must not silently use a different egress than the MCP service."""
    path = root/'probe-config.json'
    if path.exists() or path.is_symlink():
        try:
            data, _ = _read_private(path, 4096)
            if (not isinstance(data, dict) or set(data) != {'version', 'proxy'}
                    or type(data['version']) is not int or data['version'] != 1):
                raise ValueError
            proxy = data['proxy']
        except Exception:
            raise ProbeError('PROBE_CONFIG_INVALID') from None
    elif 'LOCALCART_PROXY' in os.environ:
        proxy = os.environ['LOCALCART_PROXY']
    else:
        raise ProbeError('PROBE_CONFIG_REQUIRED')
    if proxy is not None:
        match = re.fullmatch(r'socks5h://127\.0\.0\.1:([1-9][0-9]{0,4})', proxy) if isinstance(proxy, str) else None
        if not match or int(match[1]) > 65535:
            raise ProbeError('PROBE_CONFIG_INVALID')
        os.environ['LOCALCART_PROXY'] = proxy
    else:
        os.environ.pop('LOCALCART_PROXY', None)


def _perform(store, context, root):
    _transport(root)
    os.environ['SHOPPING_CONFIG_DIR'] = str(root)
    if store in ('wildberries', 'lamoda', 'aliexpress'):
        from .fashion import search
        search(store, 'футболка', context=context, limit=1, root=root)
    elif store == 'lavka':
        from .lavka_native import _Guest
        with _Guest(session_context=context, config_root=root) as guest:
            if not guest.session_applied:
                raise ProbeError('SESSION_MISSING')
            guest.bootstrap()  # Access/CSRF bootstrap only, not address or checkout.
    elif store == 'ozon':
        _ozon_environment(root)
        os.environ['OZON_COOKIE_FILE'] = str(root/'ozon-cookies.json')
        from .client import OzonClient
        client = OzonClient()
        try:
            data = client.search('молоко', 1, 'popular', None, None, False)
            if not isinstance(data, dict) or not isinstance(data.get('widgetStates'), dict):
                raise ProbeError('UPSTREAM_ERROR')
        finally:
            with suppress(Exception):
                client._thread.stop()


def _error(exc):
    code = str(exc).split(':', 1)[0]
    if code in {'CONFIG_REQUIRED', 'CONFIG_INVALID'}:
        return 'PROBE_'+code
    if code in CODES:
        return code
    if code in {'SESSION_BLOCKED', 'SESSION_BLOCKED_OR_REDIRECTED', 'ACCOUNT_ACCESS_BLOCKED', 'WB_HTTP_BLOCKED'}:
        return 'ACCESS_BLOCKED'
    if 'EXPIRED' in code:
        return 'SESSION_EXPIRED'
    if code in {'WB_AUTH_CONTEXT_MISSING', 'WB_AUTH_CONTEXT_INCOMPLETE', 'WB_SESSION_INVALID', 'SESSION_EXPIRED_OR_WRONG_CONTEXT'}:
        return 'SESSION_INVALID'
    if isinstance(exc, ImportError) or code == 'DEPENDENCY_MISSING_CURL_CFFI':
        return 'DEPENDENCY_MISSING'
    return 'PROBE_FAILED'


def receive(message, config_dir, *, now=None, checker=None):
    now = time.time() if now is None else now
    captured = None
    try:
        validate(message)
        if message['scope'] != 'catalog' or message['store'] not in SUPPORTED:
            return receipt(message, code='PROBE_UNSUPPORTED', now=now)
        root = Path(config_dir)
        _private_path(root)
        captured, digest = _snapshot(root, message, now)
        with _probe_lock(root, message['store']) as (state, save):
            recent = _recent_gate(root, message['store'], now)
            remaining = max(recent, math.ceil(state['blocked_until']-now))
            if remaining > 0:
                return receipt(message, code='STORE_COOLDOWN', now=now, captured=captured, retry=remaining)
            remaining = math.ceil(state['last_at']+60-now)
            if state['last_at'] and remaining > 0:
                return receipt(message, code='PROBE_RATE_LIMITED', now=now, captured=captured, retry=remaining)
            state['last_at'] = now; save()
            try:
                (checker or _perform)(message['store'], message['context_id'], root)
            except Exception as exc:
                code = _error(exc)
                if code in {'CHALLENGE_REQUIRED', 'ACCESS_BLOCKED'}:
                    state['blocked_until'] = now+900; save()
                return receipt(message, code=code, ok=None if code in {'PROBE_CONFIG_REQUIRED', 'PROBE_CONFIG_INVALID', 'DEPENDENCY_MISSING'} else False, now=now, captured=captured,
                               retry=900 if state['blocked_until'] > now else 0)
            _, after = _snapshot(root, message, now if checker is not None else time.time())
            if after != digest:
                return receipt(message, code='SESSION_CHANGED_DURING_PROBE', now=now, captured=captured)
            return receipt(message, code='PROBE_OK', ok=True, now=now, captured=captured)
    except ProbeError as exc:
        code = str(exc)
    except (OSError, ValueError, TypeError):
        code = 'PROBE_CONFIG_INVALID'
    except Exception:
        code = 'PROBE_FAILED'
    return receipt(message, code=code, now=now, captured=captured)


def receive_raw(raw, config_dir):
    try:
        if len(raw) > 4096:
            raise ValueError
        message = _json(raw)
    except (ValueError, TypeError, UnicodeError):
        return receipt({}, code='PROBE_INVALID_REQUEST')
    result=receive(message, config_dir)
    try:
        from .diagnostics import native_result
        native_result(message,result,root=config_dir)
    except Exception:
        pass  # A diagnostic failure must not alter a verified probe receipt.
    return result


def _target(config_path):
    from .session_target import load
    return load(Path(config_path) if config_path else None)


def valid_reply(value, message):
    expected = receipt(message)
    if not isinstance(value, dict) or set(value) != set(expected):
        return False
    if any(value[key] != message[key] for key in FIELDS):
        return False
    if type(value['version']) is not int or value['ok'] is not None and type(value['ok']) is not bool:
        return False
    if not isinstance(value['code'], str) or value['code'] not in CODES:
        return False
    if (value['ok'] is True) != (value['code'] == 'PROBE_OK') or value['live_verified'] is not (value['ok'] is True):
        return False
    if any(value[k] is not False for k in ('import_verified', 'authenticated_verified', 'address_verified', 'runtime_verified')):
        return False
    return (value['check_scope'] == 'paired_host_new_reader' and _number(value['checked_at'])
            and (value['session_captured_at'] is None and value['ok'] is not True or _number(value['session_captured_at']))
            and type(value['retry_after_seconds']) is int and 0 <= value['retry_after_seconds'] <= 86400)


def handle(message, *, config_path=None, runner=subprocess.run):
    try:
        validate(message)
        destination = _target(config_path)
        command = [destination['python'], '-c', RECEIVER, destination['source_dir'], destination['config_dir']]
        if destination.get('run_as'):
            command = ['runuser', '-u', destination['run_as'], '--', *command]
        if destination['transport'] == 'ssh':
            command = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                       '-o', 'ConnectTimeout=10', destination['ssh_host'], shlex.join(command)]
        result = runner(command, input=json.dumps(message).encode(), stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL, timeout=40, check=False,
                        env={k: v for k, v in os.environ.items() if k in ENVIRONMENT})
        if result.returncode != 0 or len(result.stdout) > 8192:
            return receipt(message, code='PROBE_REPLY_INVALID')
        value = _json(result.stdout)
        return value if valid_reply(value, message) else receipt(message, code='PROBE_REPLY_INVALID')
    except subprocess.TimeoutExpired:
        return receipt(message, code='PROBE_TIMEOUT')
    except ProbeError:
        return receipt(message, code='PROBE_INVALID_REQUEST')
    except Exception:
        return receipt(message, code='PROBE_CONFIG_INVALID')
