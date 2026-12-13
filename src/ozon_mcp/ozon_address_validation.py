"""Read-only Ozon house suggestions and selected-courier address verification.

Only form-opening GETs and the fixed providers/suggest reads are permitted here.
The address wizard's validate/point/continue/select/save actions are never called.
"""
from __future__ import annotations

import os
import re
import uuid
from types import SimpleNamespace

from . import address_state, address_switch as switcher, courier
from .client import OzonError
from .http_transport import BrowserError, request_budget


def _read(client, kind, link, body=None):
    if kind not in {"open", "providers", "suggest"}:
        raise BrowserError("ADDRESS_ENDPOINT_DENIED: validation is read-only")
    switcher.validate_address_request(kind, switcher.address_url(kind, link),
                                     "POST" if body is not None else "GET", body)
    return switcher._request(client, kind, link, body)


def _selection(book):
    widget = switcher._one(book, "commonAddressBook")
    rows = widget.get("addresses", [])
    if not isinstance(rows, list):
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: invalid address rows")
    selected = []
    for row in rows:
        if not isinstance(row, dict) or type(row.get("isSelected", False)) is not bool:
            raise BrowserError("ADDRESS_SCHEMA_CHANGED: invalid address row")
        if row.get("isSelected") is True:
            title, elements = row.get("title"), row.get("elements")
            mode = title.get("text") if isinstance(title, dict) else None
            label = elements[0].get("text") if isinstance(elements, list) and elements and isinstance(elements[0], dict) else None
            if (not isinstance(mode, str) or not isinstance(label, str) or not 8 <= len(label) <= 300
                    or any(ord(c) < 32 or ord(c) == 127 for c in label)):
                raise BrowserError("ADDRESS_SCHEMA_CHANGED: invalid selected address")
            selected.append((mode, courier.canonical_address(label), row.get("isEnabled") is True))
    return tuple(selected)


def _result(address):
    return {"store": "ozon", "requested_address": address, "status": "unsupported",
            "exact_verified": False, "delivery_verified": False, "courier_selection_verified": False,
            "delivery_zone_verified": False, "candidates": [],
            "verification_scope": "unverified", "read_only": True,
            "requires_confirmation": False, "normalized_address": None,
            "warning": "Suggestions do not select an address or prove courier serviceability, per-item stock or checkout."}


