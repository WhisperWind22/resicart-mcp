"""Optional Linux server session renewal policy; no browser imported in the MCP runtime."""

from __future__ import annotations

from contextlib import contextmanager
import fcntl
import json
import math
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import time
from urllib.parse import unquote, urlsplit

from .accounts.core import AccountError, LABEL, canonical, digest, private_directory
from .store_sessions import HOSTS, FIELDS, normalize_snapshot, read_private, save_private

ACCOUNT_STORES = frozenset({"ozon", "wildberries", "lavka", "lamoda"})
COOKIE_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]{1,1024}")
JOB_FIELDS = {
    "store",
    "scope",
    "context_id",
    "renew_cookie_names",
    "identity_cookie_names",
    "account_consent",
    "yandex_sso_consent",
    "refresh_post_paths",
    "refresh_mode",
}
DEFAULTS = {
    "browser": "chromium",
    "timeout": 60,
    "cooldown": 900,
    "refresh_before": 300,
    "max_seed_age": 86400,
    "min_available_mb": 512,
}
CODES = frozenset(
    {
        "UPDATED_UNVERIFIED",
        "NOT_DUE",
        "COOLDOWN",
        "DISABLED",
        "BUSY",
        "CONFIG_INVALID",
        "SEED_INVALID",
        "REAUTH_REQUIRED",
        "IDENTITY_UNVERIFIED",
        "IDENTITY_CHANGED",
        "NO_CREDENTIAL_ROTATION",
        "INTERACTIVE_AUTH_REQUIRED",
        "INSUFFICIENT_MEMORY",
        "RESOURCE_UNKNOWN",
        "BROWSER_START_FAILED",
        "BROWSER_TIMEOUT",
        "BROWSER_FAILED",
        "ROOT_DENIED",
        "DEPENDENCY_MISSING",
        "SOURCE_CHANGED",
        "IMPORT_OUTCOME_UNKNOWN",
        "WB_REQUEST_REQUIRED",
        "WB_DESTINATION_CHANGED",
        "COOKIE_PARTITION_DENIED",
        "POLICY_DENIED",
        "CLOCK_CHANGED",
        "LIVE_CAPTURE_REQUIRED",
    }
)
LATCH = frozenset(
    {
        "COOKIE_PARTITION_DENIED",
        "INTERACTIVE_AUTH_REQUIRED",
        "REAUTH_REQUIRED",
        "IDENTITY_CHANGED",
        "IDENTITY_UNVERIFIED",
        "IMPORT_OUTCOME_UNKNOWN",
    }
)
MUTATION = re.compile(
    r"(?:cart|basket|checkout|payment|purchase|submit|logout|logoff|addtocart|_action|delete|remove)",
    re.I,
)


class ServerRefreshError(ValueError):
    """Only fixed error codes cross the worker boundary."""


def _absolute(value):
    return (
        isinstance(value, str)
        and value.startswith("/")
        and ".." not in Path(value).parts
        and not any(ord(c) < 32 or ord(c) == 127 for c in value)
    )


