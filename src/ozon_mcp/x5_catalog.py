"""Observed brand-scoped X5 public search projections; no HTTP or account access."""
from __future__ import annotations

from datetime import datetime
import json
import math
import re
import time
from urllib.parse import urlsplit

from .accounts.core import AccountError, canonical
from .kuper_catalog import canonical_uuid

# Each profile is an observed request route, never inferred from another store.
_PROFILES = {
    'perekrestok': ('B505', 'https://x5m.x5.ru/tcx/api/catalog/v3/stores/B505/search'),
    'pyaterochka': ('5413', 'https://5d.5ka.ru/api/catalog/v3/stores/5413/search'),
}


def _profile(store):
    if not isinstance(store, str) or store not in _PROFILES:
        raise ValueError
    return _PROFILES[store]


def _source(store, store_code):
    expected_code, source = _profile(store)
    if store == 'pyaterochka':
        if (not isinstance(store_code, str) or not re.fullmatch(r'[A-Z0-9]{4}', store_code)
                or store_code == _PROFILES['perekrestok'][0]):
            raise ValueError
        return source.replace('/' + expected_code + '/', '/' + store_code + '/')
    if store_code != expected_code:
        raise ValueError
    return source


KEYS = {'version', 'store', 'context_id', 'incognito', 'query', 'source_url', 'captured_at',
        'capture_id', 'browser_login_observed', 'items', 'source_kind', 'source_method',
        'source_status', 'content_type', 'source_items', 'store_code'}
ITEM_KEYS = {'id', 'name', 'url', 'price_rub', 'images'}
DIGITS = re.compile(r'[1-9][0-9]{0,14}')
PRICE = re.compile(r'(?:0|[1-9][0-9]{0,7})\.[0-9]{2}')


def product_id(value):
    if not isinstance(value, str) or not DIGITS.fullmatch(value):
        raise AccountError('INVALID_PRODUCT')
    return value


def image_url(raw, *, store):
    """Allow observed public image routes, retaining an optional cache timestamp."""
    try:
        _profile(store)
        sizes = (r'(?:(?:main|additional)/(?:320x320|800x800)|main_v2/(?:1125x1688|450x450))'
                 if store == 'perekrestok' else r'(?:main|additional)/800x800')
        if not isinstance(raw, str) or len(raw) > 2048:
            raise ValueError
        u = urlsplit(raw)
        if (u.scheme != 'https' or u.netloc != 'catalog-images.x5static.net' or u.fragment
                or not re.fullmatch(r'/product/(?:[1-9][0-9]{0,15}|[0-9a-f]{32})-'
                                    + sizes + r'\.jpeg', u.path)):
            raise ValueError
        if u.query:
            if not re.fullmatch(r'updated_at=20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z', u.query):
                raise ValueError
            datetime.strptime(u.query[len('updated_at='):], '%Y-%m-%dT%H:%M:%S.%fZ')
        # urlsplit normalizes a leading control character; the original must match.
        if raw != 'https://' + u.netloc + u.path + ('?' + u.query if u.query else ''):
            raise ValueError
        return raw
    except (ValueError, TypeError):
        raise AccountError('IMAGE_DESTINATION_DENIED') from None


def product_url(raw, sku, *, store):
    """Validate only a separately observed card anchor; never construct a slug."""
    _profile(store)
    if raw is None:
        return None
    if (store != 'perekrestok' or not isinstance(raw, str) or len(raw) > 2048 or not re.fullmatch(
            r'https://perekrestok\.ru/product/[a-z0-9][a-z0-9-]{0,499}--' + re.escape(product_id(sku)), raw)):
        raise AccountError('INVALID_PRODUCT')
    return raw


