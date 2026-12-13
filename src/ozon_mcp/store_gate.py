"""Process-local refusals with explicit cross-process reset generations; no retries."""
from __future__ import annotations

import re
import threading
import time
from html import unescape
from .cooldown_reset import generation
from .diagnostics import record

_LOCK = threading.Lock()
_STATE: dict[str, tuple[float, str]] = {}
_GENERATIONS: dict[str, tuple[str, str]] = {}
_STORES = frozenset({'samokat', 'lavka', 'wildberries', 'lamoda', 'aliexpress',
                     'kuper', 'lenta', 'perekrestok', 'pyaterochka', 'magnit', 'dixy'})


def _consume_reset(store: str) -> None:
    token = generation(store)
    if token is not None and _GENERATIONS.get(store) != token:
        _GENERATIONS[store] = token
        _STATE.pop(store, None)


def status(store: str) -> dict:
    with _LOCK:
        _consume_reset(store)
        until, reason = _STATE.get(store, (0.0, ''))
        remaining = max(0, int(until - time.monotonic() + 0.999))
    return {'blocked': bool(remaining), 'retry_after_seconds': remaining,
            'reason': reason if remaining else None, 'scope': 'current_process'}


def check(store: str) -> None:
    from .grocery import StoreError
    state = status(store)
    if state['blocked']:
        record('cooldown_blocked', component='store_gate', store=store,
               code=state['reason'], seconds=state['retry_after_seconds'])
        raise StoreError(f"STORE_COOLDOWN:{store}:{state['retry_after_seconds']}")


def refuse(store: str, reason: str, retry_after: str | None = None) -> None:
    if store not in _STORES:
        return
    seconds = 900
    # A long Retry-After is respected up to 24h; never sleep a request for it.
    if isinstance(retry_after, str) and retry_after.isdigit():
        seconds = max(seconds, min(86400, int(retry_after[:8])))
    with _LOCK:
        # Consume before recording a new refusal: an old reset must not erase it.
        _consume_reset(store)
        _STATE[store] = (time.monotonic() + seconds, reason)
    record('cooldown_started', component='store_gate', store=store, code=reason, seconds=seconds)


def is_challenge(html: str) -> bool:
    """Inspect an HTML body's title, never JSON product/review copy or scripts."""
    body = html[:65536].lstrip('\ufeff \t\r\n\f\v')
    if not body.startswith('<'):
        return False
    match = re.search(r'<title\b[^>]*>(.*?)</title\s*>', body, re.I | re.S)
    title = unescape(re.sub(r'<[^>]+>', '', match[1])).casefold() if match else ''
    return any(s in title for s in ('captcha', 'just a moment', 'access denied',
                                    'проверка безопасности', 'подтвердите, что вы',
                                    'пройдите проверку', 'доступ ограничен'))
