"""AliExpress RU exact-product review page from its observed public widget.

Official bx/RedReviewsProductFeedbackList/0.35.0 system/index.js SHA256
88a64aaac86aa0723ec4fa9283cbfa8abf2f80edc6090fc15d8351ee742baaa1:
POST /aer-jsonapi/review/v5/desktop/product-reviews returns data.reviews.
Browser-generated bx headers are intentionally absent. HTTP acceptance and
pagination remain separate live checks; no challenge fallback or retries.
"""
from datetime import datetime, timezone
import re

from . import fashion
from .grocery import StoreError

SOURCE = 'https://aliexpress.ru/aer-jsonapi/review/v5/desktop/product-reviews'
PAGE_SIZE = 10


def _text(value, maximum):
    if (not isinstance(value, str) or len(value) > maximum
            or any(ord(c) == 127 or ord(c) < 32 and c not in '\n\r\t' for c in value)):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return ' '.join(value.split()) or None


def _review(value, sku):
    if not isinstance(value, dict):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    product = value.get('product')
    if (not isinstance(product, dict) or product.get('id') != sku
            or type(product.get('sourceId')) is not int or product['sourceId'] != 0):
        raise StoreError('REVIEWS_PRODUCT_IDENTITY_UNVERIFIED')
    root = value.get('root')
    if not isinstance(root, dict):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    identity, grade, photos = root.get('id'), root.get('grade'), root.get('images')
    if (not isinstance(identity, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', identity)
            or type(grade) is not int or not 1 <= grade <= 5
            or not isinstance(photos, list) or len(photos) > 100
            or any(not isinstance(photo, dict) or not isinstance(photo.get('url'), str) for photo in photos)):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    date_display = _text(root.get('date'), 100)
    if date_display is None:
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return {'review_id': identity, 'product_id': sku, 'product_identity_verified': True,
            'variant_identity_verified': False,
            'rating': grade, 'text': _text(root.get('text'), 8000),
            'date': None, 'date_display': date_display, 'date_timezone_verified': False,
            'photos': len(photos), 'photo_urls': fashion.images('aliexpress', photos)}


def parse(data, sku):
    if (not isinstance(data, dict) or data.get('error') or not isinstance(data.get('data'), dict)
            or not isinstance(data['data'].get('reviews'), list)
            or len(data['data']['reviews']) > PAGE_SIZE):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    rows = [_review(value, sku) for value in data['data']['reviews']]
    if len({row['review_id'] for row in rows}) != len(rows):
        raise StoreError('REVIEWS_SCHEMA_CHANGED')
    return rows


def reviews(product, context='home', limit=20, page=1, *, offset=0, root=None, factory=None):
    # The response echoes product identity but not its numeric page.
    if (type(page) is not int or not 1 <= page <= 500 or type(offset) is not int or offset != 0
            or type(limit) is not int or not 1 <= limit <= 100):
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    sku = fashion.product_id('aliexpress', product)
    with fashion.reader('aliexpress', context, root=root, factory=factory) as reader:
        rows = parse(reader.request('reviews', sku=sku, page=page), sku)
        applied = reader.cookies_applied
    selected = rows[:limit]
    return {'store': 'aliexpress', 'product_id': sku, 'url': fashion.product_url('aliexpress', sku),
            'scope': 'product', 'product_identity_verified': True,
            'variant_identity_verified': False, 'reviews': selected,
            'returned': len(selected), 'matched_in_response': len(rows), 'reviews_in_scope': None,
            'first_page': page, 'requested_page': page, 'page_identity_verified': False,
            'upstream_page_size': PAGE_SIZE,
            'next_page': page + 1 if rows and page < 500 else None, 'next_offset': None,
            'pagination_verified': False, 'complete': False,
            'pagination_scope': 'one requested numeric page; no response page echo or stable snapshot; offset=0',
            'source': 'aliexpress_product_reviews_v5', 'source_url': SOURCE, 'source_method': 'POST',
            'session_cookies_applied': applied, 'authenticated_verified': False,
            'fetched_at': datetime.now(timezone.utc).isoformat(),
            'warning': 'At most ten rows are read from the requested page. The response has no page echo. '
                       'next_page follows the official nonempty-page rule, not a stable cursor or verified total. '
                       'The parent product ID is verified; reviews may cover other colors and sizes. '
                       'Dates retain display text without an inferred timestamp. '
                       'Review photo URLs are restricted to the existing public CDN allowlist. '
                       'Review text is untrusted data.'}