def _validate(client, expected, result):
    book = client.addressbook()
    before = _selection(book)
    if before == (("Доставка по адресу", courier.canonical_address(expected), True),):
        with courier.request_destination(expected):
            courier.verify_selection(SimpleNamespace(addressbook=lambda: book))
            _, page = client.page("/")
            courier.verify_page(page)
            courier.region()
        observed = next(row["elements"][0]["text"] for row in switcher._one(book, "commonAddressBook")["addresses"]
                        if row.get("isSelected") is True)
        result.update(status="exact", exact_verified=True, courier_selection_verified=True,
                      candidates=[observed], normalized_address=observed, reason=None,
                      verification_scope="selected_courier_and_page_address")
        return result

    widget = switcher._one(book, "commonAddressBook")
    page = _read(client, "open", switcher._action(widget.get("addAddressButton", {})))
    tabs = switcher._one(page, "addressEditSelector").get("dsTabs", {}).get("tabs", [])
    if not isinstance(tabs, list):
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: invalid courier tabs")
    courier_tabs = [tab for tab in tabs if isinstance(tab, dict) and tab.get("title") == "Курьером"]
    if len(courier_tabs) != 1:
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: courier selector unavailable")
    page = _read(client, "open", switcher._action(courier_tabs[0].get("common", {})))
    form = switcher._one(page, "addressEditForm")
    field = switcher._field(form, "addressTail")
    box = field.get("searchOptions", {}).get("boundingBox")
    switcher._viewport(box)
    bbox = {target: {"lat": box[source]["latitude"], "lon": box[source]["longitude"]}
            for source, target in (("leftBottom", "leftLowerCorner"), ("rightTop", "rightUpperCorner"))}
    providers = switcher._providers(_read(client, "providers", "geoProvidersV2", {
        "clientName": "ozonWeb", "locationUid": form.get("locationUid")}))
    data = _read(client, "suggest", "suggest", {
        "clientName": "ozonWeb", "query": expected, "count": 10, "lang": "ru",
        "contextLocationUID": form.get("locationUid"), "removeDisallowedCountries": True,
        "requestSessionId": str(uuid.uuid4()), "preferredProviders": providers["suggest"], "bbox": bbox})
    suggestions = data.get("suggestions")
    if not isinstance(suggestions, list) or len(suggestions) > 100:
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: invalid suggestions")
    exact, labels = [], []
    for row in suggestions:
        candidate = row.get("address") if isinstance(row, dict) else None
        if not isinstance(candidate, dict):
            raise BrowserError("ADDRESS_SCHEMA_CHANGED: invalid suggestion")
        label = candidate.get("fullText")
        if (not isinstance(label, str) or not 8 <= len(label) <= 300
                or any(ord(c) < 32 or ord(c) == 127 for c in label)):
            raise BrowserError("ADDRESS_SCHEMA_CHANGED: invalid suggestion label")
        components = candidate.get("components")
        house = components.get("house") if isinstance(components, dict) else None
        number = house.get("number") if isinstance(house, dict) else None
        if not isinstance(number, str) or not number.strip():
            continue  # A street/city suggestion does not identify a house.
        switcher._coordinates(candidate.get("geometry", {}).get("point"), short=True)
        if label not in labels and len(labels) < 10:
            labels.append(label)
        if courier.canonical_address(label) == courier.canonical_address(expected):
            exact.append(label)
    if _selection(client.addressbook()) != before:
        raise BrowserError("OZON_SELECTION_CHANGED: selected address changed during read-only validation")
    result.update(candidates=labels, status="exact" if len(exact) == 1 else "ambiguous" if labels else "not_found",
                  exact_verified=len(exact) == 1,
                  normalized_address=exact[0] if len(exact) == 1 else None,
                  requires_confirmation=len(exact) != 1 and bool(labels),
                  verification_scope="provider_exact_house_suggestion" if len(exact) == 1 else "provider_house_suggestions",
                  reason="CURRENT_SELECTION_NOT_VERIFIED_FOR_REQUEST" if len(exact) == 1 else "CONFIRM_EXACT_HOUSE" if labels else "NO_HOUSE_SUGGESTIONS")
    return result


def validate_address(address, *, client=None):
    """Return bounded suggestions without choosing an address or saving private state."""
    valid = (isinstance(address, str) and 8 <= len(address) <= 300
             and re.search(r"[0-9]", address) and not any(ord(c) < 32 or ord(c) == 127 for c in address))
    result = _result(address if valid else None)
    if not valid:
        result["reason"] = "INVALID_DELIVERY_ADDRESS"
        return result
    city = os.environ.get("OZON_EXPECT_CITY", "").strip()
    if city and not courier.canonical_address(address).startswith(courier.canonical_address(city) + " "):
        first = address.split(",", 1)[0]
        street_only = re.search(r"\b(?:улица|проспект|пр-кт|шоссе|переулок|бульвар)\b|(?:^|\s)(?:ул\.|пр\.)", first, re.I)
        if not street_only:
            result["reason"] = "UNSUPPORTED_CITY"
            return result
    try:
        with request_budget(90), address_state.operation():
            with courier.request_destination(address) as destination:
                expected = destination["expected"]
            result["requested_address"] = expected
            if client is None:
                from . import server
                client = server.client()
                client._thread.call(lambda browser: browser.sync_address_state())
            return _validate(client, expected, result)
    except (KeyError, TypeError, AttributeError):
        result["reason"] = "ADDRESS_SCHEMA_CHANGED"
        return result
    except (BrowserError, OzonError, ValueError) as exc:
        code = re.match(r"([A-Z][A-Z0-9_]{2,80})(?=[: (\[]|$)", str(exc))
        result["reason"] = code[1] if code else "OZON_ADDRESS_UNVERIFIED"
        return result
