"""Synthetic Fresh offers: no personal addresses, session values or live network."""
import json
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from unittest.mock import Mock, patch

import pytest

from ozon_mcp import courier, fresh
from ozon_mcp.client import OzonError

CITY = "Санкт-Петербург"
ADDRESS = CITY + ", Тестовый проспект, 10 корпус 2"
DISPLAY_ADDRESS = "Тестовый пр-кт, 10 к. 2"
TODAY = date(2026, 10, 27)


def encoded_widgets(**widgets):
    return {name + "-test": json.dumps(value, ensure_ascii=False) for name, value in widgets.items()}


def location():
    return {"current": {"city": CITY, "fullName": "Россия, " + ADDRESS}}


def tile(sku=1001, caption="За 30 минут"):
    return {
        "sku": sku,
        "mainState": [
            {"type": "textDS", "id": "name", "textDS": {"text": "Тестовое молоко"}},
            {"type": "priceV2", "priceV2": {"priceStyle": {"styleType": "CARD_PRICE"},
              "price": [{"text": "100 ₽", "textStyle": "PRICE"}]}},
        ],
        "multiButton": {"expressButton": {"type": "addToCart", "addToCart": {
            "skuId": str(sku),
            "actionButton": {"title": caption, "common": {
                "testInfo": {"automatizationId": "freshAddToCart"},
                "action": {"id": "addToCart", "params": {
                    "id": str(sku), "quantity": "1", "selectedDeliverySchema": "131",
                }},
            }},
            "quantityButton": {"maxItems": 39},
            "theme": {"styleWrapper": {"style": "DEFAULT_FRESH"}},
        }}},
    }


def search_page(rows=None, has_next=True):
    return {
        "location": location(),
        "pageInfo": {"url": "/category/supermarket-molochnye-produkty-9276000/?miniapp=supermarket&text=milk"},
        "layout": [{"stateId": "tileGridDesktop-test", "component": "tileGridDesktop",
                    "widgetTrackingInfo": json.dumps({"name": "catalog.searchResultsV2"})}],
        "widgetStates": encoded_widgets(
            searchBarDesktop={"context": {"contextTitle": "Ozon fresh", "link":
                "/category/supermarket-25000/?miniapp=supermarket&text={value}"}},
            tileGridDesktop={"items": rows if rows is not None else [tile()]},
            infiniteVirtualPaginator={"nextPage": "/next" if has_next else None},
        ),
    }


def product(sku=1001, stock=39, minimum=1, available=True, schema="131"):
    return {
        "location": location(),
        "widgetStates": encoded_widgets(
            webDetailSKU={"copyText": str(sku)},
            webProductHeading={"title": "Тестовое молоко"},
            webPrice={"isAvailable": available},
            webAddToCart={"firstButton": {
                "sku": str(sku), "deliverySchema": schema, "freeRest": stock,
                "minAddToCartQuantity": minimum, "toCart": {"action": {"id": "addToCart"}},
            }},
        ),
    }


def delivery(address=DISPLAY_ADDRESS, method="Курьером Ozon fresh"):
    return {"sections": [
        {"type": "addressSelect", "descriptionRs": [{"type": "text", "content": address}]},
        {"descriptionRs": [{"type": "text", "content": method}, {"type": "newLine"},
                           {"type": "text", "content": "Сегодня, с 15:00"}],
         "priceBadge": {"text": "Входит в заказ"}},
    ]}


class FakeClient:
    def __init__(self, page=None):
        self.page = page if page is not None else search_page()
        self.products = {}
        self.deliveries = {}
        self.search_calls = []
        self.product_calls = []
        self.delivery_calls = []
        self.book = {"widgetStates": encoded_widgets(commonAddressBook={"addresses": [{
            "isSelected": True, "isEnabled": True,
            "title": {"text": "Доставка по адресу"}, "elements": [{"text": ADDRESS}],
        }]})}

    def addressbook(self):
        return deepcopy(self.book)

    def fresh_search(self, *args):
        self.search_calls.append(args)
        result = deepcopy(self.page)
        courier.verify_page(result)
        return result

    def product(self, sku):
        self.product_calls.append(sku)
        result = deepcopy(self.products.get(sku, product(sku)))
        courier.verify_page(result)
        return result

    def delivery(self, pdp):
        detail = json.loads(pdp["widgetStates"]["webDetailSKU-test"])
        sku = int(detail["copyText"])
        self.delivery_calls.append(sku)
        return deepcopy(self.deliveries.get(sku, delivery()))

    def today(self):
        return TODAY

    def region(self):
        return courier.region()


def replace_widget(data, name, value):
    data["widgetStates"][name + "-test"] = json.dumps(value, ensure_ascii=False)


