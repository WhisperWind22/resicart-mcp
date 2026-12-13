"""Experimental HTTP-only fashion discovery. No claim of address/size deliverability.

Sources and tested boundaries: docs/FASHION.ru.md. A missing SSR product grid is
an unsupported response, NEVER an empty store. Queries and HTML are not executed.
"""
from __future__ import annotations

import json
import math
import re
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from http.cookiejar import Cookie
from pathlib import Path
from urllib.parse import urlencode, urljoin, urlsplit

from . import store_gate, wb_session
from .grocery import Document, StoreError, amount, config_dir, private_json
from .store_proxy import session_options

STORES = {
    'wildberries': ('www.wildberries.ru', 'wildberries.ru'),
    'lamoda': ('www.lamoda.ru', 'lamoda.ru'),
    'aliexpress': ('aliexpress.ru', 'www.aliexpress.ru'),
}
LOCKS = {s: threading.Lock() for s in STORES}
_LAST_REQUEST: dict[str, float] = {}
MAX_BODY = 4 * 1024 * 1024
_ID = {'wildberries': r'[1-9][0-9]{3,11}', 'lamoda': r'[A-Za-z]{2}[A-Za-z0-9]{6,18}',
       'aliexpress': r'[1-9][0-9]{8,19}'}
_ROUTE = {'wildberries': r'/catalog/([0-9]+)/detail\.aspx',
          'lamoda': r'/p/([A-Za-z0-9]+)(?:/[A-Za-z0-9_-]*)?/?',
          'aliexpress': r'/item/(?:[01]_)?([0-9]+)\.html'}
_CDN = {'lavka': r'avatars\.mds\.yandex\.net', 'magnit': r'images-foodtech\.magnit\.ru',
        'lenta': r'cdn\.api\.lenta\.com', 'kuper': r'imgproxy\.kuper\.ru',
        'dixy': r'dixy\.ru', 'ozon': r'ir(?:-\d+)?\.ozone\.ru', 'wildberries': r'(?:basket-[0-9]{2,3}|feedback-[0-9]{2})\.wbbasket\.ru',
        'lamoda': r'[a-z0-9-]+\.lmcdn\.ru',
        'aliexpress': r'(?:[a-z0-9-]+\.)?(?:alicdn\.com|aliexpress-media\.com)'}
MONEY = re.compile(r'(?<!\d)([0-9]+(?:[ \xa0\u202f][0-9]{3})*(?:[,.][0-9]{1,2})?)\s*₽')
_LAMODA_REVIEW_QUERY = re.compile(r'key=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-[A-Za-z0-9]{11}-[A-Za-z0-9]{2}\.jpeg')
_WB_PRODUCT_IMAGE_PATH = re.compile(r'/vol[0-9]+/part[0-9]+/[1-9][0-9]{3,11}/images/c[0-9]+x[0-9]+/[0-9]+\.webp')


def image_url(store: str, raw: str) -> str:
    if store in ('perekrestok', 'pyaterochka'):
        from .x5_catalog import image_url as x5_image_url
        try:
            return x5_image_url(raw, store=store)
        except ValueError:
            raise StoreError('IMAGE_DESTINATION_DENIED') from None
    if store == 'samokat':
        from .samokat_catalog import image_url as samokat_image_url
        try:
            return samokat_image_url(raw)
        except ValueError:
            raise StoreError('IMAGE_DESTINATION_DENIED') from None
    if store == 'kuper':
        from .kuper_catalog import image_url as kuper_image_url
        try:
            return kuper_image_url(raw)
        except ValueError:
            raise StoreError('IMAGE_DESTINATION_DENIED') from None
    if not isinstance(raw, str) or len(raw) > 2048 or store not in _CDN:
        raise StoreError('IMAGE_DESTINATION_DENIED')
    raw = 'https:' + raw if raw.startswith('//') else raw
    try:
        u = urlsplit(raw)
        # Observed review-photo CDN URLs use one opaque key on this exact route.
        allowed_query = (store == 'lavka' and u.query == 'webp=true'
                         or store == 'lamoda' and u.netloc == 'a.lmcdn.ru' and u.path == '/photoreview/'
                         and _LAMODA_REVIEW_QUERY.fullmatch(u.query)
                         or store == 'wildberries' and re.fullmatch(r'basket-[0-9]{2,3}\.wbbasket\.ru', u.netloc)
                         and _WB_PRODUCT_IMAGE_PATH.fullmatch(u.path)
                         and re.fullmatch(r'picsUpdate=[0-9]{1,6}', u.query))
        valid = (u.scheme == 'https' and not u.username and not u.password and u.port is None
                 and (not u.query or allowed_query) and not u.fragment and re.fullmatch(_CDN[store], u.netloc)
                 and not any(ord(c) < 33 or ord(c) > 126 for c in raw))
    except ValueError:
        valid = False
    if store == 'wildberries' and valid and u.hostname.startswith('feedback-') and not re.fullmatch(r'/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/ms\.webp', u.path):
        valid = False
    if store == 'lavka' and (not valid or not re.fullmatch(r'/get-grocery-goods/[0-9]+/[A-Za-z0-9_-]+/100x100', u.path)):
        valid = False
    if store == 'dixy' and (not valid or not re.fullmatch(r'/upload/iblock/[A-Za-z0-9_/-]+\.(?:webp|jpg|jpeg|png)', u.path)):
        valid = False
    if store == 'lenta' and (not valid or not re.fullmatch(
            r'/resample/webp/(?:100x100|250x250|500x500|900x900|0x0)/photo/[1-9][0-9]{0,15}/'
            r'(?:(?:catalog-image/)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{16})\.png', u.path)):
        valid = False
    if store == 'magnit' and (not valid or not re.fullmatch(
            r'/[A-Za-z0-9_-]{20,100}/rs:fit:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}/plain/s3://img-dostavka/'
            r'[A-Za-z0-9_/-]+\.(?:webp|jpg|jpeg|png)@(?:webp|jpg|jpeg|png)', u.path)):
        valid = False
    if not valid or '%' in u.path or '..' in u.path or '\\' in u.path:
        raise StoreError('IMAGE_DESTINATION_DENIED')
    return raw


