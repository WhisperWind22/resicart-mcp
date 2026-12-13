"""Shared browser capture validation; no browser launch, UI, or session publication."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import time
from urllib.parse import parse_qs, urlsplit

from .browser_refresh import RefreshError

WB_PATHS = frozenset(
    {
        "/__internal/u-search/exactmatch/ru/common/v18/search",
        "/__internal/u-card/cards/v4/detail",
        "/__internal/search/exactmatch/ru/common/v18/search",
        "/__internal/card/cards/v4/detail",
    }
)
WB_HEADERS = frozenset(
    {
        "authorization",
        "deviceid",
        "x-userid",
        "x-spa-version",
        "user-agent",
        "cookie",
        "accept",
        "accept-language",
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "sec-ch-ua-platform",
        "x-requested-with",
        "sec-fetch-dest",
        "sec-fetch-mode",
        "sec-fetch-site",
    }
)
MAX_BODY = 4 * 1024 * 1024


def strict_json(raw):
    def pairs(items):
        result = {}
        for k, v in items:
            if k in result:
                raise ValueError
            result[k] = v
        return result

    return json.loads(
        raw, object_pairs_hook=pairs, parse_constant=lambda _: (_ for _ in ()).throw(ValueError())
    )


def wb_url(url):
    try:
        u = urlsplit(url)
        return (
            u.scheme == "https"
            and u.netloc == "www.wildberries.ru"
            and not u.fragment
            and u.path in WB_PATHS
        )
    except ValueError:
        return False


def wb_snapshot(url, status, mime, headers, body, captured, *, now=None):
    """No request replay. Importer later validates the complete header/cookie contract."""
    try:
        now = time.time() if now is None else now
        if not wb_url(url) or status != 200 or not now - 60 <= captured <= now + 30:
            raise ValueError
        path = urlsplit(url).path
        if mime.split(";")[0].strip() not in ("application/json", "text/plain"):
            raise ValueError
        if mime.split(";")[0].strip() == "text/plain" and "/u-" not in path:
            raise ValueError
        if not isinstance(body, bytes) or len(body) > MAX_BODY:
            raise ValueError
        data = strict_json(body)
        if not isinstance(data, dict):
            raise ValueError
        products = data.get(
            "products",
            data.get("data", {}).get("products") if isinstance(data.get("data"), dict) else None,
        )
        if not isinstance(products, list):
            raise ValueError
        dest = parse_qs(urlsplit(url).query).get("dest", [])
        if len(dest) != 1 or not re.fullmatch(r"-?[0-9]{1,12}(?:,-?[0-9]{1,12}){0,4}", dest[0]):
            raise ValueError
        if not isinstance(headers, dict) or len(headers) > 128:
            raise ValueError
        selected = {}
        for k, v in headers.items():
            name = k.lower()
            if name not in WB_HEADERS:
                continue
            if (
                name in selected
                or not isinstance(v, str)
                or not 1 <= len(v) <= (65536 if name == "cookie" else 8192)
                or any(ord(x) < 32 or ord(x) > 126 for x in v)
            ):
                raise ValueError
            selected[name] = v
        return dict(
            version=1,
            store="wildberries",
            captured_at=captured,
            source_path=path,
            status=200,
            content_type="application/json",
            dest=dest[0],
            headers=selected,
        )
    except Exception:
        raise RefreshError("BROWSER_WB_REQUEST_REQUIRED") from None


async def cdp_cookies(context, page, *, context_id=None):
    session = await context.new_cdp_session(page)
    try:
        identity = context_id
        if identity is None:
            info = await session.send("Target.getTargetInfo")
            identity = info.get("targetInfo", {}).get("browserContextId")
        if not isinstance(identity, str) or not identity:
            raise RefreshError("BROWSER_CAPTURE_FAILED")
        cookies = (await session.send("Storage.getCookies", {"browserContextId": identity})).get(
            "cookies"
        )
        agent = (await session.send("Browser.getVersion")).get("userAgent")
        if not isinstance(cookies, list) or len(cookies) > 4096:
            raise RefreshError("BROWSER_COOKIE_INVALID")
        return cookies, agent
    finally:
        await session.detach()


async def cdp_wb_response(event, session, captured_at):
    """Capture an allowed paused response; headers belong to its original request.

    Lightpanda's response event can show the cookie jar after Set-Cookie. The
    request guard supplies the cached request-stage headers instead. Never replay
    the request or turn a later disk read into a newly captured credential.
    """
    try:
        request = event["request"]
        if (
            request["method"] != "GET"
            or not wb_url(request["url"])
            or event.get("responseStatusCode") != 200
        ):
            return None
        response_headers = event.get("responseHeaders", [])
        if not isinstance(response_headers, list) or len(response_headers) > 128:
            return None
        headers = {}
        for header in response_headers:
            name, value = header["name"].lower(), header["value"]
            if name in ("content-type", "content-length"):
                if name in headers or not isinstance(value, str):
                    return None
                headers[name] = value
        if "content-length" in headers and not 0 <= int(headers["content-length"]) <= MAX_BODY:
            return None
        response = await asyncio.wait_for(
            session.send(
                "Fetch.getResponseBody",
                {
                    "requestId": event["requestId"],
                },
            ),
            3,
        )
        body = response["body"]
        if not isinstance(body, str) or len(body) > 4 * ((MAX_BODY + 2) // 3):
            return None
        if response.get("base64Encoded") is True:
            raw = base64.b64decode(body, validate=True)
        elif response.get("base64Encoded") is False:
            raw = body.encode("utf-8")
        else:
            return None
        return wb_snapshot(
            request["url"],
            200,
            headers.get("content-type", ""),
            request["headers"],
            raw,
            captured_at,
        )
    except Exception:
        return None  # Another fresh, valid response may follow; never log payloads.
