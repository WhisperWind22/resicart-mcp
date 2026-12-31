"""Pairwise evidence and estimates for a small set of exact listing references."""

from decimal import Decimal
from itertools import combinations


def _identifier(value):
    if not value or not any(c.isalnum() for c in value):
        return None
    if value.casefold() in {'n/a', 'na', 'none', 'null', 'unknown', 'нет', 'не указан',
                            'не указано', 'нет данных', 'без бренда', 'no name', 'noname', '0'}:
        return None
    return value


def _pair(a, b):
    first, second = a['identity_evidence'], b['identity_evidence']
    g1, g2 = set(first['gtins']), set(second['gtins'])
    x, y = a['variant_evidence'], b['variant_evidence']
    brands, parts = set(), set()
    matching_part = True
    for identity, variant in ((first, x), (second, y)):
        names = {' '.join(v.casefold().split()) for v in (identity['brand'], variant.get('brand')) if _identifier(v)}
        codes = {v for v in (identity['mpn'], variant.get('article')) if _identifier(v)}
        if not names or not codes:
            matching_part = False
        brands.update(names)
        parts.update(codes)
    evidence = []
    if a['store'] == b['store'] and a.get('sku') and a['sku'] == b.get('sku'):
        status = 'same_listing'
    elif len(brands) > 1 or len(parts) > 1 or (g1 and g2 and not g1 & g2):
        status = 'identifier_conflict'
    elif len(g1) > 1 or len(g2) > 1 or x.get('conflicts') or y.get('conflicts'):
        status = 'ambiguous_identifiers'
    elif any(x.get(k) != y.get(k) for k in ('color', 'size', 'storage_gb', 'ram_gb', 'pack', 'bundle')) or any(
            x.get(k) and y.get(k) and x[k] != y[k] for k in ('model', 'product_type')):
        status = 'variant_conflict'
    else:
        if g1 & g2:
            evidence.append('matching_declared_gtin')
        if matching_part:
            evidence.append('matching_declared_brand_and_mpn')
        status = 'matching_declared_identifiers' if evidence else 'not_established'
    return {'status': status, 'evidence': evidence, 'exact_variant_verified': False}


def _minor(value):
    if type(value) not in (int, float) or not 0 <= value < 100_000_000:
        return None
    amount = Decimal(str(value)) * 100
    return int(amount) if amount == int(amount) else None


def _quote(item, min_rating, min_reviews, fulfillment):
    price = _minor(item.get('comparison_price_rub'))
    fee = item.get('delivery_minor') if fulfillment == 'delivery' else _minor((item.get('pickup') or {}).get('fee'))
    score = (item.get('rating') or {}).get('value')
    count = item.get('review_count')
    issues = []
    if not price:
        issues.append('unknown_price')
    if fee is None:
        issues.append('unknown_' + fulfillment + '_fee')
    if min_rating is not None and (score is None or score < min_rating):
        issues.append('rating_unverified_or_low')
    if min_reviews is not None and (count is None or count < min_reviews):
        issues.append('reviews_unverified_or_low')
    return {'price_minor': price, 'fee_minor': fee, 'issues': issues,
            'total_minor': price + fee if price and fee is not None else None}


def compare_offers(items, *, min_rating=None, min_reviews=None, fulfillment='pickup'):
    pairs = [{'items': [i, j], **_pair(items[i], items[j])} for i, j in combinations(range(len(items)), 2)]
    offers = [_quote(item, min_rating, min_reviews, fulfillment) for item in items]
    # A chain of overlapping identifiers does not establish a common variant.
    eligible = {i for i, offer in enumerate(offers) if not offer['issues']}
    lowest = []
    if len({items[i]['store'] for i in eligible}) < 2:
        reason = 'insufficient_comparable_stores'
    elif any(pair['status'] != 'matching_declared_identifiers' and eligible.issuperset(pair['items']) for pair in pairs):
        reason = 'identity_not_established'
    else:
        reason = None
        cost = min(offers[i]['total_minor'] for i in eligible)
        lowest = [i for i in sorted(eligible) if offers[i]['total_minor'] == cost]
    return {'offers': offers, 'pairs': pairs, 'lowest_items': lowest, 'reason': reason,
            'fulfillment': fulfillment, 'fee_source': 'caller' if fulfillment == 'delivery' else 'visible_pickup'}
