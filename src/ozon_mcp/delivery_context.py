"""Immutable address evidence, never inferred from IP, cookies or nearest-store distance.

Only the operator's local profile selects HTTP responses and extraction rules.
Cloud callers choose an opaque context ID, never URLs, headers or cookie paths.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .grocery import Document, StoreError, private_json

STORES = {
    "samokat": ("samokat.ru", "www.samokat.ru", "web.samokat.ru"),
    "lavka": ("lavka.yandex.ru",),
    "kuper": ("kuper.ru", "www.kuper.ru", "web.kuper.ru"),
    "ozon_fresh": ("ozon.ru", "www.ozon.ru"),
    "lenta": ("lenta.com", "www.lenta.com"),
    "perekrestok": ("perekrestok.ru", "www.perekrestok.ru"),
    "pyaterochka": ("5ka.ru", "www.5ka.ru"),
    "magnit": ("magnit.ru", "www.magnit.ru", "dostavka.magnit.ru"),
    "dixy": ("dixy.ru", "www.dixy.ru", "dostavka.dixy.ru"),
}
FIELDS = {"address", "address_id", "fulfillment_id", "mode", "channel", "retailer_id", "slot_id", "serviceable"}
MISSING = object()


def context_name(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", value):
        raise StoreError("INVALID_CONTEXT_ID")
    return value


def normalize_address(value: str) -> str:
    # Do not remove house/corpus/building numbers, abbreviations or punctuation.
    return " ".join(value.casefold().replace("ё", "е").split())


def strict_json(text: str) -> Any:
    def pairs(values):
        out = {}
        for k, v in values:
            if k in out:
                raise StoreError("DUPLICATE_JSON_KEY")
            out[k] = v
        return out
    def constant(_):
        raise StoreError("NONFINITE_JSON")
    try:
        return json.loads(text, object_pairs_hook=pairs, parse_constant=constant)
    except (ValueError, RecursionError):
        raise StoreError("INVALID_JSON") from None


def pointer(data: Any, path: str) -> Any:
    if not isinstance(path, str) or len(path) > 600 or (path and not path.startswith("/")):
        raise StoreError("INVALID_POINTER")
    current = data
    for part in path.split("/")[1:] if path else []:
        if re.search(r"~(?![01])", part):
            raise StoreError("INVALID_POINTER")
        key = part.replace("~1", "/").replace("~0", "~")
        if isinstance(current, dict):
            if key not in current:
                return MISSING
            current = current[key]
        elif isinstance(current, list) and re.fullmatch(r"0|[1-9][0-9]*", key):
            if len(key) > 6 or int(key) >= len(current):
                return MISSING
            current = current[int(key)]
        else:
            return MISSING
    return current


def extract(rule: dict, data: Any, doc: Document | None) -> Any:
    if not isinstance(rule, dict):
        raise StoreError("INVALID_EVIDENCE_RULE")
    if "map" in rule:
        mapping = rule["map"]
        if not isinstance(mapping, dict) or not 1 <= len(mapping) <= 20:
            raise StoreError("INVALID_EVIDENCE_RULE")
        value = extract({k: v for k, v in rule.items() if k != "map"}, data, doc)
        if type(value) not in (str, int, bool):
            return MISSING
        return mapping.get(str(value), MISSING)
    if set(rule) == {"pointer"}:
        return pointer(data, rule["pointer"])
    if set(rule) != {"attribute", "value"} or doc is None:
        raise StoreError("INVALID_EVIDENCE_RULE")
    if rule["attribute"] not in ("id", "data-qa-id", "data-testid", "aria-label"):
        raise StoreError("INVALID_EVIDENCE_RULE")
    matches = [n for n in doc.root.walk() if n.attrs.get(rule["attribute"]) == rule["value"]]
    if len(matches) != 1:
        return MISSING
    value = matches[0].text().strip()
    return value if value else MISSING


def session_revision(session: dict) -> str:
    # Content hash is local only. Expiry, context ID and cookies are part of the revision.
    try:
        return hashlib.sha256(json.dumps(session, sort_keys=True, ensure_ascii=False,
                                        separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    except (ValueError, TypeError, RecursionError):
        raise StoreError("SESSION_INVALID") from None


@dataclass(frozen=True)
class Context:
    store: str
    context_id: str
    profile: dict
    session: dict
    profile_file: Path
    session_file: Path
    revision: str

    def assert_unchanged(self) -> None:
        current = private_json(self.session_file, 512 * 1024)
        if session_revision(current) != self.revision:
            raise StoreError("SESSION_CHANGED_RECONNECT_CONTEXT")
        if current.get("valid_until", 0) <= time.time():
            raise StoreError("SESSION_EXPIRED")
        if private_json(self.profile_file, 65536) != self.profile:
            raise StoreError("CONTEXT_CHANGED_RETRY")


def load_context(root: Path, store: str, context_id: str) -> Context:
    if store not in STORES:
        raise StoreError("UNKNOWN_STORE")
    folder = root / "contexts" / context_name(context_id)
    profile_file, session_file = folder / f"{store}.json", folder / f"{store}-cookies.json"
    p = private_json(profile_file, 65536)
    required = {"version", "store", "context_id", "session_revision", "expected", "evidence", "pages", "parser", "price_unit"}
    if set(p) - (required | {"products", "script_id"}) or not required <= set(p):
        raise StoreError("CONTEXT_SCHEMA_INVALID")
    if type(p["version"]) is not int or p["version"] != 1 or p["store"] != store or p["context_id"] != context_id:
        raise StoreError("CONTEXT_IDENTITY_MISMATCH")
    expected, evidence = p["expected"], p["evidence"]
    if (not isinstance(expected, dict) or not isinstance(evidence, dict)
            or set(expected) - (FIELDS - {"serviceable"}) or set(evidence) - FIELDS
            or not {"address", "mode"} <= set(expected)):
        raise StoreError("CONTEXT_SCHEMA_INVALID")
    if any(not isinstance(v, str) or not 1 <= len(v) <= 500 for v in expected.values()):
        raise StoreError("CONTEXT_SCHEMA_INVALID")
    if len(expected["address"].strip()) < 8 or not re.search(r"[0-9]", expected["address"]) or expected["mode"] not in ("delivery", "pickup"):
        raise StoreError("ADDRESS_AND_MODE_REQUIRED")
    if store == "ozon_fresh" and not expected.get("channel"):
        raise StoreError("FRESH_CHANNEL_REQUIRED")
    if store == "kuper" and not expected.get("retailer_id"):
        raise StoreError("KUPER_RETAILER_REQUIRED")
    if not set(expected) <= set(evidence) or not isinstance(p["pages"], list) or not 1 <= len(p["pages"]) <= 3:
        raise StoreError("LIVE_RULES_REQUIRED")
    if p["price_unit"] not in ("rub", "minor") or p["parser"] not in ("samokat", "lavka", "ozon", "mapped_json"):
        raise StoreError("PARSER_NOT_CONFIGURED")
    if p["parser"] in ("samokat", "lavka") and p["parser"] != store:
        raise StoreError("PARSER_STORE_MISMATCH")
    if p["parser"] == "ozon" and store != "ozon_fresh":
        raise StoreError("PARSER_STORE_MISMATCH")
    for rule in evidence.values():
        if not isinstance(rule, dict):
            raise StoreError("LIVE_RULES_REQUIRED")
        base = {k: v for k, v in rule.items() if k != "map"}
        if set(base) == {"pointer"}:
            pointer({}, base["pointer"])
        elif (set(base) != {"attribute", "value"}
              or base["attribute"] not in ("id", "data-qa-id", "data-testid", "aria-label")
              or not isinstance(base["value"], str) or not 1 <= len(base["value"]) <= 200):
            raise StoreError("INVALID_EVIDENCE_RULE")
        if "map" in rule and (not isinstance(rule["map"], dict) or not 1 <= len(rule["map"]) <= 20
                              or any(type(v) not in (str, bool, type(None)) for v in rule["map"].values())):
            raise StoreError("INVALID_EVIDENCE_RULE")
    s = private_json(session_file, 512 * 1024)
    until = s.get("valid_until")
    if (s.get("store") != store or s.get("context_id") != context_id or type(until) not in (int, float)
            or not 0 < until - time.time() <= 604800 or not isinstance(s.get("cookies"), list)):
        raise StoreError("SESSION_EXPIRED_OR_WRONG_CONTEXT")
    revision = session_revision(s)
    if p["session_revision"] != revision:
        raise StoreError("SESSION_CHANGED_RECONNECT_CONTEXT")
    return Context(store, context_id, p, s, profile_file, session_file, revision)


def verify(ctx: Context, data: Any, doc: Document | None) -> tuple[dict, tuple]:
    expected, rules = ctx.profile["expected"], ctx.profile["evidence"]
    observed = {k: extract(v, data, doc) for k, v in rules.items()}
    for key, value in tuple(observed.items()):
        if key.endswith("_id") and type(value) is int:
            observed[key] = str(value)
    for key, wanted in expected.items():
        actual = observed.get(key, MISSING)
        if actual is MISSING or actual is None:
            raise StoreError("LOCATION_UNVERIFIED:" + key)
        if not isinstance(actual, str):
            raise StoreError("LOCATION_SCHEMA_CHANGED:" + key)
        equal = normalize_address(actual) == normalize_address(wanted) if key == "address" else actual == wanted
        if not equal:
            raise StoreError("LOCATION_MISMATCH:" + key)
    serviceable = observed.get("serviceable")
    if serviceable is not None and serviceable is not MISSING and type(serviceable) is not bool:
        raise StoreError("SERVICEABILITY_SCHEMA_CHANGED")
    pinned = bool(expected.get("fulfillment_id"))
    # Matching labels alone never proves serviceability or stock.
    delivery = pinned and expected["mode"] == "delivery" and serviceable is True
    status = {"context_id": ctx.context_id, "store": ctx.store,
              "address_verified": True, "verification_scope": "configured_address_label", "fulfillment_verified": pinned,
              "mode": expected["mode"], "delivery_verified": delivery,
              "serviceable": serviceable if type(serviceable) is bool else None,
              "slot_verified": bool(expected.get("slot_id")),
              "evidence_source": "same_http_response", "verified_at": datetime.now(timezone.utc).isoformat(),
              "reservation": False}
    # Fail if a response changes its observed context between pages, including unpinned IDs.
    identity = tuple((k, observed.get(k, MISSING)) for k in sorted(FIELDS))
    if any(v is not MISSING and type(v) not in (str, bool, type(None)) for _, v in identity):
        raise StoreError("LOCATION_SCHEMA_CHANGED")
    return status, identity


def availability(catalog: Any, location: dict) -> dict:
    if type(catalog) is not bool and catalog is not None:
        raise StoreError("AVAILABILITY_SCHEMA_CHANGED")
    delivery = None
    if location["delivery_verified"]:
        delivery = catalog
    elif location["mode"] == "delivery" and location["serviceable"] is False:
        delivery = False
    return {"catalog": catalog, "for_delivery": delivery,
            "basis": "same_response" if delivery is not None else "unverified",
            "reserved": False}