def normalize(data, *, store, now=None, importing=False):
    from .browser_catalog import TTL, MAX_BYTES, query_key
    now = time.time() if now is None else now
    try:
        if not isinstance(data, dict):
            raise ValueError
        source = _source(store, data.get('store_code'))
        if (set(data) != KEYS or type(data['version']) is not int
                or data['version'] != 2 or data['store'] != store or data['context_id'] != 'home'
                or data['incognito'] is not False or data['browser_login_observed'] is not False
                or data['source_url'] != source or data['source_kind'] != 'browser_network_projection'
                or data['source_method'] != 'GET' or type(data['source_status']) is not int
                or data['source_status'] != 200 or data['content_type'] != 'application/json'
                or not canonical_uuid(data['capture_id'])):
            raise ValueError
        captured = data['captured_at']
        if (type(captured) not in (int, float) or not math.isfinite(captured) or captured < 0
                or captured > now + 30 or captured + TTL <= now or importing and captured < now - 120):
            raise AccountError('BROWSER_CATALOG_EXPIRED')
        query_key(data['query'])
        if any(ord(c) == 127 for c in data['query']):
            raise ValueError
        rows, total = data['items'], data['source_items']
        if (not isinstance(rows, list) or type(total) is not int or not 1 <= total <= 1000
                or len(rows) != min(total, 100)):
            raise ValueError
        seen = set()
        for row in rows:
            if not isinstance(row, dict) or set(row) != ITEM_KEYS or product_id(row['id']) in seen:
                raise ValueError
            if (not isinstance(row['name'], str) or not 1 <= len(row['name'].strip()) <= 300
                    or any(ord(c) < 32 or ord(c) == 127 for c in row['name'])):
                raise ValueError
            product_url(row['url'], row['id'], store=store)
            if not isinstance(row['price_rub'], str) or not PRICE.fullmatch(row['price_rub']):
                raise ValueError
            images = row['images']
            if (not isinstance(images, list) or len(images) > 8 or len(set(images)) != len(images)
                    or any(image_url(image, store=store) != image for image in images)):
                raise ValueError
            seen.add(row['id'])
        if len(canonical(data).encode()) > MAX_BYTES:
            raise ValueError
        return json.loads(canonical(data))
    except AccountError as exc:
        if str(exc) in ('BROWSER_CATALOG_EXPIRED', 'BROWSER_CATALOG_QUERY_INVALID'):
            raise
        raise AccountError('BROWSER_CATALOG_INVALID') from None
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise AccountError('BROWSER_CATALOG_INVALID') from None


def project(payload, query, store_code, *, store, captured_at, capture_id, product_urls=None):
    """Caller binds the actual GET query/store and any rendered card anchors.

    JSON has no query/store echo or canonical URLs. Those properties therefore
    come only from the captured request and matching observed DOM anchors.
    """
    try:
        source = _source(store, store_code)
        if not isinstance(payload, dict):
            raise ValueError
        rows = payload['products']
        if not isinstance(rows, list) or not 1 <= len(rows) <= 1000:
            raise ValueError
        urls = {} if product_urls is None else product_urls
        if not isinstance(urls, dict) or len(urls) > len(rows):
            raise ValueError
        items, seen = [], set()
        for row in rows:
            plu = row['plu']
            if type(plu) is not int or plu <= 0:
                raise ValueError
            sku = product_id(str(plu))
            if sku in seen:
                raise ValueError
            prices = row['prices']
            regular, discount = prices['regular'], prices['discount']
            if (not isinstance(regular, str) or not PRICE.fullmatch(regular)
                    or discount is not None and (not isinstance(discount, str) or not PRICE.fullmatch(discount))):
                raise ValueError
            # normal is the actual observed image list. Never resize/rebuild URLs.
            images = row['image_links']['normal']
            item = {'id': sku, 'name': row['name'], 'url': urls.get(sku),
                    'price_rub': discount if discount is not None else regular, 'images': images}
            candidate = {'version': 2, 'store': store, 'context_id': 'home', 'incognito': False,
                         'query': query, 'source_url': source, 'source_kind': 'browser_network_projection',
                         'source_method': 'GET', 'source_status': 200, 'content_type': 'application/json',
                         'captured_at': captured_at, 'capture_id': capture_id, 'browser_login_observed': False,
                         'source_items': 1, 'store_code': store_code, 'items': [item]}
            # Validate even rows beyond the deliberately exported first hundred.
            normalize(candidate, store=store, now=captured_at)
            if len(items) < 100:
                items.append(item)
            seen.add(sku)
        if any(product_id(key) not in seen for key in urls):
            raise ValueError
        candidate.update(source_items=len(rows), items=items)
        return normalize(candidate, store=store, now=captured_at)
    except AccountError as exc:
        if str(exc) in ('BROWSER_CATALOG_EXPIRED', 'BROWSER_CATALOG_QUERY_INVALID'):
            raise
        raise AccountError('BROWSER_CATALOG_INVALID') from None
    except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
        raise AccountError('BROWSER_CATALOG_INVALID') from None
