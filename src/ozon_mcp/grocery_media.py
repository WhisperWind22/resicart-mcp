"""Exact-product grocery photos from a fresh, bounded catalogue search."""
from __future__ import annotations

import json
import re
from typing import Annotated, Literal
from urllib.parse import parse_qs, urlsplit

from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import CallToolResult, ImageContent, TextContent
from pydantic import Field

from . import dixy_native, lavka_native, lavka_results, magnit_native, product_media
from .grocery import StoreError

Store = Literal['samokat', 'lavka', 'kuper', 'ozon_fresh', 'lenta', 'perekrestok',
                'pyaterochka', 'magnit', 'dixy']
READ_ONLY = {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True,
             'openWorldHint': True}


def card(store, product, context='home', query='', lavka_format='large', source='http') -> dict:
    """Resolve only the requested exact ID from the same query's fresh search page."""
    if source == 'browser_snapshot':
        if store not in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') or context != 'home':
            raise StoreError('BROWSER_CATALOG_PARAMETERS_UNSUPPORTED')
        from . import browser_catalog
        item = browser_catalog.product(product, query, context, store=store)
        return {**item, 'catalog_live_verified': False, 'fetched_at': item['captured_at']}
    if source != 'http':
        raise StoreError('BROWSER_CATALOG_PARAMETERS_UNSUPPORTED')
    if store not in ('lavka', 'magnit', 'dixy'):
        raise StoreError('GROCERY_MEDIA_UNAVAILABLE')
    if context != 'home':
        raise StoreError('LAVKA_UNSUPPORTED_CONTEXT_OR_CURSOR')
    pattern = (r'[1-9][0-9]{0,19}' if store == 'magnit' else r'[1-9][0-9]{3,15}' if store == 'dixy'
               else r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}')
    if not isinstance(product, str) or not re.fullmatch(pattern, product):
        raise StoreError('INVALID_PRODUCT')
    if (not isinstance(query, str) or not 1 <= len(query.strip()) <= 200
            or any(ord(c) < 32 for c in query)):
        raise StoreError('INVALID_QUERY')
    query = query.strip()
    if store == 'lavka':
        _, _, _, good_path = lavka_native.format_config(lavka_format)
        result = lavka_results.search(query, context_id=context, limit=50,
                                     available_only=False, lavka_format=lavka_format)
    else:
        native = magnit_native if store == 'magnit' else dixy_native
        result = native.search(query, context=context, limit=50, available_only=False)
    if (not isinstance(result, dict) or result.get('store') != store
            or result.get('context_id') != context or result.get('query') != query
            or store == 'lavka' and result.get('lavka_format') != lavka_format
            or result.get('live_verified') is not True
            or not isinstance(result.get('items'), list) or len(result['items']) > 50):
        raise StoreError('GROCERY_MEDIA_SOURCE_UNVERIFIED')
    matches = [item for item in result['items'] if isinstance(item, dict) and item.get('id') == product]
    if not matches:
        raise StoreError('PRODUCT_NOT_IN_SEARCH_RESULTS')
    if len(matches) != 1:
        raise StoreError('PRODUCT_ID_AMBIGUOUS')
    item = matches[0]
    name, url, images = item.get('name'), item.get('url'), item.get('images', [])
    if (not isinstance(name, str) or not name.strip() or len(name) > 2000
            or not isinstance(url, str) or len(url) > 1024
            or not isinstance(images, list) or len(images) > 32
            or any(not isinstance(image, str) for image in images)):
        raise StoreError('GROCERY_MEDIA_SOURCE_UNVERIFIED')
    try:
        parsed = urlsplit(url)
        valid = parsed.scheme == 'https' and not parsed.fragment
        if store == 'lavka':
            valid = (valid and parsed.netloc == 'lavka.yandex.ru' and not parsed.query
                     and re.fullmatch(re.escape(good_path) + r'[A-Za-z0-9][A-Za-z0-9_-]{0,399}', parsed.path))
        elif store == 'dixy':
            valid = (valid and parsed.netloc == 'dixy.ru' and not parsed.query
                     and re.fullmatch(r'/product/[a-z0-9-]+-' + re.escape(product) + r'/', parsed.path))
        else:
            params = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
            valid = (valid and parsed.netloc == 'magnit.ru'
                     and re.fullmatch(r'/product/' + re.escape(product) + r'-[A-Za-z0-9][A-Za-z0-9_-]{0,399}', parsed.path)
                     and set(params) == {'shopCode', 'shopType'} and params['shopType'] == ['express']
                     and len(params['shopCode']) == 1 and re.fullmatch(r'[A-Za-z0-9_-]{1,64}', params['shopCode'][0])
                     and item.get('url_status') == 'official_frontend_route')
    except ValueError:
        valid = False
    if not valid:
        raise StoreError('GROCERY_MEDIA_SOURCE_UNVERIFIED')
    availability = item.get('availability')
    available = availability.get('for_delivery') if isinstance(availability, dict) else None
    if available is not None and type(available) is not bool:
        raise StoreError('GROCERY_MEDIA_SOURCE_UNVERIFIED')
    return {'store': store, 'id': product, 'name': name, 'url': url,
            'images': list(images), **({'lavka_format': lavka_format} if store == 'lavka' else {}),
            'availability': {'for_delivery': available}, 'catalog_live_verified': True,
            'fetched_at': result.get('fetched_at')}


