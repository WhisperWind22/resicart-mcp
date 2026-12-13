"""Narrow first-party HttpOnly CHIPS jar for a verified Lightpanda backend.

Partitioned cookies never enter Lightpanda's unpartitioned store. The caller must
use a backend which rejects Partitioned at every native cookie setter, intercept
every request/response hop, and stop the attempt on any error from this module.
"""

from __future__ import annotations

from copy import deepcopy
from datetime import timezone
from email.utils import parsedate_to_datetime
import math
import re
import time
from urllib.parse import urlsplit

from .accounts.core import AccountError
from .server_refresh import ServerRefreshError
from .store_sessions import normalize_snapshot

SITE = "https://ozon.ru"
HOSTS = frozenset(("ozon.ru", "www.ozon.ru"))
PARTITION = {"topLevelSite": SITE, "hasCrossSiteAncestor": False}
TOKEN = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
COOKIE_VALUE = re.compile(r"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*")
MAX_HEADER = 8192


def _deny(code="COOKIE_PARTITION_DENIED"):
    raise ServerRefreshError(code)


def _clock(now):
    now = time.time() if now is None else now
    if type(now) not in (float, int) or not math.isfinite(now) or now < 0:
        _deny("POLICY_DENIED")
    return now


def _text(value, limit=MAX_HEADER):
    if (not isinstance(value, str) or len(value) > limit
            or any(ord(c) < 32 or ord(c) == 127 for c in value)):
        _deny("POLICY_DENIED")
    return value


def _url(value):
    try:
        parsed = urlsplit(_text(value))
        if (parsed.scheme != "https" or parsed.hostname not in HOSTS
                or parsed.username is not None or parsed.password is not None
                or parsed.port not in (None, 443) or parsed.fragment):
            return None
        return parsed
    except (ValueError, TypeError):
        return None


def _key(row):
    return row["domain"], row["path"], row["name"]


def _path_matches(path, target):
    return target == path or target.startswith(path) and (
        path.endswith("/") or target[len(path):].startswith("/")
    )


def _default_path(path):
    if not path.startswith("/"):
        return "/"
    return path.rsplit("/", 1)[0] or "/"