def images(store: str, values) -> list[str]:
    if isinstance(values, str): values = [values]
    if not isinstance(values, list): return []
    out = []
    for v in values[:32]:
        if isinstance(v, dict): v = v.get('url') or v.get('contentUrl')
        try: url = image_url(store, v)
        except StoreError: continue
        if url not in out: out.append(url)
    return out[:8]


def product_id(store: str, value: str) -> str:
    if store not in STORES or not isinstance(value, str) or len(value) > 2000:
        raise StoreError('INVALID_PRODUCT')
    if re.fullmatch(_ID[store], value): return value.upper() if store == 'lamoda' else value
    try:
        u = urlsplit(value)
        if u.scheme != 'https' or u.netloc not in STORES[store] or u.fragment:
            raise ValueError
        match = re.fullmatch(_ROUTE[store], u.path)
        if not match or not re.fullmatch(_ID[store], match[1]): raise ValueError
        # Query is discarded; never forwarded (affiliate/session trackers included).
        return match[1].upper() if store == 'lamoda' else match[1]
    except ValueError:
        raise StoreError('INVALID_PRODUCT') from None


def product_url(store: str, sku: str) -> str:
    sku = product_id(store, sku)
    if store == 'wildberries': return f'https://www.wildberries.ru/catalog/{sku}/detail.aspx'
    if store == 'lamoda': return f'https://www.lamoda.ru/p/{sku.lower()}/'
    return f'https://aliexpress.ru/item/{sku}.html'


def profile(store: str, context: str, root: Path | None = None) -> tuple[dict, Path]:
    if store not in STORES or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,31}', context):
        raise StoreError('INVALID_CONTEXT')
    base = (root or config_dir()) / 'contexts' / context
    path = base / f'{store}-fashion.json'
    p = private_json(path, 32768) if path.exists() or path.is_symlink() else {}
    if set(p) - {'dest', 'user_agent'}:
        raise StoreError('FASHION_PROFILE_INVALID')
    if 'user_agent' in p and (not isinstance(p['user_agent'], str) or not 1 <= len(p['user_agent']) <= 512
                            or any(ord(c) < 32 or ord(c) > 126 for c in p['user_agent'])):
        raise StoreError('FASHION_PROFILE_INVALID')
    if store == 'wildberries' and (not isinstance(p.get('dest'), str)
            or not re.fullmatch(r'-?[0-9]{1,12}(?:,-?[0-9]{1,12}){0,4}', p['dest'])):
        raise StoreError('WB_DEST_REQUIRED: configure your destination; no Moscow default')
    if store != 'wildberries' and 'dest' in p: raise StoreError('FASHION_PROFILE_INVALID')
    return p, base


class CookieProjection(list):
    """Validated cookies plus their operational envelope deadline (not source expiry)."""
    def __init__(self, values, valid_until, source_sha256=None, user_agent=None):
        super().__init__(values)
        self.valid_until = valid_until
        self.source_sha256 = source_sha256
        self.user_agent = user_agent


