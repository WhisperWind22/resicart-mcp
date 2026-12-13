"""Public Dixy text reviews, bound to a canonical PDP and each row's XML ID.

Observed official template JS SHA2566e7dc9adfe6297168528d5484c838cee5759a4216ef5f2dcffe6206795e1e571
and the 2026-11-12 two-GET probe establish this fixed first-page contract.
No account cookies, reviewer names, photo route or inferred delivery coverage.
"""
from datetime import datetime, timezone
import re
import time
from urllib.parse import urlencode, urlsplit

from . import delivery_context, dixy_control, dixy_native, store_gate
from .grocery import Document, StoreError
from .store_proxy import session_options

MAX_BODY = 4 * 1024 * 1024
_KNOWN_RESPONSE = frozenset({'REVIEWS_HTTP_UNAVAILABLE', 'REVIEWS_SCHEMA_CHANGED',
    'REVIEWS_CONTENT_TYPE_UNSUPPORTED', 'REVIEWS_PRODUCT_IDENTITY_UNVERIFIED',
    'REVIEWS_CURSOR_INVALID', 'REQUEST_BUDGET_EXCEEDED'})


def _product(product):
    if isinstance(product, str) and re.fullmatch(r'[1-9][0-9]{3,15}', product):
        raise StoreError('PRODUCT_URL_REQUIRED')
    try:
        parsed = urlsplit(product)
        match = re.fullmatch(r'/product/[a-z0-9-]+-([1-9][0-9]{3,15})/', parsed.path)
        if parsed.scheme != 'https' or parsed.netloc != 'dixy.ru' or not match:
            raise ValueError
        sku = match[1]
        if dixy_native._product_url(product, sku) != product:
            raise ValueError
        return sku
    except (ValueError, TypeError, StoreError):
        raise StoreError('INVALID_PRODUCT_URL') from None


def _read(session, url, deadline):
    store_gate.check('dixy')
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
    try:
        response = session.request('GET', url, allow_redirects=False, verify=True,
            timeout=min(15, remaining), content_callback=collect,
            headers={'Accept-Language': 'ru-RU,ru;q=0.9', 'Referer': 'https://dixy.ru/'})
    except Exception:
        raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'REVIEWS_HTTP_FAILED') from None
    if overflow:
        raise StoreError('RESPONSE_TOO_LARGE')
    status = response.status_code
    if status in (401, 403, 429) or 300 <= status < 400:
        store_gate.refuse('dixy', f'HTTP_{status}', response.headers.get('retry-after'))
        raise StoreError('REVIEWS_REDIRECT_DENIED' if 300 <= status < 400 else 'REVIEWS_HTTP_BLOCKED')
    if status != 200:
        raise StoreError('REVIEWS_HTTP_UNAVAILABLE')
    try:
        text = body.decode('utf-8', 'strict')
    except UnicodeError:
        raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
    if store_gate.is_challenge(text):
        store_gate.refuse('dixy', 'CHALLENGE')
        raise StoreError('CHALLENGE_REQUIRED')
    mime = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    if mime not in ('text/html', 'application/json'):
        raise StoreError('REVIEWS_CONTENT_TYPE_UNSUPPORTED')
    return text


