"""Fixed read-only Magnit delivery catalogue; no account/address-book selection.

Contract observed in official 2026.11.11 bundles CCxaMyap/DTnpJluP/C1ODRMoq:
point x=latitude,y=longitude; DARKSTORE -> express; DELIVERY -> catalogue 2.
The private profile binds an operator-confirmed house geocode, not credentials.
"""
from __future__ import annotations

from contextlib import contextmanager
from decimal import Decimal
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import threading
import time
from urllib.parse import urlencode, urlsplit

from . import courier, grocery, store_gate, diagnostics
from .store_proxy import session_options

ORIGIN = 'https://magnit.ru'
MAX_BODY = 4 * 1024 * 1024
_LOCK = threading.Lock()
_PATHS = {'point': '/webgate/shops/v1/shop_by_point',
          'store': '/webgate/v1/stores-facade/store',
          'search': '/webgate/v2/goods/search'}
_KEYS = {'version', 'store', 'context_id', 'address', 'latitude', 'longitude',
         'geocode_witness', 'format', 'client_version'}
_WITNESS_KEYS = {'source', 'verified', 'address', 'latitude', 'longitude', 'observed_at'}


def _path(context='home', root=None):
    if not isinstance(context, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,31}', context):
        raise grocery.StoreError('INVALID_CONTEXT')
    return (Path(root) if root is not None else grocery.config_dir()) / 'contexts' / context / 'magnit-native.json'


def enabled(context='home', root=None):
    path = _path(context, root)
    return path.exists() or path.is_symlink()


def _profile(context='home', root=None, delivery_address=None):
    data = grocery.private_json(_path(context, root), 16384)
    if (set(data) != _KEYS or type(data.get('version')) is not int or data['version'] != 1
            or data['store'] != 'magnit' or data['context_id'] != context or data['format'] != 'express'
            or not isinstance(data['address'], str) or not 10 <= len(data['address']) <= 300
            or any(ord(c) < 32 or ord(c) == 127 for c in data['address'])
            or not re.search(r'[0-9]', data['address'])
            or not isinstance(data['client_version'], str)
            or not re.fullmatch(r'[A-Za-z0-9._-]{1,64}', data['client_version'])):
        raise grocery.StoreError('MAGNIT_PROFILE_INVALID')
    lat, lon = data['latitude'], data['longitude']
    if (type(lat) not in (int, float) or type(lon) not in (int, float)
            or not math.isfinite(lat) or not math.isfinite(lon) or not -90 < lat < 90 or not -180 < lon < 180):
        raise grocery.StoreError('MAGNIT_PROFILE_INVALID')
    proof = data['geocode_witness']
    if (not isinstance(proof, dict) or set(proof) != _WITNESS_KEYS or proof['verified'] is not True
            or proof['source'] != 'lavka_exact_house' or proof['address'] != data['address']
            or type(proof['latitude']) not in (int, float) or type(proof['longitude']) not in (int, float)
            or proof['latitude'] != lat or proof['longitude'] != lon
            or type(proof['observed_at']) not in (int, float) or not math.isfinite(proof['observed_at'])
            or not 0 < proof['observed_at'] <= time.time() + 30):
        raise grocery.StoreError('MAGNIT_HOUSE_UNVERIFIED')
    if delivery_address is not None:
        if (not isinstance(delivery_address, str) or not 8 <= len(delivery_address) <= 300
                or any(ord(c) < 32 or ord(c) == 127 for c in delivery_address)):
            raise grocery.StoreError('INVALID_DELIVERY_ADDRESS')
        if courier.canonical_address(delivery_address) != courier.canonical_address(data['address']):
            raise grocery.StoreError('MAGNIT_ADDRESS_MISMATCH')
    return data


def _unchanged(profile, context, root, delivery_address):
    try:
        current = _profile(context, root, delivery_address)
    except grocery.StoreError:
        raise grocery.StoreError('CONTEXT_CHANGED_RETRY') from None
    if current != profile:
        raise grocery.StoreError('CONTEXT_CHANGED_RETRY')


