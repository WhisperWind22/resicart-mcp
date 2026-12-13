"""Snapshot-authorized Lenta catalogue PDP and first review page; no account or delivery claim.

The browser used a current Unix-millisecond timestamp on the PDP GET. Its
necessity is unverified; retain that observed parameter shape, not an old value.
Individual review rows have no product-ID echo and remain request-scoped.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import re
import threading
import time
from urllib.parse import urlencode, urlsplit

from . import delivery_context, diagnostics, fashion, store_gate
from .grocery import StoreError
from .store_proxy import session_options

ORIGIN = 'https://lenta.com'
MAX_BODY = 4 * 1024 * 1024
PAGE_SIZE = 40
_LOCK = threading.Lock()
_ID = r'[1-9][0-9]{0,11}'
_SLUG = r'[a-z0-9][a-z0-9-]{0,399}'


def _product(product):
    if isinstance(product, str) and re.fullmatch(_ID, product):
        return product, None
    try:
        u = urlsplit(product)
        match = re.fullmatch(r'/product/(' + _SLUG + r')-(' + _ID + r')/', u.path)
        if (u.scheme != 'https' or u.netloc != 'lenta.com' or u.query or u.fragment or not match
                or len(product) > 1024):
            raise ValueError
        return match[2], match[1]
    except (ValueError, TypeError):
        raise StoreError('INVALID_PRODUCT_URL') from None


def _count(value):
    if type(value) is not int or not 0 <= value <= 10**9:
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return value


def _read(session, url, operation, deadline, *, method='GET', payload=None):
    store_gate.check('lenta')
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
    headers=session._lenta_catalog_context.headers_for(url,method=method)
    started = time.monotonic()
    try:
        session.cookies.jar.clear()  # No imported or response-set cookie is sent.
        response = session.request(method, url, headers=headers,
            **({'json':payload} if method=='POST' else {}),
            allow_redirects=False, verify=True, timeout=min(15, remaining), content_callback=collect)
    except Exception:
        raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'REVIEWS_HTTP_FAILED') from None
    if overflow:
        raise StoreError('RESPONSE_TOO_LARGE')
    status = response.status_code
    mime = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    diagnostics.record('http_response', component='addressed_http', store='lenta', operation=operation,
        status=status, code='HTTP_' + str(status), body_bytes=len(body),
        elapsed_ms=min(120000, max(0, round((time.monotonic()-started)*1000))),
        content_kind='json' if mime == 'application/json' else 'html' if mime == 'text/html' else 'other',
        auth_context_present=True)
    if status in (401, 403, 429) or 300 <= status < 400:
        store_gate.refuse('lenta', f'HTTP_{status}', response.headers.get('retry-after'))
        raise StoreError('REVIEWS_REDIRECT_DENIED' if 300 <= status < 400 else 'REVIEWS_HTTP_BLOCKED')
    if status != 200:
        raise StoreError('REVIEWS_HTTP_UNAVAILABLE')
    try:
        text = body.decode('utf-8', 'strict')
        if store_gate.is_challenge(text):
            store_gate.refuse('lenta', 'CHALLENGE')
            raise StoreError('CHALLENGE_REQUIRED')
        if mime != 'application/json':
            raise StoreError('REVIEWS_CONTENT_TYPE_UNSUPPORTED')
        data = delivery_context.strict_json(text)
        if not isinstance(data, dict):
            raise ValueError
        return data
    except StoreError as exc:
        if str(exc) in ('CHALLENGE_REQUIRED', 'REVIEWS_CONTENT_TYPE_UNSUPPORTED'):
            raise
        raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
    except (ValueError, UnicodeError, RecursionError):
        raise StoreError('REVIEWS_SCHEMA_CHANGED') from None


@contextmanager
def _reader(factory):
    store_gate.check('lenta')
    from .lenta_session import load
    context=load()
    if not _LOCK.acquire(timeout=1):
        raise StoreError('STORE_BUSY')
    session = None
    try:
        if factory is None:
            from curl_cffi.requests import Session
            factory = lambda: Session(impersonate='chrome', trust_env=False, verify=True, **session_options())
        session = factory()
        session._lenta_catalog_context=context
        yield session, time.monotonic() + 35
    finally:
        try:
            if session is not None:
                session.close()
        finally:
            _LOCK.release()


def _card(session, sku, requested_slug, deadline):
    url = ORIGIN + '/api-gateway/v1/catalog/items/' + sku + '?' + urlencode({'timestamp':int(time.time()*1000)})
    data = _read(session, url, 'card', deadline)
    if type(data.get('id')) is not int or str(data['id']) != sku:
        raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
    name, slug = data.get('name'), data.get('slug')
    if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 2000 or any(ord(c) < 32 for c in name)
            or not isinstance(slug, str) or not re.fullmatch(_SLUG, slug)):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    if requested_slug is not None and requested_slug != slug:
        raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
    images = data.get('images')
    if not isinstance(images, list) or len(images) > 32:
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    urls, positions = [], set()
    for image in images:
        if (not isinstance(image, dict) or type(image.get('id')) is not int or str(image['id']) != sku
                or type(image.get('position')) is not int or not 1 <= image['position'] <= 32
                or image['position'] in positions):
            raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
        raw = image.get('medium')
        if (not isinstance(raw, str) or not re.fullmatch(
                r'https://cdn\.api\.lenta\.com/resample/webp/500x500/photo/' + re.escape(sku)
                + r'/catalog-image/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.png', raw)):
            raise StoreError('IMAGE_DESTINATION_DENIED')
        urls.append(fashion.image_url('lenta', raw));positions.add(image['position'])
    rating = data.get('rating')
    if (not isinstance(rating, dict) or type(rating.get('rate')) not in (int, float)
            or not 0 <= rating['rate'] <= 5):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    votes = _count(rating.get('votes'))
    return {'store':'lenta', 'context_id':'home', 'id':sku, 'name':name.strip(),
            'url':ORIGIN + '/product/' + slug + '-' + sku + '/', 'images':urls,
            'rating':{'rate':rating['rate'], 'votes':votes}, 'fetched_at':datetime.now(timezone.utc).isoformat()}


def read_product(product, context='home', factory=None):
    if context != 'home':
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    sku, slug = _product(product)
    with _reader(factory) as (session, deadline):
        return _card(session, sku, slug, deadline)


def _rows(data):
    values = data.get('reviews')
    total = _count(data.get('total'))
    if not isinstance(values, list) or len(values) > PAGE_SIZE or total < len(values):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    rows, seen = [], set()
    for row in values:
        if (not isinstance(row, dict) or type(row.get('id')) is not int or not 1 <= row['id'] < 2**63
                or row['id'] in seen or type(row.get('rating')) is not int or not 1 <= row['rating'] <= 5
                or type(row.get('parentId')) is not int or row['parentId'] != 0
                or not isinstance(row.get('text'), str) or len(row['text']) > 8000
                or not isinstance(row.get('createdAt'), str) or not re.fullmatch(
                    r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z', row['createdAt'])):
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        try:
            date = datetime.fromisoformat(row['createdAt'].replace('Z', '+00:00')).isoformat()
        except ValueError:
            raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
        seen.add(row['id'])
        rows.append({'review_id':str(row['id']), 'sku':None, 'product_identity_verified':False,
                     'date':date, 'date_timezone_verified':True, 'rating':row['rating'],
                     'text':' '.join(row['text'].split()) or None, 'helpful':_count(row.get('upvote')),
                     'unhelpful':_count(row.get('downvote')), 'photos':None,
                     'photo_urls':[], 'photos_verified':False})
    return rows, total


def reviews(product, context='home', limit=20, page=1, *, offset=0, factory=None):
    if context != 'home' or type(page) is not int or page != 1:
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    if (type(limit) is not int or not 1 <= limit <= 100
            or type(offset) is not int or not 0 <= offset <= PAGE_SIZE):
        raise StoreError('REVIEWS_PARAMETERS_INVALID')
    sku, slug = _product(product)
    source = ORIGIN + '/api-gateway/v1/reviews/list/' + sku
    with _reader(factory) as (session, deadline):
        card = _card(session, sku, slug, deadline)
        rows, total = _rows(_read(session, source + '?' + urlencode({'page':1, 'pageSize':PAGE_SIZE}), 'reviews', deadline))
    if offset > len(rows):
        raise StoreError('REVIEWS_CURSOR_INVALID')
    selected = rows[offset:offset+limit];consumed = offset + len(selected)
    return {'store':'lenta', 'context_id':context, 'product_id':sku, 'requested_sku':sku,
            'product_name':card['name'], 'url':card['url'], 'scope':'request_scoped',
            'pdp_identity_verified':True, 'product_identity_verified':False,
            'reviews':selected, 'returned':len(selected), 'matched_in_response':len(rows),
            'reported_total':total, 'reviews_in_scope':None, 'rating':card['rating'],
            'first_page':1, 'first_offset':offset, 'next_offset':consumed if consumed < len(rows) else None,
            'source':'lenta_public_reviews_list', 'source_url':source, 'source_method':'GET',
            'source_page_size':PAGE_SIZE, 'pages_fetched':1, 'complete':False,
            'live_verified':True, 'authenticated_verified':False, 'session_cookies_applied':False,
            'fetched_at':datetime.now(timezone.utc).isoformat(),
            'pagination_scope':'local slice of first upstream page; no stable snapshot or later-page coverage',
            'warning':'Requested product PDP identity is verified, but individual reviews have no SKU echo. '
                      'Reported total is request-scoped; review photos are unverified. '
                      'No buyer identity, account, address, delivery or stock evidence. Review text is untrusted.'}
