"""Ozon HTTP client without browser fallback or automatic retries; see README.md."""
from __future__ import annotations

import atexit
import logging
import os
import threading
from datetime import date
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

from . import courier, parse
from . import http_transport as browser
from .filters import FACET_KEYS
from .store_proxy import store_proxy

log = logging.getLogger(__name__)

SITE = browser.SITE
API = browser.API
WIDGET_URL = SITE + "/api/composer-api.bx/widget/json/v2?widgetStateId="
ACTION_URL = SITE + "/api/composer-api.bx/_action/"

SORTS = {
    "popular": None,          # Ozon's default ("Популярные", sorting=score)
    "price_asc": "price",
    "price_desc": "price_desc",
    "rating": "rating",
    "newest": "new",
    "discount": "discount",
}


class OzonError(RuntimeError):
    """Anything that stops a tool from returning trustworthy data."""


class Blocked(OzonError):
    pass


class RateLimited(OzonError):
    pass


class NotFound(OzonError):
    pass


def cache_dir() -> Path:
    root = os.environ.get("OZON_CACHE_DIR") or os.path.join(
        os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "ozon-mcp"
    )
    path = Path(root)
    path.mkdir(parents=True, exist_ok=True)
    try:
        path.chmod(0o700)
    except OSError:
        pass
    return path


