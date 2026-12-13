"""Explicit courier-address write operation; no cart or checkout capabilities."""
from __future__ import annotations

import json
import math
import re
import uuid
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

from . import courier, parse
from .http_transport import BrowserError, SITE, _query

_ENTRY = SITE + "/api/entrypoint-api.bx/page/json/v2?url="
_SUGGEST = SITE + "/api/composer-api.bx/_action/suggest"
_COMMON_KEYS = {"azimuth", "dt", "lat", "long", "msid", "nfr", "pid", "pv", "pxlw",
                "said", "src_main", "src_modal", "tab"}
_OPEN_KEYS = {"init", "switchTab", "prevpid"}
_POINT_KEYS = {"available", "searchString", "sie", "suggest", "suggestValue"}
_FORM_KEYS = {"addressLabel", "addressTail", "apartment", "entrance", "floor", "intercom",
              "comment", "receiverName", "receiverPhone"}


def _deny():
    raise BrowserError("ADDRESS_ENDPOINT_DENIED: unsupported address operation")


def _coordinates(value, *, short=False):
    keys = ("lat", "lon") if short else ("latitude", "longitude")
    if not isinstance(value, dict) or set(value) != set(keys):
        _deny()
    for key, bound in zip(keys, (90, 180)):
        number = value[key]
        if type(number) not in (int, float) or not math.isfinite(number) or abs(number) > bound:
            _deny()
    return value


def _viewport(value, *, short=False):
    keys = ("leftLowerCorner", "rightUpperCorner") if short else ("leftBottom", "rightTop")
    if not isinstance(value, dict) or set(value) != set(keys):
        _deny()
    for key in keys:
        _coordinates(value[key], short=short)



def _provider_list(value):
    if (not isinstance(value, list) or not 1 <= len(value) <= 10
            or any(not isinstance(item, str) or not re.fullmatch(r"[a-z0-9_]{1,100}", item) for item in value)):
        _deny()