def register_tools(mcp) -> None:
    @mcp.tool(annotations=READ_ONLY)
    def view_grocery_product_images(store: Store,
                                    product: Annotated[str, Field(min_length=1, max_length=128)],
                                    query: Annotated[str, Field(min_length=1, max_length=200)],
                                    context_id: str = 'home',
                                    lavka_format: Literal['nearby', 'large'] = 'large',
                                    max_images: Annotated[int, Field(ge=1, le=4)] = 3,
                                    source: Literal['http', 'browser_snapshot'] = 'http') -> CallToolResult:
        """Fetch real grocery photographs as MCP images for Lavka, Magnit or Dixy.
        Provide the exact product ID and the same search query that returned it.
        Lavka defaults to large, matching search; pass nearby explicitly for nearby results.
        A fresh first-page search must return that exact ID; another product's photo
        is never substituted. No arbitrary product/image URL input. Public CDN
        images are fetched without account cookies, resized and metadata stripped.
        Kuper, Samokat, Perekrestok, Pyaterochka and Lenta require explicit source=browser_snapshot.
        Use the exact product ID returned by the same fresh captured query.
        This reads no new merchant page.
        Does not prove delivery, stock, composition, quality or authenticity.
        """
        try:
            if type(max_images) is not int or not 1 <= max_images <= 4:
                raise StoreError('INVALID_IMAGE_LIMIT')
            item = card(store, product, context_id, query, lavka_format, source)
            photos, errors = product_media.load_images(store, item['images'], max_images)
            metadata = {'store': store, 'product_id': item['id'], 'name': item['name'],
                        'url': item['url'], 'query': query,
                        **({'lavka_format': lavka_format} if store == 'lavka' else {}),
                        'availability': item['availability'], 'catalog_live_verified': item.get('catalog_live_verified', True),
                        **({key: item[key] for key in ('source', 'source_url', 'captured_at', 'valid_until', 'capture_id', 'snapshot_sha256')} if source == 'browser_snapshot' else {}),
                        'fetched_at': item['fetched_at'], 'photos_returned': len(photos),
                        'errors': errors,
                        'photos': [{key: value for key, value in photo.items() if key != 'data'} for photo in photos],
                        'note': 'Product photographs only; no stock, delivery, composition or authenticity guarantee.'}
            if not photos:
                metadata['error'] = 'NO_VERIFIED_PRODUCT_IMAGES'
            content = [TextContent(type='text', text=json.dumps(metadata, ensure_ascii=False))]
            for photo in photos:
                content.append(TextContent(type='text', text=f"{store}:{item['id']} photo {photo['index']}"))
                content.append(ImageContent(type='image', data=photo['data'], mime_type='image/jpeg'))
            return CallToolResult(content=content, structured_content=metadata, is_error=not bool(photos))
        except Exception as exc:
            code = str(exc)
            safe = code if isinstance(exc, StoreError) and re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', code) else 'GROCERY_MEDIA_FAILED'
            raise ToolError(safe) from None
