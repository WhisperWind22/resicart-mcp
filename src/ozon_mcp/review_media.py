"""Photographs attached to one review, with explicit product identity scope."""
from __future__ import annotations

import json
import re
from typing import Annotated, Literal

from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import CallToolResult, ImageContent, TextContent
from pydantic import Field

from . import fashion, parse, product_media
from .grocery import StoreError

Store = Literal['ozon', 'ozon_fresh', 'wildberries', 'lavka', 'lamoda', 'samokat',
                'kuper', 'lenta', 'perekrestok', 'pyaterochka', 'magnit', 'dixy', 'aliexpress']
READ_ONLY = {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True,
             'openWorldHint': True}


def review_photos(store, product, review_id, page=1, *, context='home', offset=0) -> dict:
    """Select one review ID; exact SKU for Ozon/WB, request scope for Lamoda."""
    if store not in ('ozon', 'ozon_fresh', 'wildberries', 'lamoda', 'aliexpress'):
        raise StoreError('REVIEWS_UNAVAILABLE')
    if store != 'lamoda' and context != 'home':
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    if not isinstance(context, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,31}', context):
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    if store == 'lamoda':
        product = fashion.product_id('lamoda', product)
    elif not isinstance(product, str) or not re.fullmatch(r'[1-9][0-9]{0,19}', product):
        raise StoreError('INVALID_PRODUCT')
    if not isinstance(review_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', review_id):
        raise StoreError('INVALID_REVIEW_ID')
    if type(page) is not int or not 1 <= page <= 500:
        raise StoreError('INVALID_REVIEW_PAGE')
    if type(offset) is not int or not 0 <= offset <= 10000:
        raise StoreError('REVIEWS_PARAMETERS_INVALID')
    if store == 'lamoda':
        if page != 1:
            raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
        return _lamoda_photos(product, review_id, context, offset)
    if store == 'wildberries':
        if page != 1:
            raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
        return _wildberries_photos(product, review_id, context, offset)
    if store == 'aliexpress':
        if offset:
            raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
        return _aliexpress_photos(product, review_id, context, page)
    if offset:
        raise StoreError('REVIEWS_PARAMETERS_UNSUPPORTED')
    # Numeric-only input prevents an arbitrary product/page URL from entering this path.
    sku = parse.sku_from_text(product)
    from . import server
    with server.ozon_operation():
        result = parse.reviews_page(server.client().reviews(sku, page, 'helpful', this_sku_only=True))
    if (not isinstance(result, dict) or result.get('variant_mode') != 1
            or not isinstance(result.get('reviews'), list) or len(result['reviews']) > 150):
        raise StoreError('REVIEW_SCOPE_UNVERIFIED')
    if type(result.get('item_id')) is not int or result['item_id'] != sku:
        raise StoreError('REVIEW_SKU_MISMATCH')
    if type(result.get('page')) is not int or result['page'] != page:
        raise StoreError('REVIEW_PAGE_MISMATCH')
    matches = [row for row in result['reviews'] if isinstance(row, dict) and row.get('review_id') == review_id]
    if not matches:
        raise StoreError('REVIEW_NOT_ON_PAGE')
    if len(matches) != 1:
        raise StoreError('REVIEW_ID_AMBIGUOUS')
    review = matches[0]
    if type(review.get('sku')) is not int or review['sku'] != sku:
        raise StoreError('REVIEW_SKU_MISMATCH')
    # Reapply the public CDN policy to the parser's review-specific photo projection.
    # No product gallery, avatar, seller reply or another review is considered.
    urls = fashion.images('ozon', review.get('photo_urls', []))
    return {'store': store, 'product_id': str(sku), 'review_id': review_id, 'page': page,
            'scope': 'sku', 'images': urls,
            **({'fresh_channel_verified': False, 'stock_verified': False, 'delivery_verified': False}
               if store == 'ozon_fresh' else {})}


def _wildberries_photos(product, review_id, context, offset):
    from . import store_reviews
    sku = fashion.product_id('wildberries', product)
    result = store_reviews.reviews('wildberries', sku, context=context, limit=100, page=1, offset=offset)
    if (not isinstance(result, dict) or result.get('store') != 'wildberries'
            or result.get('scope') != 'sku' or result.get('product_id') != sku
            or result.get('sku') != sku or result.get('first_offset') != offset
            or not isinstance(result.get('reviews'), list) or len(result['reviews']) > 100):
        raise StoreError('REVIEW_SCOPE_UNVERIFIED')
    matches = [row for row in result['reviews'] if isinstance(row, dict) and row.get('review_id') == review_id]
    if not matches:
        raise StoreError('REVIEW_NOT_ON_PAGE')
    if len(matches) != 1:
        raise StoreError('REVIEW_ID_AMBIGUOUS')
    review = matches[0]
    if type(review.get('sku')) is not int or review['sku'] != int(sku):
        raise StoreError('REVIEW_SKU_MISMATCH')
    urls = [url for url in fashion.images('wildberries', review.get('photo_urls', []))
            if re.fullmatch(r'https://feedback-(?:0[1-9]|[1-9][0-9])\.wbbasket\.ru/'
                            r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ms\.webp', url)]
    return {'store': 'wildberries', 'product_id': sku, 'review_id': review_id,
            'page': 1, 'offset': offset, 'scope': 'sku', 'images': urls,
            'pagination_scope': 'local slice of one freshly fetched response; not a stable snapshot'}


def _lamoda_photos(product, review_id, context, offset):
    from . import store_reviews
    result = store_reviews.reviews('lamoda', product, context=context, limit=100, page=1, offset=offset)
    if (not isinstance(result, dict) or result.get('store') != 'lamoda'
            or result.get('scope') != 'request_scoped' or result.get('product_id') != product
            or result.get('requested_sku') != product or result.get('first_offset') != offset
            or result.get('with_related') is not False or result.get('product_identity_verified') is not False
            or result.get('source') != 'lamoda_product_reviews_v2'
            or result.get('source_url') != 'https://www.lamoda.ru/api/v1/product/reviews_v2'
            or result.get('source_method') != 'POST'
            or not isinstance(result.get('reviews'), list) or len(result['reviews']) > 100):
        raise StoreError('REVIEW_SCOPE_UNVERIFIED')
    matches = [row for row in result['reviews'] if isinstance(row, dict) and row.get('review_id') == review_id]
    if not matches:
        raise StoreError('REVIEW_NOT_ON_PAGE')
    if len(matches) != 1:
        raise StoreError('REVIEW_ID_AMBIGUOUS')
    review = matches[0]
    if review.get('sku') is not None or review.get('product_identity_verified') is not False:
        raise StoreError('REVIEW_SCOPE_UNVERIFIED')
    return {'store': 'lamoda', 'product_id': product, 'requested_sku': product,
            'review_id': review_id, 'page': 1, 'offset': offset, 'scope': 'request_scoped',
            'product_identity_verified': False, 'with_related': False,
            'source': result['source'], 'source_url': result['source_url'],
            'images': fashion.images('lamoda', review.get('photo_urls', [])),
            'identity_basis': 'requested SKU with_related=false; individual review SKU has no verified echo',
            'pagination_scope': 'one upstream offset response; not a stable snapshot'}


def _aliexpress_photos(product, review_id, context, page):
    from . import store_reviews
    result = store_reviews.reviews('aliexpress', product, context=context, limit=10, page=page, offset=0)
    if (not isinstance(result, dict) or result.get('store') != 'aliexpress'
            or result.get('product_id') != product or result.get('scope') != 'product'
            or result.get('product_identity_verified') is not True
            or type(result.get('first_page')) is not int or result['first_page'] != page
            or type(result.get('requested_page')) is not int or result['requested_page'] != page
            or result.get('page_identity_verified') is not False
            or type(result.get('upstream_page_size')) is not int or result['upstream_page_size'] != 10
            or result.get('source') != 'aliexpress_product_reviews_v5'
            or result.get('source_url') != 'https://aliexpress.ru/aer-jsonapi/review/v5/desktop/product-reviews'
            or result.get('source_method') != 'POST'
            or not isinstance(result.get('reviews'), list) or len(result['reviews']) > 10):
        raise StoreError('REVIEW_SCOPE_UNVERIFIED')
    matches = [row for row in result['reviews'] if isinstance(row, dict) and row.get('review_id') == review_id]
    if not matches:
        raise StoreError('REVIEW_NOT_ON_PAGE')
    if len(matches) != 1:
        raise StoreError('REVIEW_ID_AMBIGUOUS')
    review = matches[0]
    if review.get('product_id') != product or review.get('product_identity_verified') is not True:
        raise StoreError('REVIEW_SCOPE_UNVERIFIED')
    return {'store': 'aliexpress', 'product_id': product, 'review_id': review_id,
            'page': page, 'page_identity_verified': False, 'offset': 0, 'scope': 'product', 'product_identity_verified': True,
            'variant_identity_verified': False,
            'images': fashion.images('aliexpress', review.get('photo_urls', [])),
            'pagination_scope': 'one freshly fetched requested numeric page, without a response page echo; colors and sizes may differ'}


def register_tools(mcp) -> None:
    @mcp.tool(annotations=READ_ONLY)
    def view_review_images(store: Store,
                           product: Annotated[str, Field(min_length=1, max_length=20)],
                           review_id: Annotated[str, Field(min_length=1, max_length=128)],
                           page: Annotated[int, Field(ge=1, le=500)] = 1,
                           max_images: Annotated[int, Field(ge=1, le=4)] = 3,
                           context_id: str = 'home',
                           offset: Annotated[int, Field(ge=0, le=10000)] = 0) -> CallToolResult:
        """Fetch photographs attached to one buyer review: Ozon/Fresh, WB, Lamoda or AliExpress.
        Supply a product SKU and exact review_id from the specified page.
        Ozon/WB require exact-SKU identity; ignored filters, mismatched SKU/review/page
        or ambiguous IDs fail explicitly. No line-wide substitution, extra rating
        queries or arbitrary URLs. WB uses page=1 and offset for a local
        slice of one public response; each call refetches, without stable pagination.
        Lamoda uses page=1 and an upstream offset, with_related=false and one unique
        review ID. Its scope is request_scoped and product_identity_verified=false:
        the response does not verify the individual review's SKU, variant or size.
        AliExpress uses a requested numeric page (1..500), offset=0 and one of its ten returned review IDs.
        The response has no page echo; page_identity_verified stays false.
        Its parent product ID is verified; exact color and size are unverified.
        Other stores fail explicitly. Public CDN images are fetched without
        account cookies, resized and metadata stripped. Review photos do not establish
        authenticity, product condition, composition, fit or current stock.
        Fresh uses the same Ozon SKU review source, context_id=home only;
        photographs do not verify the Fresh channel, stock or courier delivery.
        """
        try:
            if type(max_images) is not int or not 1 <= max_images <= 4:
                raise StoreError('INVALID_IMAGE_LIMIT')
            item = review_photos(store, product, review_id, page, context=context_id, offset=offset)
            photos, errors = product_media.load_images('ozon' if store == 'ozon_fresh' else store, item['images'], max_images)
            metadata = {key: value for key, value in item.items() if key != 'images'}
            metadata.update(photos_returned=len(photos), errors=errors,
                            photos=[{key: value for key, value in photo.items() if key != 'data'} for photo in photos],
                            note='Buyer review photographs only; no authenticity, condition, fit or stock guarantee.')
            if not photos:
                metadata['error'] = 'NO_VERIFIED_REVIEW_IMAGES'
            content = [TextContent(type='text', text=json.dumps(metadata, ensure_ascii=False))]
            for photo in photos:
                label = (f"{store}:{item['product_id']}" if item['scope'] == 'sku' else
                         f"aliexpress product {item['product_id']} (variant unverified)" if store == 'aliexpress' else
                         f"{store} requested SKU {item['product_id']} (individual review SKU unverified)")
                content.append(TextContent(type='text', text=f"{label} review {review_id} photo {photo['index']}"))
                content.append(ImageContent(type='image', data=photo['data'], mime_type='image/jpeg'))
            return CallToolResult(content=content, structured_content=metadata, is_error=not bool(photos))
        except Exception as exc:
            code = str(exc)
            safe = code if isinstance(exc, StoreError) and re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', code) else 'REVIEW_IMAGES_FAILED'
            raise ToolError(safe) from None