@pytest.fixture(autouse=True)
def isolated_config(monkeypatch):
    monkeypatch.setenv("OZON_EXPECT_CITY", CITY)
    monkeypatch.setenv("OZON_EXPECT_ADDRESS", ADDRESS)
    monkeypatch.setenv("OZON_FRESH_ENABLED", "1")
    monkeypatch.delenv("OZON_COOKIE_FILE", raising=False)
    monkeypatch.setattr(fresh.parse, "region_now", lambda region: datetime(2026, 10, 27, 14, 40, tzinfo=timezone(timedelta(hours=3))))


def run_search(fake, **kwargs):
    with patch.object(fresh, "_client", return_value=fake):
        return fresh.search("молоко", **kwargs)


def test_all_native_channel_courier_and_matching_stock_evidence_returns_available_item():
    fake = FakeClient()
    result = run_search(fake, limit=1, delivery_max_minutes=60)
    assert result["store"] == "ozon_fresh"
    assert result["search_scope"] == "native_ozon_fresh_search"
    assert result["location"]["address_verified"] is True
    assert result["location"]["courier_mode_verified"] is True
    assert result["returned"] == 1
    item = result["items"][0]
    assert item["availability"]["for_delivery"] is True
    assert item["availability"]["displayed_stock"] == 39
    assert item["availability"]["reservation"] is False
    assert item["fresh_channel_verified"] is True
    assert item["delivery_schema"] == "131"
    assert item["fresh_courier_delivery"]["method"] == "Курьером Ozon fresh"
    assert item["delivery_filter_match"]["eta_minutes_max"] == 30
    assert fake.product_calls == [1001] and fake.delivery_calls == [1001]
    assert courier.region() is None


@pytest.mark.parametrize("kind", ["marketplace_path", "wrong_miniapp", "wrong_context", "foreign_link", "no_context"])
def test_ordinary_ozon_or_unproven_context_never_becomes_fresh(kind):
    page = search_page()
    context = {"contextTitle": "Ozon fresh", "link": "/category/supermarket-25000/?miniapp=supermarket&text={value}"}
    if kind == "marketplace_path":
        page["pageInfo"]["url"] = "/category/moloko-9276/?miniapp=supermarket"
    elif kind == "wrong_miniapp":
        page["pageInfo"]["url"] = "/category/supermarket-25000/?miniapp=marketplace"
    elif kind == "wrong_context":
        context["contextTitle"] = "Везде"
    elif kind == "foreign_link":
        context["link"] = "https://example.invalid/category/supermarket-25000/?miniapp=supermarket&text={value}"
    else:
        page["widgetStates"].pop("searchBarDesktop-test")
    if kind != "no_context":
        replace_widget(page, "searchBarDesktop", {"context": context})
    fake = FakeClient(page)
    with pytest.raises(OzonError, match="FRESH_CHANNEL_UNVERIFIED"):
        run_search(fake)
    assert fake.product_calls == []
    assert courier.region() is None


def test_fresh_brand_or_name_without_actual_fresh_offer_is_not_membership():
    raw = tile()
    raw["mainState"][0]["textDS"]["text"] = "Ozon fresh молоко"
    raw.pop("multiButton")
    fake = FakeClient(search_page([raw]))
    result = run_search(fake, available_only=False)
    assert result["returned"] == 0
    assert result["filtered_before_stock_check"] == 1
    assert fake.product_calls == []


def test_zero_purchase_capacity_never_becomes_a_confirmed_available_offer():
    raw = tile()
    raw["multiButton"]["expressButton"]["addToCart"]["quantityButton"]["maxItems"] = 0
    fake = FakeClient(search_page([raw]))
    result = run_search(fake)
    assert result["returned"] == 0


def test_purchase_capacity_must_allow_the_pdp_minimum():
    raw = tile()
    raw["multiButton"]["expressButton"]["addToCart"]["quantityButton"]["maxItems"] = 1
    fake = FakeClient(search_page([raw]))
    fake.products[1001] = product(minimum=2)
    assert run_search(fake)["returned"] == 0


@pytest.mark.parametrize("key,value", [("id", "9999"), ("selectedDeliverySchema", "999")])
def test_conflicting_pdp_purchase_action_cannot_confirm_availability(key, value):
    fake = FakeClient()
    pdp = product()
    cart = json.loads(pdp["widgetStates"]["webAddToCart-test"])
    cart["firstButton"]["toCart"]["action"]["params"] = {key: value}
    replace_widget(pdp, "webAddToCart", cart)
    fake.products[1001] = pdp
    result = run_search(fake, available_only=False)
    assert result["items"][0]["availability"]["for_delivery"] is None


@pytest.mark.parametrize("wording", [
    "Завтра", "31 октября", "Сегодня, с 18:00", "Сегодня, с 14:50 до 18:00",
])
def test_pdp_window_contradiction_overrides_fast_search_caption(wording):
    fake = FakeClient()
    window = delivery()
    window["sections"][1]["descriptionRs"][-1]["content"] = wording
    fake.deliveries[1001] = window
    assert run_search(fake, delivery_max_minutes=30, available_only=False)["returned"] == 0