def validate_config(value):
    if not isinstance(value, dict) or value.get("enabled") is not True:
        raise ServerRefreshError("DISABLED")
    try:
        c = dict(value)
        if set(c) - (
            {
                "version",
                "enabled",
                "config_dir",
                "state_dir",
                "jobs",
                "proxy",
                "lightpanda_binary",
                "lightpanda_http_proxy",
                "lightpanda_manifest",
            }
            | set(DEFAULTS)
        ):
            raise ValueError
        if type(c["version"]) is not int or c["version"] != 1:
            raise ValueError
        if not all(_absolute(c[k]) for k in ("config_dir", "state_dir")):
            raise ValueError
        for k, v in DEFAULTS.items():
            c.setdefault(k, v)
        ranges = {
            "timeout": (15, 180),
            "cooldown": (300, 86400),
            "refresh_before": (30, 1800),
            "max_seed_age": (3600, 604800),
            "min_available_mb": (128, 65536),
        }
        if any(
            type(c[k]) is not int or not low <= c[k] <= high for k, (low, high) in ranges.items()
        ):
            raise ValueError
        if c["browser"] not in ("chromium", "headless-shell", "lightpanda"):
            raise ValueError
        if c["browser"] == "lightpanda":
            if not _absolute(c.get("lightpanda_binary")):
                raise ValueError
            if "lightpanda_manifest" in c and not _absolute(c["lightpanda_manifest"]):
                raise ValueError
            proxy = c.get("lightpanda_http_proxy")
            if proxy is not None:
                m = (
                    re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})", proxy)
                    if isinstance(proxy, str)
                    else None
                )
                if not m or int(m[1]) > 65535:
                    raise ValueError
            if c.get("proxy") is not None:
                raise ValueError  # SOCKS is not Lightpanda's HTTP proxy.
        elif any(k in c for k in ("lightpanda_binary", "lightpanda_http_proxy", "lightpanda_manifest")):
            raise ValueError
        if c.get("proxy") is not None:
            m = re.fullmatch(r"socks5://127\.0\.0\.1:([1-9][0-9]{0,4})", c["proxy"])
            if not m or int(m[1]) > 65535:
                raise ValueError
        if not isinstance(c["jobs"], list) or not 1 <= len(c["jobs"]) <= 13:
            raise ValueError
        seen = set()
        jobs = []
        for source in c["jobs"]:
            if not isinstance(source, dict) or set(source) - JOB_FIELDS:
                raise ValueError
            j = dict(source)
            for k, v in {
                "scope": "catalog",
                "context_id": "home",
                "renew_cookie_names": [],
                "identity_cookie_names": [],
                "account_consent": False,
                "yandex_sso_consent": False,
                "refresh_post_paths": [],
            }.items():
                j.setdefault(k, v)
            if j["store"] not in HOSTS or j["scope"] not in ("catalog", "account"):
                raise ValueError
            if not isinstance(j["context_id"], str) or not LABEL.fullmatch(j["context_id"]):
                raise ValueError
            if type(j["account_consent"]) is not bool or j["account_consent"] != (
                j["scope"] == "account"
            ):
                raise ValueError
            if type(j["yandex_sso_consent"]) is not bool:
                raise ValueError
            if j["scope"] == "account" and j["store"] not in ACCOUNT_STORES:
                raise ValueError
            if j["yandex_sso_consent"] and (j["store"] != "lavka" or j["scope"] != "account"):
                raise ValueError
            for k in ("renew_cookie_names", "identity_cookie_names"):
                names = j[k]
                if (
                    not isinstance(names, list)
                    or len(names) > 16
                    or any(not isinstance(n, str) or not COOKIE_NAME.fullmatch(n) for n in names)
                    or len(set(names)) != len(names)
                ):
                    raise ValueError
            if j["scope"] == "account" and not j["identity_cookie_names"]:
                raise ValueError
            mode = j.get("refresh_mode", "rotation")
            if mode not in ("rotation", "capture"):
                raise ValueError
            if mode == "capture" and (j["scope"] != "catalog" or j["store"] == "wildberries"
                                      or c["browser"] != "lightpanda"
                                      or not j["identity_cookie_names"]):
                raise ValueError
            if not j["renew_cookie_names"] and mode != "capture" and not (
                j["store"] == "wildberries" and j["scope"] == "catalog"
            ):
                raise ValueError
            if set(j["renew_cookie_names"]) & set(j["identity_cookie_names"]):
                raise ValueError
            paths = j["refresh_post_paths"]
            if not isinstance(paths, list) or len(paths) > 8:
                raise ValueError
            for path in paths:
                if (
                    not isinstance(path, str)
                    or not re.fullmatch(r"/[A-Za-z0-9_./-]{1,200}", path)
                    or path.startswith("//")
                    or ".." in path
                    or MUTATION.search(path)
                ):
                    raise ValueError
            target = (
                "ozon" if j["store"] == "ozon_fresh" else j["store"],
                j["scope"],
                j["context_id"],
            )
            if target in seen:
                raise ValueError
            if target[0] == "ozon" and j["scope"] == "catalog" and j["context_id"] != "home":
                raise ValueError
            seen.add(target)
            jobs.append(j)
        c["jobs"] = jobs
        return json.loads(canonical(c))
    except (KeyError, TypeError, ValueError):
        raise ServerRefreshError("CONFIG_INVALID") from None


