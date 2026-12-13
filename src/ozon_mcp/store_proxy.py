"""Explicit loopback SOCKS transport for store requests."""
from __future__ import annotations

import os
import re

from .http_transport import BrowserError


def store_proxy() -> str | None:
    """Return only an explicitly configured local SOCKS proxy; never use ambient proxy settings."""
    value = os.environ.get("LOCALCART_PROXY")
    if value is None:
        return None
    match = re.fullmatch(r"socks5h://127\.0\.0\.1:([1-9][0-9]{0,4})", value)
    if not match or int(match.group(1)) > 65535:
        raise BrowserError("CONFIG_INVALID: LOCALCART_PROXY must be a loopback socks5h URL")
    return value


def session_options() -> dict:
    proxy = store_proxy()
    return {"proxy": proxy} if proxy is not None else {}