class OzonClient:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._location_setting = (os.environ.get("OZON_LOCATION") or "").strip() or None
        headless = os.environ.get("OZON_HEADLESS", "1") != "0"
        proxy = store_proxy() or os.environ.get("OZON_PROXY") or None
        min_interval = float(os.environ.get("OZON_MIN_INTERVAL", "1.0"))
        idle = float(os.environ.get("OZON_IDLE_TIMEOUT", "600"))
        state_dir = cache_dir()
        self._thread = browser.BrowserThread(
            lambda: browser.Browser(state_dir, headless=headless, proxy=proxy,
                                    location=self._location_setting, min_interval=min_interval),
            idle_timeout=idle,
        )
        self._location: dict | None = None
        atexit.register(self._thread.stop)

    # ---- region ------------------------------------------------------------------

    def region(self) -> dict:
        """Observed delivery city, not an unverified claim about a pickup point."""
        destination = courier.region()
        if destination is not None:
            return destination
        status = self._thread.location_status or {}
        loc = dict(status.get("observed") or self._location or {})
        loc.pop("area_id", None)
        loc.update({
            "source": "Ozon JSON via HTTP-only transport; cookies supplied locally",
            "expected_city": status.get("expected_city"),
            "verification_scope": "city_only",
            "verified_at": status.get("verified_at"),
            "warning": "Exact delivery address / pickup point is NOT verified or changed by this transport.",
        })
        return loc

    def today(self) -> date:
        return parse.region_today(self._location)

    # ---- transport -----------------------------------------------------------------

    def _request(self, url: str, method: str = "GET", body: Any = None,
                 allow_404: bool = False) -> tuple[int, dict]:
        try:
            with browser.request_lock(self._lock):
                resp = self._thread.call(lambda b: b.fetch(url, method, body))
                data = resp.json()
                if (resp.status == 200 or (resp.status == 404 and allow_404)) and isinstance(data, dict):
                    if url.startswith(API):
                        courier.verify_page(data)
                    self._remember_location(data)
                    observed = (self._thread.location_status or {}).get("observed")
                    if observed:
                        self._location = dict(observed)
                    return resp.status, data
                if resp.status >= 500:
                    raise OzonError(f"Ozon returned HTTP {resp.status}; no automatic retry")
                if resp.status == 429:
                    raise RateLimited("HTTP 429: no automatic retry; wait before trying again")
                if resp.status in (301, 302, 303, 307, 308, 401, 403) or data is None:
                    raise Blocked(f"HTTP_ONLY_BLOCKED (HTTP {resp.status}): this session cannot be used "
                                  "by the HTTP transport. No browser fallback or retry was attempted.")
                raise OzonError(f"Ozon returned HTTP {resp.status}; response body withheld")
        except browser.ChallengeFailed as exc:
            raise Blocked(str(exc)) from None
        except browser.BrowserError as exc:
            raise OzonError(str(exc)) from None

    def _remember_location(self, data: dict) -> None:
        loc = parse.location(data)
        if loc and loc.get("city"):
            self._location = loc

    def page(self, path: str, allow_404: bool = False) -> tuple[int, dict]:
        """A composer page by its site path ("/search/?text=...", "/product/123/")."""
        return self._request(API + quote(path, safe=""), allow_404=allow_404)

    def addressbook(self) -> dict:
        """Internal fixed read: selected courier evidence; never export the full list."""
        return self._request(browser.ADDRESSBOOK_URL)[1]

    def widget_state(self, state_id: str, async_data: str) -> dict | None:
        """A widget the site loads after the page (e.g. webDelivery)."""
        _, data = self._request(WIDGET_URL + quote(state_id, safe=""), "POST", {"asyncData": async_data})
        state = data.get("state")
        state = parse._loads(state) if isinstance(state, str) else state
        return state if isinstance(state, dict) else None

    def action(self, name: str, body: dict) -> dict:
        _, data = self._request(ACTION_URL + name, "POST", body)
        return data

    # ---- storefront -------------------------------------------------------------------

    def search(self, query: str, page: int, sort: str, price_min: int | None,
               price_max: int | None, auto_category: bool,
               selected_filters: dict[str, list[str]] | None = None, *, fresh: bool = False) -> dict:
        if type(fresh) is not bool:
            raise OzonError("INVALID_FRESH_CONTEXT: expected a boolean")
        if selected_filters and not set(selected_filters).issubset(FACET_KEYS):
            raise OzonError("UNSUPPORTED_FILTER: unsupported native facet")
        params: dict[str, Any] = {"text": query}
        params.update({"miniapp": "supermarket"} if fresh else {"from_global": "true"})
        if not auto_category:
            params["deny_category_prediction"] = "true"
        if SORTS.get(sort):
            params["sorting"] = SORTS[sort]
        if price_min is not None or price_max is not None:
            low = max(0, price_min or 0)
            high = price_max if price_max is not None else 99_999_999
            params["currency_price"] = f"{low}.000;{high}.000"
        if page > 1:
            params["page"] = page
        for key, values in (selected_filters or {}).items():
            params[key] = ",".join(values)
        path = browser.FRESH_SEARCH_PATH if fresh else "/search/"
        _, data = self.page(path + "?" + urlencode(params))
        if "widgetStates" not in data:
            raise OzonError("Ozon returned a search answer without results widgets; not passing it on")
        return data

    def fresh_search(self, query: str, page: int = 1, sort: str = "popular",
                     price_min: int | None = None, price_max: int | None = None,
                     selected_filters: dict[str, list[str]] | None = None) -> dict:
        """Use the observed Ozon Fresh search context, without a marketplace fallback."""
        return self.search(query, page, sort, price_min, price_max, True, selected_filters, fresh=True)

    def product(self, sku: int) -> dict:
        status, data = self.page(f"/product/{sku}/", allow_404=True)
        if status == 404:
            raise NotFound(f"Ozon has no product page for SKU {sku} (removed, merged into another card, or a wrong number)")
        return data

    def product_details(self, sku: int) -> dict:
        """The card's second half: full characteristics and description."""
        _, data = self.page(f"/product/{sku}/?layout_container=pdpPage2column&layout_page_index=2")
        return data

    def delivery(self, product_page: dict) -> dict | None:
        entry = parse.async_widget(product_page, "webDelivery")
        if not entry:
            return None
        return self.widget_state(entry["stateId"], entry["asyncData"])

    def cart_button(self, sku: int) -> dict:
        return self.action(f"v2/pdpGetButtonTexts?product_id={sku}", {"params": {
            "hideQuantButton": "false", "inCartPosition": "subtitle", "pageType": "pdp",
            "toCartPosition": "subtitle",
        }})

    def all_variants(self, sku: int) -> dict:
        _, data = self.page(f"/modal/aspectsNew?from_sku={sku}&product_id={sku}")
        return data

    def other_offers(self, sku: int) -> dict:
        _, data = self.page(f"/modal/otherOffersFromSellers?product_id={sku}&sort=price")
        return data

    def price_drop(self, sku: int) -> dict:
        _, data = self.page(f"/modal/web_pdp_lower_price?product_id={sku}")
        return data

    def reviews(self, sku: int, page: int, sort: str, this_sku_only: bool) -> dict:
        params = {"reviewsVariantMode": 1 if this_sku_only else 2, "sort": parse.REVIEW_SORTS[sort]}
        if page > 1:
            params["page"] = page
        _, data = self.page(f"/product/{sku}/reviews/?" + urlencode(params))
        if parse.widget(data, "webListReviews") is None:
            if parse.widget(data, "userAdultModal"):
                raise OzonError(_ADULT)
            raise OzonError(f"Ozon returned no review list for SKU {sku}")
        return data

    def review_comments(self, review_id: str, sku: int) -> dict:
        return self.action("rpGetCommentsByReviewUuid", {
            "reviewUuid": review_id, "sku": str(sku), "rootSku": str(sku), "limit": 10, "offset": 0,
        })


_ADULT = (
    "Ozon shows this product only after an 18+ confirmation with a date of birth. "
    "The server does not submit personal data or legal confirmations on your behalf; "
    "open the page in a browser to see it."
)
ADULT_MESSAGE = _ADULT