def cookies(store: str, context: str, base: Path) -> list[Cookie]:
    path = base / f'{store}-cookies.json'
    if not path.exists() and not path.is_symlink(): return []
    if store == 'wildberries':
        d, source_sha256 = wb_session.cookie_snapshot(path)
    else:
        d, source_sha256 = private_json(path, 512 * 1024), None
    until = d.get('valid_until')
    if (d.get('store') != store or d.get('context_id') != context or d.get('version') != 2
            or type(until) not in (int, float) or not math.isfinite(until) or until <= time.time()):
        raise StoreError('SESSION_EXPIRED_OR_WRONG_CONTEXT')
    values = d.get('cookies')
    if not isinstance(values, list) or not 1 <= len(values) <= 512: raise StoreError('SESSION_INVALID')
    allowed = {h for host in STORES[store] for h in (host, '.' + host)}
    user_agent = d.get('user_agent') if store in ('lamoda', 'aliexpress') else None
    if store in ('lamoda', 'aliexpress') and 'user_agent' in d and (
            not isinstance(user_agent, str) or not 1 <= len(user_agent) <= 512
            or any(ord(c) < 32 or ord(c) > 126 for c in user_agent)):
        raise StoreError('SESSION_USER_AGENT_INVALID')
    out = CookieProjection([], until, source_sha256, user_agent)
    for c in values:
        if not isinstance(c, dict) or c.get('domain') not in allowed or 'partitionKey' in c:
            raise StoreError('COOKIE_DOMAIN_DENIED')
        name, value, path, expiry = c.get('name'), c.get('value'), c.get('path', '/'), c.get('expires')
        session = c.get('session', False)
        if (type(session) is not bool or (session and ('expires' not in c or expiry is not None or until > time.time() + 3600))
                or (not session and (type(expiry) not in (int, float) or not math.isfinite(expiry)))):
            raise StoreError('SESSION_INVALID')
        if (not isinstance(name, str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]{1,1024}", name)
                or not isinstance(value, str) or len(value) > 16384 or any(ord(x) < 32 or ord(x) == 127 for x in value)
                or not isinstance(path, str) or not path.startswith('/') or len(path) > 2048
                or any(ord(x) < 32 or ord(x) == 127 for x in path)
                or any(k in c and type(c[k]) is not bool for k in ('hostOnly', 'secure', 'httpOnly'))):
            raise StoreError('SESSION_INVALID')
        if not session and min(expiry, until) <= time.time(): continue
        out.append(Cookie(0, name, value, None, False, c['domain'], not c.get('hostOnly', True),
                          c['domain'].startswith('.'), path, True, True, None if session else int(min(expiry, until)),
                          session, None, None, {'HttpOnly': None} if c.get('httpOnly') else {}, False))
    if not out: raise StoreError('SESSION_EXPIRED')
    return out


def _lamoda_servicepipe_loader(html: str) -> bool:
    """Recognize the observed loader structure, without treating it as a refusal."""
    nodes = list(Document(html).root.walk())
    if not any(n.tag == 'js-challenge-loader' for n in nodes):
        return False
    for node in nodes:
        if node.tag != 'script': continue
        try:
            src = urlsplit(node.attrs.get('src', ''))
            if (src.scheme == 'https' and not src.username and not src.password
                    and src.port is None and re.fullmatch(r'[A-Za-z0-9-]+\.servicepipe\.tech', src.netloc)
                    and src.path.startswith('/static/checkjs/')):
                return True
        except ValueError:
            continue
    return False


def lamoda_response_diagnostic(html: str, http_status: int | None = None) -> dict:
    """Only structural categories/counts leave this classifier, never source text."""
    loader = _lamoda_servicepipe_loader(html)
    try:
        products = _html_items('lamoda', html)
    except StoreError as exc:
        if not str(exc).startswith('SSR_DATA_UNAVAILABLE'):
            raise
        products = []
    title_challenge = store_gate.is_challenge(html)
    reason = 'CHALLENGE_TITLE' if title_challenge else 'SERVICEPIPE_JS' if loader and not products else None
    return {'http_status': http_status if type(http_status) is int and 100 <= http_status <= 599 else None,
            'classification': 'challenge' if reason else 'catalogue' if products else 'unavailable',
            'challenge_reason': reason, 'product_count': len(products), 'servicepipe_loader': loader}


def lamoda_challenge(html: str) -> bool:
    return lamoda_response_diagnostic(html)['classification'] == 'challenge'


def _lamoda_challenge_error(diagnostic: dict) -> StoreError:
    return StoreError('CHALLENGE_REQUIRED: ' + json.dumps(diagnostic, sort_keys=True))