def worker_environment():
    allowed = {
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TZ",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "PLAYWRIGHT_BROWSERS_PATH",
    }
    # Nothing inherited from cloud clients, SSH agents, tracing or ambient proxies.
    env = {k: v for k, v in os.environ.items() if k in allowed}
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1])
    return env


def launch_options(c):
    options = {
        "headless": True,
        "chromium_sandbox": True,
        "timeout": min(20000, (c["timeout"] - 5) * 1000),
        "env": worker_environment(),
    }
    if c["browser"] == "chromium":
        options["channel"] = "chromium"
    if c.get("proxy"):
        options["proxy"] = {"server": c["proxy"]}
    return options


def source_path(root, job):
    root = Path(root)
    if job["scope"] == "account":
        return root / "accounts" / job["store"] / job["context_id"] / "session.json"
    if job["store"] in ("ozon", "ozon_fresh"):
        return root / "ozon-cookies.json"
    return root / "contexts" / job["context_id"] / (job["store"] + "-cookies.json")


def job_key(j):
    return j["store"] + "-" + j["scope"] + "-" + j["context_id"]


def _cookie_values(cookies, names):
    result = {}
    for name in names:
        rows = [c for c in cookies if c["name"] == name]
        if len(rows) != 1 or not rows[0]["value"]:
            raise ServerRefreshError("IDENTITY_UNVERIFIED")
        c = rows[0]
        result[name] = (c["domain"], c["path"], c["value"], canonical(c.get("partitionKey")))
    return result


def load_seed(c, j, *, now=None):
    now = time.time() if now is None else now
    path = source_path(c["config_dir"], j)
    try:
        saved = read_private(path)
        store = "ozon" if j["store"] == "ozon_fresh" and j["scope"] == "catalog" else j["store"]
        if not isinstance(saved, dict) or saved.get("store") != store:
            raise ValueError
        if j["scope"] == "account":
            if saved.get("scope") != "account" or saved.get("account_consent") is not True:
                raise ValueError
            if saved.get("yandex_sso_consent") != j["yandex_sso_consent"]:
                raise ValueError
        if store != "ozon" or j["scope"] == "account":
            if saved.get("context_id") != j["context_id"]:
                raise ValueError
        captured = saved.get("captured_at", saved.get("imported_at"))
        until = saved.get("valid_until")
        if any(type(x) not in (int, float) or not math.isfinite(x) for x in (captured, until)):
            raise ValueError
        if captured > now + 30 or until <= captured:
            raise ValueError
        if now - captured > c["max_seed_age"]:
            raise ServerRefreshError("REAUTH_REQUIRED")
        ua = saved.get("user_agent", "ResiCart seed")
        cookies = saved["cookies"]
        if not isinstance(cookies, list) or not 1 <= len(cookies) <= 512:
            raise ValueError
        rows = []
        for item in cookies:
            r = dict(item)
            r.setdefault("sameSite", "unspecified")
            if type(r.get("session")) is not bool:
                raise ValueError
            if r["session"]:
                if r.get("expires") is not None:
                    raise ValueError
            elif type(r.get("expires")) not in (int, float) or not math.isfinite(r["expires"]):
                raise ValueError
            elif r["expires"] <= now:
                continue
            rows.append(r)
        if not rows:
            raise ServerRefreshError("REAUTH_REQUIRED")
        snapshot = dict(
            version=1,
            store=j["store"],
            scope=j["scope"],
            context_id=j["context_id"],
            incognito=True,
            captured_at=now,
            account_consent=j["account_consent"],
            yandex_sso_consent=j["yandex_sso_consent"],
            user_agent=ua,
            cookies=rows,
        )
        wb = j["store"] == "wildberries" and j["scope"] == "catalog"
        if wb:
            # A narrowly scoped cookie validator, not a guessed account credential.
            validate_wb_seed(rows)
        else:
            normalize_snapshot(snapshot, now=now)
        wb_meta = {}
        if wb:
            profile = read_private(path.with_name("wildberries-fashion.json"), 32768)
            auth = read_private(path.with_name("wildberries-session.json"), 32768)
            if (
                not isinstance(profile, dict)
                or not isinstance(profile.get("dest"), str)
                or not re.fullmatch(r"-?[0-9]{1,12}(?:,-?[0-9]{1,12}){0,4}", profile["dest"])
                or not isinstance(auth, dict)
                or auth.get("store") != "wildberries"
                or auth.get("context_id") != j["context_id"]
                or not isinstance(auth.get("headers"), dict)
            ):
                raise ValueError
            wb_meta = {
                "wb_profile_digest": digest(profile),
                "wb_session_digest": digest(auth),
                "wb_dest": profile["dest"],
                "wb_user": auth["headers"].get("x-userid"),
                "wb_bearer_required": "authorization" in auth["headers"],
            }
        identities = _cookie_values(rows, j["identity_cookie_names"])
        if any(not any(x["name"] == name for x in rows) for name in j["renew_cookie_names"]):
            raise ServerRefreshError("REAUTH_REQUIRED")
        return dict(
            snapshot=snapshot,
            source_digest=digest(saved),
            due=until <= now + c["refresh_before"],
            identities=identities,
            path=str(path),
            original=saved,
            **wb_meta,
        )
    except ServerRefreshError:
        raise
    except Exception:
        raise ServerRefreshError("SEED_INVALID") from None


