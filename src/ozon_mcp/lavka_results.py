"""Turn Lavka responses into address- and depot-checked results."""
from __future__ import annotations

import os
import re
from datetime import datetime, timezone

from . import courier, grocery, lavka_native, store_gate


def _default_address(address: str | None) -> str:
    if address is None:
        address = os.environ.get('LAVKA_DEFAULT_ADDRESS') or os.environ.get('OZON_EXPECT_ADDRESS', '')
    if not isinstance(address, str) or not address.strip():
        raise grocery.StoreError('LAVKA_ADDRESS_REQUIRED: provide a street, house and city')
    city = os.environ.get('OZON_EXPECT_CITY', '').strip()
    if city and not courier.canonical_address(address).startswith(courier.canonical_address(city) + ' '):
        # Only add the configured city to a street-only address. A caller who
        # provides a different city must supply it without this local default.
        first = address.split(',', 1)[0]
        if re.search(r'\b(?:улица|проспект|пр-кт|шоссе|переулок|бульвар)\b|(?:^|\s)(?:ул\.|пр\.)', first, re.I):
            address = city + ', ' + address.strip()
    return address.strip()



def address_confirmation(address, error) -> dict:
    """Safe recovery from a provider suggestion mismatch, without another request."""
    return {"store": "lavka", "status": "address_requires_confirmation",
            "reason": error.reason, "requested_address": _default_address(address),
            "candidates": error.candidates, "exact_verified": False,
            "delivery_verified": False, "search_performed": False,
            "requires_confirmation": True,
            "next_action": "Ask the user to confirm a complete address including house/corpus; do not select a default."}


def status(context_id='home') -> dict:
    configured = context_id == 'home' and bool(os.environ.get('LAVKA_DEFAULT_ADDRESS') or os.environ.get('OZON_EXPECT_ADDRESS'))
    session = lavka_native.session_status(context_id)
    return {'store': 'lavka', 'context_id': context_id, 'configured': configured,
            'live_verified': False, 'adapter': 'lavka_readonly_native',
            **session, 'gate': store_gate.status('lavka'),
            'error': None if configured else 'LAVKA_ADDRESS_REQUIRED'}


def _service(evidence) -> dict:
    address, startup, service = evidence._address, evidence._startup, evidence._service_info
    _, is_supermarket, delivery_type, _ = lavka_native.format_config(evidence._format)
    rows = startup.get('depots')
    if not isinstance(rows, list):
        raise grocery.StoreError('LAVKA_DEPOT_UNVERIFIED')
    candidates = [row for row in rows if isinstance(row, dict) and row.get('isSupermarket') is is_supermarket
                  and row.get('available') is True and isinstance(row.get('depotId'), str) and row['depotId']]
    if len(candidates) != 1 or service.get('depotId') != candidates[0]['depotId']:
        raise grocery.StoreError('LAVKA_DEPOT_UNVERIFIED')
    if (service.get('status') != 'open' or service.get('isOpen') is not True
            or service.get('isDisabled') is not False
            or not isinstance(service.get('deliveryMethods'), dict)
            or service['deliveryMethods'].get('onDemand') is not True
            or not isinstance(service.get('serviceMetadata'), dict)
            or service['serviceMetadata'].get('deliveryType') not in
               ((delivery_type, 'yandex_taxi_night') if is_supermarket else (delivery_type,))):
        raise grocery.StoreError('LAVKA_COURIER_UNVERIFIED')
    return {'city': address['city'], 'address': ', '.join((address['city'], address['street'], address['house'])),
            'mode': 'courier', 'address_verified': True, 'courier_mode_verified': True,
            'serviceability_verified': True,
            'verification_scope': 'geocoded_house_and_matching_delivery_depot',
            'source': 'Lavka geocoder, startup and same-position service-info',
            'warning': 'Current delivery zone only; availability is checked separately per offer.'}


def product_images(item):
    """Observed exact-product snippet; no URL is synthesized from a name or SKU."""
    from .fashion import images
    snippet = item.get('snippetImage')
    raw = snippet.get('url') if isinstance(snippet, dict) else None
    if not isinstance(raw, str):
        return []
    # Current groceryGoods.resize compact-catalog preset; 768x768 is not served.
    return images('lavka', [raw.replace('{w}', '100').replace('{h}', '100') + '?webp=true'])


