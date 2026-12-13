"""Private, snapshot-bound WB read-only headers. Never a browser or token refresher."""
from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import re
import stat
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from .grocery import StoreError, private_json

SEARCH_PATH = '/__internal/search/exactmatch/ru/common/v18/search'
CARD_PATH = '/__internal/card/cards/v4/detail'
CURRENT_SEARCH_PATH = '/__internal/u-search/exactmatch/ru/common/v18/search'
CURRENT_CARD_PATH = '/__internal/u-card/cards/v4/detail'
# Exact routes observed in current and previous storefront deployments.
CURRENT_PATHS = frozenset({CURRENT_SEARCH_PATH, CURRENT_CARD_PATH})
CAPTURE_PATHS = frozenset({SEARCH_PATH, CARD_PATH, *CURRENT_PATHS})
_ALLOWED_PATHS = CAPTURE_PATHS
_REQUIRED = frozenset({'authorization', 'deviceid', 'x-userid', 'x-spa-version', 'user-agent'})
_ALLOWED = _REQUIRED | {'accept', 'accept-language', 'sec-ch-ua', 'sec-ch-ua-mobile',
                        'sec-ch-ua-platform', 'x-requested-with', 'sec-fetch-dest',
                        'sec-fetch-mode', 'sec-fetch-site'}
_KEYS = {'version', 'store', 'context_id', 'captured_at', 'valid_until', 'cookie_sha256', 'headers'}


def token_expiry(authorization: str) -> float | None:
    """Read an unverified JWT exp only as an upper lifetime bound, never as authorization."""
    if not isinstance(authorization, str) or len(authorization) > 8192:
        return None
    token = authorization.removeprefix('Bearer ')
    parts = token.split('.')
    if len(parts) != 3 or not all(re.fullmatch(r'[A-Za-z0-9_-]+', p) for p in parts):
        return None
    try:
        payload = base64.b64decode(parts[1] + '=' * (-len(parts[1]) % 4), altchars=b'-_', validate=True)
        data = json.loads(payload)
        exp = data.get('exp') if isinstance(data, dict) else None
        if type(exp) in (int, float) and 0 < exp < 1e12:
            return float(exp)
    except (ValueError, UnicodeError, RecursionError):
        pass
    return None


def cookie_snapshot(path: Path) -> tuple[dict, str]:
    """Parse and hash the same private bytes; a replaced snapshot cannot be mixed."""
    try:
        if any(part.is_symlink() for part in (path, *path.parents)):
            raise StoreError('CONFIG_SYMLINK')
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise StoreError('CONFIG_PERMISSIONS')
            raw = stream.read(512 * 1024 + 1)
        if len(raw) > 512 * 1024: raise StoreError('CONFIG_TOO_LARGE')
        def unique(pairs):
            out = {}
            for key, value in pairs:
                if key in out: raise StoreError('CONFIG_DUPLICATE_KEY')
                out[key] = value
            return out
        data = json.loads(raw, object_pairs_hook=unique)
        if not isinstance(data, dict): raise StoreError('CONFIG_INVALID')
        return data, hashlib.sha256(raw).hexdigest()
    except StoreError:
        raise
    except FileNotFoundError:
        raise StoreError('CONFIG_MISSING') from None
    except (OSError, UnicodeError, ValueError, RecursionError):
        raise StoreError('CONFIG_INVALID') from None


@dataclass(frozen=True, repr=False)
class Context:
    valid_until: float
    _headers: dict = field(repr=False)
    mode: str = 'bearer'

    def headers_for(self, url: str) -> dict:
        try:
            u = urlsplit(url)
            allowed = (u.scheme == 'https' and u.netloc == 'www.wildberries.ru'
                       and u.path in (CURRENT_PATHS if self.mode == 'guest' else _ALLOWED_PATHS) and not u.fragment)
        except ValueError:
            allowed = False
        if not allowed: raise StoreError('WB_SESSION_ENDPOINT_DENIED')
        if time.time() >= self.valid_until: raise StoreError('WB_SESSION_EXPIRED')
        return dict(self._headers)


def load(base: Path, context: str, cookie_sha256: str | None) -> Context | None:
    path = base / 'wildberries-session.json'
    if not path.exists() and not path.is_symlink(): return None
    data = private_json(path, 32768)
    now = time.time()
    captured, until = data.get('captured_at'), data.get('valid_until')
    version = data.get('version')
    guest = type(version) is int and version in (2,3) and data.get('mode') == 'guest'
    card_guest = guest and version == 3
    keys = _KEYS | {'mode'} if guest else _KEYS
    if card_guest: keys = keys | {'source_path'}
    numeric = lambda x: type(x) in (int, float) and 0 < x < 1e12
    if (set(data) != keys or (not guest and data.get('version') != 1) or type(data.get('version')) is not int
            or (card_guest and data.get('source_path') != CURRENT_CARD_PATH)
            or data.get('store') != 'wildberries' or data.get('context_id') != context
            or not numeric(captured) or not numeric(until) or captured <= 0
            or captured > now + 30 or until <= captured or until - captured > 3600):
        raise StoreError('WB_SESSION_INVALID')
    if until <= now: raise StoreError('WB_SESSION_EXPIRED')
    digest = data.get('cookie_sha256')
    if (not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
            or digest != cookie_sha256):
        raise StoreError('WB_SESSION_COOKIE_MISMATCH')
    headers = data.get('headers')
    required = _REQUIRED - {'authorization'} if guest else _REQUIRED
    if card_guest: required = required - {'x-userid'}
    if (not isinstance(headers, dict) or not required.issubset(headers) or set(headers) - _ALLOWED
            or (guest and 'authorization' in headers)
            or (card_guest and 'x-userid' in headers)
            or any(not isinstance(v, str) or not 1 <= len(v) <= (8192 if k == 'authorization' else 512)
                   or any(ord(c) < 32 or ord(c) > 126 for c in v) for k, v in headers.items())):
        raise StoreError('WB_SESSION_INVALID')
    if ((not guest and not re.fullmatch(r'Bearer [A-Za-z0-9._~+/=-]{16,8192}', headers['authorization']))
            or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', headers['deviceid'])
            or (not card_guest and not re.fullmatch(r'[0-9]{1,24}', headers['x-userid']))
            or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?', headers['x-spa-version'])):
        raise StoreError('WB_SESSION_INVALID')
    fixed = {'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin',
             'x-requested-with': 'XMLHttpRequest'}
    if any(k in headers and headers[k] != expected for k, expected in fixed.items()):
        raise StoreError('WB_SESSION_INVALID')
    expiry = token_expiry(headers.get('authorization'))
    if expiry is not None:
        until = min(until, expiry - 30)
        if until <= now:
            raise StoreError('WB_TOKEN_EXPIRED')
    return Context(until, dict(headers), 'guest' if guest else 'bearer')