def validate_wb_seed(rows):
    seen = set()
    for r in rows:
        if (
            set(r)
            - {
                "name",
                "value",
                "domain",
                "path",
                "secure",
                "httpOnly",
                "hostOnly",
                "sameSite",
                "session",
                "expires",
            }
            or r.get("domain")
            not in (
                "www.wildberries.ru",
                ".www.wildberries.ru",
                "wildberries.ru",
                ".wildberries.ru",
            )
            or not isinstance(r.get("name"), str)
            or not COOKIE_NAME.fullmatch(r["name"])
            or not isinstance(r.get("value"), str)
            or len(r["value"]) > 16384
            or any(ord(x) < 32 or ord(x) == 127 for x in r["value"])
            or not isinstance(r.get("path"), str)
            or not r["path"].startswith("/")
            or any(
                type(r.get(k)) is not bool for k in ("secure", "httpOnly", "hostOnly", "session")
            )
            or r.get("sameSite") not in ("unspecified", "lax", "strict", "no_restriction")
        ):
            raise ServerRefreshError("SEED_INVALID")
        key = (r["name"], r["domain"], r["path"])
        if key in seen:
            raise ServerRefreshError("SEED_INVALID")
        seen.add(key)


def check_candidate(j, seed, snapshot, *, now=None, capture_witness=None):
    try:
        result = normalize_snapshot(snapshot, now=time.time() if now is None else now)
        if any(
            result[k] != j[k]
            for k in ("store", "scope", "context_id", "account_consent", "yandex_sso_consent")
        ):
            raise ServerRefreshError("POLICY_DENIED")
        identities = _cookie_values(result["cookies"], j["identity_cookie_names"])
        if identities != seed["identities"]:
            raise ServerRefreshError("IDENTITY_CHANGED")
        rotated = False
        for name in j["renew_cookie_names"] + j["identity_cookie_names"]:
            old = [row for row in seed["snapshot"]["cookies"] if row["name"] == name]
            new = [row for row in result["cookies"] if row["name"] == name]
            if len(old) != 1 or len(new) != 1 or not new[0]["value"]:
                raise ServerRefreshError("REAUTH_REQUIRED")
            before, after = old[0], new[0]
            if before.get("partitionKey") != after.get("partitionKey"):
                raise ServerRefreshError("COOKIE_PARTITION_DENIED")
            scope = ("domain", "path", "hostOnly", "secure", "httpOnly")
            if any(before[key] != after[key] for key in scope):
                raise ServerRefreshError("POLICY_DENIED")
            if name in j["renew_cookie_names"]:
                expiry = after.get("expires")
                extended = expiry is not None and expiry > (before.get("expires") or 0)
                rotated |= before["value"] != after["value"] or extended
        if j.get("refresh_mode", "rotation") == "capture":
            check_catalog_witness(j, seed, result, capture_witness, now=now)
        elif not rotated:
            raise ServerRefreshError("NO_CREDENTIAL_ROTATION")
        return {k: result[k] for k in FIELDS}
    except ServerRefreshError:
        raise
    except Exception:
        raise ServerRefreshError("SEED_INVALID") from None


