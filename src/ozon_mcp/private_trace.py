"""Explicitly enabled private store traces. Never an MCP export."""
from __future__ import annotations

import base64
from contextlib import contextmanager
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import secrets
import stat
import time

MAX_FILE = 6 * 1024 * 1024
MAX_TOTAL = 32 * 1024 * 1024
MAX_FILES = 10
RETENTION = 1800
NAME = re.compile(r'trace-([0-9]{13})-[0-9a-f]{32}\.json')


def root_path():
    return Path(os.environ.get('SHOPPING_CONFIG_DIR') or
                str(Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home()/'.config')))/'ozon-mcp'))


def _directory(path):
    if not path.is_absolute() or '..' in path.parts or any(p.is_symlink() for p in (path, *path.parents)):
        raise OSError('unsafe trace path')
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise OSError('private trace directory required')


def _file(fd):
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
        raise OSError('private trace file required')


def enabled(root=None):
    root = root_path() if root is None else root
    try:
        _directory(root)
        fd = os.open(root/'private-trace.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as f:
            _file(f.fileno())
            raw = f.read(1025)
        def unique(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    raise ValueError('duplicate trace configuration key')
                result[key] = value
            return result
        value = json.loads(raw, object_pairs_hook=unique)
        return (len(raw) <= 1024 and isinstance(value, dict) and set(value) == {'version', 'enabled'}
                and type(value['version']) is int and value['version'] == 1 and value['enabled'] is True)
    except (OSError, ValueError, RecursionError):
        return False


@contextmanager
def _locked(root, create=False):
    import fcntl
    _directory(root)
    folder = root/'private-traces'
    if create:
        folder.mkdir(mode=0o700, exist_ok=True)
    _directory(folder)
    directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open('.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
        try:
            _file(fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield directory
        finally:
            os.close(fd)
    finally:
        os.close(directory)


def _prune(directory, now, incoming=0):
    rows = []
    removed = 0
    for name in os.listdir(directory):
        match = NAME.fullmatch(name)
        if not match:
            continue
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
            continue
        if int(match[1])/1000 <= now or info.st_mtime + RETENTION <= now:
            os.unlink(name, dir_fd=directory); removed += 1
        else:
            rows.append((info.st_mtime, name, info.st_size))
    rows.sort()
    total = sum(row[2] for row in rows)
    while rows and (len(rows) + bool(incoming) > MAX_FILES or total + incoming > MAX_TOTAL):
        _, name, size = rows.pop(0)
        os.unlink(name, dir_fd=directory); removed += 1; total -= size
    return removed


def prune(root=None):
    """Fixed private folder only; independent timer may prune even when disabled."""
    try:
        with _locked(root_path() if root is None else root) as directory:
            return _prune(directory, time.time())
    except OSError:
        return 0


def begin(browser, url, method, body, headers):
    """Capture the pre-request cookie jar, before Set-Cookie can change it."""
    if not enabled():
        return None
    try:
        from .http_transport import SOURCE_SHA256
        now = time.time()
        until = browser._snapshot_valid_until
        expires = min(now + RETENTION, until) if until is not None else now + RETENTION
        if not math.isfinite(expires) or expires <= now:
            return None
        return {'version': 1, 'captured_at': now, 'expires_at': expires,
                'pid': os.getpid(), 'scope': 'ozon_validated_read_request',
                'request': {'url': url, 'method': method, 'json': body,
                            'headers': dict(headers), 'cookie_jar': browser.export_cookies()},
                'transport': {'impersonate': browser.impersonate, 'user_agent': browser.user_agent,
                              'proxy_configured': bool(browser.proxy), 'verify_tls': True,
                              'allow_redirects': False, 'curl_cffi': importlib.metadata.version('curl_cffi'),
                              'http_transport_sha256': SOURCE_SHA256},
                'snapshot_valid_until': until,
                'base_cookie_sha256': browser.address_state_base_hash}
    except Exception:
        return None


def finish(trace, response=None, payload=b'', error=None, truncated=False):
    """Best effort: sensitive output stays in fixed owner-only files, never stdout."""
    if trace is None or not enabled():
        return False
    try:
        if response is not None:
            headers = response.headers
            trace['response'] = {'status': int(response.status_code),
                'headers': list(headers.multi_items() if hasattr(headers, 'multi_items') else headers.items()),
                'body_base64': base64.b64encode(payload).decode('ascii'),
                'body_sha256': hashlib.sha256(payload).hexdigest(), 'truncated': bool(truncated)}
        if error is not None:
            trace['error_type'] = type(error).__name__
            if response is None and payload:
                trace['incomplete_response'] = {'body_base64': base64.b64encode(payload).decode('ascii'),
                    'body_sha256': hashlib.sha256(payload).hexdigest(), 'truncated': bool(truncated)}
        now = time.time()
        if trace['expires_at'] <= now:
            return False
        raw = json.dumps(trace, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()
        if len(raw) > min(MAX_FILE, MAX_TOTAL):
            return False
        with _locked(root_path(), create=True) as directory:
            _prune(directory, now, len(raw))
            name = f"trace-{int(trace['expires_at']*1000):013d}-"+secrets.token_hex(16)+'.json'
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            with os.fdopen(fd, 'wb') as f:
                f.write(raw); f.flush(); os.fsync(f.fileno())
            os.fsync(directory)
        return True
    except Exception:
        return False


def fashion_refusal(store, operation, response, payload, valid_until):
    """Preserve a rejected WB response privately, not another request or retry."""
    if (store != 'wildberries' or operation not in ('search', 'card')
            or type(valid_until) not in (int, float) or not math.isfinite(valid_until)
            or len(payload) > 4*1024*1024 or not enabled()):
        return False
    now = time.time()
    return finish({'version': 1, 'captured_at': now, 'expires_at': min(now+RETENTION, valid_until),
                   'pid': os.getpid(), 'scope': 'wildberries_refused_response',
                   'operation': operation, 'snapshot_valid_until': valid_until}, response, payload)


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description='Prune expired private Ozon traces; never replay requests.')
    parser.add_argument('--prune', action='store_true', required=True)
    parser.parse_args()
    print(json.dumps({'removed': prune()}))
