"""Explicit, anonymous VkusVill catalogue. No browser references or shopping state."""
from __future__ import annotations

from typing import Annotated, Any

from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from . import vkusvill_transport as transport
from .vkusvill_fields import MAX_PRODUCT_ID, product


async def _catalog(tool: str, arguments: dict) -> dict:
    try:
        data = await transport.fetch(tool, arguments)
    except transport.VkusvillError as exc:
        raise ToolError(str(exc)) from None
    meta = data.get('meta')
    if not isinstance(meta, dict) or meta.get('personalized') is not False:
        raise ToolError('VKUSVILL_GUEST_CONTEXT_UNVERIFIED')
    return data


def _item(row: dict, *, details: bool, include_composition: bool = False) -> dict:
    if not isinstance(row, dict):
        raise ToolError('VKUSVILL_INVALID_RESPONSE')
    try:
        return product(row, details=details, include_composition=include_composition)
    except ValueError:
        raise ToolError('VKUSVILL_INVALID_RESPONSE') from None


def _result(**fields) -> dict:
    return {'source': 'vkusvill_public_mcp', 'personalized': False,
            'note': 'Публичный каталог. Адрес, наличие, доставка и цена на кассе не проверены. '
                    'weight — масса из каталога, не объём и не подтверждение фасовки. '
                    'Скидки могут требовать карту. Сохраняйте условия из поиска, даже если их нет в карточке.',
            **fields}


def register_tools(mcp, read_only: ToolAnnotations) -> None:
    @mcp.tool(annotations=read_only, structured_output=True)
    async def search_vkusvill_catalog(query: Annotated[str, Field(min_length=1, max_length=255, strict=True)],
                                      limit: Annotated[int, Field(ge=1, le=10, strict=True)] = 5,
                                      page: Annotated[int, Field(ge=1, le=99999, strict=True)] = 1,
                                      include_composition: Annotated[bool, Field(strict=True)] = False) -> dict[str, Any]:
        """Send only a product query and pagination to VkusVill's public MCP, without login or Chrome.
        Do not send addresses or personal data. Not a fallback for browser search. Keep price conditions;
        results are not stock checks or inputs to browser order quotes. Use the returned id for details.
        Opt in to merchant ingredients, allergen statements and nutrition from search. Missing allergen
        statements do not mean allergen-free, even without a properties_incomplete flag.
        """
        query = query.strip()
        if not query or not query.isprintable():
            raise ToolError('INVALID_QUERY')
        data = await _catalog('vkusvill_products_search', {'q': query, 'limit': limit, 'page': page, 'mode': 'full'})
        meta, rows = data['meta'], data.get('items')
        if (not isinstance(rows, list) or len(rows) > limit or meta.get('q') != query
                or meta.get('page') != page or meta.get('limit') != limit
                or type(meta.get('has_more')) is not bool):
            raise ToolError('VKUSVILL_INVALID_RESPONSE')
        return _result(items=[_item(row, details=False, include_composition=include_composition) for row in rows],
                       page=page, limit=limit, has_more=meta['has_more'])

    @mcp.tool(annotations=read_only, structured_output=True)
    async def get_vkusvill_product(
        product_id: Annotated[int, Field(ge=1, le=MAX_PRODUCT_ID, strict=True)],
    ) -> dict[str, Any]:
        """Read one public VkusVill MCP product by numeric id without Chrome or login.
        Ingredients and nutrition are merchant data, not medical guarantees. A missing discount condition
        does not override search terms. No stock, order or delivery verification.
        """
        data = await _catalog('vkusvill_product_details', {'id': product_id})
        if data.get('id') != product_id:
            raise ToolError('VKUSVILL_INVALID_RESPONSE')
        return _result(product=_item(data, details=True))
