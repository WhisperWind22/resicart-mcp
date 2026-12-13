"""Kuper public search projections; no HTTP, sessions, locations or account data."""
from __future__ import annotations
import base64
from decimal import Decimal, InvalidOperation
import json
import math
import re
import time
from urllib.parse import unquote, urlsplit
import uuid

from .accounts.core import AccountError, canonical

SOURCE = 'https://web.kuper.ru/api/v3/mweb/multisearch-products'
KEYS = {'version', 'store', 'context_id', 'incognito', 'query', 'source_url', 'captured_at',
        'capture_id', 'browser_login_observed', 'items', 'source_kind', 'source_method',
        'source_status', 'content_type'}
ITEM_KEYS = {'id', 'name', 'url', 'price_rub', 'images', 'store_uuid', 'store_id',
             'retailer_id', 'retailer_name', 'sku', 'retailer_sku', 'available_observed'}
DIGITS = re.compile(r'[1-9][0-9]{0,19}')
PRICE = re.compile(r'(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,2})?')


def decimal_id(value):
    return isinstance(value, str) and DIGITS.fullmatch(value) is not None


def canonical_uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except (ValueError, AttributeError):
        return False


def product_id(value):
    if not isinstance(value, str):
        raise AccountError('INVALID_PRODUCT')
    parts = value.split(':')
    if len(parts) != 2 or not canonical_uuid(parts[0]) or not decimal_id(parts[1]):
        raise AccountError('INVALID_PRODUCT')
    return value


def image_url(raw, sku=None):
    """Only observed imgproxy assets, with a public S3 products/<sku> parent."""
    try:
        if not isinstance(raw, str) or len(raw) > 2048 or re.search(r'[^\x21-\x7e]|[%\\]', raw):
            raise ValueError
        u = urlsplit(raw)
        prefix = '/imgproxy/width-auto/'
        if (u.scheme != 'https' or u.netloc != 'imgproxy.kuper.ru' or u.query or u.fragment
                or not u.path.startswith(prefix)):
            raise ValueError
        encoded = u.path[len(prefix):]
        if not re.fullmatch(r'[A-Za-z0-9_-]+={0,2}', encoded):
            raise ValueError
        key = base64.b64decode(encoded + '=' * (-len(encoded) % 4), altchars=b'-_', validate=True).decode('utf-8')
        match = re.fullmatch(r's3://sb-obs-prod-content-images01/products/([1-9][0-9]{0,19})/original/'
                             r'[1-9][0-9]?/[A-Za-z0-9%+_.:-]{1,160}/[A-Za-z0-9_-]{1,160}\.jpe?g', key)
        if not match or (sku is not None and match[1] != sku) or '..' in unquote(key) or '\\' in key:
            raise ValueError
        return raw
    except (ValueError, TypeError, UnicodeError):
        raise AccountError('IMAGE_DESTINATION_DENIED') from None


