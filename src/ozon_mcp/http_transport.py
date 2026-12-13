"""Experimental HTTP-only transport for SZhukovWork/ozon-mcp.

Compatibility names Browser / BrowserThread do NOT launch a browser. The only
network backend is curl_cffi. A blocked session is an error, never an invitation
to run Chromium or repeatedly retry. No arbitrary URL tool is exposed.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
from http.cookiejar import Cookie, parse_ns_headers
from pathlib import Path
from typing import Any, Callable, TypeVar
from urllib.parse import parse_qsl, quote, urljoin, urlsplit

from .filters import FACET_KEYS
from .cooldown_reset import generation as reset_generation

SITE = "https://www.ozon.ru"
API = SITE + "/api/composer-api.bx/page/json/v2?url="
FRESH_SEARCH_PATH = "/category/supermarket-25000/"
SOURCE_SHA256 = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
ADDRESSBOOK_URL = SITE + "/api/entrypoint-api.bx/page/json/v2?url=%2Fmodal%2Faddressbook%3Fset_sm%3D1%26page_changed%3Dtrue"
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_COOKIE_FILE_BYTES = 512 * 1024
MAX_BODY_BYTES = 64 * 1024
REGION_TTL_SECONDS = 60.0
OZON_PARTITION_KEY = {"topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": False}
CATEGORY_PATH = r"/category/[a-z0-9][a-z0-9-]*-[0-9]+/(?:[a-z0-9][a-z0-9-]*-(?P<brand_id>[0-9]{1,12})/)?"
T = TypeVar("T")
_OPERATION_DEADLINE: ContextVar[float | None] = ContextVar("ozon_operation_deadline", default=None)


class BrowserError(RuntimeError):
    """Sanitized transport/configuration error (legacy interface name)."""


class ChallengeFailed(BrowserError):
    """The site requires a browser/session that this backend cannot provide."""


@contextmanager
def request_budget(seconds: float = 90):
    """Bound a tool operation without sharing its deadline with other contexts."""
    if isinstance(seconds, bool) or not math.isfinite(seconds) or not 0 < seconds <= 90:
        raise BrowserError("CONFIG_INVALID: request budget must be between 0 and 90 seconds")
    deadline = time.monotonic() + seconds
    previous = _OPERATION_DEADLINE.get()
    token = _OPERATION_DEADLINE.set(min(deadline, previous) if previous is not None else deadline)
    try:
        yield
    finally:
        _OPERATION_DEADLINE.reset(token)


def _remaining_budget() -> float:
    deadline = _OPERATION_DEADLINE.get()
    if deadline is None:
        return math.inf
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise BrowserError("REQUEST_BUDGET_EXCEEDED: no request sent")
    return remaining


def _request_timeout() -> float:
    return min(30, _remaining_budget())


@contextmanager
def request_lock(lock):
    """Include serialized operation waits in the active request budget."""
    if _OPERATION_DEADLINE.get() is None:
        lock.acquire()
    elif not lock.acquire(timeout=_remaining_budget()):
        raise BrowserError("REQUEST_BUDGET_EXCEEDED: no request sent")
    try:
        _remaining_budget()
        yield
    finally:
        lock.release()


@dataclass
class Response:
    status: int
    text: str
    url: str
    redirected: bool = False
    content_type: str = ""

    def json(self) -> Any:
        try:
            return json.loads(self.text)
        except (ValueError, RecursionError):
            return None


def _query(query: str) -> dict[str, str]:
    try:
        entries = parse_qsl(query, keep_blank_values=True, max_num_fields=32,
                            strict_parsing=True)
    except ValueError:
        raise BrowserError("INVALID_URL: malformed query") from None
    if len({k for k, _ in entries}) != len(entries):
        raise BrowserError("INVALID_URL: duplicate query parameters")
    return dict(entries)


def category_brand_id(path: str) -> str | None:
    """Return the brand encoded in a supported public category landing path."""
    match = re.fullmatch(CATEGORY_PATH, path)
    return match.group("brand_id") if match else None


def validate_url(url: str, method: str, body: Any = None) -> None:
    """Allow only the fixed storefront read operations used by upstream client.py."""
    if not isinstance(url, str) or len(url) > 12000 or any(ord(c) < 32 or ord(c) == 127 for c in url):
        raise BrowserError("INVALID_URL")
    try:
        u = urlsplit(url)
    except ValueError:
        raise BrowserError("INVALID_URL") from None
    if u.scheme != "https" or u.netloc != "www.ozon.ru" or u.fragment:
        raise BrowserError("DESTINATION_DENIED: only https://www.ozon.ru is allowed")
    q = _query(u.query)
    if url == ADDRESSBOOK_URL and method == "GET" and body is None:
        return  # Fixed selected-address read, never address edits or caller-supplied IDs.
    if method == "GET" and u.path == "/api/composer-api.bx/page/json/v2":
        if ("url" not in q or not set(q).issubset({"url", "__rr", "page_changed"})
                or ("__rr" in q and not re.fullmatch(r"[1-9]", q["__rr"]))
                or ("page_changed" in q and q["page_changed"] not in ("true", "1"))):
            raise BrowserError("ENDPOINT_DENIED")
        try:
            inner = urlsplit(q["url"])
        except ValueError:
            raise BrowserError("INVALID_URL") from None
        if inner.scheme or inner.netloc or inner.fragment or "%" in inner.path:
            raise BrowserError("ENDPOINT_DENIED")
        paths = (r"/", r"/search/", r"/product/[0-9]+/(?:reviews/)?",
                 r"/modal/(?:aspectsNew|otherOffersFromSellers|web_pdp_lower_price)")
        category = bool(re.fullmatch(CATEGORY_PATH, inner.path))
        if not category and not any(re.fullmatch(p, inner.path) for p in paths):
            raise BrowserError("ENDPOINT_DENIED: not a supported storefront page")
        allowed = {"text", "from_global", "deny_category_prediction", "sorting",
                   "currency_price", "page", "layout_container", "layout_page_index",
                   "reviewsVariantMode", "sort", "from_sku", "product_id"}
        inner_query = _query(inner.query)
        if "miniapp" in inner_query:
            if inner_query["miniapp"] != "supermarket" or not (category or inner.path == "/search/"):
                raise BrowserError("ENDPOINT_DENIED: unsupported miniapp context")
            allowed.add("miniapp")
        fresh_root = inner.path == FRESH_SEARCH_PATH and inner_query.get("miniapp") == "supermarket"
        predicted_brand_search = (inner.path == '/search/' and inner_query.get('brand_was_predicted') == 'true'
                                  and inner_query.get('deny_category_prediction') == 'true'
                                  and q.get('page_changed') in ('true', '1')
                                  and bool(re.fullmatch(r'[0-9]{1,12}', inner_query.get('brand', ''))))
        if predicted_brand_search:
            allowed.add('brand_was_predicted')
        if category or inner.path == "/search/":
            allowed |= FACET_KEYS
            for key in FACET_KEYS & inner_query.keys():
                values = inner_query[key].split(",")
                if (not 1 <= len(values) <= 10 or len(set(values)) != len(values)
                        or any(not re.fullmatch(r"[0-9]{1,12}", value) for value in values)
                        or (key == "delivery" and len(values) != 1)):
                    raise BrowserError("ENDPOINT_DENIED: malformed facet selection")
        if category:
            allowed |= {"__rr", "category_was_predicted"}
            if 'brand_was_predicted' in inner_query:
                if category_brand_id(inner.path) is None or inner_query['brand_was_predicted'] != 'true':
                    raise BrowserError('ENDPOINT_DENIED: unsupported brand prediction marker')
                allowed.add('brand_was_predicted')
            if "__rr" in inner_query and not re.fullmatch(r"[1-9]", inner_query["__rr"]):
                raise BrowserError("ENDPOINT_DENIED: unsupported category markers")
            if not fresh_root and (q.get("page_changed") not in ("true", "1")
                    or inner_query.get("category_was_predicted") != "true"
                    or inner_query.get("deny_category_prediction") != "true"):
                raise BrowserError("ENDPOINT_DENIED: unsupported category markers")
        elif "page_changed" in q and not predicted_brand_search:
            raise BrowserError("ENDPOINT_DENIED: page_changed requires a public category")
        if not set(inner_query).issubset(allowed):
            raise BrowserError("ENDPOINT_DENIED: unsupported page parameters")
        return
    if method == "POST" and u.path == "/api/composer-api.bx/_action/getCatalogFilterValues":
        if q or not isinstance(body, dict) or set(body) != {"baseLink", "key", "isOpened", "pageType"}:
            raise BrowserError("ENDPOINT_DENIED: malformed filter expansion")
        if (not isinstance(body["key"], str) or body["key"] not in FACET_KEYS
                or body["isOpened"] != "true"):
            raise BrowserError("ENDPOINT_DENIED: unsupported filter expansion")
        base = body["baseLink"]
        if (not isinstance(base, str) or len(base) > 12000
                or any(ord(c) < 32 or ord(c) == 127 for c in base)):
            raise BrowserError("ENDPOINT_DENIED: invalid filter context")
        try:
            context = urlsplit(base)
        except ValueError:
            raise BrowserError("ENDPOINT_DENIED: invalid filter context") from None
        category = bool(re.fullmatch(CATEGORY_PATH, context.path))
        if (context.scheme or context.netloc or context.fragment
                or (context.path != "/search/" and not category)
                or body["pageType"] != ("category" if category else "search")):
            raise BrowserError("ENDPOINT_DENIED: invalid filter context")
        validate_url(API + quote(base, safe="") + ("&page_changed=true" if category else ""), "GET")
        return
    if method == "POST" and u.path == "/api/composer-api.bx/widget/json/v2":
        if set(q) == {"widgetStateId"} and q["widgetStateId"]:
            return
    if method == "POST" and u.path == "/api/composer-api.bx/_action/rpGetCommentsByReviewUuid":
        if not q:
            return
    if method == "POST" and u.path == "/api/composer-api.bx/_action/v2/pdpGetButtonTexts":
        if set(q) == {"product_id"} and q["product_id"].isascii() and q["product_id"].isdigit():
            return
    raise BrowserError("ENDPOINT_DENIED: operation is not in the read-only allowlist")


def _redirect_target(url: str, location: str | None, status: int) -> str | None:
    """Allow the observed rr hop or search-to-public-category API GET hop."""
    if (not isinstance(location, str) or len(location) > 12000
            or any(ord(c) < 32 or ord(c) == 127 for c in location)):
        return None
    try:
        validate_url(url, "GET")
        target = urljoin(url, location)
        validate_url(target, "GET")
        before, after = urlsplit(url), urlsplit(target)
        if (before.path != "/api/composer-api.bx/page/json/v2"
                or after.path != before.path):
            return None
        original, redirected = _query(before.query), _query(after.query)
        if status == 307:
            previous_rr = original.pop("__rr", None)
            next_rr = redirected.pop("__rr", None)
            if next_rr is not None and next_rr != previous_rr and original == redirected:
                return target
        elif status == 302:
            source, destination = urlsplit(original["url"]), urlsplit(redirected["url"])
            search_query, category_query = _query(source.query), _query(destination.query)
            fresh_source = (source.path == FRESH_SEARCH_PATH
                            and search_query.get("miniapp") == "supermarket"
                            and bool(search_query.get("text", "").strip()))
            predicted_brand_search = (source.path == '/search/' and destination.path == '/search/'
                                      and category_query.get('brand_was_predicted') == 'true'
                                      and category_query.get('deny_category_prediction') == 'true'
                                      and bool(search_query.get('text', '').strip())
                                      and bool(re.fullmatch(r'[0-9]{1,12}', category_query.get('brand', ''))))
            if ((source.path != "/search/" and not fresh_source)
                    or (not re.fullmatch(CATEGORY_PATH, destination.path) and not predicted_brand_search)
                    or redirected.get("page_changed") not in ("true", "1")
                    or ("__rr" in redirected and redirected["__rr"] != original.get("__rr"))):
                return None
            if search_query.get("deny_category_prediction") == "true":
                return None
            if predicted_brand_search:
                if 'brand' in search_query and search_query['brand'] != category_query['brand']:
                    return None
                if 'brand' not in search_query:
                    category_query.pop('brand')
            path_brand = category_brand_id(destination.path)
            if path_brand is not None and "brand" in search_query:
                if (search_query["brand"] != path_brand
                        or category_query.get("brand", path_brand) != path_brand):
                    return None
                search_query.pop("brand")
                category_query.pop("brand", None)
            for marker in ("__rr", "category_was_predicted", "brand_was_predicted", "deny_category_prediction"):
                search_query.pop(marker, None)
                category_query.pop(marker, None)
            if search_query == category_query:
                return target
        return None
    except (BrowserError, ValueError):
        return None


def _diagnostic_page(url: str) -> str:
    """Unwrap a composer route for metadata only; never log its query values."""
    try:
        u = urlsplit(url)
        if u.netloc == 'www.ozon.ru' and u.path in {
            '/api/composer-api.bx/page/json/v2', '/api/entrypoint-api.bx/page/json/v2'
        }:
            inner = _query(u.query).get('url')
            if isinstance(inner, str) and inner.startswith('/'):
                return urljoin(SITE, inner)
    except (ValueError, BrowserError):
        pass
    return url


def _redirect_parameters(source: str, target: str) -> dict:
    """Names of changed parameters only; values stay out of persistent logs."""
    try:
        before, after = _query(urlsplit(source).query), _query(urlsplit(target).query)
        first = _query(urlsplit(_diagnostic_page(source)).query)
        second = _query(urlsplit(_diagnostic_page(target)).query)
        return {'source_params': sorted(first), 'target_params': sorted(second),
                'changed_params': sorted(k for k in first.keys() | second.keys() if first.get(k) != second.get(k)),
                'outer_changed_params': sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))}
    except (ValueError, BrowserError):
        return {}


def _cookie_identity(domain: str, path: str, name: str) -> tuple[str, str, str]:
    return domain.lstrip(".").lower(), path, name


def _partition_metadata(cookie: Cookie, partitioned: bool) -> None:
    # Provenance only. Isolation is enforced by the fixed-origin session and URL gate.
    if partitioned:
        cookie.set_nonstandard_attr("Partitioned", None)
        cookie.set_nonstandard_attr("PartitionKey", json.dumps(OZON_PARTITION_KEY, sort_keys=True))


def ozon_root_identity(cookies):
    """Private continuity witness only; a positive UID is not authentication proof."""
    candidates=[c for c in cookies if c.name=='__Secure-user-id'
                and c.domain.lstrip('.').lower() in ('ozon.ru','www.ozon.ru')]
    positive=[c for c in candidates if isinstance(c.value,str) and re.fullmatch(r'[1-9][0-9]{0,19}',c.value)]
    if not positive:return None  # Guest/legacy catalogue snapshots retain their existing scope.
    c=positive[0]
    if (len(candidates)!=1 or c.path!='/' or c.secure is not True or c.is_expired()
            or c.domain.lstrip('.').lower()=='ozon.ru' and not c.domain_specified
            or c.get_nonstandard_attr('_LocalCartSourceSecure',True) is not True):
        raise BrowserError('SESSION_IDENTITY_CHANGED: imported Ozon identity is not unambiguous; no request sent')
    return (*_cookie_identity(c.domain,c.path,c.name),c.domain_specified,c.has_nonstandard_attr('PartitionKey'),c.value)


def require_ozon_identity(cookies,expected):
    """Refuse a changed/missing/expired UID without revealing either value."""
    if expected is not None and ozon_root_identity(cookies)!=expected:
        raise BrowserError('SESSION_IDENTITY_CHANGED: Ozon changed the imported identity; import a new session; no retry sent')


def load_cookies(path: Path, *, metadata: dict | None = None) -> list[Cookie]:
    """Read an explicitly supplied Ozon-only export, never the browser profile."""
    try:
        with path.open("rb") as f:
            raw = f.read(MAX_COOKIE_FILE_BYTES + 1)
        if len(raw) > MAX_COOKIE_FILE_BYTES:
            raise BrowserError("COOKIE_FILE_TOO_LARGE")
        doc = json.loads(raw)
    except BrowserError:
        raise
    except (OSError, ValueError, RecursionError):
        raise BrowserError("COOKIE_FILE_INVALID: supply an Ozon-only JSON export") from None
    snapshot = {}
    if isinstance(doc, dict):
        if any(key in doc for key in ('valid_until', 'imported_at', 'captured_at')):
            captured = doc.get('captured_at', doc.get('imported_at'))
            until = doc.get('valid_until')
            now = time.time()
            if (type(captured) not in (int, float) or not math.isfinite(captured)
                    or captured <= 0 or captured > now + 30
                    or type(until) not in (int, float) or not math.isfinite(until)
                    or not captured < until <= captured + 3600
                    or ('captured_at' in doc and 'imported_at' in doc and doc['captured_at'] != doc['imported_at'])):
                raise BrowserError('COOKIE_FILE_INVALID: malformed snapshot deadline')
            if until <= now:
                raise BrowserError('SESSION_EXPIRED: import a fresh Ozon catalogue snapshot; no request sent')
            snapshot['valid_until'] = until
        if 'user_agent' in doc:
            agent = doc['user_agent']
            if (not isinstance(agent, str) or not agent or len(agent) > 512
                    or any(ord(c) < 32 or ord(c) > 126 for c in agent)):
                raise BrowserError('COOKIE_FILE_INVALID: malformed snapshot User-Agent')
            snapshot['user_agent'] = agent
    values = doc.get("cookies") if isinstance(doc, dict) else doc
    if not isinstance(values, list) or len(values) > 512:
        raise BrowserError("COOKIE_FILE_INVALID: expected a list or {cookies: [...]}")
    out: list[Cookie] = []
    seen: set[tuple[str, str, str]] = set()
    for item in values:
        if not isinstance(item, dict):
            raise BrowserError("COOKIE_FILE_INVALID")
        domain = item.get("domain", "")
        if domain not in ("ozon.ru", ".ozon.ru", "www.ozon.ru", ".www.ozon.ru"):
            raise BrowserError("COOKIE_DOMAIN_DENIED: export Ozon cookies only")
        name, value, cookie_path = item.get("name"), item.get("value"), item.get("path", "/")
        if (not isinstance(name, str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name)
                or not isinstance(value, str) or len(value) > 16384
                or any(ord(c) < 32 or ord(c) == 127 for c in value)
                or not isinstance(cookie_path, str) or not cookie_path.startswith("/")
                or any(ord(c) < 32 for c in cookie_path)):
            raise BrowserError("COOKIE_FILE_INVALID: malformed cookie")
        partitioned = "partitionKey" in item
        if partitioned:
            key = item["partitionKey"]
            if (not isinstance(key, dict) or set(key) != set(OZON_PARTITION_KEY)
                    or key.get("topLevelSite") != OZON_PARTITION_KEY["topLevelSite"]
                    or key.get("hasCrossSiteAncestor") is not False or item.get("secure") is not True):
                raise BrowserError("COOKIE_PARTITION_DENIED: only the fixed first-party Ozon context is supported")
        identity = _cookie_identity(domain, cookie_path, name)
        if identity in seen:
            raise BrowserError("COOKIE_IDENTITY_COLLISION: cookie namespaces cannot be merged")
        seen.add(identity)
        expiry = item.get("expires", item.get("expirationDate"))
        try:
            expiry = float(expiry) if expiry is not None else None
        except (ValueError, TypeError):
            raise BrowserError("COOKIE_FILE_INVALID: invalid expiry") from None
        if expiry is not None and not math.isfinite(expiry):
            raise BrowserError("COOKIE_FILE_INVALID: invalid expiry")
        expiry = int(expiry) if expiry is not None and expiry > 0 else None
        if expiry is not None and expiry <= time.time():
            if (name=='__Secure-user-id' and cookie_path=='/' and item.get('secure') is True
                    and re.fullmatch(r'[1-9][0-9]{0,19}',value)):
                raise BrowserError('SESSION_EXPIRED: imported Ozon identity cookie expired; no request sent')
            continue
        domain_specified = not bool(item.get("hostOnly", not domain.startswith(".")))
        cookie = Cookie(
            version=0, name=name, value=value, port=None, port_specified=False,
            domain=domain, domain_specified=domain_specified,
            domain_initial_dot=domain.startswith("."), path=cookie_path,
            path_specified=True, secure=True, expires=expiry, discard=expiry is None,
            comment=None, comment_url=None,
            rest={"HttpOnly": None} if item.get("httpOnly") else {}, rfc2109=False,
        )
        _partition_metadata(cookie, partitioned)
        if name=='__Secure-user-id':cookie.set_nonstandard_attr('_LocalCartSourceSecure',item.get('secure') is True)
        out.append(cookie)
    if metadata is not None:
        snapshot['sha256'] = hashlib.sha256(raw).hexdigest()
        metadata.update(snapshot)
    return out


def extract_location(data: dict) -> dict | None:
    from . import parse
    return parse.location(data)


def _normalized_city(value: str) -> str:
    return " ".join(value.strip().casefold().split())


class Browser:
    """HTTP session, named for compatibility. No browser dependency or subprocess."""

    def __init__(self, state_dir: Path, headless: bool = True, proxy: str | None = None,
                 location: str | None = None, min_interval: float = 1.0,
                 challenge_timeout: float = 45.0) -> None:
        del state_dir, headless, challenge_timeout
        if location:
            raise BrowserError("HTTP_ONLY_LOCATION: OZON_LOCATION is not supported. Set the "
                               "location in a dedicated Ozon browser session, export its "
                               "cookies, unset OZON_LOCATION and set OZON_EXPECT_CITY.")
        self.expected_city = os.environ.get("OZON_EXPECT_CITY", "").strip()
        if not self.expected_city:
            raise BrowserError("CONFIG_REQUIRED: set OZON_EXPECT_CITY in Russian, e.g. Санкт-Петербург")
        if not math.isfinite(min_interval) or min_interval < 0:
            raise BrowserError("CONFIG_INVALID: OZON_MIN_INTERVAL")
        self.min_interval = max(1.0, min_interval)
        self.proxy = proxy
        self.cookie_path = os.environ.get("OZON_COOKIE_FILE", "").strip()
        self.impersonate = os.environ.get("OZON_IMPERSONATE", "chrome").strip()
        self.user_agent = os.environ.get("OZON_USER_AGENT", "").strip()
        if len(self.user_agent) > 512 or any(ord(c) < 32 or ord(c) > 126 for c in self.user_agent):
            raise BrowserError("CONFIG_INVALID: OZON_USER_AGENT")
        self._configured_user_agent = self.user_agent
        self._snapshot_valid_until: float | None = None
        self.location_status: dict = {"observed": {}, "expected_city": self.expected_city,
                                      "verification_scope": "city_only", "applied": False}
        self._session: Any = None
        self._last_request = 0.0
        self._region_checked = 0.0
        self._cooldown_until = 0.0
        self._cooldown_generation = reset_generation('ozon')
        self._cookie_namespaces: dict[tuple[str, str, str], bool] = {}
        self._cookie_namespace_failed = False
        self._expected_identity = None
        self._identity_base_hash: str | None = None
        self._identity_failed_base_hash: str | None = None
        self.address_state_generation = 0
        self.address_state_base_hash: str | None = None

    def _consume_cooldown_reset(self) -> None:
        token = reset_generation('ozon')
        if token is not None and token != self._cooldown_generation:
            self._cooldown_generation = token
            self._cooldown_until = 0.0

    def _refuse(self, reason: str = 'CHALLENGE') -> None:
        # A reset observed before this new server refusal is already consumed.
        self._consume_cooldown_reset()
        self._cooldown_until = time.monotonic() + 20
        from .diagnostics import record
        record('cooldown_started', component='ozon_http', store='ozon', code=reason, seconds=20)

    def _new_session(self) -> Any:
        try:
            from curl_cffi import requests
        except ImportError:
            raise BrowserError("DEPENDENCY_MISSING: install curl_cffi; no browser will be installed") from None
        return requests.Session(impersonate=self.impersonate, trust_env=False,
                                verify=True, timeout=30)

    def start(self) -> None:
        if self._cookie_namespace_failed:
            raise BrowserError("COOKIE_NAMESPACE_INVALID: restart with a freshly validated session")
        self._session = self._new_session()
        self._cookie_namespaces = {}
        from .address_state import current
        state = current()
        cookie_path = state.cookie_path if state is not None and state.document else self.cookie_path
        self.address_state_generation = state.document["generation"] if state is not None and state.document else 0
        self.address_state_base_hash = state.base_cookie_sha256 if state is not None else None
        try:
            metadata: dict = {}
            # The address overlay can replace cookies, never the imported base
            # snapshot's deadline or User-Agent.
            base_cookies = load_cookies(Path(self.cookie_path), metadata=metadata) if self.cookie_path else []
            if (state is not None and self.cookie_path
                    and metadata['sha256'] != state.base_cookie_sha256):
                raise BrowserError('ADDRESS_STATE_STALE: imported cookies changed during the operation; no request sent')
            self._snapshot_valid_until = metadata.get('valid_until')
            self.user_agent = metadata.get('user_agent') or self._configured_user_agent
            self._identity_base_hash = metadata.get('sha256')
            if (self._identity_failed_base_hash is not None
                    and self._identity_failed_base_hash==self._identity_base_hash):
                raise BrowserError('SESSION_IDENTITY_CHANGED: import a new Ozon base snapshot; no request sent')
            self._expected_identity = ozon_root_identity(base_cookies)
            if cookie_path:
                cookies = base_cookies if str(cookie_path) == self.cookie_path else load_cookies(Path(cookie_path))
                for cookie in cookies:
                    self._cookie_namespaces[_cookie_identity(cookie.domain, cookie.path, cookie.name)] = (
                        cookie.has_nonstandard_attr("PartitionKey"))
                    self._session.cookies.jar.set_cookie(cookie)
            require_ozon_identity(self._session.cookies.jar,self._expected_identity)
            # Only a different, fully validated base import can release this
            # process-scoped latch. An address overlay alone is not a new base.
            self._identity_failed_base_hash = None
        except Exception as exc:
            if str(exc).startswith('SESSION_IDENTITY_CHANGED'):
                self._identity_failed_base_hash=self._identity_base_hash
            self.close()
            raise

    def close(self) -> None:
        if self._session is not None:
            self._session.close()
            self._session = None

    def _require_snapshot_fresh(self) -> None:
        if self._snapshot_valid_until is not None and time.time() >= self._snapshot_valid_until:
            self.close()
            raise BrowserError('SESSION_EXPIRED: import a fresh Ozon catalogue snapshot; no request sent')

    def sync_address_state(self) -> None:
        """Reload a newer snapshot while retaining pacing and refusal state."""
        from .address_state import current
        state = current()
        generation = state.document["generation"] if state is not None and state.document else 0
        base_hash = state.base_cookie_sha256 if state is not None else None
        identity_reload=False
        if self._identity_failed_base_hash is not None:
            metadata={}
            if self.cookie_path:load_cookies(Path(self.cookie_path),metadata=metadata)
            if metadata.get('sha256') in (None,self._identity_failed_base_hash):
                raise BrowserError('SESSION_IDENTITY_CHANGED: import a new Ozon base snapshot; no request sent')
            identity_reload=True
        if identity_reload or (base_hash, generation) != (self.address_state_base_hash, self.address_state_generation):
            self.close()
            self.start()

    def _require_identity(self) -> None:
        if self._identity_failed_base_hash is not None:
            raise BrowserError('SESSION_IDENTITY_CHANGED: import a new Ozon base snapshot; no request sent')
        if self._session is None:return
        try:
            require_ozon_identity(self._session.cookies.jar,self._expected_identity)
        except BrowserError:
            self._identity_failed_base_hash=self._identity_base_hash
            self.close()
            from .diagnostics import record
            record('response_refused',component='ozon_http',store='ozon',code='SESSION_IDENTITY_CHANGED')
            raise

    def rechallenge(self) -> None:
        raise ChallengeFailed("BROWSER_REQUIRED: HTTP-only mode cannot execute JS challenges. "
                              "Refresh the session locally or use a browser-backed transport.")

    def _invalidate_cookie_namespace(self) -> None:
        self._cookie_namespace_failed = True
        if self._session is not None:
            self._session.cookies.jar.clear()
        self.close()

    def _guard_response_cookies(self, headers: Any, url: str) -> None:
        """Project only this session's fixed first-party partition, including renewals."""
        namespaces = dict(self._cookie_namespaces)
        source = urlsplit(url)
        default_path = source.path.rsplit("/", 1)[0] or "/"
        try:
            pairs = headers.multi_items() if hasattr(headers, "multi_items") else headers.items()
            values = [value for key, value in pairs if key.lower() == "set-cookie"]
            parsed = parse_ns_headers(values)
            if len(parsed) != len(values):
                raise ValueError
            for row in parsed:
                name, _ = row[0]
                scope_attrs = [key.lower() for key, _ in row[1:]
                               if key.lower() in ("domain", "path", "partitioned", "secure")]
                if len(scope_attrs) != len(set(scope_attrs)):
                    raise ValueError
                attrs = {key.lower(): value for key, value in row[1:]}
                domain = attrs.get("domain") or source.hostname
                path = attrs.get("path") or default_path
                if not path.startswith("/"):
                    path = default_path
                if (not isinstance(name, str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name)
                        or not isinstance(domain, str) or domain.lstrip(".").lower() not in ("ozon.ru", "www.ozon.ru")
                        or any(ord(c) < 32 or ord(c) == 127 for c in path)):
                    raise ValueError
                partitioned = "partitioned" in attrs
                if partitioned and (attrs["partitioned"] is not None or "secure" not in attrs):
                    raise ValueError
                identity = _cookie_identity(domain, path, name)
                if identity in namespaces and namespaces[identity] != partitioned:
                    raise BrowserError("COOKIE_IDENTITY_COLLISION: response changes cookie namespace")
                namespaces[identity] = partitioned
        except (TypeError, ValueError, IndexError, AttributeError):
            raise BrowserError("COOKIE_PARTITION_DENIED: unsupported response cookie") from None
        self._cookie_namespaces = namespaces
        # curl_cffi may discard nonstandard attributes while rebuilding its jar.
        for cookie in self._session.cookies.jar:
            _partition_metadata(cookie, namespaces.get(_cookie_identity(cookie.domain, cookie.path, cookie.name), False))

    def _raw(self, url: str, method: str = "GET", body: Any = None,
             *, _redirects: tuple[int, ...] = (), _address_kind: str | None = None) -> Response:
        if _address_kind is None:
            validate_url(url, method, body)
        else:
            from .address_switch import validate_address_request
            validate_address_request(_address_kind, url, method, body)
        if self._cookie_namespace_failed:
            raise BrowserError("COOKIE_NAMESPACE_INVALID: restart with a freshly validated session")
        self._require_identity()
        _request_timeout()
        self._consume_cooldown_reset()
        if time.monotonic() < self._cooldown_until:
            from .diagnostics import record
            record('cooldown_blocked', component='ozon_http', store='ozon',
                   code='STORE_COOLDOWN', seconds=math.ceil(self._cooldown_until-time.monotonic()))
            raise ChallengeFailed("COOLDOWN: a previous request was blocked/rate-limited; no retry sent")
        try:
            if body is not None and len(json.dumps(body).encode("utf-8")) > MAX_BODY_BYTES:
                raise BrowserError("REQUEST_TOO_LARGE")
        except (TypeError, ValueError, RecursionError):
            raise BrowserError("INVALID_REQUEST_BODY") from None
        delay = self.min_interval - (time.monotonic() - self._last_request)
        if delay > 0:
            if delay >= _remaining_budget():
                raise BrowserError("REQUEST_BUDGET_EXCEEDED: pacing exceeds remaining budget")
            time.sleep(delay)
        timeout = _request_timeout()
        self._require_snapshot_fresh()
        self._last_request = time.monotonic()
        chunks = bytearray()
        overflow = False

        def collect(chunk: bytes) -> int:
            nonlocal overflow
            if len(chunks) + len(chunk) > MAX_RESPONSE_BYTES:
                overflow = True
                # CURL_WRITEFUNC_ERROR aborts the transfer without logging its contents.
                return 0xFFFFFFFF
            chunks.extend(chunk)
            return len(chunk)

        trace = None
        try:
            kwargs: dict = dict(headers={"Accept": "application/json", "Referer": SITE + "/"},
                                allow_redirects=False, verify=True, timeout=timeout,
                                content_callback=collect)
            if self.user_agent:
                kwargs["headers"]["User-Agent"] = self.user_agent
            if url == ADDRESSBOOK_URL or _address_kind is not None:
                kwargs["headers"]["x-o3-app-name"] = "dweb_client"
            if body is not None:
                kwargs["json"] = body
            if self.proxy:
                kwargs["proxy"] = self.proxy
            if _address_kind is None:
                from . import private_trace
                trace = private_trace.begin(self, url, method, body, kwargs['headers'])
            r = self._session.request(method, url, **kwargs)
        except Exception as exc:
            if trace is not None:
                private_trace.finish(trace, payload=bytes(chunks), error=exc, truncated=overflow)
            if any(self._cookie_namespaces.values()):
                self._invalidate_cookie_namespace()
            if overflow:
                raise BrowserError("RESPONSE_TOO_LARGE: stopped at 4 MiB") from None
            # Do not include library errors: they can contain URLs, proxy secrets or headers.
            raise BrowserError("HTTP_REQUEST_FAILED: network/TLS/backend error; details suppressed") from None
        if trace is not None:
            private_trace.finish(trace, r, bytes(chunks), truncated=overflow)
        if overflow:
            if any(self._cookie_namespaces.values()):
                self._invalidate_cookie_namespace()
            raise BrowserError("RESPONSE_TOO_LARGE: stopped at 4 MiB")
        try:
            self._guard_response_cookies(r.headers, url)
        except BrowserError:
            self._invalidate_cookie_namespace()
            raise
        self._require_identity()
        status = int(r.status_code)
        content_type = r.headers.get("content-type", "")
        # Each observed GET redirect may occur once; automatic redirects stay off.
        target = None
        if (_address_kind is None and status in (307, 302) and method == "GET" and body is None
                and status not in _redirects and len(_redirects) < 2):
            target = _redirect_target(url, r.headers.get("location"), status)
        if status in (301, 302, 303, 307, 308):
            from .diagnostics import record, safe_url
            location = r.headers.get('location')
            destination = ''
            if isinstance(location, str) and len(location) <= 12000:
                try:
                    destination = urljoin(url, location)
                except ValueError:
                    pass  # Diagnostic parsing must never change the refusal.
            record('redirect', component='ozon_http', store='ozon', status=status,
                   code='FOLLOW' if target is not None else 'HTTP_'+str(status),
                   method=method, hop=len(_redirects)+1,
                   source=safe_url(_diagnostic_page(url)),
                   target=safe_url(_diagnostic_page(destination)),
                   **_redirect_parameters(url, destination))
        if target is not None:
            return self._raw(target, _redirects=(*_redirects, status))
        if status in (301, 302, 303, 307, 308, 401, 403, 429):
            self._refuse('HTTP_'+str(status))
        if status not in (200, 404):
            return Response(status, "", url, bool(_redirects), content_type)
        if "application/json" not in content_type.lower():
            self._refuse()
            raise ChallengeFailed("BROWSER_REQUIRED: expected JSON, received another content type; no retry sent")
        try:
            text = chunks.decode("utf-8", errors="strict")
        except UnicodeError:
            raise BrowserError("INVALID_RESPONSE_ENCODING") from None
        return Response(status, text, url, bool(_redirects), content_type)

    def export_cookies(self) -> list[dict]:
        """Private snapshot of this fixed-origin session, never a tool result."""
        if self._session is None or self._cookie_namespace_failed:
            raise BrowserError("ADDRESS_OUTCOME_UNKNOWN: session cookies are unavailable")
        return [{"name": c.name, "value": c.value, "domain": c.domain, "path": c.path,
                 "secure": bool(c.secure), "httpOnly": c.has_nonstandard_attr("HttpOnly"),
                 "hostOnly": not c.domain_specified, "expires": c.expires,
                 **({"partitionKey": dict(OZON_PARTITION_KEY)}
                    if c.has_nonstandard_attr("PartitionKey") else {})}
                for c in self._session.cookies.jar]

    def address_request(self, kind: str, link: str, body: Any = None) -> dict:
        """Internal address wizard; ordinary fetch retains its read-only gate."""
        from .address_switch import address_url, validate_address_request
        url = address_url(kind, link)
        method = "POST" if body is not None else "GET"
        validate_address_request(kind, url, method, body)
        if self._session is None:
            self.start()
        response = self._raw(url, method, body, _address_kind=kind)
        data = response.json()
        if response.status != 200 or not isinstance(data, dict):
            raise BrowserError(f"ADDRESS_REQUEST_FAILED: HTTP {response.status}; no retry sent")
        self._verify_region(data, required=False)
        return data

    def _verify_region(self, data: dict, *, required: bool) -> None:
        try:
            loc = extract_location(data)
        except Exception:
            raise BrowserError("REGION_UNVERIFIED: storefront location schema could not be parsed") from None
        if not loc or not isinstance(loc.get("city"), str) or not loc["city"].strip():
            if required:
                raise BrowserError("REGION_UNVERIFIED: the server did not return a delivery city")
            return
        if _normalized_city(loc["city"]) != _normalized_city(self.expected_city):
            raise BrowserError("REGION_MISMATCH: Ozon's reported city differs from OZON_EXPECT_CITY")
        self.location_status["observed"] = dict(loc)
        self.location_status["verified_at"] = datetime.now(timezone.utc).isoformat()
        self._region_checked = time.monotonic()

    def fetch(self, url: str, method: str = "GET", body: Any = None) -> Response:
        validate_url(url, method, body)  # Reject unsafe destination/body before even the region probe.
        self._require_snapshot_fresh()
        if self._session is None:
            self.start()
        if not self.location_status["observed"] or time.monotonic() - self._region_checked > REGION_TTL_SECONDS:
            probe = self._raw(API + quote("/", safe=""))
            if probe.status != 200:
                return probe
            data = probe.json()
            if not isinstance(data, dict):
                self._refuse()
                raise ChallengeFailed("BROWSER_REQUIRED: no valid JSON document")
            self._verify_region(data, required=True)
        response = self._raw(url, method, body)
        if response.status in (200, 404):
            data = response.json()
            if not isinstance(data, dict):
                self._refuse()
                raise ChallengeFailed("BROWSER_REQUIRED: no valid JSON document")
            self._verify_region(data, required=False)
        return response