def _items(evidence, query: str, available_only: bool) -> tuple[list[dict], int]:
    raw = evidence._result
    depot_type, is_supermarket, _, good_path = lavka_native.format_config(evidence._format)
    layouts, products = raw.get('layoutItems'), raw.get('cacheProducts')
    if not isinstance(layouts, list) or not isinstance(products, list):
        raise grocery.StoreError('LAVKA_SEARCH_SCHEMA_CHANGED: result_arrays')
    by_id = {}
    for item in products:
        if not isinstance(item, dict) or not isinstance(item.get('id'), str) or item['id'] in by_id:
            raise grocery.StoreError('LAVKA_SEARCH_SCHEMA_CHANGED: cache_product_identity')
        by_id[item['id']] = item
    seen, found = set(), []
    words = grocery.normal(query).split()
    for row in layouts:
        if not isinstance(row, dict):
            raise grocery.StoreError('LAVKA_SEARCH_SCHEMA_CHANGED: layout_row')
        if row.get('type') != 'good':
            continue
        row_depot, row_supermarket = row.get('depotType'), row.get('isSupermarket')
        if ((row_depot is not None and row_depot not in ('regular', 'supermarket'))
                or (row_supermarket is not None and type(row_supermarket) is not bool)):
            raise grocery.StoreError('LAVKA_OFFER_SCOPE_UNVERIFIED')
        if row_depot is None or row_supermarket is None:
            # Some search recommendations omit format evidence entirely.
            continue
        if (row_depot == 'supermarket') is not row_supermarket:
            raise grocery.StoreError('LAVKA_OFFER_SCOPE_UNVERIFIED')
        if row_depot != depot_type or row_supermarket is not is_supermarket:
            continue
        ident = row.get('id')
        if not isinstance(ident, str) or ident not in by_id or ident in seen:
            raise grocery.StoreError('LAVKA_SEARCH_SCHEMA_CHANGED: layout_product_identity')
        seen.add(ident)
        item = by_id[ident]
        name = item.get('longTitle') or item.get('title')
        if not isinstance(name, str) or not name.strip():
            raise grocery.StoreError('LAVKA_SEARCH_SCHEMA_CHANGED: product_name')
        name = ' '.join(name.replace('\u00ad', '').split())
        # The provider includes unrelated recommendations for an empty search.
        if not all(word in grocery.normal(name) for word in words):
            continue
        slug = item.get('deepLink')
        if not isinstance(slug, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,399}', slug):
            raise grocery.StoreError('LAVKA_SEARCH_SCHEMA_CHANGED: product_deeplink')
        price, signed = item.get('currentPrice'), item.get('currentPriceSigned')
        displayed = grocery.MONEY.findall(signed) if isinstance(signed, str) else []
        amount = grocery.amount(price, 'rub')
        displayed_amount = grocery.amount(displayed[0], 'rub') if len(displayed) == 1 else None
        if (type(price) is not int or price < 0 or len(displayed) != 1
                or amount is None or displayed_amount is None or displayed_amount != amount):
            raise grocery.StoreError('LAVKA_PRICE_UNVERIFIED')
        available, maximum = item.get('available'), item.get('maxAmount')
        if type(available) is not bool or type(maximum) is not int or maximum < 0:
            deliverable = None
        else:
            deliverable = available and maximum > 0
        if available_only and deliverable is not True:
            continue
        found.append({'id': ident, 'name': name, 'images': product_images(item), 'url': 'https://lavka.yandex.ru' + good_path + slug,
                      'price': {'amount': amount, 'currency': 'RUB', 'basis': 'storefront'},
                      'availability': {'catalog': available if type(available) is bool else None,
                                       'for_delivery': deliverable, 'displayed_stock': None,
                                       'purchase_limit': maximum if type(maximum) is int and maximum >= 0 else None,
                                       'basis': 'matching_search_offer_and_courier_depot', 'reservation': False}})
    return found[:evidence._limit], len(found)


def search(query: str, context_id='home', limit=20, *, available_only=True, page=1, offset=0,
           delivery_max_minutes=None, delivery_address=None, session_factory=None, lavka_format='large') -> dict:
    if context_id != 'home' or page != 1 or offset != 0:
        raise grocery.StoreError('LAVKA_UNSUPPORTED_CONTEXT_OR_CURSOR')
    if type(available_only) is not bool:
        raise grocery.StoreError('INVALID_QUERY')
    if delivery_max_minutes is not None:
        # Provider exposes multiple delivery estimates; their option mapping is
        # not established, so do not treat either as a per-offer upper bound.
        raise grocery.StoreError('LAVKA_DELIVERY_DEADLINE_UNVERIFIED')
    address = _default_address(delivery_address)
    evidence = lavka_native.search(query, address, limit, session_factory=session_factory,
                                   lavka_format=lavka_format, session_context=context_id)
    location = _service(evidence)
    items, matching = _items(evidence, query, available_only)
    return {'store': 'lavka', 'context_id': context_id, 'query': query, 'location': location, 'lavka_format': lavka_format,
            'live_verified': True, 'items': items, 'returned': len(items),
            'session_cookies_applied': getattr(evidence, '_session_applied', False),
            'authenticated_verified': False,
            'available_only': available_only, 'matches_on_first_page': matching,
            'complete': False, 'search_scope': 'native_search_first_page_name_match',
            'fetched_at': datetime.now(timezone.utc).isoformat(),
            'warning': 'First page only; all query words must appear in the name. Rows without verified format are excluded; synonyms and other pages may be missed. Applied cookies do not prove the site authenticated this request; prices and purchase limits can differ from account view or checkout.'}


def check(context_id='home') -> dict:
    if context_id != 'home':
        raise grocery.StoreError('LAVKA_UNSUPPORTED_CONTEXT_OR_CURSOR')
    evidence = lavka_native.search('молоко', _default_address(None), limit=1, session_context=context_id)
    return {'store': 'lavka', 'context_id': context_id, 'configured': True,
            'live_verified': True, 'location': _service(evidence), 'stock_verified': False,
            'session_cookies_applied': getattr(evidence, '_session_applied', False),
            'authenticated_verified': False,
            'note': 'Geocoding and courier depot checked; no order or reservation. Applied cookies do not prove account authentication.'}
