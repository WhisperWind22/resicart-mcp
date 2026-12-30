"""Opt-in combined Shopping MCP tools; no cart, checkout or background I/O."""
from __future__ import annotations

import functools
import json
import re
from typing import Annotated, Literal

from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field

from .account_history_tools import Account, _code, _configured, state_dir
from .accounts.adapters import key as catalog_product_id
from .accounts.core import AccountError, LABEL, digest, identifier, minor
from .accounts.runtime import Runtime
from .browser_history import _session_fence
from .grocery import config_dir
from .personal_state import PersonalState

Store = Literal['ozon', 'lavka']
Name = Annotated[str, Field(min_length=1, max_length=80)]
Item = Annotated[str, Field(min_length=1, max_length=120)]
Quantity = Annotated[int, Field(ge=0, le=1000, strict=True)]
ID = Annotated[str, Field(min_length=1, max_length=128)]
Price = Annotated[int, Field(ge=1, le=10**10, strict=True)]
_READ = {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False}
_WRITE = {**_READ, 'readOnlyHint': False}


def _text(value, maximum):
    if (not isinstance(value, str) or not value.strip() or len(value) > maximum
            or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in value)):
        raise AccountError('SHOPPING_LIST_TEXT_INVALID')
    return value.strip()


def _profile(store, account):
    if store not in ('ozon', 'lavka') or not isinstance(account, str) or not LABEL.fullmatch(account):
        raise AccountError('ACCOUNT_PROFILE_INVALID')


def _watch_key(store, account, product_id):
    _profile(store, account)
    catalog_product_id(product_id)
    if store == 'ozon' and not re.fullmatch(r'[0-9]{1,20}', product_id):
        raise AccountError('INVALID_IDENTIFIER')
    return store, account, product_id