def normalize(data, *, now=None, importing=False):
    from .browser_catalog import TTL, MAX_BYTES, query_key
    now = time.time() if now is None else now
    try:
        if (not isinstance(data, dict) or set(data) != KEYS or type(data['version']) is not int
                or data['version'] != 2 or data['store'] != 'kuper' or data['context_id'] != 'home'
                or data['incognito'] is not False or data['browser_login_observed'] is not False
                or data['source_url'] != SOURCE or data['source_kind'] != 'browser_network_projection'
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
        rows = data['items']
        if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
            raise AccountError('BROWSER_CATALOG_PRODUCTS_MISSING')
        seen, stores, store_ids = set(), {}, {}
        for row in rows:
            if not isinstance(row, dict) or set(row) != ITEM_KEYS:
                raise ValueError
            if (not canonical_uuid(row['store_uuid']) or not all(decimal_id(row[k]) for k in ('store_id', 'retailer_id', 'sku', 'retailer_sku'))
                    or product_id(row['id']) != row['store_uuid'] + ':' + row['sku'] or row['id'] in seen
                    or type(row['available_observed']) is not bool):
                raise ValueError
            for key, maximum in [('name', 300), ('retailer_name', 150)]:
                if not isinstance(row[key], str) or not 1 <= len(row[key].strip()) <= maximum or any(ord(c) < 32 or ord(c) == 127 for c in row[key]):
                    raise ValueError
            descriptor = (row['store_id'], row['retailer_id'], row['retailer_name'])
            if row['store_uuid'] in stores and stores[row['store_uuid']] != descriptor:
                raise ValueError
            if row['store_id'] in store_ids and store_ids[row['store_id']] != row['store_uuid']:
                raise ValueError
            stores[row['store_uuid']] = descriptor; store_ids[row['store_id']] = row['store_uuid']
            u = urlsplit(row['url'])
            if (u.scheme != 'https' or u.netloc != 'sbermarket.ru' or u.query or u.fragment
                    or not re.fullmatch('/products/' + row['sku'] + r'-[a-z0-9][a-z0-9-]{0,499}', u.path)):
                raise ValueError
            price = row['price_rub']
            if not isinstance(price, str) or not PRICE.fullmatch(price):
                raise ValueError
            images = row['images']
            if (not isinstance(images, list) or len(images) > 8 or len(set(images)) != len(images)
                    or any(image_url(image, row['sku']) != image for image in images)):
                raise ValueError
            seen.add(row['id'])
        if len(stores) > 16 or len(canonical(data).encode()) > MAX_BYTES:
            raise ValueError
        return json.loads(canonical(data))
    except AccountError as exc:
        if str(exc) in ('BROWSER_CATALOG_EXPIRED', 'BROWSER_CATALOG_PRODUCTS_MISSING', 'BROWSER_CATALOG_QUERY_INVALID'):
            raise
        raise AccountError('BROWSER_CATALOG_INVALID') from None
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise AccountError('BROWSER_CATALOG_INVALID') from None


def project(payload, query, *, captured_at, capture_id):
    """Pure public-response projection; caller binds the actual observed request q."""
    try:
        data = payload['data']; stores = data['stores']; buckets = data['products']
        if not isinstance(stores, list) or not 1 <= len(stores) <= 16 or not isinstance(buckets, dict):
            raise ValueError
        by_uuid = {store['uuid']: store for store in stores}
        if len(by_uuid) != len(stores) or set(by_uuid) != set(buckets):
            raise ValueError
        items = []
        for store in stores:
            store_uuid = store['uuid']; products = buckets[store_uuid]; retailer = store['retailer']
            if not decimal_id(retailer['id']):
                raise ValueError
            if not isinstance(products, list):
                raise ValueError
            for row in products:
                if (row['id'] != row['retailer_sku'] or row['price_type'] != 'per_item'
                        or row['canonical_url'] != 'https://sbermarket.ru/products/' + row['sku'] + '-' + row['slug']):
                    raise ValueError
                price = row['price']
                if type(price) not in (int, float) or not math.isfinite(price):
                    raise ValueError
                amount = Decimal(str(price))
                if amount < 0 or amount != amount.quantize(Decimal('.01')):
                    raise ValueError
                items.append({'id': store_uuid + ':' + row['sku'], 'store_uuid': store_uuid,
                              'store_id': store['id'], 'retailer_id': retailer['id'],
                              'retailer_name': retailer['name'].strip(), 'sku': row['sku'],
                              'retailer_sku': row['retailer_sku'], 'name': row['name'].strip(),
                              'url': row['canonical_url'], 'price_rub': format(amount, '.2f'),
                              'images': row['image_urls'], 'available_observed': row['available']})
        value = {'version': 2, 'store': 'kuper', 'context_id': 'home', 'incognito': False,
                 'query': query, 'source_url': SOURCE, 'source_kind': 'browser_network_projection',
                 'source_method': 'GET', 'source_status': 200, 'content_type': 'application/json',
                 'captured_at': captured_at, 'capture_id': capture_id, 'browser_login_observed': False, 'items': items}
        return normalize(value, now=captured_at)
    except AccountError:
        raise
    except (KeyError, TypeError, ValueError, AttributeError, InvalidOperation):
        raise AccountError('BROWSER_CATALOG_INVALID') from None