class BrowserThread:
    """Synchronous serialized HTTP adapter; no browser and no background worker."""

    def __init__(self, factory: Callable[[], Browser], idle_timeout: float = 600) -> None:
        self._factory = factory
        self._browser: Browser | None = None
        self._lock = threading.RLock()
        self._idle = max(1.0, idle_timeout)
        self._last_used = 0.0
        self._identity_failed_base_hash: str | None = None

    @property
    def location_status(self) -> dict:
        with request_lock(self._lock):
            return dict(self._browser.location_status) if self._browser is not None else {}

    def call(self, fn: Callable[[Browser], T]) -> T:
        with request_lock(self._lock):
            if self._browser is not None and time.monotonic() - self._last_used > self._idle:
                self.stop()
            if self._browser is None:
                instance = self._factory()
                instance._identity_failed_base_hash=self._identity_failed_base_hash
                try:
                    instance.start()
                except Exception:
                    self._identity_failed_base_hash=instance._identity_failed_base_hash
                    raise
                self._browser = instance
            try:
                return fn(self._browser)
            finally:
                self._last_used = time.monotonic()

    def stop(self) -> None:
        with self._lock:
            if self._browser is not None:
                self._identity_failed_base_hash=self._browser._identity_failed_base_hash
                self._browser.close()
                self._browser = None
