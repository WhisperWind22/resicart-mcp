"""Experimental, bounded HTTP/SSR readers for Samokat and Yandex Lavka.

Not native search APIs: search filters items on up to three configured catalogue
pages. No JavaScript execution, background process, retry or browser fallback.
Every returned page must independently confirm the configured address label.
"""
from __future__ import annotations

from .store_proxy import session_options

import json
import math
import os
import re
import stat
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from html.parser import HTMLParser
from http.cookiejar import Cookie
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from . import store_gate

HOSTS = {"samokat": ("samokat.ru", "www.samokat.ru", "web.samokat.ru"),
         "lavka": ("lavka.yandex.ru",)}
MAX_BYTES = 4 * 1024 * 1024
LOCKS = {store: threading.Lock() for store in HOSTS}
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
LAVKA_CATALOG_PATH = r"/supermarket/catalog/grocery(?:/category/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)?)?/?"


class StoreError(ValueError):
    """Value-free status codes: never expose response contents or secrets."""


def normal(text: str) -> str:
    return " ".join(text.casefold().split())


def safe_url(store: str, url: str, *, product: bool = False) -> str:
    if store not in HOSTS or not isinstance(url, str) or len(url) > 2000:
        raise StoreError("DESTINATION_DENIED")
    try:
        u = urlsplit(url)
    except ValueError:
        raise StoreError("DESTINATION_DENIED") from None
    if (u.scheme != "https" or u.netloc not in HOSTS[store] or u.query or u.fragment
            or any(ord(c) < 33 or ord(c) > 126 for c in url)):
        raise StoreError("DESTINATION_DENIED")
    if store == "samokat":
        pattern = r"/product/[A-Za-z0-9_-]+/?" if product else r"/(?:category/[A-Za-z0-9_-]+/?)?"
    else:
        pattern = (r"/(?:[0-9]+/good|catalog/grocery/(?:product|good)|supermarket/good)/[A-Za-z0-9_-]+/?" if product
                   else r"/(?:catalog/grocery(?:/category/[A-Za-z0-9_-]+)?|[0-9]+/category/[A-Za-z0-9_-]+)/?|" + LAVKA_CATALOG_PATH)
    if not re.fullmatch(pattern, u.path):
        raise StoreError("ENDPOINT_DENIED")
    return url