def check_catalog_witness(job, seed, snapshot, witness, *, now=None):
    """Fresh catalog observation, never account authentication or timestamp-only renewal."""
    now = time.time() if now is None else now
    try:
        if job["scope"] != "catalog" or not job["identity_cookie_names"]:
            raise ValueError
        if not isinstance(witness, dict) or set(witness) != {
            "url", "method", "status", "observed_at", "cookie_header"
        }:
            raise ServerRefreshError("LIVE_CAPTURE_REQUIRED")
        observed = witness["observed_at"]
        if (type(observed) not in (int, float) or not math.isfinite(observed)
                or not 0 <= now - observed <= 60
                or observed < seed["snapshot"]["captured_at"]
                or snapshot["captured_at"] != observed
                or witness["method"] != "GET" or type(witness["status"]) is not int
                or witness["status"] != 200):
            raise ServerRefreshError("LIVE_CAPTURE_REQUIRED")
        url = witness["url"]
        if not isinstance(url, str) or len(url) > 8192 or not request_allowed(job, "GET", url):
            raise ValueError
        target = urlsplit(url)
        if target.hostname not in HOSTS[job["store"]] or target.fragment:
            raise ValueError
        def applicable(row):
            domain = row["domain"].lstrip(".")
            if target.hostname != domain and (row["hostOnly"] or not target.hostname.endswith("." + domain)):
                return False
            path, actual = row["path"], target.path or "/"
            if actual != path and not (actual.startswith(path) and (path.endswith("/") or actual[len(path):].startswith("/"))):
                return False
            partition = row.get("partitionKey")
            if partition is not None and (job["store"] not in ("ozon", "ozon_fresh") or partition != {
                "topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": False
            }):
                return False
            return row["session"] or row["expires"] > observed
        header = witness["cookie_header"]
        if not isinstance(header, str) or not header or len(header) > 65536 or any(ord(c) < 32 or ord(c) == 127 for c in header):
            raise ValueError
        sent = {}
        for pair in header.split(";"):
            name, separator, value = pair.strip().partition("=")
            if not separator or not COOKIE_NAME.fullmatch(name) or name in sent:
                raise ValueError
            sent[name] = value
        observed_rows = seed["snapshot"]["cookies"] + snapshot["cookies"]
        pairs = {(r["name"], r["value"]) for r in observed_rows if applicable(r)}
        if any((name, value) not in pairs for name, value in sent.items()):
            raise ValueError
        for name in job["identity_cookie_names"]:
            identity = [r for r in seed["snapshot"]["cookies"] if r["name"] == name and applicable(r)]
            if len(identity) != 1 or sent.get(name) != identity[0]["value"]:
                raise ServerRefreshError("IDENTITY_UNVERIFIED")
    except ServerRefreshError:
        raise
    except (ValueError, TypeError, KeyError):
        raise ServerRefreshError("POLICY_DENIED") from None


