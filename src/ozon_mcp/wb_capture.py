"""Import one explicitly exported WB request, without executing cURL or reading a browser profile."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import stat
import tempfile
import time
from pathlib import Path

from .grocery import StoreError, private_json
from . import wb_session

MAX_CAPTURE = 512 * 1024
CONTEXT_RE = re.compile(r'[a-z0-9][a-z0-9_-]{0,31}')
DEST_RE = re.compile(r'-?[0-9]{1,12}(?:,-?[0-9]{1,12}){0,4}')
NAME_RE = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]{1,1024}")
CAPTURE_KEYS = {'version', 'store', 'captured_at', 'source_path', 'status', 'content_type', 'dest', 'headers'}


class DestinationChangedBeforeWrite(StoreError):
    """The destination check rejected an import before any destination write."""


def encode(data: dict) -> bytes:
    return (json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n').encode()


def normalize_capture(data: dict, context: str, now: float | None = None) -> tuple[bytes, bytes, dict]:
    """Return cookie-envelope bytes, bound session bytes, and a destination profile.

    The capture is a local credential, not proof of upstream authorization. Token
    exp can only shorten the existing one-hour policy; it never grants access.
    """
    now = time.time() if now is None else now
    if not isinstance(context, str) or not CONTEXT_RE.fullmatch(context):
        raise StoreError('INVALID_CONTEXT')
    if (not isinstance(data, dict) or set(data) != CAPTURE_KEYS
            or type(data.get('version')) is not int or data['version'] != 1
            or data.get('store') != 'wildberries'
            or data.get('source_path') not in wb_session.CAPTURE_PATHS
            or type(data.get('status')) is not int or data['status'] != 200
            or data.get('content_type') != 'application/json'):
        raise StoreError('WB_CAPTURE_INVALID')
    captured = data.get('captured_at')
    if (type(captured) not in (int, float) or not 0 < captured < 1e12
            or captured <= 0 or captured > now + 30):
        raise StoreError('WB_CAPTURE_TIME_INVALID')
    dest = data.get('dest')
    if not isinstance(dest, str) or not DEST_RE.fullmatch(dest):
        raise StoreError('WB_DEST_REQUIRED')
    headers = data.get('headers')
    if not isinstance(headers, dict) or len(headers) > 32:
        raise StoreError('WB_CAPTURE_HEADERS_INVALID')
    normalized = {}
    for name, value in headers.items():
        if (not isinstance(name, str) or not isinstance(value, str)
                or name.lower() in normalized
                or name.lower() not in wb_session._ALLOWED | {'cookie'}
                or not 1 <= len(value) <= (65536 if name.lower() == 'cookie' else 8192)
                or any(ord(c) < 32 or ord(c) > 126 for c in value)):
            raise StoreError('WB_CAPTURE_HEADERS_INVALID')
        normalized[name.lower()] = value
    guest = 'authorization' not in normalized and data['source_path'] in wb_session.CURRENT_PATHS
    card_guest = guest and data['source_path'] == wb_session.CURRENT_CARD_PATH and 'x-userid' not in normalized
    required = wb_session._REQUIRED - {'authorization'} if guest else wb_session._REQUIRED
    if card_guest: required = required - {'x-userid'}
    if not (required | {'cookie'}).issubset(normalized):
        raise StoreError('WB_CAPTURE_HEADERS_MISSING')
    cookie_header = normalized.pop('cookie')
    expiry = wb_session.token_expiry(normalized.get('authorization'))
    until = min(captured + 3600, now + 3600)
    if expiry is not None: until = min(until, expiry - 30)
    if until <= now or until <= captured:
        raise StoreError('WB_CAPTURE_EXPIRED')
    values, seen = [], set()
    for pair in cookie_header.split(';'):
        name, sep, value = pair.strip().partition('=')
        if (not sep or not NAME_RE.fullmatch(name) or name in seen or len(value) > 16384
                or any(ord(c) < 33 or ord(c) > 126 or c in ';,"\\' for c in value)):
            raise StoreError('WB_CAPTURE_COOKIE_INVALID')
        seen.add(name)
        # A request header carries no original expiry/domain/path attributes.
        # Project only to the exact observed origin; never invent persistence.
        values.append(dict(name=name, value=value, domain='www.wildberries.ru', path='/',
                           secure=True, httpOnly=True, hostOnly=True, session=True, expires=None))
    if not 1 <= len(values) <= 512:
        raise StoreError('WB_CAPTURE_COOKIE_INVALID')
    cookies = encode(dict(version=2, store='wildberries', context_id=context,
                          captured_at=captured, valid_until=until, cookies=values))
    context_data = dict(version=3 if card_guest else 2 if guest else 1, store='wildberries', context_id=context,
                        captured_at=captured, valid_until=until,
                        cookie_sha256=hashlib.sha256(cookies).hexdigest(), headers=normalized)
    if guest: context_data['mode'] = 'guest'
    if card_guest: context_data['source_path'] = data['source_path']
    session = encode(context_data)
    return cookies, session, {'dest': dest, 'user_agent': normalized['user-agent']}


def private_directory(path: Path) -> None:
    if not path.is_absolute() or '..' in path.parts:
        raise StoreError('CONFIG_PATH_INVALID')
    if any(p.is_symlink() for p in (path, *path.parents)):
        raise StoreError('CONFIG_SYMLINK')
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise StoreError('CONFIG_DIRECTORY_PERMISSIONS')


def import_capture(capture: Path, root: Path, context: str = 'home', *, replace_destination: bool = False) -> dict:
    if not hasattr(os, 'getuid'):
        raise StoreError('USE_WSL_OR_POSIX')
    # Same private-file rules as runtime credentials; do not accept a public Downloads file.
    data = private_json(capture, MAX_CAPTURE)
    cookies, session, profile = normalize_capture(data, context)
    root = root.absolute()
    private_directory(root)
    private_directory(root / 'contexts')
    base = root / 'contexts' / context
    private_directory(base)
    # Do not let a credential capture become a tracked fixture accidentally.
    if any((p / '.git').exists() for p in (base, *base.parents)):
        raise StoreError('CONFIG_INSIDE_GIT')
    names = ('wildberries-cookies.json', 'wildberries-session.json', 'wildberries-fashion.json')
    for name in names:
        p = base / name
        if p.exists() or p.is_symlink():
            private_json(p, MAX_CAPTURE)
    lock = base / '.wb-import.lock'
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise StoreError('WB_IMPORT_BUSY') from None
    try:
        existing = base / names[2]
        if existing.exists():
            old = private_json(existing, 32768)
            if old.get('dest') != profile['dest'] and not replace_destination:
                raise DestinationChangedBeforeWrite('WB_DESTINATION_CHANGED')
        equal_capture = False
        for name, incoming in zip(names[:2], (cookies, session)):
            path = base / name
            if path.exists() or path.is_symlink():
                previous = private_json(path, MAX_CAPTURE)
                if 'captured_at' in previous:
                    stamp = previous['captured_at']
                    if type(stamp) not in (int, float) or not math.isfinite(stamp) or stamp <= 0:
                        raise StoreError('CONFIG_INVALID')
                    if stamp > data['captured_at']:
                        raise StoreError('SOURCE_CHANGED')
                    if stamp == data['captured_at']:
                        equal_capture = True
                        if previous != json.loads(incoming):
                            raise StoreError('SOURCE_CHANGED')
        if equal_capture and existing.exists() and old != profile:
            raise StoreError('SOURCE_CHANGED')
        with tempfile.TemporaryDirectory(prefix='.wb-stage-', dir=base) as temp:
            staging = Path(temp)
            for name, raw in zip(names, (cookies, session, encode(profile))):
                fd = os.open(staging / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, 'wb') as f:
                    f.write(raw); f.flush(); os.fsync(f.fileno())
            digest = hashlib.sha256(cookies).hexdigest()
            if wb_session.load(staging, context, digest) is None:
                raise StoreError('WB_SESSION_INVALID')
            # Runtime hash binding makes a partial replacement fail closed.
            # Recreate a Podman container afterwards: exact-file bind mounts keep old inodes.
            for name in (names[2], names[0], names[1]):
                os.replace(staging / name, base / name)
        return {'imported': True, 'store': 'wildberries', 'context_id': context,
                'restart_required': True, 'live_verified': False}
    finally:
        lock.rmdir()


def main() -> None:
    parser = argparse.ArgumentParser(description='Import a private ResiCart WB request capture (never a cURL command).')
    parser.add_argument('capture', type=Path)
    parser.add_argument('--context', default='home')
    parser.add_argument('--config-dir', type=Path,
                        default=Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home() / '.config'))) / 'ozon-mcp')
    parser.add_argument('--replace-destination', action='store_true')
    args = parser.parse_args()
    try:
        result = import_capture(args.capture, args.config_dir, args.context,
                                replace_destination=args.replace_destination)
    except (StoreError, OSError, ValueError):
        # Known codes only, without paths, raw headers, HTTP bodies or exception repr.
        import sys
        code = sys.exc_info()[1]
        safe = str(code) if isinstance(code, StoreError) and re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', str(code)) else 'WB_IMPORT_FAILED'
        print(json.dumps({'imported': False, 'error': safe}))
        raise SystemExit(2) from None
    print(json.dumps(result))


if __name__ == '__main__':
    main()
