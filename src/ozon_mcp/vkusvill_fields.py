"""Public product fields from the official VkusVill MCP."""

import re
from html import unescape
from math import isfinite

MAX_PRODUCT_ID = 2**53 - 1
_GOODS_URL = re.compile(
    r"https://vkusvill\.ru/goods/[a-z0-9]+(?:-[a-z0-9]+)*-([1-9][0-9]*)/"
)
_BR = re.compile(r"<br\s*/?\s*>", re.IGNORECASE)
_TAG = re.compile(r"</?[a-z][^<>]*>", re.IGNORECASE)
_COMPOSITION_PROPERTIES = {
    "состав",
    "аллергены",
    "аллергены по производителям",
    "кбжу",
    "пищевая и энергетическая ценность в 100 г",
}
_PUBLIC_PROPERTIES = _COMPOSITION_PROPERTIES | {
    "срок годности",
    "условия хранения по производителю",
    "страна производства",
    "информация на этикетке может незначительно отличаться",
}
_MAX_SOURCE_PROPERTIES = 128
_MAX_PROPERTIES = 32
_MAX_PROPERTY_TEXT = 8192
_MAX_TOTAL_PROPERTY_TEXT = 32768


def _text(value: object, *, multiline: bool = False) -> str:
    if not isinstance(value, str):
        return ""
    value = _TAG.sub("", _BR.sub("\n", unescape(value)))
    if multiline:
        return "\n".join(
            line for part in value.splitlines()
            if (line := " ".join(part.split()))
        )
    return " ".join(value.split())


def _number(value: object) -> int | float | None:
    if type(value) is int or (type(value) is float and isfinite(value)):
        return value
    return None


def product(row: dict, *, details: bool, include_composition: bool = False) -> dict:
    """Normalize a public product without asserting its price is unconditional.

    ``price.current`` is the reported offer, even without discount information.
    The source weight is informational, not a package quantity.
    """
    product_id = row.get("id")
    name = _text(row.get("name"))
    if type(product_id) is not int or not 1 <= product_id <= MAX_PRODUCT_ID or not name:
        raise ValueError("Expected a positive integer id and a non-empty name")
    result = {"id": product_id, "name": name}

    url = row.get("url")
    if isinstance(url, str) and len(url) <= 512:
        match = _GOODS_URL.fullmatch(url)
        if match and int(match[1]) == product_id:
            result["url"] = url

    price = row.get("price")
    if isinstance(price, dict) and price.get("currency") == "RUB":
        current = _number(price.get("current"))
        info = price.get("discount_info")
        old = _number(price.get("old"))
        percent = _number(price.get("discount_percent"))
        if (current is not None and current > 0
                and (price.get("old") is None or (old is not None and old > 0))
                and (price.get("discount_percent") is None or (percent is not None and 0 <= percent <= 100))
                and (info is None or isinstance(info, str))):
            result["price"] = {
                "current": current,
                "currency": "RUB",
                "old": old,
                "discount_percent": percent,
                "discount_info": _text(info, multiline=True) or None,
            }
    if unit := _text(row.get("unit")):
        result["unit"] = unit
    weight = row.get("weight")
    if isinstance(weight, dict):
        value, unit = _number(weight.get("value")), _text(weight.get("unit"))
        if value is not None and value > 0 and unit:
            result["weight"] = {"value": value, "unit": unit}

    if details or include_composition:
        properties, incomplete = _properties(row.get("properties"), composition_only=not details)
        result["properties"] = properties
        if incomplete:
            result["properties_incomplete"] = True
    return result


def _properties(
    source: object, *, composition_only: bool = False, normalized: bool = False,
) -> tuple[list[dict[str, str]], bool]:
    if not isinstance(source, list):
        return [], composition_only
    allowed = _COMPOSITION_PROPERTIES if composition_only else _PUBLIC_PROPERTIES
    properties: list[dict[str, str]] = []
    incomplete = len(source) > _MAX_SOURCE_PROPERTIES
    remaining = _MAX_TOTAL_PROPERTY_TEXT
    for i in range(min(len(source), _MAX_SOURCE_PROPERTIES)):
        item = source[i]
        raw_name = item.get("name") if isinstance(item, dict) else None
        if not isinstance(raw_name, str) or len(raw_name) > _MAX_PROPERTY_TEXT:
            incomplete |= composition_only
            continue
        name = raw_name if normalized else _text(raw_name)
        if not name:
            incomplete |= composition_only
            continue
        if name.casefold() not in allowed:
            continue
        raw_value = item.get("value")
        # Never show a partial manufacturer warning.
        if (not isinstance(raw_value, str) or len(raw_value) > _MAX_PROPERTY_TEXT
                or len(properties) == _MAX_PROPERTIES):
            incomplete = True
            continue
        value = raw_value if normalized else _text(raw_value, multiline=True)
        size = len(name) + len(value)
        if size > remaining:
            incomplete = True
        elif value:
            properties.append({"name": name, "value": value})
            remaining -= size
        else:
            incomplete |= composition_only
    return properties, incomplete
