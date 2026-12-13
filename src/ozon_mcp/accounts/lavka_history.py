"""Opt-in observed Lavka order-log BFF history, with bounded lookahead pagination.

No account identity is inferred from analytics cookies. This module performs only
one fixed history read per page; it never follows redirects or retries.
"""
from __future__ import annotations

import math
import re
from html.parser import HTMLParser

from .core import AccountError, digest, identifier, quantity, validate_history

TRANSPORT = 'order_log_bff'
PATH = '/api/v1/providers/order-log/v1/retrieve'
_UID = re.compile(r'[1-9][0-9]{0,19}')
_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}')


def settings(config):
    """Validate only explicit BFF settings; an absent transport preserves legacy mode."""
    transport = config.get('history_transport')
    if 'history_transport' not in config:
        if 'passport_uid' in config:
            raise AccountError('ADAPTER_CONFIG_INVALID')
        return None
    if transport != TRANSPORT:
        raise AccountError('ADAPTER_CONFIG_INVALID')
    uid = config.get('passport_uid')
    if 'passport_uid' in config and (not isinstance(uid, str) or not _UID.fullmatch(uid)):
        raise AccountError('ADAPTER_CONFIG_INVALID')
    return uid


def require_uid(config):
    uid = settings(config)
    if config.get('history_transport') != TRANSPORT:
        raise AccountError('LAVKA_HISTORY_TRANSPORT_REQUIRED')
    if uid is None:
        raise AccountError('LAVKA_ACCOUNT_UID_REQUIRED')
    return uid


class _PageProps(HTMLParser):
    """Read only the observed bootstrap JSON container, never execute scripts."""
    def __init__(self):
        super().__init__()
        self.values = []
        self.active = None
        self.ambiguous = False

    def handle_starttag(self, tag, attrs):
        if tag != 'script' or ('id', '__page_props__-data') not in attrs:
            return
        if len({name for name, _ in attrs}) != len(attrs):
            self.ambiguous = True
        self.values.append([])
        self.active = self.values[-1]

    def handle_data(self, value):
        if self.active is not None:
            self.active.append(value)

    def handle_endtag(self, tag):
        if tag == 'script':
            self.active = None


def bootstrap_buyer(html, config):
    """CSRF alone does not prove the page belongs to the configured buyer."""
    from ..delivery_context import strict_json
    from ..grocery import StoreError
    expected = require_uid(config)
    try:
        if not isinstance(html, str) or len(html.encode('utf-8')) > 4 * 1024 * 1024:
            raise ValueError
        parser = _PageProps()
        parser.feed(html)
        parser.close()
        if parser.ambiguous or parser.active is not None or len(parser.values) != 1:
            raise ValueError
        text = ''.join(parser.values[0])
        if len(text.encode('utf-8')) > 2 * 1024 * 1024:
            raise ValueError
        value = strict_json(text)
        if not isinstance(value, dict) or not isinstance(value.get('pageData'), dict):
            raise ValueError
        info = value['pageData'].get('passportInfo')
        if not isinstance(info, dict):
            raise ValueError
        uid = info.get('uid')
        if type(uid) is int and 1 <= uid <= 2**53 - 1:
            uid = str(uid)
        if not isinstance(uid, str) or not _UID.fullmatch(uid):
            raise ValueError
    except (ValueError, TypeError, UnicodeError, RecursionError, StoreError):
        raise AccountError('LAVKA_HISTORY_AUTH_UNVERIFIED') from None
    if uid != expected:
        raise AccountError('LAVKA_HISTORY_IDENTITY_MISMATCH')
    return uid


def _identifier(value):
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
    return value


def request_body(config, limit, older_than=None):
    uid = require_uid(config)
    if type(limit) is not int or not 1 <= limit <= 5:
        raise AccountError('HISTORY_LIMIT_INVALID')
    # The observed frontend requests count + 1 and retains the last row as lookahead.
    range_ = {'count': limit + 1}
    if older_than is not None:
        range_['olderThan'] = _identifier(older_than)
    return {'range': range_, 'userIdentity': {'yandexUid': uid, 'boundYandexUids': []},
            'includeServiceMetadata': False}


