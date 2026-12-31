import pytest

from ozon_mcp import market_offer_comparison as comparison

GTIN = '04006381333931'
OTHER_GTIN = '09780201379624'
PICKUP_DATE = '2027-01-10'
TITLE = 'Example Devices M1, 128 GB, black'


def variant(**fields):
    evidence = dict.fromkeys((
        'product_type', 'model', 'article', 'brand', 'color', 'size', 'storage_gb',
        'ram_gb', 'bundle', 'pack',
    ))
    evidence.update(fields)
    return {**evidence, 'unknown': [key for key, value in evidence.items() if value is None], 'conflicts': []}


def offer(store, sku, *, price=100, fee=0, pickup=True, gtins=(GTIN,), brand=None, mpn=None,
          rating=4.8, reviews=100, **overrides):
    return {
        'store': store,
        'sku': sku,
        'name': TITLE,
        'identity_evidence': {'gtins': list(gtins), 'brand': brand, 'mpn': mpn},
        'variant_evidence': variant(
            product_type='смартфон', model='m1', brand='example devices', color='black',
            storage_gb=128, ram_gb=8, bundle='phone and cable',
        ),
        'comparison_price_rub': price,
        'pickup': {'date': PICKUP_DATE, 'fee': fee} if pickup else None,
        'rating': {'value': rating} if rating is not None else None,
        'review_count': reviews,
        **overrides,
    }


def test_shared_declared_gtin_compares_pickup_totals_in_minor_units():
    result = comparison.compare_offers([
        offer('ozon', '101', price=100.01, fee=20.24),
        offer('wildberries', '201', price=110.23),
    ])

    pair, = result['pairs']
    assert pair['items'] == [0, 1]
    assert pair['status'] == 'matching_declared_identifiers'
    assert 'matching_declared_gtin' in pair['evidence']
    assert pair['exact_variant_verified'] is False
    totals = [item['total_minor'] for item in result['offers']]
    assert totals == [12025, 11023]
    assert all(type(total) is int for total in totals)
    assert result['lowest_items'] == [1]


def test_shared_declared_brand_and_mpn_do_not_require_gtin():
    result = comparison.compare_offers([
        offer('ozon', '101', gtins=(), brand='Example  Devices', mpn='M1-B128', price=110),
        offer('wildberries', '201', gtins=(), brand='example devices', mpn='M1-B128'),
    ])

    pair, = result['pairs']
    assert pair['status'] == 'matching_declared_identifiers'
    assert 'matching_declared_brand_and_mpn' in pair['evidence']
    assert pair['exact_variant_verified'] is False
    assert result['lowest_items'] == [1]


@pytest.mark.parametrize('code', ['-', 'N/A', 'нет данных', 'unknown'])
def test_placeholder_is_not_a_shared_manufacturer_code(code):
    items = [offer(store, '123', gtins=(), mpn=code) for store in ('ozon', 'wildberries')]
    assert comparison.compare_offers(items)['lowest_items'] == []


def test_structured_article_and_json_ld_must_agree_including_case():
    a = offer('ozon', '101', gtins=(), mpn='AB12')
    b = offer('wildberries', '201', gtins=())
    a['variant_evidence']['article'] = b['variant_evidence']['article'] = 'AB12'
    assert comparison.compare_offers([a, b])['lowest_items'] == [0, 1]
    b['variant_evidence']['article'] = 'ab12'
    assert comparison.compare_offers([a, b])['lowest_items'] == []


def test_conflicting_declared_gtins_veto_matching_brand_and_mpn():
    result = comparison.compare_offers([
        offer('ozon', '101', brand='Example Devices', mpn='M1-B128', price=110),
        offer('wildberries', '201', gtins=(OTHER_GTIN,), brand='Example Devices', mpn='M1-B128'),
    ])

    pair, = result['pairs']
    assert pair['status'] == 'identifier_conflict'
    assert pair['exact_variant_verified'] is False
    assert result['lowest_items'] == []