def _map_info(value):
    if (not isinstance(value, dict) or set(value) != {"geoSessionId", "preferredGeoProviders"}
            or not isinstance(value["geoSessionId"], str)
            or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", value["geoSessionId"])):
        _deny()
    providers = value["preferredGeoProviders"]
    if not isinstance(providers, dict) or set(providers) != {"suggest", "geocode", "revGeocode"}:
        _deny()
    for selected in providers.values():
        _provider_list(selected)


def _providers(response):
    choices = []
    providers = response.get("providers")
    if not isinstance(providers, list):
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: geocoder providers unavailable")
    for provider in providers:
        info = provider.get("info", {}) if isinstance(provider, dict) else {}
        name = info.get("name") if isinstance(info, dict) else None
        if (not isinstance(name, str) or not re.fullmatch(r"[a-z0-9_]{1,100}", name)
                or "_courier_" not in name or info.get("sdk") != "maplibre"):
            continue
        try:
            choice = {name: json.loads(info[key]) for name, key in (
                ("suggest", "suggestPreferredProvider"), ("geocode", "geocodePreferredProvider"),
                ("revGeocode", "revGeocodePreferredProvider"))}
            for selected in choice.values():
                _provider_list(selected)
        except (KeyError, ValueError, TypeError):
            raise BrowserError("ADDRESS_SCHEMA_CHANGED: geocoder providers unavailable") from None
        choices.append(choice)
    if len(choices) != 1:
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: geocoder provider selection is ambiguous")
    return choices[0]


def _address_geo(body, params):
    geo = body["geolocation"]
    if not isinstance(geo, dict) or set(geo) != {"coords", "isAvailable"} or geo["isAvailable"] is not True:
        _deny()
    _coordinates(geo["coords"])
    if geo["coords"] != {"latitude": float(params["lat"]), "longitude": float(params["long"])}:
        _deny()


def _validate_point_request(outer, method, body):
    params = _query(outer.query)
    allowed = {"area_id", "azimuth", "lat", "long", "msid", "nfr", "pv", "pxlw", "said",
               "src_main", "src_modal", "status", "tab", "q"}
    if (outer.path != "/api/composer-api.bx/_action/v2/validateCourierAddressV2" or method != "POST"
            or not set(params).issubset(allowed) or params.get("tab") != "c"
            or params.get("status") != "FORM_TYPE_SHORT" or params.get("src_main") != "/"
            or not isinstance(body, dict) or set(body) != {"index", "searchString", "suggestValue", "status",
                                                         "preferredGeoProviders", "geoSessionId"}):
        _deny()
    source = urlsplit(params.get("src_modal", "/modal/addressbook"))
    if (source.path != "/modal/addressbook" or source.scheme or source.netloc or source.fragment
            or _query(source.query) not in ({}, {"src_main": "/"})):
        _deny()
    for key in {"area_id", "pv", "said"} & params.keys():
        if not re.fullmatch(r"[0-9]{1,30}", params[key]):
            _deny()
    for key in {"lat", "long", "azimuth", "pxlw"} & params.keys():
        if not math.isfinite(float(params[key])):
            _deny()
    if "nfr" in params and params["nfr"] != "t":
        _deny()
    if "msid" in params and not re.fullmatch(r"[0-9a-f-]{36}", params["msid"]):
        _deny()
    point = params.get("q", "").split(",")
    if len(point) != 2:
        _deny()
    _coordinates({"lat": float(point[0]), "lon": float(point[1])}, short=True)
    if (type(body["index"]) is not int or not 1 <= body["index"] <= 10
            or body["status"] != "FORM_TYPE_SHORT"
            or not all(isinstance(body[k], str) and 8 <= len(body[k]) <= 300 for k in ("searchString", "suggestValue"))):
        _deny()
    providers = json.loads(body["preferredGeoProviders"])
    _map_info({"geoSessionId": body["geoSessionId"], "preferredGeoProviders": providers})


def address_url(kind: str, link: str) -> str:
    if kind == "providers":
        if link != "geoProvidersV2":
            _deny()
        return SITE + "/api/composer-api.bx/_action/geoProvidersV2"
    if kind == "validate":
        if not isinstance(link, str) or urlsplit(link).path != "validateCourierAddressV2":
            _deny()
        return SITE + "/api/composer-api.bx/_action/v2/" + link
    if kind == "suggest":
        if link != "suggest":
            _deny()
        return _SUGGEST
    if not isinstance(link, str) or not link.startswith("/") or link.startswith("//"):
        _deny()
    return _ENTRY + quote(link, safe="")


def validate_address_request(kind: str, url: str, method: str, body) -> None:
    """Separate fixed-origin gate. Never used by ordinary storefront fetch."""
    if (not isinstance(url, str) or len(url) > 12000
            or any(ord(c) < 32 or ord(c) == 127 for c in url)):
        _deny()
    try:
        outer = urlsplit(url)
        if outer.scheme != "https" or outer.netloc != "www.ozon.ru" or outer.fragment:
            _deny()
        q = _query(outer.query)
        if kind == "providers":
            if (url != address_url("providers", "geoProvidersV2") or method != "POST"
                    or not isinstance(body, dict) or set(body) != {"clientName", "locationUid"}
                    or body["clientName"] != "ozonWeb" or not isinstance(body["locationUid"], str)
                    or not 1 <= len(body["locationUid"]) <= 200):
                _deny()
            return
        if kind == "validate":
            _validate_point_request(outer, method, body)
            return
        if kind == "suggest":
            if url != _SUGGEST or method != "POST" or not isinstance(body, dict) or set(body) != {
                "clientName", "query", "count", "lang", "contextLocationUID",
                "removeDisallowedCountries", "requestSessionId", "preferredProviders", "bbox"
            }:
                _deny()
            if (body["clientName"] != "ozonWeb" or body["lang"] != "ru" or body["count"] != 10
                    or body["removeDisallowedCountries"] is not True
                    or not isinstance(body["query"], str) or not 8 <= len(body["query"]) <= 300
                    or not isinstance(body["contextLocationUID"], str) or len(body["contextLocationUID"]) > 200
                    or not isinstance(body["requestSessionId"], str)
                    or not re.fullmatch(r"[0-9a-f-]{36}", body["requestSessionId"])):
                _deny()
            _provider_list(body["preferredProviders"])
            _viewport(body["bbox"], short=True)
            return
        if outer.path != "/api/entrypoint-api.bx/page/json/v2" or set(q) != {"url"}:
            _deny()
        inner = urlsplit(q["url"])
        if inner.scheme or inner.netloc or inner.fragment or "%" in inner.path:
            _deny()
        params = _query(inner.query)
        if kind == "select":
            if (inner.path != "/modal/addressbook" or method != "GET" or body is not None
                    or set(params) != {"select_address", "src_main"}
                    or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", params["select_address"])
                    or params["src_main"] != "/"):
                _deny()
            return
        if (kind not in ("open", "point", "continue", "save") or inner.path != "/modal/commonDelivery"
                or not set(params).issubset(_COMMON_KEYS | (_OPEN_KEYS if kind == "open" else _POINT_KEYS if kind == "point" else set()))):
            _deny()
        if params.get("src_main", "/") != "/" or params.get("tab", "pp") not in ("c", "pp"):
            _deny()
        source = urlsplit(params.get("src_modal", "/modal/addressbook"))
        if source.path != "/modal/addressbook" or source.scheme or source.netloc or source.fragment:
            _deny()
        if _query(source.query) not in ({}, {"src_main": "/"}):
            _deny()
        for key in {"lat", "long", "azimuth", "pxlw"} & params.keys():
            if not math.isfinite(float(params[key])):
                _deny()
        for key in {"pid", "pv", "dt", "said", "prevpid"} & params.keys():
            if not re.fullmatch(r"[0-9]{1,30}", params[key]):
                _deny()
        if "msid" in params and not re.fullmatch(r"[0-9a-f-]{36}", params["msid"]):
            _deny()
        for key in {"nfr", "init", "switchTab"} & params.keys():
            if params[key] != "t":
                _deny()
        if kind == "open":
            if method != "GET" or body is not None or "dt" in params or "said" in params:
                _deny()
            return
        if kind == "point":
            if (method != "POST" or params.get("tab") != "c" or "dt" in params
                    or not {"lat", "long", "pid", "searchString", "suggestValue"}.issubset(params)
                    or not isinstance(body, dict) or set(body) != {"mapInfo", "form", "geolocation"}):
                _deny()
            for key in ("searchString", "suggestValue"):
                if not 8 <= len(params[key]) <= 300:
                    _deny()
            for key in {"available", "sie", "suggest"} & params.keys():
                if params[key] != "t":
                    _deny()
            _map_info(body["mapInfo"])
            _address_geo(body, params)
            if (not isinstance(body["form"], dict) or set(body["form"]) != {"addressTail"}
                    or body["form"]["addressTail"] != params["suggestValue"]):
                _deny()
            return
        if (method != "POST" or params.get("tab") != "c" or params.get("dt") != "1"
                or not {"lat", "long", "pid"}.issubset(params)
                or not isinstance(body, dict) or set(body) != {"geolocation", "form", "map", "mapInfo"}):
            _deny()
        if params.get("pid") != ("7" if kind == "save" else "5") or (kind == "save" and "said" not in params):
            _deny()
        geo = body["geolocation"]
        if not isinstance(geo, dict) or set(geo) != {"coords", "isAvailable"} or geo["isAvailable"] is not True:
            _deny()
        _coordinates(geo["coords"])
        if geo["coords"] != {"latitude": float(params["lat"]), "longitude": float(params["long"])}:
            _deny()
        form = body["form"]
        if (not isinstance(form, dict) or set(form) != (_FORM_KEYS if kind == "save" else {"addressTail"})
                or not isinstance(form["addressTail"], str) or not 8 <= len(form["addressTail"]) <= 300
                or any(form[k] != "" for k in set(form) - {"addressTail"})):
            _deny()
        map_data = body["map"]
        if not isinstance(map_data, dict) or set(map_data) != {"viewport", "zoom", "previousCoordinates"}:
            _deny()
        _viewport(map_data["viewport"])
        if map_data["zoom"] != 17 or map_data["previousCoordinates"] != geo["coords"]:
            _deny()
        _map_info(body["mapInfo"])
    except (ValueError, TypeError, KeyError, OverflowError):
        _deny()


def _one(page: dict, name: str) -> dict:
    found = parse.widgets(page, name)
    if len(found) != 1:
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: expected one address widget")
    return found[0]


def _action(value: dict) -> str:
    action = value.get("action", {}) if isinstance(value, dict) else {}
    if action.get("behavior") != "BEHAVIOR_TYPE_COMPOSER_NESTED_PAGE" or not isinstance(action.get("link"), str):
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: unsupported address action")
    return action["link"]


def _field(value, name: str) -> dict:
    found = []
    def walk(node):
        if isinstance(node, dict):
            if node.get("name") == name:
                found.append(node)
            for child in node.values():
                walk(child)
        elif isinstance(node, list):
            for child in node:
                walk(child)
    walk(value)
    if len(found) != 1:
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: expected one address field")
    return found[0]


def _button(page: dict, text: str) -> str:
    buttons = _one(page, "addressEditConfirmButton").get("buttonsWeb", [])
    found = [button for button in buttons if isinstance(button, dict) and button.get("text") == text]
    if len(found) != 1:
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: expected address confirmation button")
    return _action(found[0])


def _request(client, kind, link, body=None):
    return client._thread.call(lambda browser: browser.address_request(kind, link, body))


def _cookies(client):
    return client._thread.call(lambda browser: browser.export_cookies())


def _verify(client, address, address_book_id=None):
    with courier.request_destination(address):
        courier.verify_selection(client)
        client.page("/")
        result = courier.region()
        identity = courier.selected_entry_id()
        if address_book_id is not None and identity != address_book_id:
            raise BrowserError('ADDRESS_ENTRY_MISMATCH: selected saved entry differs from the pinned target')
        result['_selected_address_book_id'] = identity
    return result


def _create_form(client, book, address, state):
    page = _request(client, "open", _action(book.get("addAddressButton", {})))
    tabs = _one(page, "addressEditSelector").get("dsTabs", {}).get("tabs", [])
    courier_tabs = [tab for tab in tabs if isinstance(tab, dict) and tab.get("title") == "Курьером"]
    if len(courier_tabs) != 1:
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: courier selector unavailable")
    page = _request(client, "open", _action(courier_tabs[0].get("common", {})))
    form = _one(page, "addressEditForm")
    field = _field(form, "addressTail")
    box = field.get("searchOptions", {}).get("boundingBox")
    _viewport(box)
    bbox = {target: {"lat": box[source]["latitude"], "lon": box[source]["longitude"]}
            for source, target in (("leftBottom", "leftLowerCorner"), ("rightTop", "rightUpperCorner"))}
    providers = _providers(_request(client, "providers", "geoProvidersV2", {
        "clientName": "ozonWeb", "locationUid": form.get("locationUid")}))
    session_id = str(uuid.uuid4())
    map_info = {"geoSessionId": session_id, "preferredGeoProviders": providers}
    suggested = _request(client, "suggest", "suggest", {
        "clientName": "ozonWeb", "query": address, "count": 10, "lang": "ru",
        "contextLocationUID": form.get("locationUid"), "removeDisallowedCountries": True,
        "requestSessionId": session_id, "preferredProviders": providers["suggest"], "bbox": bbox,
    })
    matches = []
    for index, row in enumerate(suggested.get("suggestions", []), 1):
        candidate = row.get("address", {}) if isinstance(row, dict) else {}
        text = candidate.get("fullText")
        if (isinstance(text, str) and courier.canonical_address(text) == courier.canonical_address(address)
                and candidate.get("components", {}).get("house", {}).get("number")):
            matches.append((index, candidate))
    if len(matches) != 1:
        raise BrowserError("ADDRESS_NOT_EXACT: Ozon must resolve one exact courier house")
    index, match = matches[0]
    point = _coordinates(match.get("geometry", {}).get("point"), short=True)
    coordinates = {"latitude": point["lat"], "longitude": point["lon"]}
    action_link = field.get("searchOptions", {}).get("action", {}).get("link")
    if not isinstance(action_link, str):
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: coordinate validation action unavailable")
    action_link = urlsplit(action_link)
    query = _query(action_link.query)
    query["q"] = str(point["lat"]) + "," + str(point["lon"])
    validate_link = action_link.path + "?" + urlencode(query)
    validate_body = {"index": index, "searchString": address, "suggestValue": match["fullText"],
                     "status": "FORM_TYPE_SHORT", "preferredGeoProviders": json.dumps(providers),
                     "geoSessionId": session_id}
    validate_address_request("validate", address_url("validate", validate_link), "POST", validate_body)
    # Retain the same intent across every POST in the address wizard. None of its
    # intermediate POSTs is assumed side-effect free or safe to replay after a crash.
    state.save(address=address, cookies=_cookies(client), status="pending")
    try:
        validation = _request(client, "validate", validate_link, validate_body).get("data", {})
        state.save(address=address, cookies=_cookies(client), status="pending")
        if validation.get("isExact") is not True or validation.get("isAvailable") is not True:
            raise BrowserError("ADDRESS_NOT_EXACT: courier coordinate validation failed")
        point_link = _action(validation)
        point_query = _query(urlsplit(point_link).query)
        if (point_query.get("searchString") != address or point_query.get("suggestValue") != match["fullText"]
                or {"latitude": float(point_query["lat"]), "longitude": float(point_query["long"])} != coordinates):
            raise BrowserError("ADDRESS_NOT_EXACT: courier map selection differs from the suggestion")
        point_body = {"mapInfo": map_info, "form": {"addressTail": match["fullText"]},
                      "geolocation": {"coords": coordinates, "isAvailable": True}}
        page = _request(client, "point", point_link, point_body)
        state.save(address=address, cookies=_cookies(client), status="pending")
        map_widget = _one(page, "addressEditMap")
        viewport = map_widget.get("viewport")
        _viewport(viewport)
        body = {**point_body, "map": {"viewport": viewport, "zoom": 17,
                                      "previousCoordinates": coordinates}}
        continue_link = _button(page, "Продолжить")
        page = _request(client, "continue", continue_link, body)
        state.save(address=address, cookies=_cookies(client), status="pending")
        address_field = _field(_one(page, "addressEditForm"), "addressTail")
        observed = address_field.get("value")
        if not isinstance(observed, str) or courier.canonical_address(observed) != courier.canonical_address(address):
            raise BrowserError("ADDRESS_NOT_EXACT: Ozon confirmation differs from the requested house")
        body["form"] = {key: "" for key in _FORM_KEYS}
        body["form"]["addressTail"] = observed
        save_link = _button(page, "Сохранить адрес")
        validate_address_request("save", address_url("save", save_link), "POST", body)
        return save_link, body
    except Exception:
        raise BrowserError("ADDRESS_OUTCOME_UNKNOWN: address wizard dispatched; no retry sent") from None


def _duplicate_destination(row):
    """Compare only the observed duplicate shape, preserving destination/contact data."""
    required = {'addressBookId', 'title', 'isEnabled', 'elements', 'controls',
                'bottomElements', 'action', 'trackingInfo', 'webControls'}
    try:
        if (set(row) not in (required, required | {'isSelected'})
                or not isinstance(row['addressBookId'], str) or not 1 <= len(row['addressBookId']) <= 128
                or any(ord(c) < 32 or ord(c) == 127 for c in row['addressBookId'])
                or row['isEnabled'] is not True or row['bottomElements'] != []
                or set(row['title']) != {'text', 'textStyle'}
                or ('isSelected' in row and type(row['isSelected']) is not bool)
                or not isinstance(row['elements'], list) or len(row['elements']) != 3
                or any(not isinstance(e, dict) or set(e) != {'text', 'textStyle', 'textColor'}
                       or not isinstance(e['text'], str) for e in row['elements'])
                or not isinstance(row['controls'], list) or not isinstance(row['webControls'], list)
                or not isinstance(row['trackingInfo'], dict)):
            return None
        contact = re.fullmatch(r'([^,\d]+), *(\+?[0-9][0-9 ]*[0-9])', row['elements'][2]['text'])
        if not contact:
            return None
        name, phone = contact.groups()
        if (not name.strip() or any(not (c.isalpha() or c == ' ') for c in name)
                or len(phone.replace('+', '').replace(' ', '')) != 11):
            return None
        validate_address_request('select', address_url('select', _action(row)), 'GET', None)
        value = json.loads(json.dumps(row, allow_nan=False))
        for key in ('addressBookId', 'trackingInfo', 'isSelected'):
            value.pop(key, None)
        value['elements'][2]['text'] = [' '.join(name.split()), phone.replace('+', '').replace(' ', '')]
        value['action']['link'] = None
        for control in value['controls']:
            control.pop('trackingInfo', None)
            if 'action' in control:
                control['action']['link'] = None
        for control in value['webControls']:
            common = control.get('leftBlock', {}).get('common', {})
            common.pop('trackingInfo', None)
            if 'action' in common:
                common['action']['link'] = None
        return json.dumps(value, sort_keys=True, allow_nan=False)
    except (BrowserError, TypeError, ValueError, KeyError, AttributeError):
        return None


def switch(client, address: str, state, *, address_book_id=None) -> dict:
    """Switch only the local Ozon/Fresh MCP session; caller holds operation lock."""
    if state is None:
        raise BrowserError("ADDRESS_STATE_REQUIRED: configure private address state before changing delivery")
    if address_book_id is not None and (not isinstance(address_book_id, str) or not 1 <= len(address_book_id) <= 128
                                       or any(ord(c) < 32 or ord(c) == 127 for c in address_book_id)):
        raise BrowserError('ADDRESS_ENTRY_UNAVAILABLE: invalid pinned entry')
    with courier.request_destination(address) as destination:
        expected = destination["expected"]
    if state.document and state.document["status"] == "pending":
        if courier.canonical_address(state.document["address"]) != courier.canonical_address(expected):
            raise BrowserError("ADDRESS_OUTCOME_UNKNOWN: reconcile the previous target before another change")
        try:
            region = _verify(client, expected, address_book_id)
        except Exception:
            raise BrowserError("ADDRESS_OUTCOME_UNKNOWN: previous change is not verified; no mutation replayed") from None
        state.save(address=expected, cookies=_cookies(client), status="verified")
        return {"changed": False, "reconciled": True, "address": region["address"],
                "courier_mode_verified": True, "address_verified": True, "persistent": True,
                '_selected_address_book_id': region.get('_selected_address_book_id')}
    book = _one(client.addressbook(), "commonAddressBook")
    rows = book.get("addresses", [])
    if not isinstance(rows, list):
        raise BrowserError("ADDRESS_SCHEMA_CHANGED: unexpected addressbook")
    matches = []
    for row in rows:
        if not isinstance(row, dict):
            raise BrowserError("ADDRESS_SCHEMA_CHANGED: unexpected addressbook row")
        elements = row.get("elements") or []
        observed = elements[0].get("text") if elements and isinstance(elements[0], dict) else None
        if (row.get("title", {}).get("text") == "Доставка по адресу" and row.get("isEnabled") is True
                and isinstance(observed, str) and courier.canonical_address(observed) == courier.canonical_address(expected)):
            matches.append(row)
    if address_book_id is not None:
        matches = [row for row in matches if row.get('addressBookId') == address_book_id]
        if len(matches) != 1:
            raise BrowserError('ADDRESS_ENTRY_UNAVAILABLE: pinned saved courier entry must match exactly')
    selected = [row for row in matches if row.get('isSelected') is True]
    if len(selected) > 1:
        raise BrowserError('ADDRESS_AMBIGUOUS: multiple selected courier entries')
    if len(selected) == 1:
        matches = selected  # No choice is made: verify the already-selected exact house.
    elif len(matches) > 1:
        identities = [row.get('addressBookId') for row in matches]
        destinations = [_duplicate_destination(row) for row in matches]
        selected = [row for row in matches if row.get('isSelected') is True]
        if (any(key is None for key in destinations) or len(set(destinations)) != 1
                or len(set(identities)) != len(identities) or len(selected) > 1):
            raise BrowserError("ADDRESS_AMBIGUOUS: several saved courier entries match")
        matches = selected or [min(matches, key=lambda row: row['addressBookId'])]
    changed = not matches or matches[0].get("isSelected") is not True
    if changed:
        if matches:
            kind, link, body = "select", _action(matches[0]), None
            if address_book_id is not None and _query(urlsplit(link).query).get('select_address') != address_book_id:
                raise BrowserError('ADDRESS_ENTRY_MISMATCH: selection action differs from pinned entry')
        else:
            kind = "save"
            link, body = _create_form(client, book, expected, state)
        validate_address_request(kind, address_url(kind, link), "POST" if body is not None else "GET", body)
        # Durably record intent before selection/save. A lost ACK anywhere in the
        # wizard is never replayed; later calls may only reconcile the same target.
        state.save(address=expected, cookies=_cookies(client), status="pending")
        try:
            _request(client, kind, link, body)
            state.save(address=expected, cookies=_cookies(client), status="pending")
            region = _verify(client, expected, address_book_id)
            cookies = _cookies(client)
            state.save(address=expected, cookies=cookies, status="verified")
        except Exception:
            raise BrowserError("ADDRESS_OUTCOME_UNKNOWN: change dispatched; verify the same target, no retry sent") from None
    else:
        region = _verify(client, expected, address_book_id)
        state.save(address=expected, cookies=_cookies(client), status="verified")
    return {"changed": changed, "address": region["address"], "address_verified": True,
            '_selected_address_book_id': region.get('_selected_address_book_id'),
            "courier_mode_verified": True, "persistent": True,
            "scope": "Ozon and native Ozon Fresh MCP session; no order or stock claim"}
