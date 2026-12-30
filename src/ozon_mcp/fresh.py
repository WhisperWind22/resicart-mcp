"""Dedicated Fresh reads: native channel, selected courier and per-offer stock.

Do not route these requests through the generic, operator-mapped store adapter.
The Ozon session and its cookie/redirect restrictions are shared with normal Ozon.
"""
from __future__ import annotations

import os
import re
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from . import courier, http_transport, parse
from .client import OzonError

MAX_OFFER_CHECKS = 8
ROOT = "/category/supermarket-25000/"


def enabled(context_id="home") -> bool:
    return context_id == "home" and os.environ.get("OZON_FRESH_ENABLED") == "1"


def status(context_id="home") -> dict:
    destination = courier.configuration_status()
    ready = enabled(context_id) and destination["configured"]
    ready = ready and Path(os.environ.get("OZON_COOKIE_FILE", "")).is_file()
    return {"store": "ozon_fresh", "context_id": context_id, "configured": bool(ready),
            "live_verified": False, "adapter": "ozon_fresh_native",
            "error": None if ready else destination["error"] or "FRESH_LOCAL_CONFIGURATION_REQUIRED"}


def _client(context_id):
    if not status(context_id)["configured"]:
        raise OzonError("FRESH_LOCAL_CONFIGURATION_REQUIRED: enable Fresh with a private courier address and Ozon session")
    from .server import client
    return client()


def verify_channel(data: dict) -> None:
    url = urlsplit((data.get("pageInfo") or {}).get("url") or "")
    if (url.scheme not in ("", "https") or url.netloc not in ("", "www.ozon.ru")
            or not url.path.startswith("/category/supermarket-")
            or parse_qs(url.query).get("miniapp") != ["supermarket"]):
        raise OzonError("FRESH_CHANNEL_UNVERIFIED: response left the native Fresh category")
    contexts = [w.get("context") for w in parse.widgets(data, "searchBarDesktop")]
    for context in contexts:
        if not isinstance(context, dict) or context.get("contextTitle", "").casefold() != "ozon fresh":
            continue
        link = urlsplit(context.get("link") or "")
        if (not link.scheme and not link.netloc and link.path == ROOT
                and parse_qs(link.query) == {"miniapp": ["supermarket"], "text": ["{value}"]}):
            return
    raise OzonError("FRESH_CHANNEL_UNVERIFIED: native Fresh search context is missing")


def fresh_offer(raw: dict, item: dict, maximum: int | None) -> dict | None:
    """Require the actual Fresh cart affordance, not its name, logo or brand."""
    for key, parsed_key in (("ozonButton", "delivery"), ("expressButton", "express_delivery")):
        button = (raw.get("multiButton") or {}).get(key) or {}
        body = button.get("addToCart") or {}
        action_button = body.get("actionButton") or {}
        if (button.get("type") != "addToCart"
                or (action_button.get("common") or {}).get("testInfo", {}).get("automatizationId") != "freshAddToCart"
                or body.get("theme", {}).get("styleWrapper", {}).get("style") != "DEFAULT_FRESH"):
            continue
        action = (action_button.get("common") or {}).get("action") or {}
        params = action.get("params") or {}
        schema = params.get("selectedDeliverySchema")
        quantity = (body.get("quantityButton") or {}).get("maxItems")
        if (str(body.get("skuId")) != str(item["sku"]) or action.get("id") != "addToCart"
                or str(params.get("id")) != str(item["sku"])
                or not isinstance(schema, str) or not schema.isascii() or not schema.isdigit()
                or type(quantity) is not int or quantity < 0):
            raise OzonError("FRESH_OFFER_SCHEMA_CHANGED: inconsistent Fresh offer identity")
        estimate = item.get(parsed_key) or {}
        if quantity == 0:
            continue
        if maximum is not None and (type(estimate.get("eta_minutes_max")) is not int
                                    or not 1 <= estimate["eta_minutes_max"] <= maximum):
            continue
        return {"schema": schema, "option": parsed_key, "estimate": estimate, "capacity": quantity}
    return None


