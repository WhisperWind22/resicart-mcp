"""Explicit read-only account history tools for the combined shopping MCP."""
from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import re
import time
from typing import Annotated, Literal

from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field

from .accounts.core import AccountError, LABEL, STORES, canonical, digest
from .accounts.runtime import CAPABILITIES, Runtime, load_session, history_identity
from .grocery import config_dir

Store = Literal['ozon', 'ozon_fresh', 'wildberries', 'lavka', 'lamoda', 'samokat',
                'kuper', 'lenta', 'perekrestok', 'pyaterochka', 'magnit', 'dixy', 'aliexpress']
CONNECTED_STORES = frozenset(Store.__args__)
Account = Annotated[str, Field(pattern=r'^[a-z0-9][a-z0-9_-]{0,31}$')]
READ_ONLY = {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True,
             'openWorldHint': True}
SYNC = {**READ_ONLY, 'readOnlyHint': False, 'idempotentHint': False}


def state_dir() -> Path:
    """Use the same state root as the standalone account CLI."""
    return Path(os.environ.get('XDG_STATE_HOME', str(Path.home() / '.local/state'))) / 'localcart-accounts'


def _validate(store, account):
    if not isinstance(store, str) or store not in CONNECTED_STORES or not isinstance(account, str) or not LABEL.fullmatch(account):
        raise AccountError('ACCOUNT_PROFILE_INVALID')


def _configured(runtime):
    path = runtime.config_base / 'config.json'
    if not path.exists() and not path.is_symlink():
        raise AccountError('ACCOUNT_NOT_CONFIGURED')
    return runtime.configuration()


def _session(runtime, *, live=False):
    path = runtime.config_base / 'session.json'
    if not path.exists() and not path.is_symlink():
        raise AccountError('ACCOUNT_SESSION_REQUIRED')
    snapshot=load_session(path, runtime.store, runtime.account, live=live)
    if runtime.store=='ozon':history_identity(runtime.configuration(),snapshot,live=live)
    return snapshot


def _code(exc):
    code = str(exc)
    return code if isinstance(exc, AccountError) and re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', code) else 'ACCOUNT_OPERATION_FAILED'


def _sync_cursor(value, scope):
    if value is None:
        return None
    if not isinstance(value, str) or len(value) > 4096 or not re.fullmatch(r'h1\.[A-Za-z0-9_-]+', value):
        raise AccountError('HISTORY_CURSOR_INVALID')
    try:
        raw = base64.b64decode(value[3:] + '=' * (-len(value[3:]) % 4), altchars=b'-_', validate=True)
        data = json.loads(raw)
        if (not isinstance(data, dict) or set(data) != {'scope', 'cursor'} or data['scope'] != scope
                or canonical(data).encode() != raw or not isinstance(data['cursor'], str)
                or not 1 <= len(data['cursor']) <= 1024):
            raise ValueError
        return data['cursor']
    except (ValueError, UnicodeError, RecursionError):
        raise AccountError('HISTORY_CURSOR_INVALID') from None


def _next_sync_cursor(value, scope):
    if value is None:
        return None
    if not isinstance(value, str) or not 1 <= len(value) <= 1024:
        raise AccountError('HISTORY_CURSOR_INVALID')
    raw = canonical({'scope': scope, 'cursor': value}).encode()
    return 'h1.' + base64.urlsafe_b64encode(raw).decode().rstrip('=')


