"""Bounded Dixy guest catalogue reads after an explicit, separately verified selection.

No address mutation, account, basket, retry, redirect or browser transport. The
selected delivery address is checked around quickSearch; serviceability and
per-item courier availability remain unknown.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from http.cookiejar import CookieJar
import math
import re
import threading
import time
from urllib.parse import urlencode, urljoin, urlsplit

from . import courier, delivery_context as dc, store_gate, dixy_control
from .addressed_catalog import cookie_jar
from .grocery import Document, StoreError, amount, config_dir, normal, private_json
from .store_proxy import session_options

ORIGIN = 'https://dixy.ru'
CATALOG = ORIGIN + '/catalog/'
SEARCH = ORIGIN + '/ajax/json.php'
MAX_BYTES = 4 * 1024 * 1024
_LOCK = threading.Lock()
_PROFILE_KEYS = {'version', 'store', 'context_id', 'address', 'mode', 'depot_address',
                 'depot_id', 'session_revision', 'source'}


def _folder(context, root=None):
    if not isinstance(context, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,31}', context):
        raise StoreError('INVALID_CONTEXT')
    return (root or config_dir()) / 'contexts' / context


def enabled(context='home', *, root=None):
    path = _folder(context, root) / 'dixy-native.json'
    return path.exists() or path.is_symlink()


@dataclass(frozen=True)
class _Context:
    folder: Path
    profile: dict
    session: dict
    revision: str
    store: str = 'dixy'

    def unchanged(self):
        if dc.session_revision(private_json(self.folder / 'dixy-cookies.json', 512*1024)) != self.revision:
            raise StoreError('SESSION_CHANGED_RECONNECT_CONTEXT')
        if private_json(self.folder / 'dixy-native.json', 32768) != self.profile:
            raise StoreError('CONTEXT_CHANGED_RETRY')
        if self.session['valid_until'] <= time.time():
            raise StoreError('SESSION_EXPIRED')


def _load(context, root=None):
    folder = _folder(context, root)
    profile = private_json(folder / 'dixy-native.json', 32768)
    if (set(profile) != _PROFILE_KEYS or type(profile['version']) is not int or profile['version'] != 1
            or profile['store'] != 'dixy' or profile['context_id'] != context or profile['mode'] != 'delivery'
            or profile['source'] != 'guest_catalog_selection'
            or not isinstance(profile['session_revision'], str)
            or not re.fullmatch(r'[a-f0-9]{64}', profile['session_revision'])
            or not isinstance(profile['depot_id'], str) or not re.fullmatch(r'[1-9][0-9]{0,15}', profile['depot_id'])):
        raise StoreError('DIXY_NATIVE_PROFILE_INVALID')
    for key in ('address', 'depot_address'):
        text = profile[key]
        if (not isinstance(text, str) or not 8 <= len(text) <= 500 or not re.search(r'[0-9]', text)
                or any(ord(c) < 32 for c in text)):
            raise StoreError('DIXY_NATIVE_PROFILE_INVALID')
    session = private_json(folder / 'dixy-cookies.json', 512*1024)
    captured, until = session.get('captured_at'), session.get('valid_until')
    if (session.get('version') != 2 or session.get('store') != 'dixy' or session.get('context_id') != context
            or type(captured) not in (int, float) or not math.isfinite(captured) or captured <= 0
            or type(until) not in (int, float) or not math.isfinite(until)
            or captured > time.time()+30 or not time.time() < until <= captured+3600
            or not isinstance(session.get('cookies'), list)):
        raise StoreError('SESSION_EXPIRED_OR_WRONG_CONTEXT')
    revision = dc.session_revision(session)
    if revision != profile['session_revision']:
        raise StoreError('SESSION_CHANGED_RECONNECT_CONTEXT')
    ctx = _Context(folder, profile, session, revision)
    cookie_jar(ctx, CookieJar())  # Validate local readiness without opening transport.
    return ctx


def status(context='home', *, root=None):
    result = {'store': 'dixy', 'context_id': context, 'configured': False, 'live_verified': False,
              'adapter': 'dixy_guest_quick_search', 'authenticated_verified': False,
              'serviceability_verified': False, 'gate': dixy_control.status(root=root),
              'process_gate': store_gate.status('dixy')}
    try:
        ctx = _load(context, root)
        result.update(configured=True, error=None,
                      session_expires_in_seconds=max(0, int(ctx.session['valid_until']-time.time())))
    except StoreError as exc:
        result['error'] = str(exc)
    return result


def _verify_address(html, profile):
    doc = Document(html)
    labels = []
    for node in doc.root.walk():
        classes = node.attrs.get('class', '').split()
        if node.tag != 'div' or 'address' not in classes:
            continue
        spans = [child for child in node.walk() if child.tag == 'span'
                 and 'address__text' in child.attrs.get('class', '').split()]
        if not spans:
            continue
        if 'delivery' not in classes or 'pickup' in classes:
            raise StoreError('DIXY_DELIVERY_MODE_UNVERIFIED')
        labels.extend(span.text().strip() for span in spans)
    if (not 1 <= len(labels) <= 6
            or any(courier.canonical_address(label) != courier.canonical_address(profile['address']) for label in labels)):
        raise StoreError('DIXY_SELECTED_ADDRESS_UNVERIFIED')
    return {'address': profile['address'], 'mode': 'delivery', 'address_verified': True,
            'courier_mode_verified': True, 'serviceable': None, 'serviceability_verified': False,
            'verification_scope': 'selected_delivery_address_not_delivery_zone',
            'source': 'Fresh Dixy address controls with delivery mode; catalogue store address checked separately'}


def _product_url(raw, sku):
    if not isinstance(raw, str) or len(raw) > 2048:
        raise StoreError('DIXY_PRODUCT_SCHEMA_CHANGED')
    try:
        url = urljoin(ORIGIN, raw)
        u = urlsplit(url)
    except ValueError:
        raise StoreError('DIXY_PRODUCT_SCHEMA_CHANGED') from None
    if (u.scheme != 'https' or u.netloc != 'dixy.ru' or u.query or u.fragment
            or not re.fullmatch(r'/product/[a-z0-9-]+-' + re.escape(sku) + r'/', u.path)
            or any(ord(c) < 33 or ord(c) > 126 for c in url)):
        raise StoreError('DIXY_PRODUCT_SCHEMA_CHANGED')
    return url


def _image(raw):
    if not isinstance(raw, str) or len(raw) > 2048:
        return []
    try:
        url = urljoin(ORIGIN, raw)
        u = urlsplit(url)
        if (u.scheme != 'https' or u.netloc != 'dixy.ru' or u.query or u.fragment
                or not re.fullmatch(r'/upload/(?:iblock|resize_cache)/[A-Za-z0-9_./-]+\.(?:webp|jpg|jpeg|png)', u.path)
                or '..' in u.path or any(ord(c) < 33 or ord(c) > 126 for c in url)):
            return []
    except ValueError:
        return []
    return [url]


def _items(data, query, profile):
    if (not isinstance(data, dict) or data.get('query') != query
            or not isinstance(data.get('products'), list) or len(data['products']) > 100
            or type(data.get('hasProducts')) is not bool or data['hasProducts'] != bool(data['products'])
            or data.get('redirect') is not None or data.get('redirectMobile') is not None):
        raise StoreError('DIXY_SEARCH_SCHEMA_CHANGED')
    items, seen = [], set()
    for row in data['products']:
        if not isinstance(row, dict):
            raise StoreError('DIXY_PRODUCT_SCHEMA_CHANGED')
        sku, name, price = row.get('xml_id'), row.get('title'), row.get('priceSimple')
        if (not isinstance(sku, str) or not re.fullmatch(r'[1-9][0-9]{3,15}', sku) or sku in seen
                or not isinstance(name, str) or not 1 <= len(name.strip()) <= 500
                or any(ord(c) < 32 for c in name)
                or type(row.get('canBuy')) is not bool or type(row.get('hidePrice')) is not bool):
            raise StoreError('DIXY_PRODUCT_SCHEMA_CHANGED')
        store = row.get('store')
        if (not isinstance(store, dict) or not isinstance(store.get('storeAddress'), str)
                or courier.canonical_address(store['storeAddress']) != courier.canonical_address(profile['depot_address'])):
            raise StoreError('DIXY_CATALOG_DEPOT_MISMATCH')
        url = _product_url(row.get('url'), sku)
        numeric = amount(price, 'rub')
        if not row['hidePrice'] and numeric is None:
            raise StoreError('DIXY_PRICE_SCHEMA_CHANGED')
        seen.add(sku)
        if not all(word in normal(name) for word in normal(query).split()):
            continue
        items.append({'id': sku, 'name': name, 'url': url, 'images': _image(row.get('src')),
                      'price': None if row['hidePrice'] else {'amount': numeric, 'currency': 'RUB',
                                                            'basis': 'quick_search_displayed_unverified_payment_conditions'},
                      'availability': {'catalog_can_buy': row['canBuy'], 'for_delivery': None,
                                       'basis': 'catalogue_flag_not_courier_serviceability'}})
    return items


def _run_http(query, context, limit, available_only, *, verify_only=False, root=None, session_factory=None,
         delivery_address=None):
    ctx = _load(context, root)
    if delivery_address is not None:
        if (not isinstance(delivery_address, str) or not 8 <= len(delivery_address) <= 300
                or any(ord(c) < 32 or ord(c) == 127 for c in delivery_address)):
            raise StoreError('INVALID_DELIVERY_ADDRESS')
        if courier.canonical_address(delivery_address) != courier.canonical_address(ctx.profile['address']):
            raise StoreError('DIXY_ADDRESS_MISMATCH')
    store_gate.check('dixy')
    if not _LOCK.acquire(timeout=2):
        raise StoreError('BUSY')
    session = None
    deadline = min(time.monotonic()+60, time.monotonic()+ctx.session['valid_until']-time.time())
    try:
        if session_factory is None:
            from curl_cffi.requests import Session
            session_factory = lambda: Session(impersonate='chrome', trust_env=False, verify=True, **session_options())
        session = session_factory()
        cookie_jar(ctx, session.cookies.jar)
        def read(url):
            ctx.unchanged(); store_gate.check('dixy')
            remaining = deadline-time.monotonic()
            if remaining <= 0:
                raise StoreError('REQUEST_BUDGET_EXCEEDED')
            body = bytearray()
            overflow = False
            def collect(chunk):
                nonlocal overflow
                if len(body)+len(chunk) > MAX_BYTES:
                    overflow = True; return 0xFFFFFFFF
                body.extend(chunk); return len(chunk)
            try:
                response = session.request('GET', url, headers={'Accept-Language': 'ru-RU,ru;q=0.9', 'Referer': ORIGIN+'/'},
                                           timeout=min(20, remaining), verify=True, allow_redirects=False, content_callback=collect)
            except Exception:
                raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'HTTP_REQUEST_FAILED') from None
            if overflow:
                raise StoreError('RESPONSE_TOO_LARGE')
            code = response.status_code
            if code in (401,403,429) or 300 <= code < 400:
                store_gate.refuse('dixy', f'HTTP_{code}', response.headers.get('retry-after'))
                raise StoreError('HTTP_ONLY_BLOCKED')
            if code != 200:
                raise StoreError('UPSTREAM_ERROR')
            try: text = body.decode('utf-8', errors='strict')
            except UnicodeError: raise StoreError('INVALID_RESPONSE_ENCODING') from None
            if store_gate.is_challenge(text):
                store_gate.refuse('dixy', 'CHALLENGE')
                raise StoreError('CHALLENGE_REQUIRED')
            ctx.unchanged()
            return text
        location = _verify_address(read(CATALOG), ctx.profile)
        if verify_only:
            return {'store':'dixy','context_id':context,'configured':True,'live_verified':True,'location':location,
                    'stock_verified':False,'authenticated_verified':False,'session_cookies_applied':True}
        data = dc.strict_json(read(SEARCH+'?'+urlencode({'block':'quickSearch','searchQuery':query})))
        items = _items(data, query, ctx.profile)
        after = _verify_address(read(CATALOG), ctx.profile)
        if after != location:
            raise StoreError('CONTEXT_CHANGED_BETWEEN_PAGES')
        ctx.unchanged()
        return {'store':'dixy','context_id':context,'query':query,'location':{**location,'catalogue_store_address_verified':bool(data['products'])},
                'items':[] if available_only else items[:limit],'returned':0 if available_only else len(items[:limit]),
                'matches_on_first_page':len(items),'unverified_matches':len(items),'available_only':available_only,
                'complete':False,'pages_fetched':3,'search_scope':'quick_search_suggestions_name_match',
                'live_verified':True,'authenticated_verified':False,'session_cookies_applied':True,
                'fetched_at':datetime.now(timezone.utc).isoformat(),
                'warning':'Limited quick-search suggestions. Selected address and delivery mode do not verify delivery zone or stock. canBuy is not courier availability; payment conditions and checkout are unverified.'}
    finally:
        try:
            if session is not None: session.close()
        finally:
            _LOCK.release()


def _run(query, context, limit, available_only, *, verify_only=False, root=None, session_factory=None,
         delivery_address=None):
    ctx = _load(context, root)  # Local expiry/schema failures must not create an unknown HTTP intent.
    with dixy_control.operation(root=ctx.folder.parents[1]) as lease:
        result = _run_http(query, context, limit, available_only, verify_only=verify_only,
                           root=root, session_factory=session_factory, delivery_address=delivery_address)
        lease.complete()
        return result


def check(context='home', *, root=None, session_factory=None):
    return _run('probe', context, 1, False, verify_only=True, root=root, session_factory=session_factory)


def search(query, context='home', limit=20, *, available_only=False, root=None, session_factory=None,
           delivery_address=None):
    if (not isinstance(query,str) or not 1 <= len(query.strip()) <= 200 or any(ord(c)<32 for c in query)
            or type(limit) is not int or not 1 <= limit <= 100 or type(available_only) is not bool):
        raise StoreError('INVALID_QUERY')
    return _run(query, context, limit, available_only, root=root, session_factory=session_factory,
                delivery_address=delivery_address)