def verify_offer(client, item: dict, offer: dict) -> tuple[dict, dict | None]:
    pdp = client.product(item["sku"])
    details = parse.product(pdp, client.today())
    if str(details.get("sku")) != str(item["sku"]):
        raise OzonError("FRESH_OFFER_MISMATCH: product page returned a different SKU")
    result = {"catalog": None, "for_delivery": None, "displayed_stock": None,
              "basis": "unverified", "reservation": False}
    cart = parse.widget(pdp, "webAddToCart") or {}
    buttons = [cart.get(key) for key in ("firstButton", "secondButton")]
    matches = [b for b in buttons if isinstance(b, dict) and str(b.get("sku")) == str(item["sku"])
               and str(b.get("deliverySchema")) == offer["schema"]]
    if len(matches) != 1:
        return result, None
    button = matches[0]
    stock, minimum = button.get("freeRest"), button.get("minAddToCartQuantity")
    available = (parse.widget(pdp, "webPrice") or {}).get("isAvailable")
    if type(available) is not bool or type(stock) is not int or stock < 0 or type(minimum) is not int or minimum < 1:
        return result, None
    result.update(catalog=available, displayed_stock=stock)
    if not available or stock < minimum:
        result.update(for_delivery=False, basis="matching_fresh_offer_out_of_stock")
        return result, None
    if offer["capacity"] < minimum:
        result.update(for_delivery=False, basis="fresh_purchase_limit_below_minimum")
        return result, None
    action = (button.get("toCart") or {}).get("action") or {}
    if action.get("id") != "addToCart":
        return result, None
    params = action.get("params", {})
    if (not isinstance(params, dict)
            or ("id" in params and str(params["id"]) != str(item["sku"]))
            or ("selectedDeliverySchema" in params and str(params["selectedDeliverySchema"]) != offer["schema"])):
        return result, None
    delivery = parse.delivery(client.delivery(pdp), client.today())
    if not delivery or not isinstance(delivery.get("to"), str):
        return result, None
    region = client.region()
    destination = courier.canonical_address(delivery["to"])
    expected = courier.canonical_address(region["address"])
    city = courier.canonical_address(region["city"])
    if destination != expected and city + " " + destination != expected:
        raise OzonError("FRESH_DELIVERY_ADDRESS_MISMATCH: courier option names another destination")
    options = [o for o in delivery["options"] if o.get("method", "").casefold() == "курьером ozon fresh"]
    if len(options) != 1:
        return result, None
    result.update(for_delivery=True, basis="matching_fresh_offer_stock_and_addressed_courier_option")
    return result, options[0]


def _deadline_consistent(delivery: dict, region: dict, maximum: int) -> bool:
    """Reject explicit PDP contradictions to the tile's minute estimate."""
    upper = delivery.get("eta_minutes_max")
    if upper is not None:
        return type(upper) is int and 1 <= upper <= maximum
    if not delivery.get("date"):
        return False
    now = parse.region_now(region)
    deadline = now + timedelta(minutes=maximum)
    start = date.fromisoformat(delivery["date"])
    end = date.fromisoformat(delivery.get("date_to", delivery["date"]))
    if start < now.date() or end > deadline.date():
        return False
    clocks = re.findall(r"\b([0-9]{1,2}):([0-9]{2})\b", delivery.get("text", ""))
    if clocks:
        # A stated range must fit in full, not just begin before the deadline.
        try:
            last = time(int(clocks[-1][0]), int(clocks[-1][1]))
        except ValueError:
            return False
        if datetime.combine(end, last, now.tzinfo) > deadline:
            return False
    return True


