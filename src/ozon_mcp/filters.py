"""Pure parsing and exact selection of observed public storefront facets."""
# Schema failures use the agreed ValueError contract at the MCP boundary.
# ruff: noqa: TRY004
from __future__ import annotations

import re
from typing import Any, Literal

from . import parse

FACET_KEYS = frozenset({"brand", "seller", "delivery", "notcontain", "newfeatures"})
DIETARY_LABELS = {"lactose_free": "без лактозы", "sugar_free": "без сахара"}
DeliveryTime = Literal["Неважно", "От 1 часа", "Сегодня", "Завтра", "До 3 дней", "До 7 дней"]
_OPTION_ID = re.compile(r"[0-9]{1,12}")


def _label(value: Any) -> str:
    if isinstance(value, dict):
        value = value.get("text")
    if not isinstance(value, str) or not value.strip():
        raise ValueError("FILTER_SCHEMA: expected a nonempty option or facet label")
    return parse.norm(value).strip()


def _normalized(value: str) -> str:
    return " ".join(value.casefold().replace("ё", "е").split())


def _options(body: dict) -> list[dict]:
    sections = body.get("sections")
    if not isinstance(sections, list):
        raise ValueError("FILTER_SCHEMA: expected facet sections")
    options: dict[str, dict] = {}
    for section in sections:
        if not isinstance(section, dict) or not isinstance(section.get("items"), list):
            raise ValueError("FILTER_SCHEMA: expected a section item list")
        for item in section["items"]:
            if not isinstance(item, dict):
                raise ValueError("FILTER_SCHEMA: expected an option object")
            value = item.get("key")
            if not isinstance(value, str) or not _OPTION_ID.fullmatch(value):
                raise ValueError("FILTER_SCHEMA: option IDs must be ASCII digits")
            selected = item.get("isSelected", False)
            if not isinstance(selected, bool):
                raise ValueError("FILTER_SCHEMA: option selection must be boolean")
            option = {"value": value, "label": _label(item.get("title")), "selected": selected}
            if value in options and options[value] != option:
                raise ValueError("FILTER_SCHEMA: conflicting duplicate option ID")
            options[value] = option
    return list(options.values())


def parse_facets(page: dict, expanded: dict[str, dict] | None = None) -> list[dict]:
    """Return supported checkbox facets, retaining truthful completeness metadata.

    ``_expansion`` is internal advertised action data; callers must validate its
    body before effects and omit it from public tool output.
    """
    if expanded is not None and not isinstance(expanded, dict):
        raise ValueError("FILTER_SCHEMA: expanded facets must be a mapping")
    expanded = expanded or {}
    if not set(expanded).issubset(FACET_KEYS):
        raise ValueError("UNSUPPORTED_FILTER: unknown expanded facet")
    result = []
    seen = set()
    for widget in parse.widgets(page, "filtersDesktop"):
        sections = widget.get("sections", [])
        if not isinstance(sections, list):
            raise ValueError("FILTER_SCHEMA: expected widget sections")
        for section in sections:
            if not isinstance(section, dict) or not isinstance(section.get("filters"), list):
                raise ValueError("FILTER_SCHEMA: expected a section filter list")
            for raw in section["filters"]:
                if not isinstance(raw, dict):
                    raise ValueError("FILTER_SCHEMA: expected a filter object")
                key = raw.get("key")
                if key not in FACET_KEYS:
                    continue
                if key in seen:
                    raise ValueError("FILTER_SCHEMA: duplicate supported facet")
                seen.add(key)
                body = raw.get("checkboxesFilter")
                if raw.get("type") != "checkboxesFilter" or not isinstance(body, dict):
                    raise ValueError("FILTER_SCHEMA: unsupported facet body")
                for flag in ("isRadio", "hasManyValues"):
                    if flag in body and not isinstance(body[flag], bool):
                        raise ValueError("FILTER_SCHEMA: facet flags must be boolean")
                facet = {
                    "key": key,
                    "label": _label(body.get("title")),
                    "selection": "single" if body.get("isRadio") else "multiple",
                    "options": _options(body),
                    "complete": not body.get("hasManyValues", False),
                }
                opening = body.get("openingButtons") or {}
                if not isinstance(opening, dict) or not isinstance(opening.get("showAllButton", {}), dict):
                    raise ValueError("FILTER_SCHEMA: expected an expansion button object")
                action = opening.get("showAllButton", {}).get("action", {})
                if not isinstance(action, dict):
                    raise ValueError("FILTER_SCHEMA: expected an expansion action object")
                if action.get("link") == "getCatalogFilterValues":
                    params = action.get("params")
                    if not isinstance(params, dict) or params.get("key") != key:
                        raise ValueError("FILTER_SCHEMA: expansion does not match its facet")
                    facet["_expansion"] = dict(params)
                if key in expanded:
                    values = expanded[key]
                    if not isinstance(values, dict) or values.get("isOpened") is not True:
                        raise ValueError("FILTER_SCHEMA: expected an opened expanded facet")
                    facet["options"] = _options(values)
                    facet["complete"] = True
                result.append(facet)
    if set(expanded) - seen:
        raise ValueError("FILTER_UNAVAILABLE: expanded facet is absent from this query")
    return result


