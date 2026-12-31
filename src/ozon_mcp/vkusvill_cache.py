"""Short-lived public search observations; one cache per HybridServer."""

import time
from collections import OrderedDict
from copy import deepcopy

from .vkusvill_fields import MAX_PRODUCT_ID, _GOODS_URL, _properties

_TTL = 300
_MAX_ITEMS = 100
_OFFER_FIELDS = {
    "price": ("current", "currency", "old", "discount_percent", "discount_info"),
    "weight": ("value", "unit"),
}


def _url_id(url: object) -> int | None:
    if isinstance(url, str) and len(url) <= 512 and (match := _GOODS_URL.fullmatch(url)):
        return int(match[1])
    return None


def _offer(row: dict, *, include_composition: bool) -> dict:
    item = {key: row[key] for key in ("id", "url", "name")}
    if isinstance(row.get("unit"), str):
        item["unit"] = row["unit"]
    for key, fields in _OFFER_FIELDS.items():
        value = row.get(key)
        if isinstance(value, dict):
            item[key] = {field: value[field] for field in fields
                         if field in value and type(value[field]) in (int, float, str, type(None))}
    if include_composition:
        # The caller supplies normalized search results. Project and bound them again without
        # decoding their text a second time.
        properties, incomplete = _properties(row.get("properties"), composition_only=True, normalized=True)
        item["properties"] = properties
        if incomplete or row.get("properties_incomplete") is True:
            item["properties_incomplete"] = True
    return item


class CatalogCache:
    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._generation = 0
        self._latest = 0
        # Index by SKU to replace renamed URLs; get still requires the exact observed URL.
        self._items: OrderedDict[int, tuple[float, dict]] = OrderedDict()

    def _expire(self, now: float) -> None:
        while self._items and next(iter(self._items.values()))[0] <= now:
            self._items.popitem(last=False)

    def begin(self) -> tuple[int, float]:
        self._generation += 1
        return self._generation, self._clock() + _TTL

    def remember(self, request: tuple[int, float], result: dict, *, include_composition: bool = False) -> None:
        generation, expires = request
        now = self._clock()
        self._expire(now)
        if (generation <= self._latest or expires <= now or result.get("source") != "vkusvill_public_mcp"
                or result.get("personalized") is not False or not isinstance(rows := result.get("items"), list)):
            return

        # An earlier request may finish while a newer one is pending, but not replace it afterward.
        self._latest = generation
        seen = set()
        for row in rows:
            if not isinstance(row, dict):
                continue
            sku = row.get("id")
            if type(sku) is not int or not 1 <= sku <= MAX_PRODUCT_ID:
                continue
            self._items.pop(sku, None)
            if sku in seen:
                continue  # No winner among duplicate offers, even if the first looked usable.
            seen.add(sku)
            if (_url_id(row.get("url")) != sku or not isinstance(row.get("name"), str)
                    or not row["name"]):
                continue
            self._items[sku] = (expires, _offer(row, include_composition=include_composition is True))
            if len(self._items) > _MAX_ITEMS:
                self._items.popitem(last=False)

    def get(self, url: str) -> dict | None:
        self._expire(self._clock())
        sku = _url_id(url)
        entry = self._items.get(sku) if sku is not None else None
        if entry is not None and entry[1]["url"] == url:
            return deepcopy(entry[1])
        return None
