"""Public Magnit first-ten SSR reviews, with PDP/group identity only.

Observed official PDP on 2026-11-15 and rfO1V7Mo.js SHA256
a70ecc801f90d44ea300677cc24074076948e776f8439cfb3cdd66cf3c523f11:
reviewBody is comment; dateCreated is an ISO string. Individual rows have no
verified SKU echo. No account, later-page API or verified review photographs.
"""
from datetime import datetime, timezone
from html.parser import HTMLParser
import re
import threading
import time
from urllib.parse import parse_qs, urlsplit

from . import delivery_context, diagnostics, store_gate
from .grocery import StoreError
from .store_proxy import session_options

MAX_BODY = 4 * 1024 * 1024
PAGE_SIZE = 10
_LOCK = threading.Lock()


def _product(value):
    if isinstance(value, str) and re.fullmatch(r'[1-9][0-9]{0,15}', value):
        raise StoreError('PRODUCT_URL_REQUIRED')
    try:
        if not isinstance(value, str) or len(value) > 2000 or re.search(r'[^\x21-\x7e]|[%\\]', value):
            raise ValueError
        url = urlsplit(value)
        match = re.fullmatch(r'/product/([1-9][0-9]{0,15})-[a-z0-9][a-z0-9_-]{0,399}', url.path)
        params = parse_qs(url.query, keep_blank_values=True)
        if (url.scheme != 'https' or url.netloc != 'magnit.ru' or url.fragment or not match
                or (url.query and (set(params) != {'shopCode', 'shopType'}
                    or any(len(v) != 1 for v in params.values())
                    or not re.fullmatch(r'[1-9][0-9]{0,15}', params['shopCode'][0])
                    or params['shopType'] != ['express']))):
            raise ValueError
        return match[1]
    except (TypeError, ValueError):
        raise StoreError('INVALID_PRODUCT_URL') from None


