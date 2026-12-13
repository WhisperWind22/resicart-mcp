"""Observed public Samokat search projections; no merchant requests or session data."""
from __future__ import annotations

import json
import math
import re
import time
from urllib.parse import urlsplit

from .accounts.core import AccountError, canonical
from .kuper_catalog import canonical_uuid

SOURCE = 'https://api-web.samokat.ru/search/products'
KEYS = {'version', 'store', 'context_id', 'incognito', 'query', 'source_url', 'captured_at',
        'capture_id', 'browser_login_observed', 'items', 'source_kind', 'source_method',
        'source_status', 'content_type', 'source_items'}
ITEM_KEYS = {'id', 'name', 'url', 'price_rub', 'images', 'showcase_uuid', 'quantity_observed'}
SLUG = re.compile(r'[a-z0-9][a-z0-9-]{0,499}')
PRICE = re.compile(r'(?:0|[1-9][0-9]{0,7})\.[0-9]{2}')
UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'


def product_id(value):
    if not canonical_uuid(value):
        raise AccountError('INVALID_PRODUCT')
    return value


def image_url(raw):
    if (not isinstance(raw, str) or len(raw) > 2048 or not re.fullmatch(
            r'https://damcdn\.samokat\.ru/dam-storage-ext-env-prod/20[0-9]{2}/(?:0[1-9]|1[0-2])/'
            + UUID + r'\?resolution=480x480', raw)):
        raise AccountError('IMAGE_DESTINATION_DENIED')
    return raw


def normalize(data, *, now=None, importing=False):
    from .browser_catalog import TTL, MAX_BYTES, query_key
    now = time.time() if now is None else now
    try:
        if (not isinstance(data, dict) or set(data) != KEYS or type(data['version']) is not int
                or data['version'] != 2 or data['store'] != 'samokat' or data['context_id'] != 'home'
                or data['incognito'] is not False or data['browser_login_observed'] is not False
                or data['source_url'] != SOURCE or data['source_kind'] != 'browser_network_projection'
                or data['source_method'] != 'POST' or type(data['source_status']) is not int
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
        seen, showcase = set(), None
        for row in rows:
            if (not isinstance(row, dict) or set(row) != ITEM_KEYS or not canonical_uuid(row['id'])
                    or row['id'] in seen or not canonical_uuid(row['showcase_uuid'])
                    or type(row['quantity_observed']) is not int or not 0 <= row['quantity_observed'] <= 1000000):
                raise ValueError
            if showcase is not None and showcase != row['showcase_uuid']:
                raise ValueError
            showcase = row['showcase_uuid']
            if (not isinstance(row['name'], str) or not 1 <= len(row['name'].strip()) <= 300
                    or any(ord(c) < 32 or ord(c) == 127 for c in row['name'])):
                raise ValueError
            u = urlsplit(row['url'])
            if (u.scheme != 'https' or u.netloc != 'samokat.ru' or u.query or u.fragment
                    or not u.path.startswith('/product/') or not SLUG.fullmatch(u.path[len('/product/'):])):
                raise ValueError
            if not isinstance(row['price_rub'], str) or not PRICE.fullmatch(row['price_rub']):
                raise ValueError
            images = row['images']
            if (not isinstance(images, list) or len(images) > 8 or len(set(images)) != len(images)
                    or any(image_url(image) != image for image in images)):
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


def project(payload, query, showcase_uuid, *, captured_at, capture_id):
    """Project only public product fields after caller binds the actual POST body."""
    try:
        results = payload['result']
        if (not canonical_uuid(showcase_uuid) or not isinstance(results, list) or len(results) != 1
                or results[0]['showcaseId'] != showcase_uuid or results[0]['queryCorrection'] != query):
            raise ValueError
        rows = results[0]['items']
        if not isinstance(rows, list) or not 1 <= len(rows) <= 1000:
            raise ValueError
        items, seen = [], set()
        for row in rows:
            # Validate the whole response before deliberate source-order truncation.
            sku, cents, quantity, slug = row['id'], row['prices']['current'], row['quantity'], row['slug']
            if (row['type'] != 'PRODUCT' or not canonical_uuid(sku) or sku in seen
                    or type(cents) is not int or not 0 <= cents <= 9999999999
                    or type(quantity) is not int or not 0 <= quantity <= 1000000
                    or not isinstance(row['name'], str) or not 1 <= len(row['name'].strip()) <= 300
                    or any(ord(c) < 32 or ord(c) == 127 for c in row['name'])
                    or not isinstance(slug, str) or not SLUG.fullmatch(slug)
                    or not isinstance(row['media'], list) or len(row['media']) > 8):
                raise ValueError
            images = []
            for media in row['media']:
                if not isinstance(media, dict) or set(media) != {'type', 'url'} or media['type'] != 'IMAGE':
                    raise ValueError
                images.append(image_url(media['url']))
            projected = {'id': sku, 'name': row['name'].strip(), 'url': 'https://samokat.ru/product/' + slug,
                         'price_rub': f'{cents // 100}.{cents % 100:02d}', 'images': images,
                         'showcase_uuid': showcase_uuid, 'quantity_observed': quantity}
            # Reuse full item validation, including rows beyond the exported prefix.
            candidate = {'version': 2, 'store': 'samokat', 'context_id': 'home', 'incognito': False,
                         'query': query, 'source_url': SOURCE, 'source_kind': 'browser_network_projection',
                         'source_method': 'POST', 'source_status': 200, 'content_type': 'application/json',
                         'captured_at': captured_at, 'capture_id': capture_id, 'browser_login_observed': False,
                         'source_items': 1, 'items': [projected]}
            normalize(candidate, now=captured_at)
            if len(items) < 100:
                items.append(projected)
            seen.add(sku)
        candidate.update(source_items=len(rows), items=items)
        return normalize(candidate, now=captured_at)
    except AccountError:
        raise
    except (KeyError, TypeError, ValueError, AttributeError):
        raise AccountError('BROWSER_CATALOG_INVALID') from None
