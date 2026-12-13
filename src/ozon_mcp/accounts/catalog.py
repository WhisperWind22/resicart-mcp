"""Small authenticated discovery DTOs. No availability/price inferred from a title."""
from __future__ import annotations

from datetime import date
from .core import AccountError, identifier, money_from_rubles


def search_arguments(query, limit):
    if (not isinstance(query, str) or not query.strip() or len(query) > 200
            or any(ord(c) < 32 or ord(c) == 127 for c in query)
            or type(limit) is not int or not 1 <= limit <= 50):
        raise AccountError('CATALOG_QUERY_INVALID')
    return query.strip(), limit


def lavka_product(raw, expected=None):
    from .adapters import obj, key
    p = obj(raw)
    pid = key(p.get('id'))
    if expected is not None and pid != expected:
        raise AccountError('PRODUCT_ID_MISMATCH')
    available = p.get('available')
    return {'product_id': pid, 'title': identifier(p.get('title') or p.get('name'), 512),
            'unit_minor': money_from_rubles(p.get('currentPrice', p.get('price'))),
            'currency': 'RUB', 'available': available if type(available) is bool else None,
            'available_for_delivery': None, 'price_basis': 'account_catalog',
            'exact_product': True, 'conditional_prices': []}


def checked_page(raw):
    from .adapters import decode_widget
    if not isinstance(raw,dict) or not isinstance(raw.get('widgetStates'),dict):
        raise AccountError('UPSTREAM_SCHEMA_CHANGED')
    states=dict(raw['widgetStates'])
    names={'webPrice','webProductHeading','webDetailSKU','userAdultModal','webAspects',
           'tileGridDesktop','searchResultsError'}
    for key,value in states.items():
        if isinstance(key,str) and key.split('-',1)[0] in names:
            states[key]=decode_widget(value)
    return {**raw,'widgetStates':states}


def ozon_product(raw, expected):
    from .. import parse
    from .adapters import widgets
    raw = checked_page(raw)
    p = parse.product(raw, date.today())
    if p.get('adult_gate'):
        raise AccountError('AGE_RESTRICTED_PRODUCT')
    if str(p.get('sku')) != expected:
        raise AccountError('PRODUCT_ID_MISMATCH')
    prices = p.get('prices') or {}
    regular = money_from_rubles(prices.get('price_without_ozon_card_rub'))
    card = money_from_rubles(prices.get('price_with_ozon_card_rub'))
    # parse.product can fall back to schema.org. Unknown JSON-LD availability
    # must not become False (or proof that this SKU can reach the address).
    try: price_widgets = widgets(raw, 'webPrice')
    except AccountError: price_widgets = []
    flags = [w['isAvailable'] for w in price_widgets if type(w.get('isAvailable')) is bool]
    available = flags[0] if flags and all(v == flags[0] for v in flags) else None
    return {'product_id': expected, 'title': identifier(p.get('name'), 512),
            'unit_minor': regular, 'currency': 'RUB', 'available': available,
            'available_for_delivery': None, 'price_basis': 'without_ozon_card',
            'exact_product': True, 'url': f'https://www.ozon.ru/product/{expected}/',
            'conditional_prices': [] if card is None else [{'condition': 'ozon_card', 'amount_minor': card}]}


def ozon_search(raw, query, limit):
    from .. import parse
    if not isinstance(raw, dict): raise AccountError('UPSTREAM_SCHEMA_CHANGED')
    raw = checked_page(raw)
    grids = parse.result_grids(raw)
    if not grids:
        # Even a branded HTML/JSON response without the actual result widget
        # must not be presented as a successful search with zero products.
        raise AccountError('SEARCH_RESULTS_UNVERIFIED')
    result = parse.search_page(raw, date.today())
    if result.get('results_error'):
        return {'items': [], 'complete': False, 'address_verified': False,
                'query': query, 'note': 'No exact results; recommended substitutes omitted.'}
    out = []
    for it in result.get('items', [])[:limit]:
        pid = str(it.get('sku') or '')
        if not pid.isdecimal(): raise AccountError('UPSTREAM_SCHEMA_CHANGED')
        plain = money_from_rubles(it.get('price_rub'))
        conditional = money_from_rubles(it.get('price_with_ozon_card_rub'))
        out.append({'product_id': pid, 'title': identifier(it.get('name'), 512),
                    'url': f'https://www.ozon.ru/product/{pid}/', 'unit_minor': plain,
                    'currency': 'RUB', 'available': None, 'available_for_delivery': None,
                    'price_basis': 'shown_without_card' if plain is not None else 'unknown',
                    'conditional_prices': [] if conditional is None else
                        [{'condition': 'ozon_card', 'amount_minor': conditional}],
                    'exact_product': False, 'requires_product_detail': True})
    return {'items': out, 'complete': False, 'address_verified': False, 'query': query}