def check(context_id="home") -> dict:
    from .server import ozon_operation
    with ozon_operation(), courier.request_destination():
        c = _client(context_id)
        courier.verify_selection(c)
        verify_channel(c.fresh_search("молоко"))
        return {"store": "ozon_fresh", "context_id": context_id, "configured": True,
                "live_verified": True, "fresh_channel_verified": True, "location": c.region(),
                "stock_verified": False, "reservation": False,
                "note": "Courier destination and Fresh channel checked; per-item delivery stock is checked by search."}


def search(query: str, context_id="home", limit=20, *, available_only=True,
           page=1, offset=0, delivery_max_minutes=None, delivery_address=None, exact_sku=None) -> dict:
    if exact_sku is not None and (not isinstance(exact_sku, str) or not re.fullmatch(r'[1-9][0-9]{0,19}', exact_sku)):
        raise OzonError("INVALID_FRESH_SKU")
    if (not isinstance(query, str) or not 1 <= len(query.strip()) <= 200
            or type(limit) is not int or not 1 <= limit <= 100
            or type(page) is not int or not 1 <= page <= 200
            or type(offset) is not int or not 0 <= offset <= 500 or type(available_only) is not bool):
        raise OzonError("INVALID_FRESH_QUERY")
    if delivery_max_minutes is not None and (type(delivery_max_minutes) is not int or not 1 <= delivery_max_minutes <= 1440):
        raise OzonError("INVALID_DELIVERY_DEADLINE")
    from .server import ozon_operation
    with ozon_operation(), courier.request_destination(delivery_address):
        c = _client(context_id)
        courier.verify_selection(c)
        data = c.fresh_search(query, page)
        verify_channel(data)
        parsed = parse.search_page(data, c.today())
        rows = [row for grid in parse.result_grids(data) for row in grid.get("items", [])]
        if parsed.get("results_error") or "non_found=1" in (parsed.get("effective_url") or ""):
            rows = []  # Recommendations never become Fresh search matches.
        if offset > len(rows):
            raise OzonError("FRESH_CURSOR_INVALID: offset exceeds the current page")
        items, seen = [], set()
        checked = unknown = filtered = 0
        position = offset
        while position < len(rows) and checked < MAX_OFFER_CHECKS and len(items) < limit:
            raw = rows[position]
            position += 1
            item = parse.tile(raw, c.today())
            if exact_sku is not None and str(item.get("sku")) != exact_sku:
                continue
            if item.get("sku") in seen:
                continue
            seen.add(item.get("sku"))
            offer = fresh_offer(raw, item, delivery_max_minutes)
            if offer is None:
                filtered += 1
                continue
            checked += 1
            availability, delivery = verify_offer(c, item, offer)
            if availability["for_delivery"] is None:
                unknown += 1
            if delivery_max_minutes is not None and (delivery is None or not _deadline_consistent(
                delivery, c.region(), delivery_max_minutes
            )):
                filtered += 1
                continue
            if available_only and availability["for_delivery"] is not True:
                continue
            item.update(availability=availability, fresh_channel_verified=True,
                        delivery_schema=offer["schema"], fresh_courier_delivery=delivery)
            if delivery_max_minutes is not None:
                item["delivery_filter_match"] = {"option": offer["option"], **offer["estimate"]}
            items.append(item)
        next_page = page if position < len(rows) else page + 1 if page < 200 and parsed["has_next_link"] and rows else None
        return {"store": "ozon_fresh", "context_id": context_id, "query": query,
                "location": c.region(), "fresh_channel_verified": True, "live_verified": True,
                "items": items, "returned": len(items), "available_only": available_only,
                "delivery_max_minutes": delivery_max_minutes, "page": page, "offset": offset,
                "next_page": next_page, "next_offset": position if next_page == page else 0,
                "offers_checked": checked, "availability_unknown": unknown, "filtered_before_stock_check": filtered,
                "complete": False, "search_scope": "native_ozon_fresh_search",
                "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "warning": "Live storefront stock and delivery estimates, not a reservation or an arrival guarantee. Continue with next_page and next_offset."}
