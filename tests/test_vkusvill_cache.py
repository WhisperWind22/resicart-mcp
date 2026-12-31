import pytest

from ozon_mcp.vkusvill_cache import CatalogCache
from ozon_mcp.vkusvill_fields import product


def offer(sku=1, slug="moloko", current=100):
    return product({
        "id": sku,
        "name": "Молоко",
        "url": f"https://vkusvill.ru/goods/{slug}-{sku}/",
        "price": {"current": current, "currency": "RUB", "discount_info": "По карте"},
        "unit": "шт",
        "weight": {"value": 1, "unit": "кг"},
    }, details=False)


def search(*items):
    return {"source": "vkusvill_public_mcp", "personalized": False, "items": list(items)}


class Clock:
    now = 0

    def __call__(self):
        return self.now


def test_snapshot_preserves_offer_and_does_not_keep_private_or_detail_fields():
    cache = CatalogCache()
    item = offer()
    expected = offer()
    result = search({**item, "properties": [{"name": "Состав"}], "address": "private"})
    result["query"] = "private"
    item["price"]["address"] = "private"
    cache.remember(cache.begin(), result)
    item["price"]["current"] = 1
    cached = cache.get(item["url"])
    assert cached == expected
    cached["weight"]["value"] = 2
    assert cache.get(item["url"]) == expected
    assert CatalogCache().get(item["url"]) is None


@pytest.mark.parametrize("envelope", [
    {"source": "browser"}, {"personalized": True}, {"personalized": 0},
    {"personalized": None}, {"items": None, "product": offer()},
])
def test_only_public_unpersonalized_search_results_are_cached(envelope):
    cache = CatalogCache()
    item = offer()
    cache.remember(cache.begin(), {**search(item), **envelope})
    assert cache.get(item["url"]) is None


@pytest.mark.parametrize("change", [
    {"id": True}, {"id": 3}, {"url": None},
    {"url": "https://vkusvill.ru/goods/moloko-1/?from=search"},
    {"url": "https://vkusvill.ru/goods/moloko-1"},
    {"url": "https://other.example/goods/moloko-1/"},
])
def test_invalid_item_does_not_shadow_valid_sku(change):
    cache = CatalogCache()
    item = offer()
    cache.remember(cache.begin(), search({**item, **change}, offer(2)))
    assert cache.get(item["url"]) is None
    assert cache.get(offer(2)["url"]) == offer(2)


def test_only_opt_in_composition_is_kept_and_new_observations_replace_it():
    cache = CatalogCache()
    item = offer()
    url = item["url"]
    search_item = product({
        **item,
        "properties": [
            {"name": "Состав", "value": "А: &amp;lt; 1% соли"},
            {"name": "Аллергены", "value": "Б: орехи"},
        ],
    }, details=False, include_composition=True)
    expected = [{"name": "Состав", "value": "А: &lt; 1% соли"},
                {"name": "Аллергены", "value": "Б: орехи"}]
    cache.remember(cache.begin(), search(search_item))
    assert cache.get(url) == item

    cache.remember(cache.begin(), search(search_item), include_composition=True)
    search_item["properties"][0]["value"] = "changed"
    assert cache.get(url)["properties"] == expected
    cache.get(url)["properties"].clear()
    assert cache.get(url)["properties"] == expected

    cache.remember(cache.begin(), search({**item, "properties": [expected[0]]}), include_composition=True)
    assert cache.get(url)["properties"] == expected[:1]
    assert "properties_incomplete" not in cache.get(url)
    cache.remember(cache.begin(), search(item))
    assert cache.get(url) == item


def test_cache_projects_and_bounds_opt_in_properties():
    cache = CatalogCache()
    item = offer()
    cache.remember(cache.begin(), search({**item, "properties": [
        {"name": "Состав", "value": "молоко", "address": "private"},
        {"name": "Срок годности", "value": "10 дней"},
        {"name": "Адрес доставки", "value": "private"},
        {"name": "Аллергены", "value": "орехи" * 2000},
        {"name": "КБЖУ", "value": {"address": "private"}},
    ]}), include_composition=True)
    assert cache.get(item["url"]) == {
        **item, "properties": [{"name": "Состав", "value": "молоко"}],
        "properties_incomplete": True,
    }


def test_cache_preserves_an_incomplete_composition_observation():
    cache = CatalogCache()
    item = offer()
    cache.remember(cache.begin(), search({
        **item, "properties": [], "properties_incomplete": True,
    }), include_composition=True)
    assert cache.get(item["url"]) == {**item, "properties": [], "properties_incomplete": True}


def test_new_observation_with_unusable_url_revokes_the_old_price():
    cache = CatalogCache()
    item = offer()
    cache.remember(cache.begin(), search(item))
    cache.remember(cache.begin(), search({**item, "url": None}))
    assert cache.get(item["url"]) is None


def test_conflicting_duplicates_invalidate_both_urls_and_an_earlier_price():
    cache = CatalogCache()
    first, alias = offer(), offer(slug="milk", current=200)
    cache.remember(cache.begin(), search(first))
    cache.remember(cache.begin(), search(first, alias, offer(current=300)))
    assert cache.get(first["url"]) is None
    assert cache.get(alias["url"]) is None
    assert cache.get(first["url"] + "?from=search") is None
    cache.remember(cache.begin(), search(alias))
    assert cache.get(first["url"]) is None
    assert cache.get(alias["url"]) == alias


def test_ttl_begins_at_request_start_and_expired_responses_do_not_revive_items():
    clock = Clock()
    cache = CatalogCache(clock)
    item = offer()
    generation = cache.begin()
    clock.now = 299
    cache.remember(generation, search(item))
    expired = cache.begin()
    assert cache.get(item["url"]) == item
    clock.now = 300
    assert cache.get(item["url"]) is None
    clock.now = 599
    cache.remember(expired, search(item))
    assert cache.get(item["url"]) is None


def test_older_parallel_response_cannot_replace_newer_observation():
    cache = CatalogCache(Clock())
    early, slow, fresh = cache.begin(), cache.begin(), cache.begin()
    assert early < slow < fresh
    initial, latest = offer(), offer(current=120)
    cache.remember(early, search(initial))
    assert cache.get(initial["url"]) == initial
    cache.remember(fresh, search(latest))
    cache.remember(slow, search(initial))
    assert cache.get(initial["url"]) == latest


def test_capacity_counts_distinct_skus_and_evicts_oldest_observation_not_last_read():
    cache = CatalogCache(Clock())
    items = [offer(sku) for sku in range(1, 102)]
    for offset in range(0, 100, 10):
        cache.remember(cache.begin(), search(*items[offset:offset + 10]))
    refreshed = offer(2, slug="milk")
    cache.remember(cache.begin(), search(refreshed))
    assert cache.get(items[0]["url"]) == items[0]
    assert cache.get(items[1]["url"]) is None
    cache.remember(cache.begin(), search(items[-1]))
    assert cache.get(items[0]["url"]) is None
    assert cache.get(refreshed["url"]) == refreshed
    assert all(cache.get(item["url"]) == item for item in items[2:])
