import pytest

from ozon_mcp.vkusvill_fields import product
from ozon_mcp.vkusvill_match import match_issue


def offers(product_id, name, amount, unit, price_minor):
    url = f"https://vkusvill.ru/goods/tovar-{product_id}/"
    public = product({
        "id": product_id, "url": url, "name": name, "unit": "шт",
        "price": {"current": price_minor / 100, "currency": "RUB"},
    }, details=False)
    candidate = {
        "url": url, "name": name, "pack": {"amount": amount, "unit": unit},
        "price_minor": price_minor, "status": "eligible",
    }
    return public, candidate


@pytest.fixture
def milk():
    return offers(173, "Молоко 3,2%, 1 л", 1000, "ml", 9600)


@pytest.mark.parametrize("product_id,name,amount,unit,minor", [
    (173, "Молоко 3,2%, 1 л", 1000, "ml", 9600),
    (64315, "Хлопья овсяные, 400 г", 400, "g", 6500),
    (64315, "Хлопья овсяные, 0,4 кг", 400, "g", 6529),
    (173, "Молоко, 950 мл", 950, "ml", 9600),
    (15544, "Яйцо куриное С1, 10 шт.", 10, "pieces", 13000),
])
def test_exact_simple_pack_and_price_match(product_id, name, amount, unit, minor):
    assert match_issue(*offers(product_id, name, amount, unit, minor)) is None


def test_whole_egg_packs_can_use_an_explicit_count_but_not_a_grade():
    public, candidate = offers(15544, "Яйцо куриное С1, 10 шт", 10, "pieces", 13500)
    candidate["pack"] = None
    assert match_issue(public, candidate, whole_packs=True) is None
    assert match_issue(public, candidate) == "unknown_pack"
    public["name"] = candidate["name"] = "Яйцо куриное С1"
    assert match_issue(public, candidate, whole_packs=True) == "unknown_pack"


def test_normalizes_name_case_spaces_and_decimal_comma(milk):
    public, candidate = milk
    candidate["name"] = "  МОЛОКО\u00a03.2%,\t1 Л "
    candidate["price_text"] = "96\u202f₽"
    assert match_issue(public, candidate) is None


@pytest.mark.parametrize("url", [
    "https://vkusvill.ru/goods/drugoy-173/",
    "https://vkusvill.ru/goods/tovar-174/",
    "https://www.vkusvill.ru/goods/tovar-173/",
    "https://vkusvill.ru/goods/tovar-173/?x=1",
    "https://vkusvill.ru/goods/tovar-173",
])
def test_rejects_different_urls(milk, url):
    public, candidate = milk
    assert match_issue(public, {**candidate, "url": url}) == "url_mismatch"


@pytest.mark.parametrize("identifier,url", [
    (174, "https://vkusvill.ru/goods/tovar-173/"),
    (True, "https://vkusvill.ru/goods/tovar-1/"),
    (173, "https://vkusvill.ru/goods/tovar-0173/"),
    (173, "https://vkusvill.ru/goods/tovar-173/#details"),
    (173, "https://vkusvill.ru.example/goods/tovar-173/"),
    (173, None),
])
def test_equal_urls_must_be_canonical_and_match_the_id(milk, identifier, url):
    public, candidate = milk
    assert match_issue({**public, "id": identifier, "url": url},
                       {**candidate, "url": url}) == "url_mismatch"


def test_rejects_a_name_change_even_when_id_and_pack_agree(milk):
    public, candidate = milk
    candidate["name"] = "Молоко 3,5%, 1 л"
    assert match_issue(public, candidate) == "name_mismatch"