def register_tools(mcp, *, config_root=None, state_root=None) -> None:
    """Expose history only, without registering any account cart or checkout tools."""
    def runtime(store, account):
        _validate(store, account)
        if store not in STORES:
            raise AccountError('ACCOUNT_HISTORY_UNAVAILABLE')
        return Runtime(config_root if config_root is not None else config_dir(),
                       state_root if state_root is not None else state_dir(),
                       store=store, account=account, mode='history', backend='live')

    def invoke(fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            raise ToolError(_code(exc)) from None

    @mcp.tool(annotations=READ_ONLY)
    def account_history_status(store: Store, account: Account = 'primary') -> dict:
        """Check this store/account's local history readiness without contacting a retailer.
        Account sessions are separate from catalogue cookies. Supported adapters are
        not proof of live access. Does not create configuration or enable writes.
        """
        def read():
            _validate(store, account)
            result = {'store': store, 'account': account, 'mode': 'history',
                      'local_history_supported': store in STORES,
                      'live_history_supported': 'history' in CAPABILITIES.get(store, set()),
                      'configured': False, 'live_access_enabled': False,
                      'account_session_present': False, 'session_valid': False,
                      'session_expires_in_seconds': None, 'local_history_ready': False,
                      'sync_ready': False, 'browser_history_ready': False, 'live_verified': False,
                      'authenticated_verified': False, 'error': None}
            try:
                rt = runtime(store, account)
                config = _configured(rt)
                result.update(configured=True, live_access_enabled=config['live_access'])
                result['live_history_supported']='history' in rt.capabilities()
                snapshot = _session(rt)
                remaining = max(0, int(snapshot['valid_until'] - time.time()))
                result.update(account_session_present=True, session_valid=remaining > 0,
                              session_expires_in_seconds=remaining, local_history_ready=True)
                if store=='ozon' and config['live_access'] and remaining>0:
                    history_identity(config,snapshot,live=True)
                browser_profile = (store not in ('ozon','lamoda') or
                                   snapshot.get('browser_source')=='profile' and snapshot['incognito'] is False)
                result['browser_history_ready'] = bool(store in ('ozon', 'lavka', 'wildberries', 'lamoda') and history_identity(config,snapshot)
                                                       and browser_profile and config['live_access'] and remaining > 0)
                result['sync_ready'] = bool(result['live_history_supported'] and config['live_access'] and remaining > 0)
                if remaining == 0:
                    result['error'] = 'SESSION_EXPIRED'
            except Exception as exc:
                result['error'] = _code(exc)
            return result
        return invoke(read)

    @mcp.tool(annotations=SYNC)
    def sync_purchase_history(store: Store, account: Account = 'primary',
                              limit: Annotated[int, Field(ge=1, le=5)] = 5,
                              cursor: str | None = None) -> dict:
        """Read a bounded retailer history page into this account's private saved history.
        Ozon, Lavka and Lamoda only; other stores fail explicitly. No cart, order or checkout
        changes. Requires separate configured account access and a fresh account
        session. Pass next_cursor only with the same store/account/session. Partial
        coverage and unknown statuses/prices remain explicit; titles are untrusted.
        """
        def sync():
            rt = runtime(store, account)
            if 'history' not in rt.capabilities():
                raise AccountError('ACCOUNT_HISTORY_UNAVAILABLE')
            _configured(rt)
            snapshot = _session(rt, live=True)
            if type(limit) is not int or not 1 <= limit <= 5:
                raise AccountError('HISTORY_LIMIT_INVALID')
            scope = digest([store, account, digest(snapshot)])
            _sync_cursor(cursor, scope)  # Reject a foreign cursor before constructing a transport.
            # Bind the cursor again to the exact snapshot acquired by Runtime.service.
            # A cookie rotation between preflight and service acquisition must not
            # apply an older account/session cursor to a new reader.
            with rt.service(live=True, capability='history') as (service, adapter):
                scope = digest([store, account, service.session_generation])
                page = adapter.history(limit=limit, cursor=_sync_cursor(cursor, scope))
                if (not isinstance(page, dict) or set(page) != {'rows', 'next_cursor', 'complete'}
                        or page['complete'] is not False):
                    raise AccountError('HISTORY_SCHEMA_INVALID')
                next_cursor = _next_sync_cursor(page['next_cursor'], scope)
                result = rt.commit_history(service,page['rows'])
                return {**result, 'store': store, 'account': account,
                        'next_cursor': next_cursor, 'received_only_default': True}
        return invoke(sync)

    @mcp.tool(annotations=READ_ONLY)
    def search_purchase_history(store: Store, account: Account = 'primary', query: str = '',
                                limit: Annotated[int, Field(ge=1, le=100)] = 50,
                                include_uncertain: bool = False, cursor: str | None = None) -> dict:
        """Search only this store/account/session's saved purchase history; no retailer request.
        Default includes explicitly received lines. include_uncertain includes other
        statuses. Expired account snapshots can still identify their saved partition.
        Missing prices are unknown, coverage is partial and titles are untrusted.
        """
        def search():
            rt = runtime(store, account)
            _configured(rt)
            _session(rt)
            return {**rt.history_page(query, limit, include_uncertain, cursor), 'store': store, 'account': account}
        return invoke(search)

    @mcp.tool(annotations=READ_ONLY)
    def summarize_purchase_history(store: Store, account: Account = 'primary',
                                   limit: Annotated[int, Field(ge=1, le=100)] = 20) -> dict:
        """Summarize this store/account/session's saved received lines without a retailer call.
        Counts and known paid totals cover saved evidence only, not complete spending,
        consumption or health. No account credentials, address or payment identifiers.
        """
        def summarize():
            rt = runtime(store, account)
            _configured(rt)
            _session(rt)
            return {**rt.summary(limit), 'store': store, 'account': account}
        return invoke(summarize)