def private_json(path: Path, limit: int) -> dict:
    try:
        for part in (path, *path.parents):
            if part.is_symlink():
                raise StoreError("CONFIG_SYMLINK")
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise StoreError("CONFIG_PERMISSIONS")
        with path.open("rb") as f:
            raw = f.read(limit + 1)
        if len(raw) > limit:
            raise StoreError("CONFIG_TOO_LARGE")
        def unique(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    raise StoreError("CONFIG_DUPLICATE_KEY")
                result[key] = value
            return result
        data = json.loads(raw, object_pairs_hook=unique)
        if not isinstance(data, dict):
            raise StoreError("CONFIG_INVALID")
        return data
    except FileNotFoundError:
        raise StoreError("CONFIG_MISSING") from None
    except (OSError, UnicodeError, RecursionError, json.JSONDecodeError):
        raise StoreError("CONFIG_INVALID") from None


def config_dir() -> Path:
    return Path(os.environ.get("SHOPPING_CONFIG_DIR") or
                str(Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "ozon-mcp"))


def load_profile(store: str, root: Path) -> dict:
    if store not in HOSTS:
        raise StoreError("UNKNOWN_STORE")
    p = private_json(root / f"{store}-profile.json", 32768)
    if set(p) != {"catalog_pages", "expected_location", "location_selector", "price_unit"}:
        raise StoreError("CONFIG_INVALID")
    pages = p["catalog_pages"]
    if not isinstance(pages, list) or not 1 <= len(pages) <= 3:
        raise StoreError("CONFIG_PAGE_LIMIT")
    for url in pages:
        safe_url(store, url)
    expected = p["expected_location"]
    if not isinstance(expected, str) or not 5 <= len(expected.strip()) <= 300:
        raise StoreError("LOCATION_REQUIRED")
    selector = p["location_selector"]
    if (not isinstance(selector, dict) or set(selector) != {"attribute", "value"}
            or selector["attribute"] not in ("id", "data-qa-id", "data-testid", "aria-label")
            or not isinstance(selector["value"], str) or not 1 <= len(selector["value"]) <= 200):
        raise StoreError("LOCATION_RULE_REQUIRED")
    if p["price_unit"] not in ("rub", "minor"):
        raise StoreError("PRICE_UNIT_REQUIRED")
    return p


@dataclass
class Node:
    tag: str
    attrs: dict = field(default_factory=dict)
    parent: Any = None
    children: list = field(default_factory=list)

    def walk(self):
        yield self
        for child in self.children:
            if isinstance(child, Node):
                yield from child.walk()

    def text(self) -> str:
        if self.tag in ("script", "style") or self.attrs.get("aria-hidden") == "true":
            return ""
        return " ".join(c.text() if isinstance(c, Node) else c for c in self.children)


class Document(HTMLParser):
    def __init__(self, html: str):
        super().__init__(convert_charrefs=True)
        self.root = Node("root")
        self.stack = [self.root]
        self.count = 0
        try:
            self.feed(html)
            self.close()
        except (RecursionError, AssertionError):
            raise StoreError("SCHEMA_CHANGED") from None

    def handle_starttag(self, tag, attrs):
        self.count += 1
        if self.count > 30000 or len(self.stack) > 96:
            raise StoreError("HTML_LIMIT")
        node = Node(tag, dict(attrs), self.stack[-1])
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                break

    def handle_data(self, data):
        # Ignore script payloads except the explicit Samokat state container.
        node = self.stack[-1]
        if node.tag not in ("script", "style") or node.attrs.get("id") == "__NEXT_DATA__":
            node.children.append(data)


def verify_location(doc: Document, profile: dict) -> dict:
    selector = profile["location_selector"]
    found = [n for n in doc.root.walk() if n.attrs.get(selector["attribute"]) == selector["value"]]
    if len(found) != 1 or not found[0].text().strip():
        raise StoreError("LOCATION_UNVERIFIED")
    if normal(found[0].text()) != normal(profile["expected_location"]):
        raise StoreError("LOCATION_MISMATCH")
    # Do not send the address to cloud agents. A label is not proof of stock or delivery ETA.
    return {"status": "matched", "scope": "address_label", "source": "same_http_response",
            "warehouse_verified": False, "delivery_eta_verified": False}


def amount(value: Any, unit: str) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)) or len(str(value)) > 64:
        return None
    try:
        number = Decimal(str(value).replace(" ", "").replace("\xa0", "").replace("\u202f", "").replace(",", "."))
        if unit == "minor":
            number /= 100
        if not number.is_finite() or not 0 <= number <= 10000000 or number.as_tuple().exponent < -2:
            return None
        return format(number, ".2f")
    except InvalidOperation:
        return None


def samokat_items(doc: Document, origin: str, unit: str) -> list[dict]:
    states = [n for n in doc.root.walk() if n.tag == "script" and n.attrs.get("id") == "__NEXT_DATA__"]
    if len(states) != 1:
        raise StoreError("SCHEMA_CHANGED_OR_JS_REQUIRED")
    try:
        data = json.loads("".join(c for c in states[0].children if isinstance(c, str)))
        entities = data["props"]["pageProps"]["initialState"]["products"]["entities"]
        if not isinstance(entities, dict) or len(entities) > 5000:
            raise StoreError("SCHEMA_CHANGED")
        items = []
        for sku, p in entities.items():
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,150}", sku) or not isinstance(p, dict):
                raise StoreError("SCHEMA_CHANGED")
            name = p.get("name")
            if not isinstance(name, str) or not name.strip():
                raise StoreError("SCHEMA_CHANGED")
            price = amount(p.get("price"), unit)
            if price is None:
                raise StoreError("PRICE_SCHEMA_UNSUPPORTED")
            items.append({"id": sku, "name": name[:500], "price": {"amount": price, "currency": "RUB", "basis": "storefront"},
                          "url": origin + "/product/" + sku + "/", "available": None})
        return items
    except (KeyError, TypeError, ValueError, RecursionError) as exc:
        if isinstance(exc, StoreError):
            raise
        raise StoreError("SCHEMA_CHANGED") from None


MONEY = re.compile(r"([0-9]+(?:[ \xa0\u202f][0-9]{3})*(?:[,.][0-9]{1,2})?)\s*₽")