def validate_body(body, config):
    """The configured buyer, bounded count and read-only body cannot be overridden."""
    uid = require_uid(config)  # Required before even fetching bootstrap HTML.
    if (not isinstance(body, dict) or set(body) != {'range', 'userIdentity', 'includeServiceMetadata'}
            or body['includeServiceMetadata'] is not False or not isinstance(body['range'], dict)
            or set(body['range']) not in ({'count'}, {'count', 'olderThan'})
            or type(body['range'].get('count')) is not int or not 2 <= body['range']['count'] <= 6
            or not isinstance(body['userIdentity'], dict)
            or set(body['userIdentity']) != {'yandexUid', 'boundYandexUids'}
            or type(body['userIdentity']['boundYandexUids']) is not list
            or body['userIdentity']['boundYandexUids']):
        raise AccountError('REQUEST_BODY_DENIED')
    if body['userIdentity']['yandexUid'] != uid or type(body['userIdentity']['yandexUid']) is not str:
        raise AccountError('LAVKA_HISTORY_IDENTITY_MISMATCH')
    if 'olderThan' in body['range']:
        _identifier(body['range']['olderThan'])
    return body


def _quantity(value):
    # The observed count is numeric; do not coerce booleans or missing/text counts.
    if type(value) not in (int, float) or not 0 < value <= 1000 or not math.isfinite(value):
        return None
    try:
        return quantity(str(value))
    except AccountError:
        return None


def _lines(order):
    oid = _identifier(order.get('orderId'))
    calculation = order.get('calculation')
    if not isinstance(calculation, dict):
        raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
    if calculation.get('currencyCode') != 'RUB':
        raise AccountError('UNSUPPORTED_CURRENCY')
    items = calculation.get('items')
    if not isinstance(items, list) or len(items) > 200:
        raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
    result = []
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
        pid = _identifier(item.get('productId'))
        result.append(validate_history({'order_id': oid, 'line_id': f'{index}:{digest(pid)[:32]}',
            'product_id': pid, 'title': identifier(item.get('name'), 512),
            'quantity': _quantity(item.get('count')), 'paid_minor': None, 'currency': 'RUB',
            'status': 'unknown', 'occurred_at': None, 'date_kind': 'unknown'}))
    return result


def history(http, config, limit=5, cursor=None):
    if type(limit) is not int or not 1 <= limit <= 5:
        raise AccountError('HISTORY_LIMIT_INVALID')
    if cursor is not None and (not isinstance(cursor, str) or not _ID.fullmatch(cursor)):
        raise AccountError('CURSOR_INVALID')
    body = request_body(config, limit, cursor)
    raw = http.request('history_log', body=body)
    # The observed SDK accepts either the direct body or a single data envelope.
    if isinstance(raw, dict) and 'data' in raw:
        if 'orders' in raw:
            raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
        raw = raw['data']
    orders = raw.get('orders') if isinstance(raw, dict) else None
    if not isinstance(orders, list) or len(orders) > limit + 1:
        raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
    if any(not isinstance(order, dict) for order in orders):
        raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
    ids = [_identifier(order.get('orderId')) for order in orders]
    if len(set(ids)) != len(ids):
        raise AccountError('LAVKA_HISTORY_SCHEMA_CHANGED')
    if cursor in ids:
        raise AccountError('CURSOR_STALE')
    selected = orders[:limit]
    out = []
    for order in selected:
        out.extend(_lines(order))
    # Anchor on the last consumed order, never on the unconsumed lookahead.
    # Newer orders inserted before this anchor cannot shift a local offset.
    next_cursor = ids[limit - 1] if len(orders) > limit else None
    return {'rows': out, 'next_cursor': next_cursor, 'complete': False}
