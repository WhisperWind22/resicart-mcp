"""HTTP-only address-bound catalogue reader. Uncalibrated stores fail closed.

All rules live in private, operator-owned configuration. No LLM-supplied URLs,
no browser, no eval, no mutation endpoints, no automatic retries or redirects.
"""
from __future__ import annotations

import math
import re
import threading
import time
from http.cookiejar import Cookie
from pathlib import Path
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

from . import delivery_context as dc
from . import store_gate
from .grocery import (
    LAVKA_CATALOG_PATH,
    Document,
    StoreError,
    amount,
    config_dir,
    lavka_items,
    samokat_items,
)
from .store_proxy import session_options

MAX_BYTES = 4 * 1024 * 1024
SLOTS = threading.BoundedSemaphore(2)
PARAMS = {"q", "query", "text", "search", "page", "limit", "offset", "store_id", "shop_id",
          "retailer_id", "channel", "miniapp", "stores", "retailBrand", "url"}


def build_url(store: str, page: dict, query: str, limit: int) -> str:
    if not isinstance(page, dict) or set(page) != {"url", "params", "format"} or page["format"] not in ("html", "json"):
        raise StoreError("REQUEST_RULE_INVALID")
    url, params = page["url"], page["params"]
    if not isinstance(url, str) or len(url) > 2000 or not isinstance(params, dict) or set(params) - PARAMS:
        raise StoreError("REQUEST_RULE_INVALID")
    try:
        u = urlsplit(url)
    except ValueError:
        raise StoreError("DESTINATION_DENIED") from None
    if u.scheme != "https" or u.fragment or u.query or any(ord(c) < 33 or ord(c) > 126 for c in url):
        raise StoreError("DESTINATION_DENIED")
    public = u.netloc in dc.STORES[store] and bool(re.fullmatch(
        r"/(?:|(?:catalog|category|product|search)(?:/[A-Za-z0-9_-]+)*/?|[0-9]+/(?:category|good)/[A-Za-z0-9_-]+/?)", u.path))
    lavka_catalog = store == "lavka" and u.netloc in dc.STORES[store] and bool(re.fullmatch(LAVKA_CATALOG_PATH, u.path))
    if lavka_catalog and params:
        raise StoreError("ENDPOINT_NOT_REVIEWED")
    lenta = store == "lenta" and u.netloc == "integration.api.lenta.com" and u.path in (
        "/v1/stores", "/catalog/v1/items")
    composer = store == "ozon_fresh" and u.netloc == "www.ozon.ru" and u.path == "/api/composer-api.bx/page/json/v2"
    if not (public or lavka_catalog or lenta or composer):
        raise StoreError("ENDPOINT_NOT_REVIEWED")
    expanded = {}
    for key, value in params.items():
        if not isinstance(value, str) or len(value) > 3000 or any(ord(c) < 32 for c in value):
            raise StoreError("REQUEST_RULE_INVALID")
        # An inner composer URL needs its own escaping before outer query encoding.
        value = value.replace("{query}", quote(query, safe="") if key == "url" else query).replace("{limit}", str(limit))
        if "{" in value or "}" in value:
            raise StoreError("REQUEST_RULE_INVALID")
        expanded[key] = value
    if composer:
        if set(expanded) != {"url"}:
            raise StoreError("ENDPOINT_NOT_REVIEWED")
        inner = urlsplit(expanded["url"])
        if (inner.netloc or inner.scheme or inner.fragment or not re.fullmatch(
                r"/(?:search|category/[A-Za-z0-9_-]+)/?", inner.path)):
            raise StoreError("ENDPOINT_NOT_REVIEWED")
        pairs = parse_qsl(inner.query, strict_parsing=True, max_num_fields=20)
        if len(dict(pairs)) != len(pairs) or set(dict(pairs)) - {"text", "miniapp", "page", "sorting", "from_global", "deny_category_prediction"}:
            raise StoreError("ENDPOINT_NOT_REVIEWED")
    elif "url" in expanded:
        raise StoreError("ENDPOINT_NOT_REVIEWED")
    return url + ("?" + urlencode(expanded) if expanded else "")


