"""Bounded cart-only Ozon traversal. Never infer completeness from an empty page."""
from __future__ import annotations

import re
from urllib.parse import parse_qsl, urlencode, urlsplit
from .core import AccountError, digest

MAX_PAGES = 12
MAX_ITEMS = 1000
_ALLOWED = {'layout_container', 'layout_page_index', 'page', 'start', 'cartSplitId'}


def continuation(value: str) -> str:
    """Validate an upstream relative cart cursor, not an arbitrary URL/operation."""
    if (not isinstance(value, str) or not 1 <= len(value) <= 2048
            or any(ord(c) < 33 or ord(c) > 126 for c in value) or '\\' in value):
        raise AccountError('CART_CURSOR_INVALID')
    u = urlsplit(value)
    if u.scheme or u.netloc or u.fragment or u.path not in ('/cart', '/cart/'):
        raise AccountError('CART_CURSOR_INVALID')
    try:
        pairs = parse_qsl(u.query, keep_blank_values=True, strict_parsing=True, max_num_fields=8)
    except ValueError:
        raise AccountError('CART_CURSOR_INVALID') from None
    p = dict(pairs)
    if not p or len(p) != len(pairs) or set(p) - _ALLOWED:
        raise AccountError('CART_CURSOR_INVALID')
    for name, v in pairs:
        if name in ('layout_container', 'cartSplitId'):
            if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', v) or 'recom' in v.lower():
                raise AccountError('CART_CURSOR_INVALID')
        elif not re.fullmatch(r'[1-9][0-9]{0,19}', v):
            raise AccountError('CART_CURSOR_INVALID')
    return u.path + '?' + urlencode(pairs)


def read(http, parse_page, widgets, walk):
    seen, pending, visited = {}, [None], set()
    declared = None
    pages_read = 0
    while pending and pages_read < MAX_PAGES:
        path = pending.pop(0)
        if path in visited:
            continue
        visited.add(path)
        raw = http.request('cart') if path is None else http.request('cart_page', params={'url': path})
        pages_read += 1
        states = raw.get('widgetStates') if isinstance(raw, dict) else None
        if not isinstance(states, dict):
            raise AccountError('UPSTREAM_SCHEMA_CHANGED')
        has = lambda name: any(isinstance(k, str) and k.split('-', 1)[0] == name for k in states)
        if has('header'):
            counts = {n['count'] for s in widgets(raw, 'header') for n in walk(s)
                      if n.get('name') == 'Корзина' and type(n.get('count')) is int and n['count'] >= 0}
            if len(counts) > 1:
                raise AccountError('CART_CHANGED_DURING_READ')
            if counts:
                count = counts.pop()
                if declared is not None and count != declared:
                    raise AccountError('CART_CHANGED_DURING_READ')
                declared = count
        # A missing widget on the initial page is not an empty cart.
        current = parse_page(raw) if has('cartSplit') else []
        if path is None and not has('cartSplit') and declared != 0:
            raise AccountError('UPSTREAM_SCHEMA_CHANGED')
        for line in current:
            pid = line['product_id']
            if pid in seen and seen[pid] != line:
                raise AccountError('CART_CHANGED_DURING_READ')
            seen[pid] = line
        if len(seen) > MAX_ITEMS:
            raise AccountError('CART_SIZE_LIMIT')
        if declared is not None and len(seen) > declared:
            raise AccountError('CART_CHANGED_DURING_READ')
        if declared == len(seen):
            break
        for name in ('paginator', 'infiniteVirtualPaginator'):
            if not has(name):
                continue
            for s in widgets(raw, name):
                try:
                    next_path = continuation(s.get('nextPage'))
                except (AccountError, ValueError):
                    continue
                if next_path not in visited and next_path not in pending:
                    pending.append(next_path)
        if len(pending) > 32:
            raise AccountError('CART_CURSOR_LIMIT')
    items = [seen[k] for k in sorted(seen)]
    complete = declared is not None and declared == len(items)
    return {'items': items, 'cart_revision': digest(items), 'complete': complete,
            'declared_count': declared, 'pages_read': pages_read, 'checkout_supported': False,
            'coverage_reason': 'declared_count_matched' if complete else
                'page_budget' if pending else 'count_or_continuation_unverified'}
