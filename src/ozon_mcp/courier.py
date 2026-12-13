"""Request-scoped verification of a locally selected Ozon courier destination.

No address mutations: an explicit argument checks the session's selection. Private
defaults belong in runtime configuration, never in source or the public tool schema.
"""
from __future__ import annotations

import os
import re
from contextlib import contextmanager
from contextvars import ContextVar

from . import parse

_destination: ContextVar[dict | None] = ContextVar("ozon_courier_destination", default=None)


def configuration_status() -> dict:
    """Local readiness only; keep private state and other stores observable."""
    from . import address_state
    from .http_transport import BrowserError
    try:
        with address_state.operation():
            return {"configured": bool(address_state.effective_address().strip()), "error": None}
    except BrowserError as exc:
        return {"configured": False, "error": str(exc).split(":", 1)[0]}


def canonical_address(value: str) -> str:
    value = " ".join(value.casefold().replace("ё", "е").split())
    value = re.sub(r"^(?:россия|российская федерация)[,\s]+", "", value)
    value = re.sub(r"^(?:город\s+|г\.\s*)", "", value)
    value = re.sub(r"\bпр-кт\b", "проспект", value)
    value = re.sub(r"\b(?:к|корп)\.\s*(?=[0-9])", "корпус ", value)
    value = re.sub(r"(?<=[0-9])\s*к\s*(?=[0-9])", " корпус ", value)
    value = re.sub(r"\b(?:д\.|дом)\s*(?=[0-9])", "", value)
    return " ".join(value.replace(",", " ").split())


@contextmanager
def request_destination(address: str | None = None, *, catalogue: bool = False):
    if address is not None and (not isinstance(address, str) or not address.strip()):
        raise ValueError("INVALID_DELIVERY_ADDRESS: provide a nonempty street and house")
    from .address_state import effective_address
    disabled = catalogue and address is None and os.environ.get("OZON_CATALOG_ADDRESS_CHECK_ENABLED") == "0"
    expected = None if disabled else address if address is not None else effective_address()
    if expected:
        if (not isinstance(expected, str) or not 8 <= len(expected) <= 300
                or not re.search(r"[0-9]", expected)
                or any(ord(c) < 32 or ord(c) == 127 for c in expected)):
            raise ValueError("INVALID_DELIVERY_ADDRESS: provide a street and house, without control characters")
        city = os.environ.get("OZON_EXPECT_CITY", "").strip()
        if city and not canonical_address(expected).startswith(canonical_address(city) + " "):
            expected = city + ", " + expected.strip()
    state = ({"verification_disabled": True} if disabled else
             {"expected": expected.strip()} if expected else None)
    token = _destination.set(state)
    try:
        yield state
    finally:
        _destination.reset(token)


def verify_selection(client) -> None:
    state = _destination.get()
    if state is None or state.get("verification_disabled"):
        return
    state.pop("selection_verified", None)
    state.pop('address_book_id', None)
    state.pop("location", None)
    data = client.addressbook()
    rows = []
    for widget in parse.widgets(data, "commonAddressBook"):
        addresses = widget.get("addresses")
        if not isinstance(addresses, list) or any(
            not isinstance(row, dict) or type(row.get("isSelected", False)) is not bool for row in addresses
        ):
            raise ValueError("COURIER_ADDRESS_UNVERIFIED: unexpected addressbook schema")
        rows.extend(row for row in addresses if row.get("isSelected") is True)
    if len(rows) != 1 or rows[0].get("isEnabled") is not True:
        raise ValueError("COURIER_ADDRESS_UNVERIFIED: Ozon must report one enabled selected address")
    row = rows[0]
    title = row.get("title")
    if not isinstance(title, dict) or title.get("text") != "Доставка по адресу":
        raise ValueError("COURIER_MODE_MISMATCH: the selected destination is not courier delivery")
    elements = row.get("elements") or []
    observed = elements[0].get("text") if isinstance(elements, list) and elements and isinstance(elements[0], dict) else None
    if not isinstance(observed, str) or canonical_address(observed) != canonical_address(state["expected"]):
        raise ValueError("COURIER_ADDRESS_MISMATCH: select the requested courier address in the local Ozon session")
    state["selection_verified"] = True
    identity = row.get('addressBookId')
    if isinstance(identity, str) and 1 <= len(identity) <= 128 and not any(ord(c) < 32 or ord(c) == 127 for c in identity):
        state['address_book_id'] = identity


def selected_entry_id():
    state = _destination.get()
    return state.get('address_book_id') if state and state.get('selection_verified') else None


def selection_status(client) -> dict:
    """Check selection only; never return account addressbook or mutate it."""
    with request_destination() as state:
        if state is None:
            return {"configured": False, "selection_verified": False,
                    "reason": "COURIER_ADDRESS_REQUIRED", "page_address_verified": False}
        result = {"configured": True, "requested_address": state["expected"],
                  "selection_verified": False, "page_address_verified": False,
                  "scope": "selected_addressbook_entry_only"}
        try:
            verify_selection(client)
        except ValueError as exc:
            code = str(exc).split(":", 1)[0]
            if code not in {"COURIER_ADDRESS_UNVERIFIED", "COURIER_MODE_MISMATCH", "COURIER_ADDRESS_MISMATCH"}:
                raise
            result.update(reason=code, next_action="set_ozon_courier_address",
                          mode="pickup_or_other" if code == "COURIER_MODE_MISMATCH" else "unverified")
        else:
            result.update(selection_verified=True, reason=None, mode="courier")
        return result


def verify_page(data: dict) -> None:
    state = _destination.get()
    if state is None or state.get("verification_disabled"):
        return
    state.pop("location", None)
    location = parse.location(data)
    if not location or not isinstance(location.get("address"), str):
        raise ValueError("COURIER_ADDRESS_UNVERIFIED: current page has no address evidence")
    if canonical_address(location["address"]) != canonical_address(state["expected"]):
        raise ValueError("COURIER_ADDRESS_MISMATCH: current page differs from the requested address")
    state["location"] = location


def region() -> dict | None:
    state = _destination.get()
    if state is None:
        return None
    if state.get("verification_disabled"):
        return {"mode": "unverified", "verification_scope": "disabled_for_catalogue",
                "address_verified": False, "courier_mode_verified": False,
                "source": "Local operator catalogue verification policy",
                "warning": "Courier address checks disabled for this catalogue request; address, delivery and checkout are unverified."}
    if not state.get("selection_verified") or not state.get("location"):
        raise ValueError("COURIER_ADDRESS_UNVERIFIED: selected courier and current page must both be checked")
    location = state["location"]
    return {"city": location.get("city"), "address": location["address"],
            "timezone": location.get("timezone"),
            "requested_address": state["expected"], "mode": "courier",
            "verification_scope": "selected_courier_and_page_address",
            "address_verified": True, "courier_mode_verified": True,
            "source": "Ozon selected addressbook entry and current page location",
            "warning": "Selected destination only; per-item courier eligibility and checkout are not verified."}