def _guard(fn):
    @functools.wraps(fn)
    def safe(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            message = _code(exc) if isinstance(exc, AccountError) else 'PERSONAL_SHOPPING_FAILED'
            raise ToolError(message) from None
    return safe


def register_tools(mcp, *, config_root=None, account_state_root=None, personal_root=None):
    state = PersonalState(personal_root)

    def account_runtime(store, account):
        rt = Runtime(config_root if config_root is not None else config_dir(),
                     account_state_root if account_state_root is not None else state_dir(),
                     store=store, account=account, mode='history', backend='live')
        _configured(rt)
        return rt

    @mcp.tool(annotations={**_WRITE, 'destructiveHint': True})
    @_guard
    def edit_shopping_list(name: Name, item: Item, quantity: Quantity) -> dict:
        """Set an absolute quantity on a named private list; 0 removes the item.
        There is no store request. Last-item removal also removes the list. This is
        workspace-local personal data, not a merchant cart or an order.
        """
        if type(quantity) is not int or not 0 <= quantity <= 1000:
            raise AccountError('INVALID_QUANTITY')
        return state.edit_list(_text(name, 80), _text(item, 120), quantity)

    @mcp.tool(annotations=_READ)
    @_guard
    def view_shopping_lists(name: Name | None = None) -> dict:
        """Read one named private list, or list names and item counts when omitted."""
        return state.view_lists(None if name is None else _text(name, 80))

    @mcp.tool(annotations={**_WRITE, 'destructiveHint': True})
    @_guard
    def delete_shopping_list(name: Name) -> dict:
        """Remove all items from one local shopping list; does not touch a cart."""
        return state.delete_list(_text(name, 80))

    @mcp.tool(annotations={**_READ, 'openWorldHint': True})
    @_guard
    def repeat_purchase_search(store: Store, order_id: ID, line_id: ID, account: Account = 'primary',
                               limit: Annotated[int, Field(ge=1, le=50, strict=True)] = 10) -> dict:
        """Search this same retailer for a received line from saved purchase history.
        Pass order_id and line_id from search_purchase_history. Sends the saved item
        title as a search term only to that store's authorized account catalogue
        (Ozon/Lavka). Results are suggestions, not variant matches or cart actions.
        No saved prices, order IDs, or line IDs are sent to the retailer.
        """
        _profile(store, account)
        identifier(order_id)
        identifier(line_id)
        if type(limit) is not int or not 1 <= limit <= 50:
            raise AccountError('CATALOG_QUERY_INVALID')
        rt = account_runtime(store, account)
        with rt.service(live=True, capability='catalog') as (service, adapter):
            with service.db() as db:
                row = db.execute('''SELECT payload FROM history WHERE store=? AND account=?
                                 AND generation=? AND order_id=? AND line_id=? AND status='received' ''',
                                 (store, account, service.history_generation, order_id, line_id)).fetchone()
            if row is None:
                raise AccountError('RECEIVED_PURCHASE_LINE_NOT_FOUND')
            title = ' '.join(json.loads(row['payload'])['title'].split())[:200].rstrip()
            rt._require_unchanged_session(service)
            # A buyer-bound history survives session rotation. Verify the
            # current buyer on the same bootstrap used by the catalog request.
            if store == 'lavka' and service.history_generation != service.session_generation:
                adapter.http.prepare_lavka_catalog('search', verify_buyer=True)
                rt._require_unchanged_session(service)
            result = adapter.search(title, limit)
            rt._require_unchanged_session(service)
        return {**result, 'store': store, 'account': account, 'variant_match_verified': False}

    @mcp.tool(annotations={**_WRITE, 'destructiveHint': True})
    @_guard
    def set_price_watch(store: Store, product_id: ID, account: Account = 'primary',
                        enabled: bool = True, target_minor: Price | None = None) -> dict:
        """Save a local watch for an exact Ozon or Lavka product ID. No retailer call.
        In RUB minor units: without a target, alert on a decrease from the preceding
        comparable observation; with a target, alert only when crossing it downward.
        The first comparable observation is a baseline. Disabling deletes its alerts.
        Monitoring is manual: use check_price_watch; there is no timer or external push.
        """
        key = _watch_key(store, account, product_id)
        if type(enabled) is not bool or (target_minor is not None and (not enabled or minor(target_minor) == 0)):
            raise AccountError('PRICE_WATCH_SETTINGS_INVALID')
        return state.set_watch(key, enabled, target_minor)

    @mcp.tool(annotations=_READ)
    @_guard
    def view_price_watches() -> dict:
        """List local watches and their last saved observations, not current prices."""
        return state.view_watches()

    @mcp.tool(annotations={**_WRITE, 'idempotentHint': False, 'openWorldHint': True})
    @_guard
    def check_price_watch(store: Store, product_id: ID, account: Account = 'primary') -> dict:
        """Read one watched product via the authorized account catalogue and save its price.
        Only confirmed available exact product prices count; never uses conditional
        Ozon Card prices. A changed session or delivery context starts a new baseline.
        Alerts are saved locally and readable with get_price_drop_notifications.
        Never changes the merchant cart, delivery address or an order.
        """
        key = _watch_key(store, account, product_id)
        revision = state.watch_revision(key)
        rt = account_runtime(store, account)
        with rt.service(live=True, capability='catalog') as (service, adapter):
            product = adapter.product(product_id)
            basis = 'without_ozon_card' if store == 'ozon' else 'account_catalog'
            if product['product_id'] != product_id or product['exact_product'] is not True:
                raise AccountError('PRODUCT_ID_MISMATCH')
            price = minor(product['unit_minor'], nullable=True)
            with _session_fence(rt):
                rt._require_unchanged_session(service)
                if (not price or product['available'] is not True or product['currency'] != 'RUB'
                        or product['price_basis'] != basis):
                    return {'status': 'price_unavailable', 'currency': 'RUB', 'notification_id': None}
                context = digest([service.session_generation, service.context_fingerprint, basis])
                return state.record_price(key, revision, context, price)

    @mcp.tool(annotations=_READ)
    @_guard
    def get_price_drop_notifications(include_acknowledged: bool = False,
                                     limit: Annotated[int, Field(ge=1, le=200, strict=True)] = 20) -> dict:
        """Read newest saved price-drop notifications without consuming them.
        Defaults to unacknowledged notifications. Does not contact a retailer.
        """
        if type(limit) is not int or not 1 <= limit <= 200:
            raise AccountError('PRICE_NOTIFICATION_LIMIT_INVALID')
        return state.notifications(include_acknowledged, limit)

    @mcp.tool(annotations=_WRITE)
    @_guard
    def acknowledge_price_drop_notification(notification_id: Annotated[str, Field(pattern=r'^[a-f0-9]{32}$')]) -> dict:
        """Mark one local notification as read. Repeated acknowledgement is safe."""
        if not re.fullmatch('[a-f0-9]{32}', notification_id):
            raise AccountError('PRICE_NOTIFICATION_ID_INVALID')
        return state.acknowledge(notification_id)