class Reader:
    def __init__(self, store, context, *, root=None, factory=None):
        self.store = store
        self.settings, base = profile(store, context, root)
        jar = cookies(store, context, base)
        self.cookies_applied = bool(jar)
        self.snapshot_valid_until = getattr(jar, 'valid_until', None)
        if store in ('lamoda', 'aliexpress') and getattr(jar, 'user_agent', None) is not None:
            self.settings = dict(self.settings, user_agent=jar.user_agent)
        self.response_diagnostic = None
        self.wb_context = (wb_session.load(base, context, getattr(jar, 'source_sha256', None))
                           if store == 'wildberries' else None)
        if factory is None:
            from curl_cffi.requests import Session
            factory = lambda: Session(impersonate='chrome', trust_env=False, verify=True, **session_options())
        self.session = factory()
        for c in jar: self.session.cookies.jar.set_cookie(c)
        self.deadline, self.last = time.monotonic() + 45, 0.0
        until = getattr(jar, 'valid_until', None)
        if self.wb_context is not None:
            until = min(until, self.wb_context.valid_until) if until is not None else self.wb_context.valid_until
        self.snapshot_valid_until = until
        if until is not None:
            self.deadline = min(self.deadline, time.monotonic() + max(0, until - time.time()))

    def close(self): self.session.close()

    def request(self, operation, *, sku=None, query=None, product=None, page=1, limit=20, offset=0):
        """Only fixed read operations; never accepts a URL or caller-provided GraphQL."""
        if self.store == 'aliexpress' and operation == 'search':
            from . import aliexpress
            return aliexpress.search(self, query)
        store_gate.check(self.store)
        headers = {'Accept-Language': 'ru-RU,ru;q=0.9'}
        if self.settings.get('user_agent'): headers['User-Agent'] = self.settings['user_agent']
        method, payload = 'GET', None
        if self.store == 'wildberries':
            params = dict(appType=1, curr='rub', locale='ru', dest=self.settings['dest'])
            if operation == 'search':
                url = 'https://www.wildberries.ru' + wb_session.CURRENT_SEARCH_PATH
                params['lang'] = 'ru'
                params.update(query=query, resultset='catalog', page=page, sort='popular')
            elif operation == 'card':
                url = 'https://www.wildberries.ru' + wb_session.CURRENT_CARD_PATH; params['lang'] = 'ru'; params['nm'] = product_id(self.store, sku)
            else: raise StoreError('ENDPOINT_DENIED')
            url += '?' + urlencode(params)
            headers.update(Origin='https://www.wildberries.ru', Referer='https://www.wildberries.ru/')
            if self.wb_context is not None:
                headers = {key.lower(): value for key, value in headers.items()}
                headers.update(self.wb_context.headers_for(url))
        elif operation == 'search':
            url = ('https://www.lamoda.ru/catalogsearch/result/?' + urlencode({'q': query})
                   if self.store == 'lamoda' else 'https://aliexpress.ru/wholesale?' + urlencode({'SearchText': query}))
        elif operation == 'card':
            url = product_url(self.store, sku)
            if product and product.startswith('https://'):
                if product_id(self.store, product) != sku: raise StoreError('PRODUCT_IDENTITY_UNVERIFIED')
                u = urlsplit(product)
                url = 'https://' + STORES[self.store][0] + u.path
        elif operation == 'sizes' and self.store == 'lamoda':
            sku = product_id(self.store, sku)
            url = 'https://www.lamoda.ru/goapi/v2/catalog/graphql/products/'
            method = 'POST'
            payload = {'query': 'query { products(skus: [' + json.dumps(sku) +
                       ']) { sku name brand_name is_available is_sellable sizes { size is_available stock_remains } } }'}
        elif operation == 'reviews' and self.store == 'aliexpress':
            if type(page) is not int or not 1 <= page <= 500 or type(offset) is not int or offset != 0:
                raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
            sku = product_id(self.store, sku)
            from .aliexpress_reviews import SOURCE
            url, method = SOURCE, 'POST'
            headers.update(Accept='application/json', Origin='https://aliexpress.ru',
                           Referer='https://aliexpress.ru/item/' + sku + '/reviews')
            payload = {'productKey': {'id': sku, 'sourceId': 0},
                       'pagination': {'pageNum': page, 'pageSize': 10},
                       'sort': 1, 'filters': [], 'skuFilter': []}
        elif operation == 'reviews' and self.store == 'lamoda':
            sku = product_id(self.store, sku)
            if (type(limit) is not int or not 1 <= limit <= 100
                    or type(offset) is not int or not 0 <= offset <= 10000):
                raise StoreError('REVIEWS_PARAMETERS_INVALID')
            url = 'https://www.lamoda.ru/api/v1/product/reviews_v2'
            method = 'POST'
            headers.update(Accept='application/json', Origin='https://www.lamoda.ru',
                           Referer=product_url('lamoda', sku))
            payload = {'limit': limit, 'offset': offset, 'only_with_photos': False, 'sku': sku,
                       'sort': 'ranking_score', 'sort_direction': 'desc', 'with_related': False}
        else: raise StoreError('ENDPOINT_DENIED')
        remaining = self.deadline - time.monotonic()
        delay = max(0, 2 - (time.monotonic() - _LAST_REQUEST.get(self.store, -1e9)))
        if remaining <= delay: raise StoreError('REQUEST_BUDGET_EXCEEDED')
        time.sleep(delay)
        if self.deadline <= time.monotonic(): raise StoreError('REQUEST_BUDGET_EXCEEDED')
        store_gate.check(self.store)
        _LAST_REQUEST[self.store] = time.monotonic()
        body, overflow = bytearray(), False
        def receive(chunk):
            nonlocal overflow
            if len(body) + len(chunk) > MAX_BODY:
                overflow = True; return 0xFFFFFFFF
            body.extend(chunk); return len(chunk)
        kwargs = dict(headers=headers, timeout=min(20, self.deadline - time.monotonic()),
                      verify=True, allow_redirects=False, content_callback=receive)
        if payload is not None: kwargs['json'] = payload
        started = time.monotonic()
        try: response = self.session.request(method, url, **kwargs)
        except Exception:
            raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'HTTP_REQUEST_FAILED') from None
        if overflow: raise StoreError('RESPONSE_TOO_LARGE')
        code = response.status_code
        if code == 401 and self.store == 'lamoda':
            if operation == 'reviews': store_gate.refuse(self.store, 'HTTP_401', response.headers.get('retry-after'))
            raise StoreError('SESSION_REAUTH_REQUIRED')
        if code in (401, 403, 429) or 300 <= code < 400 or (self.store == 'wildberries' and code == 498):
            from . import private_trace
            private_trace.fashion_refusal(self.store, operation, response, bytes(body), self.snapshot_valid_until)
            # Keep fixed categories only: upstream bodies/headers can contain credentials.
            from . import diagnostics
            stripped = body.lstrip()
            body_kind = ('empty' if not stripped else 'html' if stripped.startswith(b'<')
                         else 'json' if stripped.startswith((b'{', b'[')) else 'other')
            content_type = response.headers.get('content-type', '').lower()
            ua = next((v for k, v in headers.items() if k.lower() == 'user-agent'), '')
            major = re.search(r'Chrome/([0-9]{1,3})\.', ua)
            diagnostics.record('response_refused', component='fashion_http', store=self.store,
                               code=f'HTTP_{code}', status=code, operation=operation,
                               body_bytes=len(body), body_kind=body_kind,
                               content_kind='json' if 'json' in content_type else 'html' if 'html' in content_type else 'other',
                               elapsed_ms=int((time.monotonic()-started)*1000),
                               ua_major=int(major[1]) if major else None,
                               auth_context_present=self.wb_context is not None,
                               location_present=bool(response.headers.get('location')))
            store_gate.refuse(self.store, f'HTTP_{code}', response.headers.get('retry-after'))
            raise StoreError('HTTP_ONLY_BLOCKED: refresh session locally; no retry or browser fallback')
        if code == 404: raise StoreError('PRODUCT_NOT_FOUND')
        if code != 200: raise StoreError('UPSTREAM_ERROR')
        try: text = body.decode('utf-8')
        except UnicodeError: raise StoreError('INVALID_RESPONSE_ENCODING') from None
        reviews_html = operation == 'reviews' and ('text/html' in response.headers.get('content-type', '').lower()
                                                  or text.lstrip().startswith('<'))
        if self.store == 'lamoda' and operation != 'sizes' and (operation != 'reviews' or reviews_html):
            self.response_diagnostic = lamoda_response_diagnostic(text, code)
            if self.response_diagnostic['classification'] == 'challenge':
                store_gate.refuse(self.store, 'CHALLENGE')
                raise _lamoda_challenge_error(self.response_diagnostic)
        elif (operation != 'reviews' or self.store == 'aliexpress' and reviews_html) and store_gate.is_challenge(text):
            store_gate.refuse(self.store, 'CHALLENGE')
            raise StoreError('CHALLENGE_REQUIRED')
        if self.store == 'wildberries' or operation in ('sizes', 'reviews'):
            if operation == 'reviews' and 'application/json' not in response.headers.get('content-type', '').lower():
                raise StoreError('UNSUPPORTED_CONTENT_TYPE')
            def unique(pairs):
                result = {}
                for key, value in pairs:
                    if key in result: raise ValueError
                    result[key] = value
                return result
            try:
                data = (json.loads(text, object_pairs_hook=unique,
                                   parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
                        if operation == 'reviews' else json.loads(text))
            except (ValueError, RecursionError):
                raise StoreError('NON_JSON_OR_CHALLENGE') from None
            if not isinstance(data, dict): raise StoreError('SCHEMA_CHANGED')
            return data
        if 'text/html' not in response.headers.get('content-type', '').lower():
            raise StoreError('UNSUPPORTED_CONTENT_TYPE')
        return text


@contextmanager
def reader(store, context, *, root=None, factory=None):
    if store not in STORES: raise StoreError('UNKNOWN_STORE')
    if not LOCKS[store].acquire(timeout=1): raise StoreError('STORE_BUSY')
    r = None
    try:
        store_gate.check(store)
        r = Reader(store, context, root=root, factory=factory)
        yield r
    finally:
        if r is not None: r.close()
        LOCKS[store].release()


def small_text(value, limit=200):
    return value[:limit] if isinstance(value, str) else None


def base_item(store, sku, name):
    return {'store': store, 'id': sku, 'name': str(name)[:500], 'url': product_url(store, sku),
            'images': [], 'sizes': [], 'price': None,
            'availability': {'for_delivery': None, 'size_and_address_verified': False}}


def wb_images(sku: str, count) -> list[str]:
    # Official frontend resolveMediabasketShard/size map snapshot, 2026-10-29:
    # https://static-basket-01.wbbasket.ru/vol2/site/app/c/entry.65f31c0d89cf86ee.js
    # SHA256: 682bdb6c448d0058eeaee3d49283dcd833d836f17e43fdfa2731cae1f9d92994
    # Unlike the frontend fallback, unknown volumes never reuse the last shard.
    shards = (
        (0, 143, '01'), (144, 287, '02'), (288, 431, '03'),
        (432, 719, '04'), (720, 1007, '05'), (1008, 1061, '06'),
        (1062, 1115, '07'), (1116, 1169, '08'), (1170, 1313, '09'),
        (1314, 1601, '10'), (1602, 1655, '11'), (1656, 1919, '12'),
        (1920, 2045, '13'), (2046, 2189, '14'), (2190, 2405, '15'),
        (2406, 2621, '16'), (2622, 2837, '17'), (2838, 3053, '18'),
        (3054, 3269, '19'), (3270, 3485, '20'), (3486, 3701, '21'),
        (3702, 3917, '22'), (3918, 4133, '23'), (4134, 4349, '24'),
        (4350, 4565, '25'), (4566, 4877, '26'), (4878, 5189, '27'),
        (5190, 5501, '28'), (5502, 5813, '29'), (5814, 6125, '30'),
        (6126, 6437, '31'), (6438, 6749, '32'), (6750, 7061, '33'),
        (7062, 7373, '34'), (7374, 7685, '35'), (7686, 7997, '36'),
        (7998, 8309, '37'), (8310, 8741, '38'), (8742, 9173, '39'),
        (9174, 9605, '40'), (9606, 10373, '41'), (10374, 11141, '42'),
        (11142, 11909, '43'), (11910, 12677, '44'), (12678, 13445, '45'),
        (13446, 14213, '46'), (14214, 14981, '47'), (14982, 15749, '48'),
        (15750, 16517, '49'), (16518, 17285, '50'), (17286, 18053, '51'),
        (18054, 18821, '52'), (18822, 19589, '53'), (19590, 20357, '54'),
        (20358, 21125, '55'), (21126, 21893, '56'), (21894, 22661, '57'),
        (22662, 23429, '58'), (23430, 24197, '59'), (24198, 24965, '60'),
        (24966, 25733, '61'), (25734, 26501, '62'), (26502, 27269, '63'),
        (27270, 28037, '64'), (28038, 28805, '65'),
    )
    nm = int(product_id('wildberries', sku)); vol = nm // 100000
    if type(count) is not int or count <= 0: return []
    shard = next((host for lower, upper, host in shards if lower <= vol <= upper), None)
    if shard is None: return []
    return [f'https://basket-{shard}.wbbasket.ru/vol{vol}/part{nm // 1000}/{nm}/images/c516x688/{i}.webp'
            for i in range(1, min(count, 8) + 1)]


def wb_items(data: dict) -> list[dict]:
    nested = data.get('data')
    rows = data.get('products', nested.get('products') if isinstance(nested, dict) else None)
    if not isinstance(rows, list) or len(rows) > 100: raise StoreError('WB_SCHEMA_CHANGED')
    out = []
    for p in rows[:100]:
        if not isinstance(p, dict): raise StoreError('WB_SCHEMA_CHANGED')
        sku = product_id('wildberries', str(p.get('id', '')))
        if not isinstance(p.get('name'), str) or not p['name'].strip(): raise StoreError('WB_SCHEMA_CHANGED')
        item = base_item('wildberries', sku, p['name']); item['brand'] = small_text(p.get('brand'))
        sizes = p.get('sizes') or []
        if not isinstance(sizes, list): raise StoreError('WB_SCHEMA_CHANGED')
        for s in sizes[:80]:
            if not isinstance(s, dict): raise StoreError('WB_SCHEMA_CHANGED')
            declared_price = s.get('price')
            price = declared_price.get('product') if isinstance(declared_price, dict) else None
            # Price belongs to a size. Never quote the first size as all sizes' price.
            item['sizes'].append({'id': str(s.get('optionId', ''))[:80], 'label': small_text(s.get('name') or s.get('origName'), 80),
                                 'price': {'amount': amount(price, 'minor'), 'currency': 'RUB', 'basis': 'size_storefront'},
                                 'available': None, 'stock_scope': 'unverified_for_destination'})
        item['images'] = images('wildberries', p.get('images') or p.get('image'))
        if not item['images']:
            item['images'] = wb_images(sku, p.get('pics'))
            item['image_source'] = 'known_cdn_shard_table' if item['images'] else 'unavailable_or_new_shard'
        item['photo_count_reported'] = p.get('pics') if type(p.get('pics')) is int else None
        out.append(item)
    return out


def structured_products(store: str, html: str) -> list[dict]:
    """Bounded JSON-LD Product parser, supplements observed HTML tiles. No JS eval."""
    class LD(Document):
        def handle_data(self, text):
            if self.stack[-1].tag == 'script' and self.stack[-1].attrs.get('type') == 'application/ld+json':
                self.stack[-1].children.append(text)
            else: super().handle_data(text)
    doc = LD(html); out = []
    for n in doc.root.walk():
        if n.tag != 'script' or n.attrs.get('type') != 'application/ld+json': continue
        try: data = json.loads(''.join(c for c in n.children if isinstance(c, str)))
        except (ValueError, RecursionError): continue
        queue = [data]; visited = 0
        while queue and visited < 5000:
            d = queue.pop(); visited += 1
            if isinstance(d, list): queue.extend(d[:1000]); continue
            if not isinstance(d, dict): continue
            if d.get('@type') == 'Product':
                raw = d.get('url') or d.get('@id') or str(d.get('sku', ''))
                try: sku = product_id(store, urljoin('https://' + STORES[store][0], raw) if raw.startswith('/') else raw)
                except (StoreError, AttributeError): continue
                if not isinstance(d.get('name'), str) or not d['name'].strip(): continue
                item = base_item(store, sku, d['name']); item['images'] = images(store, d.get('image'))
                if isinstance(raw, str) and (raw.startswith('https://') or raw.startswith('/')):
                    observed = urlsplit(urljoin('https://' + STORES[store][0], raw))
                    item['url'] = 'https://' + STORES[store][0] + observed.path
                item['brand'] = small_text(d.get('brand', {}).get('name') if isinstance(d.get('brand'), dict) else d.get('brand'))
                item['color'] = small_text(d.get('color')); item['material'] = small_text(d.get('material'))
                offers = d.get('offers')
                if isinstance(offers, dict) and offers.get('priceCurrency') in ('RUB', 'USD', 'EUR', 'CNY'):
                    item['price'] = {'amount': amount(offers.get('price'), 'rub'), 'currency': offers['priceCurrency'],
                                     'basis': 'structured_storefront_not_checkout'}
                out.append(item)
                if len(out) >= 100: return out
            else: queue.extend(v for v in d.values() if isinstance(v, (dict, list)))
    return out


def _html_items(store: str, html: str) -> list[dict]:
    out = {p['id']: p for p in structured_products(store, html)}
    doc = Document(html)
    for a in doc.root.walk():
        if a.tag != 'a': continue
        try: sku = product_id(store, urljoin('https://' + STORES[store][0], a.attrs.get('href', '')))
        except StoreError: continue
        card = a
        for _ in range(5):
            if card.tag in ('article', 'li') or re.search(r'(?:product-card|products-list-item|search-item)', card.attrs.get('class', ''), re.I): break
            if card.parent is None: break
            card = card.parent
        # Refuse ambiguous containers, e.g. the whole catalogue. No cross-product photos/prices.
        ids = set()
        for n in card.walk():
            if n.tag != 'a': continue
            try: ids.add(product_id(store, urljoin('https://' + STORES[store][0], n.attrs.get('href', ''))))
            except StoreError: pass
        if ids != {sku}: continue
        if sku in out: continue
        nodes = list(card.walk())
        name = next((n.text().strip() for n in nodes if n.attrs.get('itemprop') == 'name' or
                     re.search(r'product-name|__name|__title', n.attrs.get('class', ''))), '')
        name = name or a.attrs.get('title') or next((n.attrs.get('alt') for n in nodes if n.tag == 'img' and n.attrs.get('alt')), '')
        if not name or re.fullmatch(r'[−\-]?\d+\s*%', name): continue
        item = base_item(store, sku, name)
        observed = urlsplit(urljoin('https://' + STORES[store][0], a.attrs['href']))
        item['url'] = 'https://' + STORES[store][0] + observed.path
        item['images'] = images(store, [n.attrs.get('src') or n.attrs.get('data-src') for n in nodes if n.tag == 'img'])
        # Never infer which of several prices is payable. Price is optional for visual discovery.
        price_values = {amount(m[1], 'rub') for n in nodes if 'price' in n.attrs.get('class', '').lower()
                        for m in MONEY.finditer(n.text())}
        if len(price_values) == 1:
            item['price'] = {'amount': price_values.pop(), 'currency': 'RUB', 'basis': 'single_displayed_price'}
        out[sku] = item
        if len(out) >= 100: break
    if not out: raise StoreError('SSR_DATA_UNAVAILABLE: empty shell or changed schema; not proof of no products')
    return list(out.values())


def html_items(store: str, html: str) -> list[dict]:
    if store == 'lamoda':
        diagnostic = lamoda_response_diagnostic(html)
        if diagnostic['classification'] == 'challenge':
            raise _lamoda_challenge_error(diagnostic)
    elif store_gate.is_challenge(html):
        raise StoreError('CHALLENGE_REQUIRED')
    return _html_items(store, html)


def context_info(store: str) -> dict:
    return {'status': 'unverified', 'scope': 'requested_wb_dest' if store == 'wildberries' else 'imported_session_or_guest',
            'address_verified': False, 'delivery_eta_verified': False,
            'warning': 'Regional response is not proof that the selected size can be delivered to your exact address.'}


def search(store, query, context='home', limit=20, *, root=None, factory=None, page=1, offset=0) -> dict:
    maximum = 100 if store == 'wildberries' else 50
    if (not isinstance(query, str) or not 1 <= len(query.strip()) <= 200 or any(ord(c) < 32 for c in query)
            or type(limit) is not int or not 1 <= limit <= maximum
            or type(page) is not int or not 1 <= page <= 1000
            or type(offset) is not int or not 0 <= offset < 100): raise StoreError('INVALID_QUERY')
    if store != 'wildberries' and (page != 1 or offset != 0):
        raise StoreError('PAGINATION_UNAVAILABLE')
    with reader(store, context, root=root, factory=factory) as r:
        cookies_applied = getattr(r, 'cookies_applied', False)
        data = r.request('search', query=query, page=page) if store == 'wildberries' else r.request('search', query=query)
        response_diagnostic = getattr(r, 'response_diagnostic', None)
    if store == 'aliexpress':
        from . import aliexpress
        rows = aliexpress.items(data)
    else:
        rows = wb_items(data) if store == 'wildberries' else html_items(store, data)
    selected = rows[offset:offset + limit]
    result = {'store': store, 'query': query, 'items': selected, 'returned': len(selected),
            'pages_fetched': 1, 'complete': False, 'location': context_info(store),
            'session_cookies_applied': cookies_applied, 'authenticated_verified': False,
            'fetched_at': datetime.now(timezone.utc).isoformat(), 'support': 'experimental_http_only',
            'warning': 'Store search can include recommendations. Check product identity; do not claim size/address availability.'}
    if store == 'lamoda' and response_diagnostic is not None:
        result['response_diagnostic'] = response_diagnostic
    if store == 'wildberries':
        consumed = offset + len(selected)
        more_in_page = consumed < len(rows)
        result.update(first_page=page, first_offset=offset,
                      next_page=page if more_in_page else page + 1 if rows and page < 1000 else None,
                      next_offset=consumed if more_in_page else 0 if rows and page < 1000 else None,
                      continuation_scope='raw_upstream_page; no stable snapshot or global completeness guarantee')
    return result


def card(store, product, context='home', *, root=None, factory=None) -> dict:
    sku = product_id(store, product)
    with reader(store, context, root=root, factory=factory) as r:
        cookies_applied = getattr(r, 'cookies_applied', False)
        if store == 'aliexpress':
            from . import aliexpress
            data = r.request('search', query=sku)
            rows = aliexpress.items(data)
        else:
            data = r.request('card', sku=sku, product=product)
            rows = wb_items(data) if store == 'wildberries' else html_items(store, data)
        selected = [p for p in rows if p['id'] == sku]
        if len(selected) != 1: raise StoreError('PRODUCT_IDENTITY_UNVERIFIED')
        item = selected[0]
        if store == 'aliexpress':
            item.update(source='search_feed_exact_id', detail_scope='search_metadata',
                        warning='Exact product identity from search; full PDP, size selection and address delivery are unverified.')
        if store == 'lamoda':
            if getattr(r, 'response_diagnostic', None) is not None:
                item['response_diagnostic'] = r.response_diagnostic
            try:
                extra = r.request('sizes', sku=sku)
            except StoreError as exc:
                # The exact-SKU HTML already verified the card and its media;
                # an unavailable secondary endpoint is not verified size data.
                item['sizes_verified'] = False
                item['sizes_error'] = str(exc).split(':', 1)[0]
                item['location'] = context_info(store)
                item['session_cookies_applied'] = cookies_applied
                item['authenticated_verified'] = False
                return item
            nested = extra.get('data')
            products = extra.get('result', nested.get('products') if isinstance(nested, dict) else None)
            if extra.get('error') or extra.get('errors') or not isinstance(products, list): raise StoreError('LAMODA_SCHEMA_CHANGED')
            own = [p for p in products if isinstance(p, dict) and str(p.get('sku') or '').upper() == sku]
            if len(own) != 1: raise StoreError('PRODUCT_IDENTITY_UNVERIFIED')
            sizes = own[0].get('sizes')
            if (not isinstance(sizes, list) or any(not isinstance(s, dict)
                    or not isinstance(s.get('size'), str) or not s['size'].strip()
                    or ('is_available' in s and type(s['is_available']) is not bool) for s in sizes)):
                raise StoreError('LAMODA_SCHEMA_CHANGED')
            item['sizes'] = [{'label': small_text(s.get('size'), 80), 'available': s.get('is_available') if type(s.get('is_available')) is bool else None,
                              'for_delivery': None} for s in sizes[:80] if isinstance(s, dict)]
            item['sizes_verified'] = True
    item['location'] = context_info(store)
    item['session_cookies_applied'] = cookies_applied
    item['authenticated_verified'] = False
    return item


def status(store, context='home', *, root=None):
    try:
        _, base = profile(store, context, root)
        jar = cookies(store, context, base)
        present = bool(jar)
        auth = wb_session.load(base, context, getattr(jar, 'source_sha256', None)) if store == 'wildberries' else None
        return {'store': store, 'configured': True, 'cookies_present': present, 'auth_context_present': auth is not None,
                'authenticated_verified': False, 'live_verified': False,
                'address_verified': False, 'browser_fallback': False, 'gate': store_gate.status(store)}
    except StoreError as exc:
        return {'store': store, 'configured': False, 'error': str(exc),
                'authenticated_verified': False, 'live_verified': False}
