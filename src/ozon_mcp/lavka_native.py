"""Fixed-origin Lavka search evidence with optional, explicitly imported store cookies.

The private result is consumed only by a caller which verifies the matching
fulfilment group and per-item availability. Do not expose it as an MCP result.
"""
from __future__ import annotations

import json
import math
import re
import time
import uuid
from contextlib import suppress
from dataclasses import dataclass
from html.parser import HTMLParser
from http.cookiejar import CookieJar
from pathlib import Path
from time import time as wall_time
from types import SimpleNamespace
from urllib.parse import parse_qsl, urlencode, urlsplit

from . import courier, grocery, store_gate
from .store_proxy import session_options
from .lavka_redirects import RedirectError, next_url

ORIGIN = "https://lavka.yandex.ru"
_PROVIDER = ORIGIN + "/api/v1/providers/"
_SUGGEST = _PROVIDER + "address/v1/suggest-search"
_GEOCODE = _PROVIDER + "address/v1/suggest-geocode-location"
_STARTUP = _PROVIDER + "v2/startup"
_SEARCH = _PROVIDER + "search/v3/lavka"
_SERVICE = _PROVIDER + "v2/service-info"
_CENTER = {"lat": 59.9343, "lon": 30.3351}
_MAX_RESPONSE = 4 * 1024 * 1024
_TOTAL_BUDGET = 90.0
FORMATS = {
    "large": ("supermarket", True, "car", "/supermarket/good/"),
    "nearby": ("regular", False, "pedestrian", "/good/"),
}


@dataclass(frozen=True, repr=False)
class SearchEvidence:
    """Internal only: raw provider responses can contain private identifiers."""
    _address: dict
    _startup: dict
    _result: dict
    _service_info: dict
    _limit: int
    _delivery_max_minutes: int | None
    _format: str = "large"
    _session_applied: bool = False


class AddressNotExact(grocery.StoreError):
    """Provider suggestions requiring explicit user confirmation, never address proof."""
    def __init__(self, candidates: list[str], reason: str):
        super().__init__("LAVKA_ADDRESS_NOT_EXACT: call validate_delivery_address and confirm an exact provider candidate")
        self.candidates = candidates
        self.reason = reason


def _candidate_labels(rows: list[dict]) -> list[str]:
    labels, seen = [], set()
    for row in rows:
        value = row.get("full")
        if (not isinstance(value, str) or not 1 <= len(value) <= 300 or not value.strip()
                or any(ord(c) < 32 or ord(c) == 127 for c in value)):
            continue
        value = value.strip()
        key = courier.canonical_address(value)
        if key not in seen:
            seen.add(key)
            labels.append(value)
        if len(labels) == 10:
            break
    return labels


def format_config(lavka_format: str) -> tuple[str, bool, str, str]:
    if not isinstance(lavka_format, str) or lavka_format not in FORMATS:
        raise grocery.StoreError("INVALID_LAVKA_FORMAT")
    return FORMATS[lavka_format]