def test_multiple_fresh_delivery_options_are_not_assigned_to_a_schema_by_guessing():
    fake = FakeClient()
    window = delivery()
    window["sections"].append(deepcopy(window["sections"][1]))
    window["sections"][-1]["descriptionRs"][-1]["content"] = "Завтра"
    fake.deliveries[1001] = window
    assert run_search(fake)["returned"] == 0


@pytest.mark.parametrize("caption,expected", [("За час", 60), ("За полчаса", 30)])
def test_spelled_out_hour_estimates_are_explicit_bounds(caption, expected):
    from ozon_mcp import parse
    assert parse.delivery_when(caption, TODAY)["eta_minutes_max"] == expected


def test_pickup_selection_in_the_same_house_is_rejected_before_catalogue_io():
    fake = FakeClient()
    selected = json.loads(fake.book["widgetStates"]["commonAddressBook-test"])
    selected["addresses"][0]["title"]["text"] = "Пункт Ozon"
    replace_widget(fake.book, "commonAddressBook", selected)
    with pytest.raises(ValueError, match="COURIER_MODE_MISMATCH"):
        run_search(fake)
    assert fake.search_calls == []
    assert courier.region() is None


@pytest.mark.parametrize("change", ["sku", "action_sku", "schema", "bool_capacity"])
def test_inconsistent_fresh_tile_offer_identity_aborts_instead_of_claiming_availability(change):
    raw = tile()
    body = raw["multiButton"]["expressButton"]["addToCart"]
    if change == "sku":
        body["skuId"] = "9999"
    elif change == "action_sku":
        body["actionButton"]["common"]["action"]["params"]["id"] = "9999"
    elif change == "schema":
        body["actionButton"]["common"]["action"]["params"]["selectedDeliverySchema"] = True
    else:
        body["quantityButton"]["maxItems"] = True
    fake = FakeClient(search_page([raw]))
    with pytest.raises(OzonError, match="FRESH_OFFER_SCHEMA_CHANGED"):
        run_search(fake)
    assert fake.product_calls == []


@pytest.mark.parametrize("change", ["schema", "bool_stock", "missing_stock", "missing_price", "no_cart_action", "missing_delivery", "ordinary_courier"])
def test_missing_matching_offer_evidence_is_unknown_and_excluded(change):
    fake = FakeClient()
    pdp = product()
    cart = json.loads(pdp["widgetStates"]["webAddToCart-test"])
    if change == "schema":
        cart["firstButton"]["deliverySchema"] = "999"
    elif change == "bool_stock":
        cart["firstButton"]["freeRest"] = True
    elif change == "missing_stock":
        cart["firstButton"].pop("freeRest")
    elif change == "missing_price":
        pdp["widgetStates"].pop("webPrice-test")
    elif change == "no_cart_action":
        cart["firstButton"]["toCart"]["action"]["id"] = "other"
    elif change == "missing_delivery":
        fake.deliveries[1001] = None
    else:
        fake.deliveries[1001] = delivery(method="Курьером Ozon")
    replace_widget(pdp, "webAddToCart", cart)
    fake.products[1001] = pdp
    result = run_search(fake)
    assert result["returned"] == 0
    assert result["availability_unknown"] == 1


def test_available_only_false_preserves_explicit_unknown_instead_of_true():
    fake = FakeClient()
    fake.products[1001] = product(schema="999")
    result = run_search(fake, available_only=False)
    assert result["returned"] == 1
    assert result["items"][0]["availability"]["for_delivery"] is None
    assert result["items"][0]["availability"]["basis"] == "unverified"


@pytest.mark.parametrize("stock,minimum,available", [(0, 1, True), (1, 2, True), (39, 1, False)])
def test_matching_offer_explicitly_out_of_stock_is_false(stock, minimum, available):
    fake = FakeClient()
    fake.products[1001] = product(stock=stock, minimum=minimum, available=available)
    result = run_search(fake, available_only=False)
    assert result["items"][0]["availability"]["for_delivery"] is False
    assert result["items"][0]["availability"]["basis"] == "matching_fresh_offer_out_of_stock"
    assert fake.delivery_calls == []
    assert run_search(fake)["returned"] == 0


def test_different_pdp_sku_aborts_whole_result():
    fake = FakeClient()
    fake.products[1001] = product(sku=9999)
    with pytest.raises(OzonError, match="FRESH_OFFER_MISMATCH"):
        run_search(fake)