def lavka_items(doc: Document, origin: str) -> list[dict]:
    links = [n for n in doc.root.walk() if n.tag == "a" and n.attrs.get("data-type") == "product-card-link"]
    if not links:
        raise StoreError("SCHEMA_CHANGED_OR_JS_REQUIRED")
    items, seen = [], set()
    for link in links:
        href = link.attrs.get("href", "")
        url = safe_url("lavka", origin + href if href.startswith("/") else href, product=True)
        if url in seen:
            continue
        seen.add(url)
        name = " ".join(link.text().replace("\u00ad", "").split())
        price_text = None
        container = link.parent
        for _ in range(8):
            if container is None:
                break
            descendants = list(container.walk())
            if sum(n.tag == "a" and n.attrs.get("data-type") == "product-card-link" for n in descendants) != 1:
                break
            prices = [n.text() for n in descendants if n.tag == "span" and n.attrs.get("role") == "text"
                      and n.attrs.get("aria-hidden") != "true" and MONEY.search(n.text())]
            if prices:
                price_text = prices[0]
                break
            container = container.parent
        if not name or price_text is None:
            raise StoreError("SCHEMA_CHANGED")
        values = MONEY.findall(price_text)
        if len(values) > 2 or (len(values) == 2 and "вместо обычной цены" not in normal(price_text)):
            raise StoreError("PRICE_SCHEMA_UNSUPPORTED")
        price = amount(values[0], "rub")
        if price is None:
            raise StoreError("PRICE_SCHEMA_UNSUPPORTED")
        item = {"id": url.rstrip("/").rsplit("/", 1)[1], "name": name[:500], "url": url,
                "price": {"amount": price, "currency": "RUB", "basis": "storefront"}, "available": None}
        if len(values) == 2:
            item["price"]["before_discount"] = amount(values[1], "rub")
        items.append(item)
    return items


def parse_page(store: str, html: str, url: str, profile: dict) -> tuple[list, dict]:
    if len(html.encode("utf-8")) > MAX_BYTES:
        raise StoreError("RESPONSE_TOO_LARGE")
    doc = Document(html)
    titles = " ".join(n.text() for n in doc.root.walk() if n.tag == "title").casefold()
    if any(marker in titles for marker in ("captcha", "капча", "robot", "робот", "доступ ограничен")):
        raise StoreError("SESSION_BLOCKED")
    location = verify_location(doc, profile)
    u = urlsplit(url)
    origin = f"https://{u.netloc}"
    items = samokat_items(doc, origin, profile["price_unit"]) if store == "samokat" else lavka_items(doc, origin)
    return items, location


def load_session(store: str, root: Path) -> list[Cookie]:
    doc = private_json(root / f"{store}-cookies.json", 512 * 1024)
    until = doc.get("valid_until")
    if (doc.get("store") != store or isinstance(until, bool) or not isinstance(until, (int, float))
            or not math.isfinite(until) or until <= time.time()):
        raise StoreError("SESSION_EXPIRED_OR_WRONG_STORE")
    values = doc.get("cookies")
    if not isinstance(values, list) or not 1 <= len(values) <= 512:
        raise StoreError("SESSION_INVALID")
    result = []
    allowed = {d for h in HOSTS[store] for d in (h, "." + h)}
    for c in values:
        if not isinstance(c, dict) or c.get("domain") not in allowed or "partitionKey" in c:
            raise StoreError("COOKIE_DOMAIN_DENIED")
        name, value, path, expiry = c.get("name"), c.get("value"), c.get("path", "/"), c.get("expires")
        if (not isinstance(name, str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]{1,1024}", name)
                or not isinstance(value, str) or len(value) > 16384
                or any(ord(x) < 32 or ord(x) == 127 for x in value)
                or not isinstance(path, str) or not path.startswith("/") or len(path) > 2048
                or any(ord(x) < 32 or ord(x) == 127 for x in path)
                or isinstance(expiry, bool) or not isinstance(expiry, (int, float)) or not math.isfinite(expiry)
                or any(key in c and type(c[key]) is not bool for key in ("hostOnly", "httpOnly", "secure"))):
            raise StoreError("SESSION_INVALID")
        if expiry <= time.time():
            continue
        result.append(Cookie(0, name, value, None, False, c["domain"], not c.get("hostOnly", True),
                             c["domain"].startswith("."), path, True, True, int(min(expiry, until)), False,
                             None, None, {"HttpOnly": None} if c.get("httpOnly") else {}, False))
    if not result:
        raise StoreError("SESSION_EXPIRED")
    return result


