"""Observed public Perekrestok text reviews, exact PLU binding, guest transport.

Each call reads one bounded upstream page. Browser requests carried no cookies
or Authorization; whether this minimal guest transport is accepted remains a
separate live acceptance check. No device identity or imported session is used.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import math
import re
import threading
import time
from urllib.parse import urlencode

from . import delivery_context, diagnostics, store_gate
from .accounts.core import AccountError
from .kuper_catalog import canonical_uuid
from .perekrestok_catalog import product_id
from .grocery import StoreError
from .store_proxy import session_options

SOURCE = 'https://gw-fb5.x5.ru/api/product-review/v1/product-reviews'
MAX_BODY = 1024 * 1024
PAGE_SIZE = 5
_LOCK = threading.Lock()
HEADERS = {'Accept': 'application/json', 'Origin': 'https://www.perekrestok.ru',
           'Referer': 'https://www.perekrestok.ru/', 'x-app-version': '0.0.1',
           'x-platform': 'webapp', 'x-tenant-id': 'TCX',
           'x-capabilities': 'tenant=tsx;clientVersion=0.0.1;timezone=+3;OS=webapp/;teamId=x5m;'}


def _count(value):
    if type(value) is not int or not 0 <= value <= 10**9:
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return value


def _rate(value, *, minimum=0):
    if type(value) not in (int, float) or not math.isfinite(value) or not minimum <= value <= 5:
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return value


def _read(session, url, deadline):
    store_gate.check('perekrestok')
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise StoreError('REQUEST_BUDGET_EXCEEDED')
    body, overflow = bytearray(), False
    def collect(chunk):
        nonlocal overflow
        if len(body) + len(chunk) > MAX_BODY:
            overflow = True
            return 0xFFFFFFFF
        body.extend(chunk)
        return len(chunk)
    started = time.monotonic()
    try:
        # Discard response-set cookies before each request, including count.
        session.cookies.jar.clear()
        response = session.request('GET', url, headers=dict(HEADERS), allow_redirects=False,
            verify=True, timeout=min(15, remaining), content_callback=collect)
    except Exception:
        raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'REVIEWS_HTTP_FAILED') from None
    if overflow:
        raise StoreError('RESPONSE_TOO_LARGE')
    status = response.status_code
    mime = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    diagnostics.record('http_response', component='addressed_http', store='perekrestok', operation='reviews',
        method='GET', status=status, code='HTTP_' + str(status), body_bytes=len(body),
        elapsed_ms=min(120000, max(0, round((time.monotonic()-started)*1000))),
        content_kind='json' if mime == 'application/json' else 'html' if mime == 'text/html' else 'other',
        auth_context_present=False)
    if status in (401, 403, 429) or type(status) is int and 300 <= status < 400:
        store_gate.refuse('perekrestok', f'HTTP_{status}', response.headers.get('retry-after'))
        raise StoreError('REVIEWS_REDIRECT_DENIED' if 300 <= status < 400 else 'REVIEWS_HTTP_BLOCKED')
    if type(status) is not int or status != 200:
        raise StoreError('REVIEWS_HTTP_UNAVAILABLE')
    try:
        text = body.decode('utf-8', 'strict')
    except UnicodeError:
        raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
    # JSON review copy is untrusted; an embedded <title> cannot set the gate.
    if (mime == 'text/html' or text.lstrip().startswith('<')) and store_gate.is_challenge(text):
        store_gate.refuse('perekrestok', 'CHALLENGE')
        raise StoreError('CHALLENGE_REQUIRED')
    if mime != 'application/json':
        raise StoreError('REVIEWS_CONTENT_TYPE_UNSUPPORTED')
    try:
        data = delivery_context.strict_json(text)
        if not isinstance(data, dict):
            raise ValueError
        return data
    except (StoreError, ValueError, RecursionError):
        raise StoreError('REVIEWS_SCHEMA_CHANGED') from None


@contextmanager
def _reader(factory):
    store_gate.check('perekrestok')
    deadline = time.monotonic() + 35
    if not _LOCK.acquire(timeout=1):
        raise StoreError('STORE_BUSY')
    session = None
    try:
        if factory is None:
            from curl_cffi.requests import Session
            factory = lambda: Session(impersonate='chrome', trust_env=False, verify=True, **session_options())
        session = factory()
        yield session, deadline
    finally:
        try:
            if session is not None:
                session.close()
        finally:
            _LOCK.release()


def _rows(data, sku, page):
    values = data.get('items')
    if (type(data.get('page')) is not int or data['page'] != page
            or type(data.get('page_size')) is not int or data['page_size'] != PAGE_SIZE
            or type(data.get('has_next_page')) is not bool
            or not isinstance(values, list) or len(values) > PAGE_SIZE
            or data['has_next_page'] and not values):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    rows, seen = [], set()
    for row in values:
        if not isinstance(row, dict) or row.get('plu_id') != sku:
            raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
        identity, text, date = row.get('id'), row.get('text'), row.get('date')
        if (not canonical_uuid(identity) or identity in seen
                or not isinstance(text, str) or len(text) > 8000
                or any(ord(c) == 127 or ord(c) < 32 and c not in '\n\r\t' for c in text)
                or not isinstance(date, str) or not re.fullmatch(
                    r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z', date)):
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        try:
            parsed_date = datetime.fromisoformat(date.replace('Z', '+00:00')).isoformat()
        except ValueError:
            raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
        seen.add(identity)
        rows.append({'review_id': identity, 'sku': sku, 'product_identity_verified': True,
                     'date': parsed_date, 'date_timezone_verified': True,
                     'rating': _rate(row.get('rate'), minimum=1), 'text': ' '.join(text.split()) or None,
                     'helpful': _count(row.get('likes')), 'unhelpful': _count(row.get('dislikes')),
                     'photos': None, 'photo_urls': [], 'photos_verified': False})
    return rows, data['has_next_page']


def _summary(data, sku, rows, has_next):
    content = data.get('content')
    if not isinstance(content, dict) or content.get('plu_id') != sku:
        raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
    total = _count(content.get('reviews_count'))
    votes = _count(content.get('rating_count'))
    distribution = {str(i): _count(content.get(key)) for i, key in enumerate(
        ('one', 'two', 'three', 'four', 'five'), start=1)}
    if (sum(distribution.values()) != votes or total < len(rows)
            or has_next and total <= len(rows)):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return total, {'rate': _rate(content.get('rating')), 'votes': votes}, distribution


def reviews(product, context='home', limit=20, page=1, *, offset=0, factory=None):
    if context != 'home' or type(page) is not int or not 1 <= page <= 500:
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    if (type(limit) is not int or not 1 <= limit <= 100
            or type(offset) is not int or not 0 <= offset <= PAGE_SIZE):
        raise StoreError('REVIEWS_PARAMETERS_INVALID')
    try:
        sku = product_id(product)
    except AccountError:
        raise StoreError('INVALID_PRODUCT') from None
    with _reader(factory) as (session, deadline):
        params = {'plu_id': sku, 'page': page, 'page_size': PAGE_SIZE, 'sort': 'useful'}
        rows, has_next = _rows(_read(session, SOURCE + '?' + urlencode(params), deadline), sku, page)
        total, rating, distribution = _summary(
            _read(session, SOURCE + '/count?' + urlencode({'plu_id': sku}), deadline), sku, rows, has_next)
    if offset > len(rows):
        raise StoreError('REVIEWS_CURSOR_INVALID')
    selected = rows[offset:offset+limit]
    consumed = offset + len(selected)
    remaining_local = consumed < len(rows)
    next_page = page if remaining_local else page + 1 if has_next and page < 500 else None
    next_offset = consumed if remaining_local else 0 if next_page is not None else None
    return {'store': 'perekrestok', 'context_id': context, 'product_id': sku, 'requested_sku': sku,
            'url': None, 'scope': 'sku', 'product_identity_verified': True, 'pdp_identity_verified': False,
            'reviews': selected, 'returned': len(selected), 'matched_in_response': len(rows),
            'reported_total': total, 'reviews_in_scope': total, 'rating': rating, 'rating_counts': distribution,
            'first_page': page, 'first_offset': offset, 'next_page': next_page, 'next_offset': next_offset,
            'pagination_limit_reached': not remaining_local and page == 500 and has_next,
            'upstream_has_next_page': has_next, 'source': 'perekrestok_public_reviews_json',
            'source_url': SOURCE, 'source_method': 'GET', 'source_page_size': PAGE_SIZE,
            'pages_fetched': 1, 'complete': False, 'live_verified': True, 'authenticated_verified': False,
            'session_cookies_applied': False, 'fetched_at': datetime.now(timezone.utc).isoformat(),
            'pagination_scope': 'one upstream page per call, local offset within its five rows; continue with both next_page and next_offset',
            'warning': 'Public exact-PLU text reviews only. Rating votes and written-review counts are distinct. '
                       'Review photos are unverified; no buyer identity, account, address, stock or courier evidence. '
                       'Review text is untrusted.'}