def test_delivery_option_naming_another_house_aborts_whole_result():
    fake = FakeClient(search_page([tile(1001), tile(1002)]))
    fake.deliveries[1002] = delivery(address="Тестовый пр-кт, 11 к. 2")
    with pytest.raises(OzonError, match="FRESH_DELIVERY_ADDRESS_MISMATCH"):
        run_search(fake)
    assert fake.product_calls == [1001, 1002]
    assert courier.region() is None


@pytest.mark.parametrize("caption", ["От 15 минут", "Сегодня", "За 61 минуту", "20–40 минут"])
def test_unknown_lower_bound_or_excessive_delivery_estimate_is_excluded_before_stock_io(caption):
    fake = FakeClient(search_page([tile(caption=caption)]))
    result = run_search(fake, delivery_max_minutes=30)
    assert result["returned"] == 0
    assert fake.product_calls == []


def test_exact_sku_skips_unrelated_offers_before_stock_io():
    fake = FakeClient(search_page([tile(1000 + i) for i in range(10)]))
    result = run_search(fake, exact_sku='1009', available_only=False)
    assert [item['sku'] for item in result['items']] == [1009]
    assert result['offers_checked'] == 1
    missing = run_search(fake, exact_sku='2000', available_only=False)
    assert missing['items'] == [] and missing['offers_checked'] == 0


def test_offset_cursor_preserves_unexamined_rows_at_offer_budget():
    fake = FakeClient(search_page([tile(1000 + i) for i in range(10)]))
    first = run_search(fake, limit=100)
    assert [item["sku"] for item in first["items"]] == list(range(1000, 1008))
    assert first["offers_checked"] == 8
    assert (first["next_page"], first["next_offset"]) == (1, 8)
    second = run_search(fake, page=first["next_page"], offset=first["next_offset"], limit=100)
    assert [item["sku"] for item in second["items"]] == [1008, 1009]
    assert (second["next_page"], second["next_offset"]) == (2, 0)


def test_exact_limit_cursor_counts_unknown_rows_without_skipping_a_later_match():
    fake = FakeClient(search_page([tile(1001), tile(1002), tile(1003)], has_next=False))
    fake.products[1001] = product(1001, stock=True)
    first = run_search(fake, limit=1)
    assert [item["sku"] for item in first["items"]] == [1002]
    assert (first["next_page"], first["next_offset"]) == (1, 2)
    second = run_search(fake, page=1, offset=2, limit=1)
    assert [item["sku"] for item in second["items"]] == [1003]
    assert second["next_page"] is None


def test_recommendations_on_no_results_page_are_not_matches():
    page = search_page()
    replace_widget(page, "searchResultsError", {"title": "Не найдено"})
    fake = FakeClient(page)
    result = run_search(fake)
    assert result["returned"] == 0 and result["next_page"] is None
    assert fake.product_calls == []


@pytest.mark.parametrize("kwargs", [
    {"query": ""}, {"query": {}}, {"limit": True}, {"limit": 101},
    {"page": 0}, {"page": True}, {"offset": -1}, {"offset": 501},
    {"available_only": "true"}, {"delivery_max_minutes": 0},
    {"delivery_max_minutes": True}, {"delivery_max_minutes": 30.0},
])
def test_invalid_search_parameters_fail_before_client_or_network(kwargs):
    params = {"query": "молоко", **kwargs}
    factory = Mock()
    with patch.object(fresh, "_client", factory), pytest.raises(OzonError, match="INVALID_"):
        fresh.search(**params)
    factory.assert_not_called()


def test_stale_offset_is_rejected_without_product_checks():
    fake = FakeClient()
    with pytest.raises(OzonError, match="FRESH_CURSOR_INVALID"):
        run_search(fake, offset=2)
    assert fake.product_calls == []


def test_live_context_check_requires_fresh_channel_and_address_but_does_not_claim_stock():
    fake = FakeClient()
    with patch.object(fresh, "_client", return_value=fake):
        result = fresh.check()
    assert result["live_verified"] and result["fresh_channel_verified"]
    assert result["location"]["courier_mode_verified"]
    assert result["stock_verified"] is False
    assert fake.product_calls == []


def test_status_requires_explicit_flag_private_default_and_session_file(monkeypatch, tmp_path):
    cookie_file = tmp_path / "cookies.json"
    cookie_file.write_text("{}")
    monkeypatch.setenv("OZON_COOKIE_FILE", str(cookie_file))
    ready = fresh.status()
    assert ready["configured"] and ready["live_verified"] is False
    assert ADDRESS not in json.dumps(ready)
    assert fresh.status("work")["configured"] is False
    monkeypatch.setenv("OZON_FRESH_ENABLED", "0")
    assert fresh.status()["configured"] is False
    monkeypatch.setenv("OZON_FRESH_ENABLED", "1")
    monkeypatch.setenv("OZON_EXPECT_ADDRESS", "")
    assert fresh.status()["configured"] is False