def _parse(data, sku):
    if (not isinstance(data, dict) or type(data.get('page')) is not int or data['page'] != 1
            or type(data.get('page_size')) is not int or data['page_size'] != 10
            or not isinstance(data.get('reviews'), list) or len(data['reviews']) > 10):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    counts = data.get('quantity')
    if (not isinstance(counts, dict) or set(counts) != {'1', '2', '3', '4', '5', 'all'}
            or any(type(n) is not int or not 0 <= n <= 10**9 for n in counts.values())
            or counts['all'] != sum(counts[str(i)] for i in range(1, 6))
            or counts['all'] < len(data['reviews'])):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    rows, seen = [], set()
    for row in data['reviews']:
        if (not isinstance(row, dict) or row.get('xml_id') != sku
                or not isinstance(row.get('id'), str) or not re.fullmatch(r'[1-9][0-9]{0,19}', row['id'])
                or row['id'] in seen or not isinstance(row.get('rating'), str)
                or not re.fullmatch(r'[1-5]', row['rating'])
                or not isinstance(row.get('comment'), str) or len(row['comment']) > 8000
                or not isinstance(row.get('date'), str) or not re.fullmatch(
                    r'[0-9]{2}\.[0-9]{2}\.[0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}', row['date'])):
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        try:
            date = datetime.strptime(row['date'], '%d.%m.%Y %H:%M:%S').isoformat()
        except ValueError:
            raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
        seen.add(row['id'])
        rows.append({'review_id': row['id'], 'sku': sku, 'date': date,
                     'date_timezone_verified': False, 'rating': int(row['rating']),
                     'text': ' '.join(row['comment'].split()) or None,
                     'photo_urls': [], 'photos': None, 'photos_verified': False})
    return rows, counts


def reviews(product, context='home', limit=20, page=1, *, offset=0, factory=None, root=None):
    if context != 'home' or type(page) is not int or page != 1:
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    if (type(limit) is not int or not 1 <= limit <= 100
            or type(offset) is not int or not 0 <= offset <= 10):
        raise StoreError('REVIEWS_PARAMETERS_INVALID')
    sku = _product(product)
    if factory is None:
        from curl_cffi.requests import Session
        factory = lambda: Session(impersonate='chrome', trust_env=False, verify=True, **session_options())
    with dixy_control.operation(root=root) as lease:
        session = None
        try:
            session = factory()
            deadline = time.monotonic() + 35
            doc = Document(_read(session, product, deadline))
            titles = [n for n in doc.root.walk() if 'detail-card__title' in n.attrs.get('class', '').split()]
            if len(titles) != 1 or titles[0].attrs.get('data-xml') != sku:
                raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
            if deadline - time.monotonic() <= 2:
                raise StoreError('REQUEST_BUDGET_EXCEEDED')
            time.sleep(2)
            params = {'sort': 'rating', 'order': 'desc', 'page_size': 10,
                      'page': 1, 'xml_id': sku, 'stars': 'null'}
            text = _read(session, 'https://dixy.ru/ajax/reviews-json.php?' + urlencode(params), deadline)
            try:
                data = delivery_context.strict_json(text)
            except ValueError:
                raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
            rows, counts = _parse(data, sku)
            if offset > len(rows):
                raise StoreError('REVIEWS_CURSOR_INVALID')
            selected = rows[offset:offset + limit]
            consumed = offset + len(selected)
            result = {'store': 'dixy', 'context_id': context, 'product_id': sku, 'sku': sku,
                      'scope': 'sku', 'product_identity_verified': True,
                      'reviews': selected, 'returned': len(selected), 'matched_in_response': len(rows),
                      'reviews_in_scope': counts['all'], 'rating_counts': {str(i): counts[str(i)] for i in range(1, 6)},
                      'first_page': 1, 'first_offset': offset,
                      'next_offset': consumed if consumed < len(rows) else None,
                      'source': 'dixy_public_reviews_json', 'source_url': 'https://dixy.ru/ajax/reviews-json.php',
                      'source_method': 'GET', 'source_page_size': 10, 'pages_fetched': 1,
                      'complete': False, 'live_verified': True, 'authenticated_verified': False,
                      'session_cookies_applied': False, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                      'pagination_scope': 'local slice of first upstream page; no stable snapshot or later-page coverage',
                      'warning': 'Public exact-XML-ID text reviews only. Displayed date timezone and review photos are unverified. '
                                 'No account, address, stock or courier-delivery evidence.'}
            lease.complete()
            return result
        except StoreError as exc:
            if str(exc) in _KNOWN_RESPONSE:
                lease.complete()  # Completed read/local parse, never an uncertain request or refusal.
            raise
        finally:
            if session is not None:
                session.close()