class FirstPartyPartitionJar:
    """One Ozon catalog/home attempt; not a generic browser cookie store."""

    def __init__(self, job, cookies, *, now=None):
        if not isinstance(job, dict):
            _deny("POLICY_DENIED")
        if (job.get("store"), job.get("scope"), job.get("context_id")) != (
            "ozon", "catalog", "home"
        ) or job.get("account_consent", False) or job.get("yandex_sso_consent", False):
            _deny()
        rows = self._normalize(cookies, _clock(now))
        if not rows:
            _deny("SEED_INVALID")
        self._browser = [row for row in rows if "partitionKey" not in row]
        self._partitioned = {}
        for row in rows:
            if "partitionKey" in row:
                self._validate_partition(row)
                self._partitioned[_key(row)] = row
        self._check_names(self._browser, self._partitioned.values())

    def _normalize(self, cookies, now):
        if cookies == []:
            return []
        snapshot = dict(version=1, store="ozon", scope="catalog", context_id="home",
                        account_consent=False, yandex_sso_consent=False, incognito=True,
                        captured_at=now, user_agent="ResiCart Lightpanda partition jar",
                        cookies=deepcopy(cookies))
        try:
            return normalize_snapshot(snapshot, now=now)["cookies"]
        except AccountError as exc:
            if str(exc) == "NO_LIVE_COOKIES":
                return []
            _deny("COOKIE_PARTITION_DENIED" if str(exc) == "COOKIE_PARTITION_DENIED"
                  else "SEED_INVALID")

    @staticmethod
    def _validate_partition(row):
        if (row.get("partitionKey") != PARTITION or row.get("httpOnly") is not True
                or row.get("secure") is not True or row.get("sameSite") != "no_restriction"
                or not COOKIE_VALUE.fullmatch(row["value"])):
            _deny()
        if row["name"].startswith("__Host-") and (
            row["hostOnly"] is not True or row["path"] != "/"
        ):
            _deny()

    @staticmethod
    def _check_names(ordinary, partitioned):
        names = [row["name"] for row in partitioned]
        if len(names) != len(set(names)) or set(names) & {r["name"] for r in ordinary}:
            _deny("POLICY_DENIED")

    def browser_seed(self):
        return deepcopy(self._browser)

    def _active(self, now):
        return [row for row in self._partitioned.values()
                if row["session"] or row["expires"] > now]

    def merge_browser(self, cookies, *, now=None):
        now = _clock(now)
        ordinary = self._normalize(cookies, now)
        if any("partitionKey" in row for row in ordinary):
            _deny()
        external = self._active(now)
        self._check_names(ordinary, external)
        return deepcopy(self._normalize(ordinary + external, now))

    def request_headers(self, headers, url, *, now=None):
        now = _clock(now)
        if not isinstance(headers, dict) or len(headers) > 128:
            _deny("POLICY_DENIED")
        out, cookie, cookie_index = [], "", None
        for name, value in headers.items():
            if not isinstance(name, str) or len(name) > 128 or not TOKEN.fullmatch(name):
                _deny("POLICY_DENIED")
            _text(value)
            if name.casefold() == "cookie":
                if cookie_index is not None:
                    _deny("POLICY_DENIED")
                cookie, cookie_index = value, len(out)
            out.append({"name": name, "value": value})
        names = set()
        for pair in cookie.split(";") if cookie else []:
            name, sep, value = pair.strip().partition("=")
            if not sep or not TOKEN.fullmatch(name) or name in names:
                _deny("POLICY_DENIED")
            names.add(name)
        if names & {r["name"] for r in self._partitioned.values()}:
            _deny("POLICY_DENIED")
        target = _url(url)
        extra = []
        if target is not None:
            for row in sorted(self._active(now), key=lambda r: -len(r["path"])):
                domain = row["domain"].lstrip(".")
                match = target.hostname == domain or (
                    not row["hostOnly"] and target.hostname.endswith("." + domain)
                )
                if match and _path_matches(row["path"], target.path or "/"):
                    extra.append(row["name"] + "=" + row["value"])
        if extra:
            combined = "; ".join(([cookie] if cookie else []) + extra)
            if len(combined) > MAX_HEADER:
                _deny("POLICY_DENIED")
            if cookie_index is None:
                out.append({"name": "Cookie", "value": combined})
            else:
                out[cookie_index]["value"] = combined
        if sum(len(h["name"]) + len(h["value"]) for h in out) > 65536:
            _deny("POLICY_DENIED")
        return out

    def observe_response(self, headers, url, *, now=None):
        now = _clock(now)
        if not isinstance(headers, list) or len(headers) > 256:
            _deny("POLICY_DENIED")
        updated = deepcopy(self._partitioned)
        for header in headers:
            if not isinstance(header, dict) or set(header) != {"name", "value"}:
                _deny("POLICY_DENIED")
            name, value = header["name"], header["value"]
            if not isinstance(name, str) or not TOKEN.fullmatch(name):
                _deny("POLICY_DENIED")
            _text(value)
            if name.casefold() != "set-cookie":
                continue
            parts = [part.strip() for part in value.split(";")]
            if not any(part.partition("=")[0].strip().casefold() == "partitioned"
                       for part in parts[1:]):
                continue
            row = self._parse_partition(parts, url, now)
            if any(r["name"] == row["name"] and _key(r) != _key(row)
                   for r in updated.values()):
                _deny("POLICY_DENIED")
            if not row["session"] and row["expires"] <= now:
                updated.pop(_key(row), None)
            else:
                updated[_key(row)] = row
            self._check_names(self._browser, updated.values())
            if len(updated) + len(self._browser) > 512:
                _deny("POLICY_DENIED")
        self._partitioned = updated

    def _parse_partition(self, parts, url, now):
        target = _url(url)
        if target is None or len(parts) > 32:
            _deny()
        name, sep, value = parts[0].partition("=")
        if (not sep or len(name) > 1024 or not TOKEN.fullmatch(name)
                or not COOKIE_VALUE.fullmatch(value)):
            _deny("POLICY_DENIED")
        attrs = {}
        for part in parts[1:]:
            if not part:
                continue
            attr, sep, val = part.partition("=")
            attr = attr.strip().casefold()
            if (not TOKEN.fullmatch(attr) or attr in attrs or attr not in {
                "partitioned", "httponly", "secure", "samesite", "domain", "path",
                "max-age", "expires", "priority",
            }):
                _deny("POLICY_DENIED")
            if attr in ("partitioned", "httponly", "secure") and sep:
                _deny("POLICY_DENIED")
            attrs[attr] = val.strip() if sep else None
        if (not all(attr in attrs for attr in ("partitioned", "httponly", "secure"))
                or (attrs.get("samesite") or "").casefold() != "none"):
            _deny()
        if "priority" in attrs and (attrs["priority"] or "").casefold() not in {
            "low", "medium", "high"
        }:
            _deny("POLICY_DENIED")
        host_only = "domain" not in attrs
        domain = target.hostname
        if not host_only:
            raw = attrs["domain"]
            if not raw or raw.startswith("..") or raw.endswith("."):
                _deny()
            domain = raw.lstrip(".").casefold()
            if domain not in HOSTS or not (target.hostname == domain or
                                           target.hostname.endswith("." + domain)):
                _deny()
            domain = "." + domain
        path = attrs.get("path")
        if not path or not path.startswith("/"):
            path = _default_path(target.path or "/")
        expiry = None
        if "max-age" in attrs:
            age = attrs["max-age"]
            if not age or not re.fullmatch(r"-?[0-9]{1,10}", age) or abs(int(age)) > 2**31 - 1:
                _deny("POLICY_DENIED")
            expiry = now + int(age)
        elif "expires" in attrs:
            try:
                date = parsedate_to_datetime(attrs["expires"])
                if date.tzinfo is None:
                    date = date.replace(tzinfo=timezone.utc)
                expiry = date.timestamp()
            except (ValueError, TypeError, OverflowError):
                _deny("POLICY_DENIED")
        row = dict(name=name, value=value, domain=domain, path=path, secure=True,
                   httpOnly=True, hostOnly=host_only, sameSite="no_restriction",
                   session=expiry is None, expires=expiry, partitionKey=deepcopy(PARTITION))
        self._validate_partition(row)
        if expiry is None or expiry > now:
            normalized = self._normalize([row], now)
            if len(normalized) != 1:
                _deny("POLICY_DENIED")
            row = normalized[0]
        return row