def check_browser_seed(cookies, observed):
    """Refuse a backend that silently loses cookie scope or credentials on import.

    CDP may round an expiry to whole seconds and browsers may supply a default
    SameSite value. Neither changes the seed's identity or permits scope loss.
    """
    if not isinstance(observed, list):
        raise ServerRefreshError("SEED_INVALID")
    for expected in cookies:
        matches = [
            row
            for row in observed
            if isinstance(row, dict)
            and all(row.get(key) == expected[key] for key in ("name", "domain", "path"))
        ]
        if len(matches) != 1:
            raise ServerRefreshError("SEED_INVALID")
        actual = matches[0]
        if actual.get("partitionKeyOpaque") or actual.get("partitionKey") != expected.get(
            "partitionKey"
        ):
            raise ServerRefreshError("COOKIE_PARTITION_DENIED")
        if any(
            actual.get(key) != expected[key] for key in ("value", "secure", "httpOnly", "session")
        ):
            raise ServerRefreshError("SEED_INVALID")
        if (not actual["domain"].startswith(".")) != expected["hostOnly"]:
            raise ServerRefreshError("SEED_INVALID")
        same_site = {"lax": "Lax", "strict": "Strict", "no_restriction": "None"}
        if (
            expected.get("sameSite") in same_site
            and actual.get("sameSite") != same_site[expected["sameSite"]]
        ):
            raise ServerRefreshError("SEED_INVALID")
        if not expected["session"]:
            expiry = actual.get("expires")
            if (
                type(expiry) not in (int, float)
                or not math.isfinite(expiry)
                or abs(expiry - expected["expires"]) > 1
            ):
                raise ServerRefreshError("SEED_INVALID")


def check_lightpanda_cookies(baseline, current, *, now=None):
    """Only HttpOnly changes have provable server provenance in Lightpanda 1.0.4.

    Its JS cookie setter ignores Partitioned, so no changed/additional JS-visible
    cookie can be exported safely. HTTP Partitioned headers are rejected by the
    request guard. Compare to the post-seed jar to account for browser defaults.
    """
    now = time.time() if now is None else now

    def script_cookies(rows):
        result = {}
        for row in rows:
            if "partitionKey" in row:
                raise ServerRefreshError("COOKIE_PARTITION_DENIED")
            if row["httpOnly"]:
                continue
            if not row["session"] and row["expires"] <= now:
                continue
            key = (row["name"], row["domain"], row["path"])
            if key in result:
                raise ServerRefreshError("POLICY_DENIED")
            result[key] = row
        return result

    if script_cookies(baseline) != script_cookies(current):
        raise ServerRefreshError("POLICY_DENIED")


def check_capture_cookies(capture, cookies):
    """Bind WB's observed request to the verified jar, including transient JS state."""
    header = capture.get("headers", {}).get("cookie")
    if not isinstance(header, str) or not header:
        raise ServerRefreshError("POLICY_DENIED")
    allowed = {(row["name"], row["value"]) for row in cookies}
    seen = set()
    for pair in header.split(";"):
        name, separator, value = pair.strip().partition("=")
        if not separator or name in seen or (name, value) not in allowed:
            raise ServerRefreshError("POLICY_DENIED")
        seen.add(name)


def cdp_seed_cookies(cookies):
    out = []
    for c in cookies:
        r = {k: c[k] for k in ("name", "value", "path", "secure", "httpOnly")}
        if c["hostOnly"]:
            scheme = "https://" if c["secure"] else "http://"
            r["url"] = scheme + c["domain"] + c["path"]
        else:
            r["domain"] = c["domain"]
        if not c["session"]:
            r["expires"] = c["expires"]
        if c.get("sameSite") in ("lax", "strict", "no_restriction"):
            r["sameSite"] = {"lax": "Lax", "strict": "Strict", "no_restriction": "None"}[
                c["sameSite"]
            ]
        if "partitionKey" in c:
            r["partitionKey"] = dict(c["partitionKey"])
        out.append(r)
    return out