def resolve_filters(
    facets: list[dict],
    selections: dict[str, list[str]] | None,
    dietary: list[str] | None,
) -> tuple[dict[str, list[str]], list[dict]]:
    """Resolve exact IDs or labels without inventing native filter values."""
    if selections is not None and not isinstance(selections, dict):
        raise ValueError("INVALID_FILTER_SELECTION: expected a facet mapping")
    requested = dict(selections or {})
    if not set(requested).issubset(FACET_KEYS) or len(requested) > 5:
        raise ValueError("UNSUPPORTED_FILTER: choose one of the supported facet keys")
    if dietary is not None and not isinstance(dietary, list):
        raise ValueError("INVALID_DIETARY_FILTER: expected a list")
    dietary = dietary or []
    if len(dietary) > 10 or any(not isinstance(value, str) or value not in DIETARY_LABELS for value in dietary):
        raise ValueError("INVALID_DIETARY_FILTER: choose lactose_free or sugar_free")
    if dietary:
        if "notcontain" in requested:
            raise ValueError("FILTER_CONFLICT: use dietary or explicit notcontain values, not both")
        requested["notcontain"] = [DIETARY_LABELS[value] for value in dict.fromkeys(dietary)]
    available = {facet["key"]: facet for facet in facets}
    resolved = {}
    applied = []
    for key, values in requested.items():
        if not isinstance(values, list) or not 1 <= len(values) <= 10 or any(
            not isinstance(value, str) or not value.strip() for value in values
        ):
            raise ValueError("INVALID_FILTER_SELECTION: each facet needs one to ten nonempty strings")
        facet = available.get(key)
        if facet is None:
            raise ValueError(f"FILTER_UNAVAILABLE: {key} is absent from this query")
        selected = {}
        for value in values:
            exact = [option for option in facet["options"] if option["value"] == value]
            matches = exact or [option for option in facet["options"]
                                if _normalized(option["label"]) == _normalized(value)]
            if not matches:
                if not facet.get("complete", False):
                    raise ValueError(f"FILTER_VALUES_INCOMPLETE: expand {key} before choosing a missing value")
                raise ValueError(f"UNKNOWN_FILTER_VALUE: no matching value in {key}")
            if len(matches) != 1:
                raise ValueError(f"AMBIGUOUS_FILTER_VALUE: use an option ID for {key}")
            option = matches[0]
            selected[option["value"]] = {"value": option["value"], "label": option["label"]}
        if facet["selection"] == "single" and len(selected) > 1:
            raise ValueError(f"FILTER_CARDINALITY: {key} accepts one value")
        if key == "notcontain" and {_normalized(label) for label in DIETARY_LABELS.values()}.issubset(
            {_normalized(option["label"]) for option in selected.values()}
        ):
            raise ValueError(
                "DIETARY_COMBINATION_UNVERIFIED: each condition is supported separately; "
                "joint all-conditions filtering is not verified"
            )
        resolved[key] = list(selected)
        applied.append({"key": key, "label": facet["label"], "values": list(selected.values())})
    return resolved, applied