class _Script(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.active = False
        self.parts = []
        self.count = 0

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == 'script' and ('id', '__NUXT_DATA__') in attrs:
            self.count += 1
            if (self.count != 1 or len(attrs) != len({name for name, _ in attrs})
                    or values.get('type') != 'application/json' or 'src' in values):
                raise StoreError('REVIEWS_SCHEMA_CHANGED')
            self.active = True

    def handle_endtag(self, tag):
        if tag == 'script':
            self.active = False

    def handle_data(self, data):
        if self.active:
            self.parts.append(data)


class _Nuxt:
    """Follow only selected references; never eagerly expand the public cache."""
    def __init__(self, values):
        if not isinstance(values, list) or not 1 <= len(values) <= 80000:
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        self.values = values

    def ref(self, index):
        seen = set()
        for _ in range(8):
            if type(index) is not int or not 0 <= index < len(self.values) or index in seen:
                raise StoreError('REVIEWS_SCHEMA_CHANGED')
            seen.add(index)
            value = self.values[index]
            if (isinstance(value, list) and len(value) == 2 and isinstance(value[0], str)
                    and value[0] in ('ShallowReactive', 'Reactive', 'Ref', 'ShallowRef')):
                index = value[1]
                continue
            return value
        raise StoreError('REVIEWS_SCHEMA_CHANGED')

    def mapping(self, index):
        value = self.ref(index)
        if not isinstance(value, dict):
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        return value

    def field(self, mapping, name):
        if name not in mapping:
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        return self.ref(mapping[name])


def _text(value, maximum):
    if (not isinstance(value, str) or len(value) > maximum
            or any(ord(c) == 127 or ord(c) < 32 and c not in '\r\n\t' for c in value)):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return ' '.join(value.split()) or None


def _parse(text, sku):
    script = _Script()
    script.feed(text)
    script.close()
    if script.count != 1 or script.active or not script.parts:
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    try:
        nuxt = _Nuxt(delivery_context.strict_json(''.join(script.parts)))
        cache = nuxt.mapping(nuxt.mapping(0)['data'])
        summaries = [v for k, v in cache.items() if re.fullmatch(
            r'magnit-personal:reviews:[0-9]+:summary:' + re.escape(sku) + r':(?:express|dostavka)', k)]
        cards = [v for k, v in cache.items() if re.fullmatch(
            r'magnit-personal:goods-detail:[0-9]+:' + re.escape(sku)
            + r':[A-Za-z0-9_-]{1,64}:(?:express|dostavka):[0-9]+', k)]
        if len(summaries) != 1 or len(cards) != 1:
            raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
        card = nuxt.mapping(cards[0])
        group = nuxt.mapping(summaries[0])
        info = nuxt.mapping(group['objectInfo'])
        if nuxt.field(card, 'id') != sku or nuxt.field(info, 'id') != sku:
            raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
        name = _text(nuxt.field(card, 'name'), 2000)
        values = nuxt.field(group, 'reviews')
        if not name or not isinstance(values, list) or len(values) > PAGE_SIZE:
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        counts = {key: nuxt.field(info, key) for key in ('count_reviews', 'count_ratings')}
        if (any(type(v) is not int or not 0 <= v <= 10**9 for v in counts.values())
                or counts['count_ratings'] < len(values)):
            raise StoreError('REVIEWS_SCHEMA_CHANGED')
        rows, seen = [], set()
        for reference in values:
            row = nuxt.mapping(reference)
            identity, rating = nuxt.field(row, 'reviewId'), nuxt.field(row, 'rating')
            date, media = nuxt.field(row, 'dateCreated'), nuxt.field(row, 'media')
            external = nuxt.field(row, 'isExternal')
            if (not isinstance(identity, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', identity)
                    or identity in seen or type(rating) is not int or not 1 <= rating <= 5
                    or not isinstance(media, list) or len(media) > 100 or type(external) is not bool
                    or not isinstance(date, str) or len(date) > 80 or not re.fullmatch(
                        r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(?:Z|[+-][0-9]{2}:[0-9]{2})', date)):
                raise StoreError('REVIEWS_SCHEMA_CHANGED')
            datetime.fromisoformat(date.replace('Z', '+00:00'))
            seen.add(identity)
            rows.append({'review_id': identity, 'sku': None, 'product_identity_verified': False,
                         'rating': rating, 'text': _text(nuxt.field(row, 'comment'), 8000),
                         'date': date, 'date_timezone_verified': True, 'external': external,
                         'photos': None, 'photo_urls': [], 'photos_verified': False})
        return rows, name, counts
    except StoreError:
        raise
    except (KeyError, TypeError, ValueError, RecursionError):
        raise StoreError('REVIEWS_SCHEMA_CHANGED') from None


def reviews(product, context='home', limit=20, page=1, *, offset=0, factory=None, root=None):
    if context != 'home' or type(page) is not int or page != 1:
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    if type(limit) is not int or not 1 <= limit <= 100 or type(offset) is not int or not 0 <= offset <= PAGE_SIZE:
        raise StoreError('REVIEWS_PARAMETERS_INVALID')
    sku = _product(product)
    store_gate.check('magnit')
    if not _LOCK.acquire(blocking=False):
        raise StoreError('STORE_BUSY')
    session = None
    try:
        if factory is None:
            from curl_cffi.requests import Session
            factory = lambda: Session(impersonate='chrome', trust_env=False, verify=True, **session_options())
        session = factory()
        session.cookies.jar.clear()
        deadline = time.monotonic() + 20
        body, overflow = bytearray(), False
        def collect(chunk):
            nonlocal overflow
            if len(body) + len(chunk) > MAX_BODY:
                overflow = True
                return 0xFFFFFFFF
            body.extend(chunk)
            return len(chunk)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise StoreError('REQUEST_BUDGET_EXCEEDED')
        store_gate.check('magnit')
        try:
            response = session.request('GET', product, allow_redirects=False, verify=True,
                timeout=min(15, remaining), content_callback=collect,
                headers={'Accept': 'text/html', 'Accept-Language': 'ru-RU,ru;q=0.9'})
        except Exception:
            raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'REVIEWS_HTTP_FAILED') from None
        if overflow:
            raise StoreError('RESPONSE_TOO_LARGE')
        status = response.status_code
        try:
            diagnostics.record('http_response', component='addressed_http', store='magnit', operation='reviews',
                               method='GET', status=status, code='HTTP_' + str(status), body_bytes=len(body))
        except Exception:
            pass
        if status in (401, 403, 429) or 300 <= status < 400:
            store_gate.refuse('magnit', 'HTTP_' + str(status), response.headers.get('retry-after'))
            raise StoreError('REVIEWS_HTTP_BLOCKED')
        if status != 200:
            raise StoreError('REVIEWS_HTTP_UNAVAILABLE')
        if response.headers.get('content-type', '').split(';')[0].strip().lower() != 'text/html':
            raise StoreError('REVIEWS_CONTENT_TYPE_UNSUPPORTED')
        try:
            text = body.decode('utf-8', 'strict')
        except UnicodeError:
            raise StoreError('REVIEWS_SCHEMA_CHANGED') from None
        if store_gate.is_challenge(text):
            store_gate.refuse('magnit', 'CHALLENGE')
            raise StoreError('CHALLENGE_REQUIRED')
        rows, name, counts = _parse(text, sku)
        if time.monotonic() > deadline:
            raise StoreError('REQUEST_BUDGET_EXCEEDED')
        selected = rows[offset:offset + limit]
        consumed = offset + len(selected)
        return {'store': 'magnit', 'product_id': sku, 'requested_sku': sku, 'url': product,
                'product_name': name, 'scope': 'request_scoped', 'parent_product_identity_verified': True,
                'product_identity_verified': False, 'reviews': selected, 'returned': len(selected),
                'reviews_in_scope': None, 'reported_group_reviews': counts['count_reviews'],
                'reported_group_ratings': counts['count_ratings'], 'first_page': 1,
                'first_offset': offset, 'next_offset': consumed if consumed < len(rows) else None,
                'next_page': None, 'complete': False, 'authenticated_verified': False,
                'session_cookies_applied': False, 'review_photos_supported': False,
                'source': 'magnit_public_pdp_nuxt_summary', 'source_url': product, 'source_method': 'GET',
                'fetched_at': datetime.now(timezone.utc).isoformat(),
                'pagination_scope': 'local slice of at most ten SSR rows; refetched per call; no stable snapshot',
                'warning': 'PDP and review group identify the parent product; individual review SKU is unverified. '
                           'Only first-ten public SSR text reviews; no verified review photo source. '
                           'No account, selected store, address, stock or delivery evidence.'}
    finally:
        try:
            if session is not None:
                session.close()
        finally:
            _LOCK.release()