@pytest.mark.parametrize("name", [
    "Молоко, около 1 л", "Молоко, ≈ 1 л", "Молоко, не менее 1 л",
    "Молоко, 0,8–1 л", "Молоко, 0,8 – 1 л", "Молоко, от 0,8 до 1 л",
    "Молоко, 2 × 1 л", "Молоко, 1 л x 2", "Молоко, 2 бутылки х 1 л",
    "Молоко, 2 упаковки, 1 л", "Молоко, 500 мл + 1 л", "Молоко, 1 л, 1 л",
    "Молоко, 2х500 мл, 1 л", "Молоко, 2 бутылки, 1 л",
    "Молоко, пищевая ценность на 1 л", "Молоко, 1 л (переменный вес)",
    "Молоко, 0,0001 л", "Молоко, 0 л", "Молоко, в наличии: 1 л",
])
def test_ambiguous_or_nonpack_quantities_are_not_package_proof(name):
    assert match_issue(*offers(173, name, 1000, "ml", 9600)) == "unknown_pack"


def test_source_weight_does_not_supply_a_missing_pack():
    public, candidate = offers(173, "Молоко 3,2%", 1000, "g", 9600)
    public["weight"] = {"value": 1, "unit": "кг"}
    assert match_issue(public, candidate) == "unknown_pack"


def test_egg_grade_does_not_imply_a_piece_count():
    assert match_issue(*offers(15544, "Яйцо куриное С1", 10, "pieces", 13000)) == "unknown_pack"


@pytest.mark.parametrize("pack", [None, {"amount": True, "unit": "ml"},
                                 {"amount": 1000, "unit": "pcs"}])
def test_whole_pack_requests_still_require_a_known_browser_pack(milk, pack):
    public, candidate = milk
    assert match_issue(public, {**candidate, "pack": pack}) == "unknown_pack"


@pytest.mark.parametrize("pack", [{"amount": 950, "unit": "ml"},
                                 {"amount": 1000, "unit": "g"}])
def test_known_quantity_or_unit_conflict_is_distinct_from_unknown_pack(milk, pack):
    public, candidate = milk
    assert match_issue(public, {**candidate, "pack": pack}) == "pack_mismatch"


@pytest.mark.parametrize("changes", [{"status": "unverified"}, {"status": "excluded"},
                                     {"issue": "insufficient_displayed"}])
def test_ineligible_candidates_never_match(milk, changes):
    public, candidate = milk
    assert match_issue(public, {**candidate, **changes}) == "ineligible_candidate"


@pytest.mark.parametrize("price_changes", [{"old": 96}, {"discount_percent": 0},
                                            {"discount_info": "По карте"}])
def test_rejects_any_public_discount_indicator(milk, price_changes):
    public, candidate = milk
    public["price"].update(price_changes)
    assert match_issue(public, candidate) == "conditional_price"


@pytest.mark.parametrize("caption", ["96 ₽ по карте", "96 ₽ / кг", "от 96 ₽", "96 ₽ вместо 100 ₽"])
def test_rejects_condition_in_browser_caption(milk, caption):
    public, candidate = milk
    assert match_issue(public, {**candidate, "price_text": caption}) == "conditional_price"


@pytest.mark.parametrize("current", [96.001, 1e-8, float("nan"), float("inf"), True, "96"])
def test_rejects_inexact_or_invalid_ruble_amounts(milk, current):
    public, candidate = milk
    public["price"]["current"] = current
    assert match_issue(public, candidate) == "unknown_price"


def test_missing_or_weight_based_price_does_not_match(milk):
    public, candidate = milk
    assert match_issue({**public, "unit": "кг"}, candidate) == "unknown_price"
    assert match_issue({**public, "price": None}, candidate) == "unknown_price"
    assert match_issue({**public, "price": {"currency": "USD", "current": 96}}, candidate) == "unknown_price"
    assert match_issue(public, {**candidate, "price_minor": 9600.0}) == "unknown_price"


def test_requires_exact_kopecks_in_both_sources(milk):
    public, candidate = milk
    assert match_issue(public, {**candidate, "price_minor": 9601}) == "price_mismatch"
    assert match_issue(public, {**candidate, "price_text": "96,01 ₽"}) == "price_mismatch"
    public["price"]["current"] = 96.01
    assert match_issue(public, {**candidate, "price_minor": 9601, "price_text": "96,01 ₽"}) is None
