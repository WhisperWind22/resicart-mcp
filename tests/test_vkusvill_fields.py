import pytest

from ozon_mcp.vkusvill_fields import product


ROW = {"id": 173, "name": "Молоко 3,&nbsp;2% &amp; сливки"}
URL = "https://vkusvill.ru/goods/moloko-3-173/"


@pytest.mark.parametrize("bad_id", [None, True, 0, -1, "173", 173.0, 2**53])
def test_product_requires_positive_integer_id(bad_id):
    with pytest.raises(ValueError):
        product({**ROW, "id": bad_id}, details=False)


@pytest.mark.parametrize(
    "bad_name", [None, 12, "", " &nbsp;<br /> ", "<b></b>"],
)
def test_product_requires_nonempty_clean_name(bad_name):
    with pytest.raises(ValueError):
        product({**ROW, "name": bad_name}, details=False)


@pytest.mark.parametrize("url", [
    "http://vkusvill.ru/goods/moloko-3-173/",
    "https://vkusvill.ru.evil.test/goods/moloko-3-173/",
    "https://vkusvill.ru@evil.test/goods/moloko-3-173/",
    "https://u@vkusvill.ru/goods/moloko-3-173/",
    "https://vkusvill.ru:443/goods/moloko-3-173/",
    "https://vkusvill.ru/goods/moloko-3-1173/",
    "https://vkusvill.ru/goods/moloko-3-173/?address=1",
    "https://vkusvill.ru/goods/moloko-3-173/#details",
    "https://vkusvill.ru/goods/a%2fb-173/",
    "https://vkusvill.ru/goods/moloko-3-173/\n",
    "https://vkusvill.ru/catalog/moloko-3-173/",
    None,
])
def test_only_canonical_matching_product_url_is_exposed(url):
    assert "url" not in product({**ROW, "url": url}, details=False)


def test_compact_offer_keeps_conditions_unit_and_source_weight():
    row = {
        **ROW,
        "url": URL,
        "price": {
            "current": 165, "currency": "RUB", "old": 185,
            "discount_percent": 11,
            "discount_info": "Скидка по карте&nbsp;лояльности<br>по 10.01",
            "address": "не передавать",
        },
        "unit": "кг",
        "weight": {
            "value": 0.9, "unit": "кг", "address": "не передавать",
        },
        "properties": [{"name": "Состав", "value": "молоко"}],
        "meta": {"address": "не передавать"},
        "personalization": {"buyer": "не передавать"},
    }
    assert product(row, details=False) == {
        "id": 173,
        "name": "Молоко 3, 2% & сливки",
        "url": URL,
        "price": {
            "current": 165, "currency": "RUB", "old": 185,
            "discount_percent": 11,
            "discount_info": "Скидка по карте лояльности\nпо 10.01",
        },
        "unit": "кг",
        "weight": {"value": 0.9, "unit": "кг"},
    }


def test_missing_discount_details_do_not_assert_an_unconditional_price():
    row = {**ROW, "price": {"current": 142, "currency": "RUB"}}
    result = product(row, details=True)
    assert result["price"] == {
        "current": 142, "currency": "RUB", "old": None,
        "discount_percent": None, "discount_info": None,
    }
    assert result["properties"] == []


@pytest.mark.parametrize("price", [
    {"current": 142, "currency": "USD"},
    {"current": -1, "currency": "RUB"},
    {"current": 100, "old": -2, "currency": "RUB"},
    {"current": 100, "discount_percent": 150, "currency": "RUB"},
    {"current": True, "currency": "RUB"},
    {"current": float("nan"), "currency": "RUB"},
    {
        "current": 142, "currency": "RUB",
        "discount_info": {"personalized": True},
    },
])
def test_malformed_price_is_not_presented_as_a_ruble_offer(price):
    assert "price" not in product({**ROW, "price": price}, details=False)


def test_details_keep_manufacturer_lines_and_omit_address_and_unknown_fields():
    nutrition = "Пищевая и энергетическая ценность в 100 г"
    row = {**ROW, "properties": [
        {
            "name": " Состав ",
            "value": "ООО А: молоко.<BR />ООО Б: сливки.&nbsp;<br>",
        },
        {
            "name": "Аллергены по&nbsp;производителям",
            "value": "А: злаки.&lt;br&gt;Б: орехи.",
        },
        {"name": nutrition, "value": "А: 2.8 г; 52 ккал<br>Б: 3 г; 53 ккал"},
        {"name": "Изготовитель", "value": "ООО А: ул. Примерная, д. 1"},
        {"name": "Адрес доставки", "value": "ул. Примерная, д. 2"},
        {"name": "Персональная скидка", "value": "не передавать"},
        None,
    ]}
    assert product(row, details=True) == {
        "id": 173,
        "name": "Молоко 3, 2% & сливки",
        "properties": [
            {"name": "Состав", "value": "ООО А: молоко.\nООО Б: сливки."},
            {
                "name": "Аллергены по производителям",
                "value": "А: злаки.\nБ: орехи.",
            },
            {"name": nutrition, "value": "А: 2.8 г; 52 ккал\nБ: 3 г; 53 ккал"},
        ],
    }


@pytest.mark.parametrize("row_fields", [
    {},
    {"properties": {"Аллергены": "молоко"}},
    {"properties": [None]},
    {"properties": [{"name": "Аллергены", "value": "<br>&nbsp;"}]},
    {"properties": [{"name": " " * 8192 + "Аллергены", "value": "молоко"}]},
])
def test_search_marks_unusable_composition_as_incomplete(row_fields):
    result = product({**ROW, **row_fields}, details=False, include_composition=True)
    assert result["properties"] == []
    assert result["properties_incomplete"] is True


def test_search_ignores_unrelated_properties_without_marking_them_incomplete():
    allergen = {"name": "Аллергены по производителям", "value": "А: орехи\nБ: яйца"}
    result = product({**ROW, "properties": [
        {"name": "Срок годности", "value": None},
        {"name": "Производитель", "value": "ООО А"},
        allergen,
    ]}, details=False, include_composition=True)
    assert result["properties"] == [allergen]
    assert "properties_incomplete" not in result


@pytest.mark.parametrize("details", [True, False])
def test_oversize_field_is_omitted_whole_and_later_warning_is_kept(details):
    warning = {"name": "Аллергены", "value": "ООО Б: орехи"}
    row = {**ROW, "properties": [
        {"name": "Состав", "value": "А: молоко; " * 1000 + "Б: яйца"}, warning,
    ]}
    result = product(row, details=details, include_composition=not details)
    assert result["properties"] == [warning]
    assert result["properties_incomplete"] is True


@pytest.mark.parametrize("properties, kept", [
    ([{"name": "Состав", "value": "молоко"}] * 33, 32),
    ([{"name": "Состав", "value": "а" * 8100}] * 5, 4),
    ([None] * 128 + [{"name": "Аллергены", "value": "Орехи"}], 0),
])
def test_details_limits_are_explicit(properties, kept):
    result = product({**ROW, "properties": properties}, details=True)
    assert result["properties"] == properties[:kept]
    assert result["properties_incomplete"] is True