def load_session_cookies(context_id="home", root: Path | None = None):
    """Load one private, first-party catalog snapshot; never read an account/SSO path."""
    if not isinstance(context_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", context_id):
        raise grocery.StoreError("INVALID_CONTEXT_ID")
    path = (root or grocery.config_dir()) / "contexts" / context_id / "lavka-cookies.json"
    if not path.exists() and not path.is_symlink():
        return CookieJar(), None
    snapshot = grocery.private_json(path, 512 * 1024)
    captured, until = snapshot.get("captured_at"), snapshot.get("valid_until")
    now = wall_time()
    if (set(snapshot) - {"user_agent"} != {"version", "store", "context_id", "cookies", "captured_at", "valid_until"}
            or type(snapshot.get("version")) is not int or snapshot["version"] != 2
            or snapshot.get("store") != "lavka" or snapshot.get("context_id") != context_id
            or type(captured) not in (int, float) or not math.isfinite(captured)
            or captured <= 0 or captured > now + 30
            or type(until) not in (int, float) or not math.isfinite(until)
            or until <= now or until > captured + 3600):
        raise grocery.StoreError("SESSION_EXPIRED_OR_WRONG_CONTEXT")
    user_agent = snapshot.get("user_agent")
    if "user_agent" in snapshot and (
            not isinstance(user_agent, str) or not 1 <= len(user_agent) <= 512
            or any(ord(c) < 32 or ord(c) > 126 for c in user_agent)):
        raise grocery.StoreError("USER_AGENT_INVALID")
    from .addressed_catalog import cookie_jar
    jar = CookieJar()
    cookie_jar(SimpleNamespace(store="lavka", session=snapshot), jar)
    # Carry non-secret request identity with the same immutable snapshot read.
    jar.user_agent = user_agent
    return jar, until


def session_status(context_id="home", root: Path | None = None) -> dict:
    """Local import metadata only. A present cookie snapshot does not prove login."""
    try:
        jar, until = load_session_cookies(context_id, root)
        return {"session_cookies_present": bool(jar),
                "session_expires_in_seconds": max(0, int(until - wall_time())) if until else None,
                "authenticated_verified": False, "session_error": None}
    except grocery.StoreError as exc:
        code = str(exc).split(":", 1)[0]
        return {"session_cookies_present": False, "session_expires_in_seconds": None,
                "authenticated_verified": False, "session_error": code}


def _text(value: str, code: str, max_length: int = 200) -> str:
    if (not isinstance(value, str) or not 1 <= len(value) <= max_length or not value.strip()
            or any(ord(c) < 32 or ord(c) == 127 for c in value)):
        raise grocery.StoreError(code)
    return value.strip()


def _coords(value) -> tuple[float, float]:
    """Validate the provider's coordinate order: longitude, latitude."""
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise grocery.StoreError("LAVKA_GEO_SCHEMA_CHANGED")
    lon, lat = value
    if (type(lon) not in (int, float) or type(lat) not in (int, float)
            or not math.isfinite(lon) or not math.isfinite(lat)
            or not -180 <= lon <= 180 or not -90 <= lat <= 90):
        raise grocery.StoreError("LAVKA_GEO_SCHEMA_CHANGED")
    return lon, lat


def _distance_meters(first: tuple[float, float], second: tuple[float, float]) -> float:
    """Distance between longitude/latitude points on the Earth's surface."""
    lon1, lat1 = map(math.radians, first)
    lon2, lat2 = map(math.radians, second)
    half_lat = math.sin((lat2 - lat1) / 2)
    half_lon = math.sin((lon2 - lon1) / 2)
    haversine = half_lat * half_lat + math.cos(lat1) * math.cos(lat2) * half_lon * half_lon
    return 2 * 6_371_000 * math.asin(math.sqrt(min(1.0, max(0.0, haversine))))


def _same_city(expected: str, observed: object) -> bool:
    if not isinstance(observed, str) or not observed.strip():
        return False
    expected_city = courier.canonical_address(expected)
    observed_city = courier.canonical_address(observed)
    if expected_city == observed_city:
        return True
    def alias(value: str) -> str:
        return " ".join(re.sub(r"[.\-‐‑‒–—]+", " ", value).split())
    known = {"санкт петербург", "saint petersburg"}
    return alias(expected_city) in known and alias(observed_city) in known


def _token(html: str, name: str) -> str:
    fields = list(re.finditer(r'"' + re.escape(name) + r'"\s*:\s*', html))
    if len(fields) != 1:
        raise grocery.StoreError("LAVKA_SESSION_UNVERIFIED")
    # JSON may escape a printable token character (for example, / as \u002F).
    match = re.match(r'"(?:[^"\\]|\\.){1,1800}"(?=\s*[,}])', html[fields[0].end():])
    try:
        value = json.loads(match[0]) if match else None
    except ValueError:
        value = None
    if (not isinstance(value, str) or not 1 <= len(value) <= 300
            or any(not 33 <= ord(c) <= 126 for c in value)):
        raise grocery.StoreError("LAVKA_SESSION_UNVERIFIED")
    return value


def _check_html_title(html: str) -> None:
    """Reject a protection page using title text, not unrelated script content."""
    class TitleParser(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.in_title = False
            self.parts = []

        def handle_starttag(self, tag, attrs):
            if tag == "title":
                self.in_title = True

        def handle_endtag(self, tag):
            if tag == "title":
                self.in_title = False

        def handle_data(self, data):
            if self.in_title:
                self.parts.append(data)

    try:
        parser = TitleParser()
        parser.feed(html)
        parser.close()
    except (ValueError, AssertionError, RecursionError):
        raise grocery.StoreError("LAVKA_RESPONSE_SCHEMA_CHANGED") from None
    title = " ".join(parser.parts).casefold()
    if any(marker in title for marker in ("captcha", "капча", "robot", "робот", "доступ ограничен")):
        raise grocery.StoreError("SESSION_BLOCKED")


def _unique_object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("duplicate field")
        obj[key] = value
    return obj


def _validate_post(url: str, body):
    if not isinstance(body, dict):
        raise grocery.StoreError("ENDPOINT_DENIED")
    if url == _SUGGEST and set(body) == {"input", "origin"}:
        _text(body["input"], "ENDPOINT_DENIED", 300)
        if body["origin"] != _CENTER:
            raise grocery.StoreError("ENDPOINT_DENIED")
        return
    if url == _GEOCODE and set(body) == {"location"}:
        location = body["location"]
        if isinstance(location, dict) and set(location) == {"lon", "lat"}:
            _coords([location["lon"], location["lat"]])
            return
    if url == _STARTUP and set(body) == {"latitude", "longitude"}:
        _coords([body["longitude"], body["latitude"]])
        return
    if url == _SEARCH and set(body) == {"additionalData", "text", "position", "productsLimit",
                                        "subcategoriesLimit", "depotType", "useRetail", "source", "cart", "currencySign"}:
        data, position = body["additionalData"], body["position"]
        if (not isinstance(data, dict) or set(data) != {"cartId", "city", "street", "house", "comment"}
                or not isinstance(data["cartId"], str)
                or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", data["cartId"])
                or data["comment"] != "" or not isinstance(position, dict) or set(position) != {"location"}
                or type(body["productsLimit"]) is not int or body["productsLimit"] != 32
                or type(body["subcategoriesLimit"]) is not int or body["subcategoriesLimit"] != 0
                or body["depotType"] not in ("supermarket", "regular") or body["useRetail"] is not True
                or body["source"] != "manual_input" or body["cart"] != {"cartItems": []}
                or body["currencySign"] != "₽"):
            raise grocery.StoreError("ENDPOINT_DENIED")
        for value in (data["city"], data["street"], data["house"]):
            _text(value, "ENDPOINT_DENIED", 300)
        _text(body["text"], "ENDPOINT_DENIED")
        _coords(position["location"])
        return
    raise grocery.StoreError("ENDPOINT_DENIED")


def _validate_service_url(url: str):
    try:
        parts = urlsplit(url)
        params = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True,
                           max_num_fields=10, errors="strict")
        if (parts.scheme != "https" or parts.netloc != "lavka.yandex.ru"
                or parts.path != "/api/v1/providers/v2/service-info" or parts.fragment
                or len(params) != 9 or len(dict(params)) != len(params)):
            raise ValueError
        q = dict(params)
        expected = {"additionalData[city]", "additionalData[street]", "additionalData[house]",
                    "additionalData[comment]", "position[location][0]", "position[location][1]",
                    "fallbackCurrencySign", "depotType", "offerId"}
        # A request has nine distinct keys; len check below protects duplicates.
        if set(q) != expected:
            raise ValueError
        if q["additionalData[comment]"] != "" or q["fallbackCurrencySign"] != "₽" or q["depotType"] not in ("supermarket", "regular"):
            raise ValueError
        for key in ("additionalData[city]", "additionalData[street]", "additionalData[house]"):
            _text(q[key], "ENDPOINT_DENIED", 300)
        if not 1 <= len(q["offerId"]) <= 256 or any(not 33 <= ord(c) <= 126 for c in q["offerId"]):
            raise ValueError
        _coords([float(q["position[location][0]"]), float(q["position[location][1]"])])
    except (ValueError, TypeError, KeyError, UnicodeError):
        raise grocery.StoreError("ENDPOINT_DENIED") from None


class _Guest:
    def __init__(self, session_factory=None, lavka_format="large", *, session_context=None, config_root=None):
        self._depot_type, self._is_supermarket, _, _ = format_config(lavka_format)
        self._deadline = time.monotonic() + _TOTAL_BUDGET
        self._session_factory = session_factory
        self._session_context = session_context
        self._config_root = config_root
        self._session = None
        self._headers = None
        self._user_agent = None
        self._locked = False
        self._last_request = None
        self.session_applied = False

    def __enter__(self):
        store_gate.check("lavka")
        remaining = self._remaining()
        if not grocery.LOCKS["lavka"].acquire(timeout=remaining):
            raise grocery.StoreError("REQUEST_BUDGET_EXCEEDED")
        self._locked = True
        try:
            if self._session_factory is None:
                try:
                    from curl_cffi.requests import Session
                except ImportError:
                    raise grocery.StoreError("DEPENDENCY_MISSING_CURL_CFFI") from None
                self._session = Session(impersonate="chrome", trust_env=False, verify=True, **session_options())
            else:
                self._session = self._session_factory()
            if self._session_context is not None:
                jar, _ = load_session_cookies(self._session_context, self._config_root)
                self._user_agent = getattr(jar, "user_agent", None)
                if jar:
                    target_jar = getattr(getattr(self._session, "cookies", None), "jar", None)
                    if target_jar is None:
                        raise grocery.StoreError("SESSION_COOKIE_JAR_UNAVAILABLE")
                    for cookie in jar:
                        target_jar.set_cookie(cookie)
                    self.session_applied = True
            return self
        except Exception:
            if self._session is not None:
                with suppress(Exception):
                    self._session.close()
                self._session = None
            grocery.LOCKS["lavka"].release()
            self._locked = False
            raise

    def __exit__(self, *exc):
        try:
            if self._session is not None:
                self._session.close()
        finally:
            self._headers = None
            self._session = None
            if self._locked:
                grocery.LOCKS["lavka"].release()
                self._locked = False

    def _remaining(self):
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise grocery.StoreError("REQUEST_BUDGET_EXCEEDED")
        return remaining

    def _request(self, method: str, url: str, body: dict | None = None, *, html=False):
        # Every request is built internally and checked against a fixed contract.
        if html:
            if method != "GET" or body is not None or url != ORIGIN + "/":
                raise grocery.StoreError("ENDPOINT_DENIED")
            headers = {"Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9"}
        else:
            if self._headers is None:
                raise grocery.StoreError("ENDPOINT_DENIED")
            if method == "POST":
                _validate_post(url, body)
            elif method == "GET" and body is None:
                _validate_service_url(url)
            else:
                raise grocery.StoreError("ENDPOINT_DENIED")
            headers = dict(self._headers)
        if self._user_agent is not None:
            headers["User-Agent"] = self._user_agent
        store_gate.check("lavka")
        payload = bytearray()
        overflow = False
        received = 0

        def collect(chunk):
            nonlocal overflow, received
            received += len(chunk)
            if received > _MAX_RESPONSE:
                overflow = True
                return 0xFFFFFFFF
            payload.extend(chunk)
            return len(chunk)

        seen = {url}
        try:
            while True:
                payload.clear()
                if self._last_request is not None:
                    delay = max(0.0, 1.0 - (time.monotonic() - self._last_request))
                    if delay >= self._remaining():
                        raise grocery.StoreError("REQUEST_BUDGET_EXCEEDED")
                    if delay:
                        time.sleep(delay)
                kwargs = {"headers": headers, "allow_redirects": False, "verify": True,
                          "timeout": min(20, self._remaining()), "content_callback": collect}
                if body is not None:
                    kwargs["json"] = body
                store_gate.check("lavka")
                self._last_request = time.monotonic()
                response = self._session.request(method, url, **kwargs)
                if overflow:
                    raise grocery.StoreError("RESPONSE_TOO_LARGE")
                if not 300 <= response.status_code < 400:
                    break
                try:
                    url = next_url(url, response.headers.get("location") or response.headers.get("Location"),
                                   response.status_code, method=method, bootstrap=html,
                                   read_only=True, seen=seen)
                except RedirectError as exc:
                    code = str(exc)
                    if code == "CHALLENGE_REQUIRED":
                        store_gate.refuse("lavka", "CHALLENGE", response.headers.get("retry-after"))
                    elif code != "SESSION_REAUTH_REQUIRED":
                        code = "SESSION_BLOCKED_OR_REDIRECTED: " + code
                    raise grocery.StoreError(code) from None
                finally:
                    with suppress(Exception):
                        response.close()
                seen.add(url)
        except grocery.StoreError:
            raise
        except Exception:
            raise grocery.StoreError("RESPONSE_TOO_LARGE" if overflow else "HTTP_REQUEST_FAILED") from None
        if overflow:
            raise grocery.StoreError("RESPONSE_TOO_LARGE")
        status = response.status_code
        if status in (401, 403, 429):
            if status == 401:
                raise grocery.StoreError("SESSION_REAUTH_REQUIRED")
            store_gate.refuse("lavka", f"HTTP_{status}", response.headers.get("retry-after"))
            raise grocery.StoreError("SESSION_BLOCKED_OR_REDIRECTED")
        if status != 200:
            raise grocery.StoreError("UPSTREAM_ERROR")
        content_type = response.headers.get("content-type", "").lower()
        if ("text/html" if html else "application/json") not in content_type:
            raise grocery.StoreError("UNSUPPORTED_CONTENT_TYPE")
        try:
            text = payload.decode("utf-8", errors="strict")
            if html:
                try:
                    _check_html_title(text)
                except grocery.StoreError:
                    store_gate.refuse("lavka", "CHALLENGE")
                    raise grocery.StoreError("CHALLENGE_REQUIRED") from None
                return text
            data = json.loads(text, object_pairs_hook=_unique_object,
                              parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
            if not isinstance(data, dict):
                raise ValueError
            return data
        except grocery.StoreError:
            raise
        except (UnicodeError, ValueError, RecursionError):
            raise grocery.StoreError("LAVKA_RESPONSE_SCHEMA_CHANGED") from None

    def bootstrap(self):
        html = self._request("GET", ORIGIN + "/", html=True)
        csrf = _token(html, "csrfToken")
        auth = _token(html, "authProxyCsrfToken")
        self._headers = {"Accept": "application/json", "Referer": ORIGIN + "/",
                         "x-requested-with": "XMLHttpRequest",
                         "x-csrf-token": auth, "x-csrf-token-bff": csrf}

    def resolve_location(self, address: str) -> dict:
        expected = courier.canonical_address(address)
        candidates = self._request("POST", _SUGGEST, {"input": address, "origin": dict(_CENTER)}).get("items")
        if not isinstance(candidates, list) or len(candidates) > 100:
            raise grocery.StoreError("LAVKA_GEO_SCHEMA_CHANGED")
        matches = []
        for item in candidates:
            if not isinstance(item, dict):
                raise grocery.StoreError("LAVKA_GEO_SCHEMA_CHANGED")
            full = item.get("full")
            if _candidate_labels([item]) and courier.canonical_address(full) == expected:
                matches.append(item)
        if len(matches) != 1:
            labels = _candidate_labels(candidates)
            if candidates and not labels:
                raise grocery.StoreError("LAVKA_GEO_SCHEMA_CHANGED")
            raise AddressNotExact(labels, "ambiguous" if labels else "not_found")
        suggested = _coords(matches[0].get("position"))
        geo = self._request("POST", _GEOCODE, {"location": {"lon": suggested[0], "lat": suggested[1]}})
        lon, lat = _coords([geo.get("lon"), geo.get("lat")])
        if _distance_meters(suggested, (lon, lat)) > 100:
            raise grocery.StoreError("LAVKA_GEO_MISMATCH")
        city, street, house = (geo.get(key) for key in ("city", "street", "house"))
        if not all(isinstance(x, str) and x.strip() for x in (city, street, house)):
            raise grocery.StoreError("LAVKA_ADDRESS_UNVERIFIED")
        if courier.canonical_address(", ".join((city, street, house))) != expected:
            raise grocery.StoreError("LAVKA_ADDRESS_MISMATCH")
        if isinstance(geo.get("text"), str) and courier.canonical_address(geo["text"]) != expected:
            raise grocery.StoreError("LAVKA_ADDRESS_MISMATCH")
        return {"city": city, "street": street, "house": house, "lon": lon, "lat": lat}

    def startup_for_location(self, location: dict) -> dict:
        city, lon, lat = location["city"], location["lon"], location["lat"]
        startup = self._request("POST", _STARTUP, {"latitude": lat, "longitude": lon})
        depots = startup.get("depots")
        # At night the top-level flag follows the closed regular depot even
        # when the supermarket remains open. Require explicit per-format rows;
        # search/service-info still verify the selected depot and courier mode.
        night_supermarket = (self._is_supermarket and startup.get("available") is False
                             and isinstance(depots, list)
                             and any(isinstance(d, dict) and d.get("isSupermarket") is False
                                     and d.get("available") is False for d in depots)
                             and any(isinstance(d, dict) and d.get("isSupermarket") is True
                                     and d.get("available") is True
                                     and isinstance(d.get("depotId"), str) and d["depotId"] for d in depots))
        if startup.get("exists") is not True or (startup.get("available") is not True and not night_supermarket):
            raise grocery.StoreError("LAVKA_DELIVERY_UNAVAILABLE")
        if not _same_city(city, startup.get("cityName")):
            raise grocery.StoreError("LAVKA_ADDRESS_UNVERIFIED")
        if not isinstance(depots, list) or not depots:
            raise grocery.StoreError("LAVKA_DEPOT_UNVERIFIED")
        if not any(isinstance(d, dict) and d.get("available") is True and d.get("isSupermarket") is self._is_supermarket
                   and isinstance(d.get("depotId"), str) and d["depotId"] for d in depots):
            raise grocery.StoreError("LAVKA_DEPOT_UNVERIFIED")
        return startup

    def resolve(self, address: str) -> tuple[dict, dict]:
        location = self.resolve_location(address)
        return location, self.startup_for_location(location)

    def search(self, query: str, location: dict):
        body = {"additionalData": {"cartId": str(uuid.uuid4()), "city": location["city"],
                                   "street": location["street"], "house": location["house"], "comment": ""},
                "text": query, "position": {"location": [location["lon"], location["lat"]]},
                "productsLimit": 32, "subcategoriesLimit": 0, "depotType": self._depot_type,
                "useRetail": True, "source": "manual_input", "cart": {"cartItems": []},
                "currencySign": "₽"}
        result = self._request("POST", _SEARCH, body)
        if (not isinstance(result.get("layoutItems"), list) or not isinstance(result.get("cacheProducts"), list)
                or len(result["layoutItems"]) > 1000 or len(result["cacheProducts"]) > 1000):
            raise grocery.StoreError("LAVKA_SEARCH_SCHEMA_CHANGED: result_arrays_or_limit")
        return result

    def service_info(self, location: dict, result: dict):
        offer = result.get("offerId")
        if not isinstance(offer, str) or not offer:
            raise grocery.StoreError("LAVKA_SEARCH_SCHEMA_CHANGED: offer_id")
        params = {"additionalData[city]": location["city"], "additionalData[street]": location["street"],
                  "additionalData[house]": location["house"], "additionalData[comment]": "",
                  "position[location][0]": location["lon"], "position[location][1]": location["lat"],
                  "fallbackCurrencySign": "₽", "depotType": self._depot_type, "offerId": offer}
        return self._request("GET", _SERVICE + "?" + urlencode(params))


def validate_address(address: str, lavka_format="large", *, session_factory=None) -> dict:
    """Validate provider address and format-specific service zone, without selecting or saving it."""
    address = _text(address, "INVALID_DELIVERY_ADDRESS", 300)
    if not re.search(r"[0-9]", address):
        raise grocery.StoreError("INVALID_DELIVERY_ADDRESS")
    format_config(lavka_format)
    result = {"store": "lavka", "requested_address": address, "lavka_format": lavka_format,
              "status": "unsupported", "exact_verified": False, "delivery_verified": False,
              "delivery_zone_verified": False, "courier_selection_verified": False,
              "verification_scope": "unverified",
              "warning": "Delivery zone only; courier mode, ETA and product availability require search/service-info.",
              "candidates": [], "requires_confirmation": False,
              "source": "Lavka guest suggest, reverse geocode and startup; suggestions are untrusted labels"}
    try:
        with _Guest(session_factory=session_factory, lavka_format=lavka_format) as guest:
            guest.bootstrap()
            location = guest.resolve_location(address)
            observed = ", ".join(location[k] for k in ("city", "street", "house"))
            result.update(status="exact", exact_verified=True, normalized_address=observed)
            try:
                guest.startup_for_location(location)
            except grocery.StoreError as exc:
                result["reason"] = str(exc).split(":", 1)[0]
            else:
                result.update(delivery_zone_verified=True, reason=None,
                              verification_scope="geocoded_house_and_startup_delivery_zone")
    except AddressNotExact as exc:
        result.update(status=exc.reason, candidates=exc.candidates, requires_confirmation=bool(exc.candidates),
                      reason="LAVKA_ADDRESS_NOT_EXACT")
    except grocery.StoreError as exc:
        result["reason"] = str(exc).split(":", 1)[0]
    return result


def search(query: str, address: str, limit: int = 20, delivery_max_minutes: int | None = None,
           *, session_factory=None, lavka_format="large", session_context=None, config_root=None) -> SearchEvidence:
    """Return private evidence for a caller; never directly serialize as a tool result."""
    query = _text(query, "INVALID_QUERY")
    address = _text(address, "INVALID_DELIVERY_ADDRESS", 300)
    if not re.search(r"[0-9]", address):
        raise grocery.StoreError("INVALID_DELIVERY_ADDRESS")
    if type(limit) is not int or not 1 <= limit <= 100:
        raise grocery.StoreError("INVALID_LIMIT")
    if delivery_max_minutes is not None and (type(delivery_max_minutes) is not int
                                              or not 1 <= delivery_max_minutes <= 1440):
        raise grocery.StoreError("INVALID_DELIVERY_DEADLINE")
    format_config(lavka_format)
    with _Guest(session_factory=session_factory, lavka_format=lavka_format,
                session_context=session_context, config_root=config_root) as guest:
        guest.bootstrap()
        location, startup = guest.resolve(address)
        result = guest.search(query, location)
        service = guest.service_info(location, result)
        return SearchEvidence(location, startup, result, service, limit, delivery_max_minutes,
                              lavka_format, guest.session_applied)