def test_same_title_without_declared_identity_does_not_establish_a_match():
    result = comparison.compare_offers([
        offer('ozon', '101', gtins=(), variant_evidence=variant(), price=110),
        offer('wildberries', '201', gtins=(), variant_evidence=variant()),
    ])

    pair, = result['pairs']
    assert pair['status'] == 'not_established'
    assert not pair['evidence']
    assert pair['exact_variant_verified'] is False
    assert result['lowest_items'] == []


def test_mixed_variants_do_not_rank_even_the_matching_subset():
    ozon = offer('ozon', '101', price=110)
    market = offer('yandex_market', '301', price=90)
    market['variant_evidence']['color'] = 'white'

    result = comparison.compare_offers([ozon, offer('wildberries', '201'), market])

    pairs = {tuple(pair['items']): pair for pair in result['pairs']}
    assert {key: pair['status'] for key, pair in pairs.items()} == {
        (0, 1): 'matching_declared_identifiers',
        (0, 2): 'variant_conflict',
        (1, 2): 'variant_conflict',
    }
    assert all(pair['exact_variant_verified'] is False for pair in pairs.values())
    assert result['lowest_items'] == []


def test_internal_variant_conflict_blocks_ranking_even_with_a_shared_gtin():
    ozon = offer('ozon', '101', price=110)
    wb = offer('wildberries', '201')
    wb['variant_evidence']['color'] = None
    wb['variant_evidence']['unknown'].append('color')
    wb['variant_evidence']['conflicts'].append('color')

    result = comparison.compare_offers([ozon, wb])

    assert result['lowest_items'] == []


@pytest.mark.parametrize('pickup', [True, False], ids=['unknown-fee', 'unknown-pickup'])
def test_unknown_pickup_cost_is_not_zero_and_blocks_ranking(pickup):
    result = comparison.compare_offers([
        offer('ozon', '101', price=90, fee=None, pickup=pickup),
        offer('wildberries', '201'),
    ])

    assert [item['total_minor'] for item in result['offers']] == [None, 10000]
    assert result['lowest_items'] == []


@pytest.mark.parametrize(('requirements', 'observations'), [
    pytest.param({'min_rating': 4.7}, {'rating': 4.6}, id='rating-below-minimum'),
    pytest.param({'min_rating': 4.7}, {'rating': None}, id='missing-rating'),
    pytest.param({'min_reviews': 50}, {'reviews': 49}, id='reviews-below-minimum'),
    pytest.param({'min_reviews': 50}, {'reviews': None}, id='missing-review-count'),
])
def test_quality_threshold_excludes_the_cheapest_offer(requirements, observations):
    result = comparison.compare_offers([
        offer('ozon', '101', price=90, **observations),
        offer('wildberries', '201', rating=4.7, reviews=50),
    ], **requirements)

    assert result['lowest_items'] == []


def test_equal_pickup_totals_return_all_lowest_indices():
    result = comparison.compare_offers([
        offer('ozon', '101', price=100.11, fee=15.12, rating=4.7, reviews=50),
        offer('wildberries', '201', price=115.24),
        offer('yandex_market', '301', price=115.23),
    ], min_rating=4.7, min_reviews=50)

    assert [item['total_minor'] for item in result['offers']] == [11523, 11524, 11523]
    assert result['lowest_items'] == [0, 2]


def test_multiple_overlapping_gtins_do_not_establish_a_rankable_identity():
    result = comparison.compare_offers([
        offer('ozon', '101', gtins=(GTIN, OTHER_GTIN), price=110),
        offer('wildberries', '201', gtins=(OTHER_GTIN, GTIN)),
    ])

    pair, = result['pairs']
    assert pair['exact_variant_verified'] is False
    assert result['lowest_items'] == []


@pytest.mark.parametrize('other_sku', ['101', '102'], ids=['same-listing', 'different-listings'])
def test_same_store_alone_cannot_produce_a_cross_store_lowest(other_sku):
    result = comparison.compare_offers([
        offer('ozon', '101', price=110),
        offer('ozon', other_sku),
    ])

    pair, = result['pairs']
    assert pair['status'] == ('same_listing' if other_sku == '101' else 'matching_declared_identifiers')
    assert pair['exact_variant_verified'] is False
    assert result['lowest_items'] == []