def entry_url(j):
    if j["store"] == "wildberries":
        return "https://www.wildberries.ru/catalog/0/search.aspx?search=%D1%84%D1%83%D1%82%D0%B1%D0%BE%D0%BB%D0%BA%D0%B0"
    host = next((h for h in HOSTS[j["store"]] if h.startswith("www.")), HOSTS[j["store"]][0])
    return "https://" + host + "/"


def request_allowed(j, method, url):
    """Browser bootstrap only: block local origins and known purchase/logout operations."""
    try:
        u = urlsplit(url)
        if (
            u.scheme != "https"
            or u.username
            or u.password
            or u.port is not None
            or not u.hostname
            or any(ord(c) < 33 for c in url)
            or "\\" in url
        ):
            return False
        host = u.hostname.lower()
        # External HTTPS assets only on DNS names, never loopback/private IP literals.
        if not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", host) or "." not in host:
            return False
        if host.endswith((".local", ".internal", ".localhost")) or re.fullmatch(r"[0-9.]+", host):
            return False
        path = unquote(unquote(u.path + "?" + u.query))
        if MUTATION.search(path):
            return False
        if (
            j["store"] in ("ozon", "ozon_fresh")
            and j["scope"] == "catalog"
            and "/my/" in path.lower()
        ):
            return False
        if method in ("GET", "HEAD"):
            return True
        if method != "POST" or host not in HOSTS[j["store"]]:
            return False
        allow = set(j.get("refresh_post_paths", []))
        if j["store"] == "wildberries":
            allow.add("/__internal/antibot/api/v1/create-token")
        if j["store"] == "lavka":
            allow.update(
                (
                    "/api/v1/providers/v2/startup",
                    "/api/v1/providers/search/v3/lavka",
                    "/api/v1/providers/v1/product",
                )
            )
        return u.path in allow and not u.query
    except (ValueError, TypeError):
        return False


def available_memory_mb(*, meminfo=Path("/proc/meminfo"), cgroup=Path("/sys/fs/cgroup")):
    try:
        match = re.search(r"^MemAvailable:\s+(\d+)\s+kB$", Path(meminfo).read_text(), re.M)
        if not match:
            raise ValueError
        available = int(match[1]) * 1024
        base = Path(cgroup)
        directories = [base]
        if base == Path("/sys/fs/cgroup"):
            for line in Path("/proc/self/cgroup").read_text().splitlines():
                if line.startswith("0::"):
                    relative = Path(line[3:].lstrip("/"))
                    if ".." not in relative.parts and (base / relative).is_dir():
                        cur = base / relative
                        while cur != base:
                            directories.append(cur)
                            cur = cur.parent
        for directory in directories:
            limit = directory / "memory.max"
            if not limit.exists():
                continue
            value = limit.read_text().strip()
            if value == "max":
                continue
            maximum = int(value)
            current = int((directory / "memory.current").read_text())
            if maximum < 0 or current < 0:
                raise ValueError
            available = min(available, max(0, maximum - current))
        return available // (1024**2)
    except (OSError, ValueError):
        raise ServerRefreshError("RESOURCE_UNKNOWN") from None