def status(context='home', root=None):
    result = {'store': 'magnit', 'context_id': context, 'configured': False,
              'live_verified': False, 'adapter': 'magnit_readonly_native',
              'authenticated_verified': False, 'gate': store_gate.status('magnit')}
    try:
        _profile(context, root)
    except grocery.StoreError as exc:
        result['error'] = str(exc).split(':', 1)[0]
    else:
        result.update(configured=True, error=None, format='express')
    return result


@contextmanager
def _reader(profile, session_factory=None):
    store_gate.check('magnit')
    if not _LOCK.acquire(blocking=False):
        raise grocery.StoreError('STORE_BUSY')
    session = None
    try:
        if session_factory is None:
            from curl_cffi.requests import Session
            session_factory = lambda: Session(impersonate='chrome', trust_env=False, verify=True, **session_options())
        session = session_factory()
        deadline = time.monotonic() + 60
        headers = {'Accept': 'application/json', 'Accept-Language': 'ru-RU,ru;q=0.9',
                   'Content-Type': 'application/json', 'Origin': ORIGIN, 'Referer': ORIGIN + '/',
                   'X-Device-Platform': 'Web', 'X-Client-Name': 'magnit',
                   'X-App-Version': profile['client_version']}

        def request(operation, body=None):
            store_gate.check('magnit')
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise grocery.StoreError('REQUEST_BUDGET_EXCEEDED')
            raw = bytearray()
            overflow = False

            def receive(chunk):
                nonlocal overflow
                if len(raw) + len(chunk) > MAX_BODY:
                    overflow = True
                    return 0xFFFFFFFF
                raw.extend(chunk)
                return len(chunk)

            kwargs = {'headers': headers, 'timeout': min(20, remaining), 'verify': True,
                      'allow_redirects': False, 'content_callback': receive}
            method = 'GET' if operation == 'point' else 'POST'
            if operation == 'point':
                kwargs['params'] = {'x': profile['latitude'], 'y': profile['longitude']}
            else:
                kwargs['json'] = body
            started=time.monotonic()
            try:
                response = session.request(method, ORIGIN + _PATHS[operation], **kwargs)
            except Exception:
                diagnostics.record('http_response',component='addressed_http',store='magnit',
                                   operation=operation,method=method,code='FAILED',body_bytes=len(raw),
                                   elapsed_ms=int((time.monotonic()-started)*1000))
                raise grocery.StoreError('RESPONSE_TOO_LARGE' if overflow else 'HTTP_REQUEST_FAILED') from None
            code = response.status_code
            diagnostics.record('http_response',component='addressed_http',store='magnit',
                               operation=operation,method=method,code=f'HTTP_{code}',status=code,
                               body_bytes=len(raw),elapsed_ms=int((time.monotonic()-started)*1000))
            if overflow:
                raise grocery.StoreError('RESPONSE_TOO_LARGE')
            if code in (401, 403, 429) or 300 <= code < 400:
                store_gate.refuse('magnit', f'HTTP_{code}', response.headers.get('retry-after'))
                raise grocery.StoreError(f'HTTP_ONLY_BLOCKED: HTTP {code}; no retry or fallback')
            if code != 200:
                raise grocery.StoreError('MAGNIT_UPSTREAM_ERROR')
            if raw.lstrip().startswith(b'<') or store_gate.is_challenge(raw.decode('utf-8', 'replace')):
                store_gate.refuse('magnit', 'CHALLENGE_REQUIRED')
                raise grocery.StoreError('CHALLENGE_REQUIRED')

            def unique(pairs):
                result = {}
                for key, value in pairs:
                    if key in result:
                        raise ValueError
                    result[key] = value
                return result

            try:
                result = json.loads(raw, object_pairs_hook=unique,
                                    parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
            except (ValueError, UnicodeError, RecursionError):
                raise grocery.StoreError('MAGNIT_RESPONSE_INVALID') from None
            if not isinstance(result, dict):
                raise grocery.StoreError('MAGNIT_RESPONSE_INVALID')
            return result

        yield request
    finally:
        try:
            if session is not None:
                session.close()
        finally:
            _LOCK.release()


def _delivery_store(request):
    point = request('point')
    shops = point.get('shops')
    if not isinstance(shops, list) or len(shops) > 100:
        raise grocery.StoreError('MAGNIT_POINT_SCHEMA_CHANGED')
    matches = [row for row in shops if isinstance(row, dict) and row.get('active') is True
               and row.get('delivery') is True and type(row.get('store_type')) is int
               and row['store_type'] == 10 and row.get('delivery_type') == 'express']
    if not matches:
        raise grocery.StoreError('MAGNIT_DELIVERY_UNVERIFIED')
    if len(matches) != 1:
        raise grocery.StoreError('MAGNIT_DEPOT_AMBIGUOUS')
    code = matches[0].get('xml_id')
    if not isinstance(code, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', code):
        raise grocery.StoreError('MAGNIT_DEPOT_UNVERIFIED')
    identity = {'owner': 'OWNER_MAGNIT', 'storeCode': code}
    store = request('store', {'externalId': identity})
    if (store.get('externalId') != identity or store.get('status') != 'STATUS_ACTIVE'
            or store.get('isActive') is not True or store.get('storeType') != 'STORE_TYPE_DARKSTORE'
            or store.get('storeTypeV2') != 'DARKSTORE' or not isinstance(store.get('deliveryTypeList'), list)
            or 'DELIVERY_TYPE_DELIVERY' not in store['deliveryTypeList']):
        raise grocery.StoreError('MAGNIT_DELIVERY_UNVERIFIED')
    return code


def _location(profile):
    return {'address': profile['address'], 'mode': 'courier', 'address_verified': False,
            'house_coordinates_verified': True, 'delivery_store_capability_verified': True,
            'courier_mode_verified': False, 'serviceability_verified': False,
            'selected_account_address_verified': False,
            'verification_scope': 'operator_verified_house_point_and_matching_store_catalogue',
            'source': 'exact-house geocode witness, Magnit shop_by_point and matching store lookup',
            'account_address_selected': False,
            'warning': 'House point and store capability only; house delivery zone, account selection and checkout unverified.'}


def check(context='home', root=None, delivery_address=None, session_factory=None):
    profile = _profile(context, root, delivery_address)
    with _reader(profile, session_factory) as request:
        _delivery_store(request)
    _unchanged(profile, context, root, delivery_address)
    return {'store': 'magnit', 'context_id': context, 'configured': True, 'live_verified': True,
            'location': _location(profile), 'stock_verified': False, 'authenticated_verified': False}


def _images(row):
    values = row.get('gallery')
    if not isinstance(values, list):
        return []
    images = []
    for image in values[:32]:
        if not isinstance(image, dict) or image.get('type') != 'IMAGE':
            continue
        raw = image.get('url')
        if not isinstance(raw, str) or len(raw) > 2048 or any(ord(c) < 33 for c in raw):
            continue
        try:
            url = urlsplit(raw)
            if (url.scheme != 'https' or url.netloc != 'images-foodtech.magnit.ru' or url.query or url.fragment
                    or url.username or url.password or '%' in url.path or '..' in url.path or '\\' in raw):
                continue
        except ValueError:
            continue
        if raw not in images:
            images.append(raw)
    return images[:8]


def _card_url(row, code):
    """Observed official formatter; this does not perform or verify a PDP request."""
    ident, slug = row.get('id'), row.get('seoCode')
    if (type(ident) not in (int, str) or not re.fullmatch(r'[1-9][0-9]{0,19}', str(ident))
            or not isinstance(slug, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,399}', slug)
            or not isinstance(code, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', code)):
        return None
    # DTnpJluP.js K/i uses item.id (not productId); CDl9Wfwf.js q.Product is /product.
    return f'{ORIGIN}/product/{ident}-{slug}?' + urlencode({'shopCode': code, 'shopType': 'express'})


def search(query, context='home', limit=20, available_only=True, delivery_address=None, root=None, session_factory=None):
    if (not isinstance(query, str) or not 1 <= len(query.strip()) <= 200 or any(ord(c) < 32 for c in query)
            or type(limit) is not int or not 1 <= limit <= 100 or type(available_only) is not bool):
        raise grocery.StoreError('INVALID_QUERY')
    profile = _profile(context, root, delivery_address)
    with _reader(profile, session_factory) as request:
        code = _delivery_store(request)
        raw = request('search', {'term': query.strip(), 'pagination': {'offset': 0, 'limit': 36},
                                'sort': {'order': 'desc', 'type': 'popularity'}, 'includeAdultGoods': True,
                                'storeCode': code, 'storeType': 'express', 'catalogType': '2'})
    _unchanged(profile, context, root, delivery_address)
    rows = raw.get('items')
    if not isinstance(rows, list) or len(rows) > 36:
        raise grocery.StoreError('MAGNIT_SEARCH_SCHEMA_CHANGED')
    items, seen, unverified = [], set(), 0
    for row in rows:
        if (not isinstance(row, dict) or str(row.get('storeCode')) != code
                or row.get('service') != 'express' or row.get('catalogType') != '2'):
            raise grocery.StoreError('MAGNIT_CATALOG_CONTEXT_MISMATCH')
        ident, name, price = row.get('id'), row.get('name'), row.get('price')
        if (type(ident) not in (int, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', str(ident))
                or not isinstance(name, str) or not 1 <= len(name.strip()) <= 500 or any(ord(c) < 32 for c in name)):
            raise grocery.StoreError('MAGNIT_SEARCH_SCHEMA_CHANGED')
        if type(price) is not int or not 0 <= price <= 10**10:
            raise grocery.StoreError('MAGNIT_PRICE_UNVERIFIED')
        quantity, pickup = row.get('quantity'), row.get('pickupOnly')
        deliverable = None  # Point-selected store capability is not an explicit house delivery-zone proof.
        if pickup is True or str(ident) in seen:
            continue
        seen.add(str(ident))
        if deliverable is None:
            unverified += 1
        if available_only and deliverable is not True:
            continue
        url = _card_url(row, code)
        items.append({'id': str(ident), 'name': name.strip(), 'url': url,
                      'url_status': 'official_frontend_route' if url else 'canonical_card_route_unverified',
                      'url_http_verified': False, 'images': _images(row),
                      'price': {'amount': format(Decimal(price)/100, '.2f'), 'currency': 'RUB',
                                'basis': 'delivery_storefront_displayed_not_checkout'},
                      'availability': {'catalog': True, 'for_delivery': deliverable,
                                       'displayed_stock': None,
                                       'catalog_quantity': quantity if type(quantity) is int and quantity >= 0 else None,
                                       'pickup_only': pickup if type(pickup) is bool else None,
                                       'basis': 'matching_store_catalogue_quantity_house_delivery_unverified', 'reservation': False}})
    return {'store': 'magnit', 'context_id': context, 'query': query.strip(), 'location': _location(profile),
            'live_verified': True, 'authenticated_verified': False, 'session_cookies_applied': False,
            'items': items[:limit], 'returned': len(items[:limit]), 'available_only': available_only,
            'complete': False, 'search_scope': 'native_delivery_store_first_page',
            'source_count': len(rows), 'unverified_matches': unverified,
            'fetched_at': datetime.now(timezone.utc).isoformat(),
            'warning': 'House delivery is unverified; use available_only=false for catalogue discovery. Fresh guest stock, not account selection, reservation or checkout.'}