def cookie_jar(ctx: dc.Context, jar) -> None:
    allowed = {d for host in dc.STORES[ctx.store] for d in (host, "." + host)}
    values = ctx.session["cookies"]
    if not 1 <= len(values) <= 512:
        raise StoreError("SESSION_INVALID")
    until = ctx.session.get("valid_until")
    if type(until) not in (int, float) or not time.time() < until <= time.time() + 604800:
        raise StoreError("SESSION_INVALID")
    live = 0
    for c in values:
        if not isinstance(c, dict) or c.get("domain") not in allowed or "partitionKey" in c:
            raise StoreError("COOKIE_DOMAIN_DENIED")
        name, value, path = c.get("name"), c.get("value"), c.get("path", "/")
        session, expiry = c.get("session", False), c.get("expires")
        if (not isinstance(name, str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]{1,1024}", name)
                or not isinstance(value, str) or len(value) > 16384 or any(ord(c) < 32 or ord(c) == 127 for c in value)
                or not isinstance(path, str) or not path.startswith("/") or len(path) > 2048
                or any(ord(c) < 32 or ord(c) == 127 for c in path)
                or type(session) is not bool
                or (session and ("expires" not in c or expiry is not None or until > time.time() + 3600))
                or (not session and (type(expiry) not in (int, float) or not math.isfinite(expiry) or expiry <= 0))
                or any(k in c and type(c[k]) is not bool for k in ("hostOnly", "httpOnly", "secure"))):
            raise StoreError("SESSION_INVALID")
        if not session and min(expiry, until) <= time.time():
            continue
        live += 1
        jar.set_cookie(Cookie(0, name, value, None, False, c["domain"], not c.get("hostOnly", True),
                              c["domain"].startswith("."), path, True, c.get("secure", True),
                              None if session else int(min(expiry, until)), session,
                              None, None, {"HttpOnly": None} if c.get("httpOnly") else {}, False))
    if not live:
        raise StoreError("SESSION_EXPIRED")


def documents(raw: str, page: dict, profile: dict):
    if page["format"] == "json":
        return dc.strict_json(raw), None
    doc = Document(raw)
    title = " ".join(n.text() for n in doc.root.walk() if n.tag == "title").casefold()
    if any(x in title for x in ("captcha", "капча", "robot", "робот", "доступ ограничен")):
        raise StoreError("SESSION_BLOCKED")
    script_id = profile.get("script_id")
    data = None
    if script_id is not None:
        # Document deliberately retains only __NEXT_DATA__; do not execute arbitrary JS.
        if script_id != "__NEXT_DATA__":
            raise StoreError("SCRIPT_FORMAT_NOT_SUPPORTED")
        matches = [n for n in doc.root.walk() if n.tag == "script" and n.attrs.get("id") == script_id]
        if len(matches) != 1:
            raise StoreError("SCHEMA_CHANGED_OR_JS_REQUIRED")
        data = dc.strict_json("".join(x for x in matches[0].children if isinstance(x, str)))
    return data, doc


def mapped_items(data, profile: dict) -> list:
    mapping = profile.get("products")
    required = {"items", "id", "name", "price"}
    if not isinstance(mapping, dict) or not required <= set(mapping) or set(mapping) - (required | {"available", "quantity", "fulfillment_id"}):
        raise StoreError("PRODUCT_RULES_REQUIRED")
    rows = dc.pointer(data, mapping["items"])
    if not isinstance(rows, list) or len(rows) > 5000:
        raise StoreError("PRODUCT_SCHEMA_CHANGED")
    items = []
    for row in rows:
        sku, name, price = (dc.pointer(row, mapping[k]) for k in ("id", "name", "price"))
        if type(sku) not in (str, int) or not isinstance(name, str) or not 1 <= len(name) <= 500:
            raise StoreError("PRODUCT_SCHEMA_CHANGED")
        price = amount(price, profile["price_unit"])
        if price is None:
            raise StoreError("PRICE_SCHEMA_UNSUPPORTED")
        available = dc.pointer(row, mapping["available"]) if "available" in mapping else None
        quantity = dc.pointer(row, mapping["quantity"]) if "quantity" in mapping else None
        if available is dc.MISSING:
            available = None
        if quantity is dc.MISSING:
            quantity = None
        if type(available) is not bool and available is not None:
            raise StoreError("AVAILABILITY_SCHEMA_CHANGED")
        if quantity is not None:
            if type(quantity) not in (int, float) or not 0 <= quantity < 10000000:
                raise StoreError("AVAILABILITY_SCHEMA_CHANGED")
            if available is not None and available != (quantity > 0):
                raise StoreError("AVAILABILITY_CONFLICT")
            available = quantity > 0
        if "fulfillment_id" in mapping:
            actual = dc.pointer(row, mapping["fulfillment_id"])
            if type(actual) is int:
                actual = str(actual)
            if actual != profile["expected"].get("fulfillment_id"):
                raise StoreError("PRODUCT_FULFILLMENT_MISMATCH")
        items.append({"id": str(sku), "name": name, "price": {"amount": price, "currency": "RUB", "basis": "storefront"},
                      "available": available})
    return items


def page_items(ctx, data, doc, url):
    parser = ctx.profile["parser"]
    origin = "https://" + urlsplit(url).netloc
    if parser == "mapped_json":
        return mapped_items(data, ctx.profile)
    if parser == "samokat":
        return samokat_items(doc, origin, ctx.profile["price_unit"])
    if parser == "lavka":
        return lavka_items(doc, origin)
    from . import parse
    if not isinstance(data, dict):
        raise StoreError("PRODUCT_SCHEMA_CHANGED")
    result = parse.search_page(data, parse.region_today(parse.location(data)))
    # A returned category or city is not Fresh membership. Channel was checked separately.
    return [{"id": str(i["sku"]), "name": i["name"], "prices": {k: v for k, v in i.items() if k.startswith("price_")},
             "url": i.get("url"), "available": None} for i in result["items"]]