class Reader:
    def __init__(self, store: str, *, root: Path | None = None, session_factory=None):
        self.store, self.root = store, root or config_dir()
        self.profile = load_profile(store, self.root)
        cookies = load_session(store, self.root)
        if session_factory is None:
            try:
                from curl_cffi.requests import Session
            except ImportError:
                raise StoreError("DEPENDENCY_MISSING_CURL_CFFI") from None
            session_factory = lambda: Session(impersonate="chrome", trust_env=False, verify=True, **session_options())
        self.session = session_factory()
        for cookie in cookies:
            self.session.cookies.jar.set_cookie(cookie)
        self.deadline = time.monotonic() + 85
        self.last_request = 0.0

    def close(self):
        self.session.close()

    def page(self, url: str, *, product: bool = False):
        safe_url(self.store, url, product=product)
        store_gate.check(self.store)
        remaining = self.deadline - time.monotonic()
        delay = max(0.0, 1.0 - (time.monotonic() - self.last_request))
        if remaining <= delay:
            raise StoreError("REQUEST_BUDGET_EXCEEDED")
        time.sleep(delay)
        self.last_request = time.monotonic()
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
            response = self.session.request("GET", url, allow_redirects=False, verify=True,
                timeout=min(20, self.deadline - time.monotonic()), content_callback=receive,
                headers={"Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9"})
        except Exception:
            raise StoreError("RESPONSE_TOO_LARGE" if overflow else "HTTP_REQUEST_FAILED") from None
        if overflow:
            raise StoreError("RESPONSE_TOO_LARGE")
        if response.status_code in (401, 403, 429) or 300 <= response.status_code < 400:
            store_gate.refuse(self.store, f"HTTP_{response.status_code}", response.headers.get("retry-after"))
            raise StoreError("SESSION_BLOCKED_OR_REDIRECTED")
        if response.status_code == 404:
            raise StoreError("PAGE_NOT_FOUND")
        if response.status_code != 200:
            raise StoreError("UPSTREAM_ERROR")
        if "text/html" not in response.headers.get("content-type", "").lower():
            raise StoreError("UNSUPPORTED_CONTENT_TYPE")
        try:
            html = body.decode("utf-8")
        except UnicodeError:
            raise StoreError("INVALID_RESPONSE_ENCODING") from None
        if store_gate.is_challenge(html):
            store_gate.refuse(self.store, "CHALLENGE")
            raise StoreError("CHALLENGE_REQUIRED")
        return parse_page(self.store, html, url, self.profile)


def search_catalog(store: str, query: str, limit: int = 20, *, root: Path | None = None, session_factory=None) -> dict:
    if store not in HOSTS or not isinstance(query, str) or not 1 <= len(query.strip()) <= 200:
        raise StoreError("INVALID_QUERY")
    if type(limit) is not int or not 1 <= limit <= 100:
        raise StoreError("INVALID_LIMIT")
    if not LOCKS[store].acquire(timeout=3):
        raise StoreError("STORE_BUSY")
    reader = None
    try:
        reader = Reader(store, root=root, session_factory=session_factory)
        found, seen, scanned = [], set(), 0
        words = normal(query).split()
        for url in reader.profile["catalog_pages"]:
            items, location = reader.page(url)
            scanned += 1
            for item in items:
                if item["id"] not in seen and all(word in normal(item["name"]) for word in words):
                    seen.add(item["id"])
                    if len(found) < limit:
                        found.append(item)
        return {"store": store, "query": query, "items": found, "returned": len(found),
                "support": "experimental_http_ssr", "complete": False,
                "search_scope": "configured_catalog_pages_name_match", "pages_fetched": scanned,
                "matches_on_scanned_pages": len(seen), "location": location,
                "fetched_at": datetime.now(timezone.utc).isoformat(),
                "warning": "Not global store search. Stock, exact warehouse and delivery time are not verified. Prices and promotions may differ from your signed-in browser and checkout; browser price equality is not verified."}
    finally:
        if reader is not None:
            reader.close()
        LOCKS[store].release()


def store_status(store: str, *, root: Path | None = None) -> dict:
    if store not in HOSTS:
        raise StoreError("UNKNOWN_STORE")
    root = root or config_dir()
    try:
        profile = load_profile(store, root)
        cookies = load_session(store, root)
        return {"store": store, "configured": True, "catalog_pages": len(profile["catalog_pages"]),
                "cookies_present": bool(cookies), "live_verified": False, "support": "experimental_http_ssr",
                "gate": store_gate.status(store)}
    except StoreError as exc:
        return {"store": store, "configured": False, "error": str(exc), "live_verified": False}


def main() -> int:
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("store", choices=tuple(HOSTS))
    parser.add_argument("--status", action="store_true", help="Inspect local configuration without network")
    parser.add_argument("--query", default="молоко", help="Name words to match on configured pages")
    args = parser.parse_args()
    try:
        result = store_status(args.store) if args.status else search_catalog(args.store, args.query)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result.get("configured", True) else 1
    except StoreError as exc:
        print(json.dumps({"store": args.store, "error": str(exc)}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