@contextmanager
def singleton(root):
    root = private_directory(root)
    fd = os.open(root / ".server-refresh.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise ServerRefreshError("CONFIG_INVALID")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ServerRefreshError("BUSY") from None
        yield
    finally:
        os.close(fd)


def receipt(j, code, *, imported=False, reload_required=False):
    return {k: j[k] for k in ("store", "scope", "context_id")} | dict(
        code=code,
        imported=imported,
        live_http_verified=False,
        authenticated_verified=False,
        reload_required=reload_required,
    )


def validate_receipt(row, j):
    if (
        not isinstance(row, dict)
        or set(row) != set(receipt(j, "BROWSER_FAILED"))
        or any(row[k] != j[k] for k in ("store", "scope", "context_id"))
        or row["code"] not in CODES
        or row["imported"] is not None
        and type(row["imported"]) is not bool
        or type(row["reload_required"]) is not bool
        or row["live_http_verified"] is not False
        or row["authenticated_verified"] is not False
        or ((row["code"] == "UPDATED_UNVERIFIED") != (row["imported"] is True))
    ):
        raise ServerRefreshError("IMPORT_OUTCOME_UNKNOWN")
    return row


def supervise(c, j, *, popen=subprocess.Popen, refresh_now=False):
    process = None
    try:
        process = popen(
            [sys.executable, "-m", "ozon_mcp.server_refresh_runtime"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            env=worker_environment(),
        )
        raw, _ = process.communicate(
            canonical({"config": c, "job": j, **({"refresh_now": True} if refresh_now else {})}).encode(), timeout=c["timeout"] + 10
        )
        if process.returncode or len(raw) > 8192:
            raise ValueError
        return validate_receipt(json.loads(raw), j)
    except subprocess.TimeoutExpired:
        return receipt(j, "IMPORT_OUTCOME_UNKNOWN", imported=None)
    except Exception:
        return receipt(
            j,
            "IMPORT_OUTCOME_UNKNOWN" if process else "BROWSER_START_FAILED",
            imported=None if process else False,
        )
    finally:
        if process:
            # The process may already be dead but its browser grandchildren may not be.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass


def run(c, *, worker=supervise, memory=available_memory_mb, now=None, refresh_now=False):
    c = validate_config(c)
    if type(refresh_now) is not bool:
        raise ServerRefreshError("CONFIG_INVALID")
    fixed_now = now
    report = {"version": 1, "results": [], "browser_persistent": False}
    with singleton(c["state_dir"]):
        for j in c["jobs"]:
            # Prior jobs may consume most of a cooldown; bind this job to its own start.
            now = time.time() if fixed_now is None else fixed_now
            attempted = False
            status_path = Path(c["state_dir"]) / (job_key(j) + ".status.json")
            try:
                seed = load_seed(c, j, now=now)
                if not seed["due"] and not refresh_now:
                    report["results"].append(receipt(j, "NOT_DUE"))
                    continue
                state = read_private(status_path, 8192) if status_path.exists() else {}
                if state.get("source_digest") == seed["source_digest"]:
                    if now < state.get("attempted_at", 0):
                        raise ServerRefreshError("CLOCK_CHANGED")
                    if state.get("code") in LATCH and state.get(
                        "wb_session_digest", seed.get("wb_session_digest")
                    ) == seed.get("wb_session_digest"):
                        raise ServerRefreshError(state["code"])
                    if now < state.get("next_attempt", 0):
                        raise ServerRefreshError("COOLDOWN")
                if memory() < c["min_available_mb"]:
                    raise ServerRefreshError("INSUFFICIENT_MEMORY")
                # A parent crash leaves a latched unknown outcome, never an automatic replay.
                state = {
                    "source_digest": seed["source_digest"],
                    "wb_session_digest": seed.get("wb_session_digest"),
                    "attempted_at": now,
                    "next_attempt": now + c["cooldown"],
                    "code": "IMPORT_OUTCOME_UNKNOWN",
                }
                save_private(status_path, state)
                attempted = True
                row = validate_receipt(worker(c, j, **({"refresh_now": True} if refresh_now else {})), j)
                state["code"] = row["code"]
                save_private(status_path, state)
                report["results"].append(row)
            except ServerRefreshError as e:
                code = str(e) if str(e) in CODES else "BROWSER_FAILED"
                report["results"].append(
                    receipt(j, code, imported=None if code == "IMPORT_OUTCOME_UNKNOWN" else False)
                )
            except Exception:
                report["results"].append(
                    receipt(
                        j,
                        "IMPORT_OUTCOME_UNKNOWN" if attempted else "BROWSER_FAILED",
                        imported=None if attempted else False,
                    )
                )
    return report