def query_catalog(store: str, query: str, context_id="home", limit=20, *, available_only=False,
                  verify_only=False, root: Path | None = None, session_factory=None) -> dict:
    if not isinstance(query, str) or not 1 <= len(query.strip()) <= 200 or type(limit) is not int or not 1 <= limit <= 100:
        raise StoreError("INVALID_QUERY")
    if type(available_only) is not bool or type(verify_only) is not bool:
        raise StoreError("INVALID_FLAGS")
    started = time.monotonic()
    ctx = dc.load_context(root or config_dir(), store, context_id)
    requests = [(p, build_url(store, p, query, limit)) for p in ctx.profile["pages"]]
    if not SLOTS.acquire(timeout=2):
        raise StoreError("BUSY")
    session = None
    try:
        if session_factory is None:
            from curl_cffi.requests import Session
            session_factory = lambda: Session(impersonate="chrome", trust_env=False, verify=True, **session_options())
        session = session_factory()
        cookie_jar(ctx, session.cookies.jar)
        items, seen, identities = [], set(), []
        total_matches = unverified_matches = 0
        for index, (page, url) in enumerate(requests):
            ctx.assert_unchanged()
            store_gate.check(store)
            remaining = 60 - (time.monotonic() - started)
            if remaining <= 1:
                raise StoreError("REQUEST_BUDGET_EXCEEDED")
            if index:
                time.sleep(1)
            body = bytearray()
            overflow = False
            def receive(chunk):
                nonlocal overflow
                if len(body) + len(chunk) > MAX_BYTES:
                    overflow = True
                    return 0xFFFFFFFF
                body.extend(chunk)
                return len(chunk)
            try:
                response = session.request("GET", url, allow_redirects=False, verify=True,
                    timeout=min(20, remaining - 1), content_callback=receive,
                    headers={"Accept": "application/json" if page["format"] == "json" else "text/html"})
            except Exception:
                raise StoreError("RESPONSE_TOO_LARGE" if overflow else "HTTP_REQUEST_FAILED") from None
            if overflow:
                raise StoreError("RESPONSE_TOO_LARGE")
            if response.status_code in (401, 403, 429) or 300 <= response.status_code < 400:
                store_gate.refuse(store, f"HTTP_{response.status_code}", response.headers.get("retry-after"))
                raise StoreError("SESSION_BLOCKED_OR_REDIRECTED")
            if response.status_code != 200:
                raise StoreError("UPSTREAM_ERROR")
            expected_type = "application/json" if page["format"] == "json" else "text/html"
            if expected_type not in response.headers.get("content-type", "").lower():
                raise StoreError("UNSUPPORTED_CONTENT_TYPE")
            try:
                text = body.decode("utf-8")
                if store_gate.is_challenge(text):
                    store_gate.refuse(store, "CHALLENGE")
                    raise StoreError("CHALLENGE_REQUIRED")
                data, doc = documents(text, page, ctx.profile)
            except UnicodeError:
                raise StoreError("INVALID_RESPONSE_ENCODING") from None
            location, identity = dc.verify(ctx, data, doc)
            if identities and identity != identities[0]:
                raise StoreError("CONTEXT_CHANGED_BETWEEN_PAGES")
            identities.append(identity)
            if verify_only:
                continue
            for item in page_items(ctx, data, doc, url):
                if not all(word in item["name"].casefold() for word in query.casefold().split()):
                    continue
                if item["id"] in seen:
                    continue
                seen.add(item["id"])
                item["availability"] = dc.availability(item.pop("available", None), location)
                total_matches += 1
                if item["availability"]["for_delivery"] is None:
                    unverified_matches += 1
                if available_only and item["availability"]["for_delivery"] is not True:
                    continue
                if len(items) < limit:
                    items.append(item)
            ctx.assert_unchanged()
        ctx.assert_unchanged()
        return {"store": store, "context_id": context_id, "location": location,
                "items": items, "returned": len(items), "matches_on_scanned_pages": total_matches, "unverified_matches": unverified_matches,
                "complete": False, "pages_fetched": len(requests),
                "search_scope": "configured_pages_name_match", "available_only": available_only,
                "warning": "No reservation. Missing/filtered results do not prove store-wide absence."}
    except ImportError:
        raise StoreError("DEPENDENCY_MISSING") from None
    finally:
        if session is not None:
            session.close()
        SLOTS.release()


def status(store: str, context_id="home", *, root=None) -> dict:
    try:
        ctx = dc.load_context(root or config_dir(), store, context_id)
        for page in ctx.profile["pages"]:
            build_url(store, page, "probe", 1)
        return {"store": store, "context_id": context_id, "configured": True, "live_verified": False, "gate": store_gate.status(store)}
    except StoreError as exc:
        return {"store": store, "context_id": context_id, "configured": False, "live_verified": False, "error": str(exc)}
