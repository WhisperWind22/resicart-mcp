"""Filtered MCP behavior with observed facets and bounded fake I/O."""
import json
import unittest
from copy import deepcopy
from datetime import date
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qsl, urlencode, urlsplit

from mcp.server.mcpserver.exceptions import ToolError
from ozon_mcp import server

FIXTURES = Path(__file__).parent / "fixtures"
CATALOG = json.loads((FIXTURES / "facets-milk-sanitized.json").read_text())
EXPANDED = json.loads((FIXTURES / "notcontain-expanded-sanitized.json").read_text())


def catalog():
    data = deepcopy(CATALOG)
    available = server.facets.parse_facets(data)
    context = next(f["_expansion"]["baseLink"] for f in available if f["key"] == "notcontain")
    data["pageInfo"] = {"url": context, "pageType": "category"}
    return data


def result_page(items, selected=None, active=None, has_next=False, error=False):
    context = catalog()["pageInfo"]["url"]
    parts = urlsplit(context)
    query = dict(parse_qsl(parts.query))
    for key, values in (selected or {}).items():
        query[key] = ",".join(values)
    return {"parsed": {
        "items": items, "effective_url": "https://www.ozon.ru" + parts.path + "?" + urlencode(query),
        "category": "Молоко", "category_predicted": True, "active_filters": active or [],
        "price_range_of_results": {"min_rub": 20, "max_rub": 2000},
        "has_next_link": has_next, "results_error": error,
    }}


class FakeClient:
    def __init__(self, responses, actions=None):
        self.responses = list(responses)
        self.actions = actions or {"notcontain": EXPANDED}
        self.search_calls = []
        self.action_calls = []

    def search(self, *args, **kwargs):
        self.search_calls.append((args, kwargs))
        return deepcopy(self.responses.pop(0))

    def action(self, name, body):
        self.action_calls.append((name, deepcopy(body)))
        return deepcopy(self.actions[body["key"]])

    def today(self):
        return date(2026, 10, 25)

    def region(self):
        return {"city": "Санкт-Петербург", "verification_scope": "city_only"}


class ServerFilterTests(unittest.TestCase):
    def call(self, fake, function=server.search_products, **kwargs):
        with patch.object(server, "client", return_value=fake), patch.object(
            server.parse, "search_page", side_effect=lambda data, today: data["parsed"],
        ):
            result = function(**kwargs)
        return json.loads(result.content[0].text)

    def test_lactose_filter_expands_once_and_confirms_actual_selection(self):
        selected = {"notcontain": ["81205"]}
        active = [{"filter": "Требования к составу", "values": ["без лактозы"]}]
        fake = FakeClient([catalog(), result_page([{"sku": 1, "name": "Milk"}], selected, active)])
        result = self.call(fake, query="молоко", lactose_free=True, limit=1, price_min=50, sort="price_asc")
        self.assertEqual(result["returned"], 1)
        self.assertEqual(result["filter_source"], "ozon_facet")
        self.assertIn("not independent", result["dietary_scope"])
        self.assertEqual(len(fake.action_calls), 1)
        self.assertEqual(fake.search_calls[1][1], {"selected_filters": selected})
        self.assertEqual(fake.search_calls[0][0][2:5], ("price_asc", 50, None))

    def test_sugar_filter_is_not_a_text_query_rewrite(self):
        selected = {"notcontain": ["81211"]}
        active = [{"filter": "Требования к составу", "values": ["без сахара"]}]
        fake = FakeClient([catalog(), result_page([{"sku": 1}], selected, active)])
        self.call(fake, query="молоко", sugar_free=True, limit=1)
        self.assertTrue(all(args[0] == "молоко" for args, _ in fake.search_calls))
        self.assertEqual(fake.search_calls[1][1]["selected_filters"], selected)

    def test_joint_dietary_flags_fail_before_client_or_io(self):
        with patch.object(server, "client") as factory, self.assertRaisesRegex(ToolError, "DIETARY_COMBINATION_UNVERIFIED"):
            server.search_products(query="молоко", lactose_free=True, sugar_free=True)
        factory.assert_not_called()

    def test_duplicate_facets_and_dietary_conflict_fail_before_io(self):
        values = [server.SearchFilter(key="brand", values=["137859288"])] * 2
        for kwargs in ({"filters": values}, {"filters": [server.SearchFilter(key="notcontain", values=["81205"])], "lactose_free": True}):
            with self.subTest(kwargs=kwargs), patch.object(server, "client") as factory:
                with self.assertRaisesRegex(ToolError, "FILTER_CONFLICT"):
                    server.search_products(query="молоко", **kwargs)
                factory.assert_not_called()

    def test_delivery_time_resolves_each_native_label_and_confirms_selection(self):
        values = {
            "От 1 часа": "889551867", "Сегодня": "1", "Завтра": "2",
            "До 3 дней": "4", "До 7 дней": "8",
        }
        for label, value in values.items():
            with self.subTest(label=label):
                selected = {"delivery": [value]}
                active = [{"filter": "Доставка", "values": [label]}]
                fake = FakeClient([catalog(), result_page([{"sku": 1}], selected, active)])
                result = self.call(fake, query="молоко", delivery_time=label, limit=1)
                self.assertEqual(result["delivery_time"], label)
                self.assertEqual(result["applied_filters"], [{
                    "key": "delivery", "label": "Доставка",
                    "values": [{"value": value, "label": label}],
                }])
                self.assertEqual(fake.search_calls[1][1], {"selected_filters": selected})
                self.assertEqual(fake.action_calls, [])

    def test_delivery_time_unrestricted_keeps_no_prefetch_path(self):
        fake = FakeClient([result_page([{"sku": 1}, {"sku": 2}], has_next=True)])
        result = self.call(fake, query="молоко", delivery_time="Неважно", limit=1)
        self.assertEqual(result["delivery_time"], "Неважно")
        self.assertEqual(result["returned"], 1)
        self.assertEqual((result["next_page"], result["next_offset"]), (1, 1))
        self.assertEqual(len(fake.search_calls), 1)
        self.assertEqual(fake.search_calls[0][1], {})
        self.assertEqual(fake.action_calls, [])
        self.assertNotIn("filter_source", result)

    def test_delivery_time_conflicts_with_explicit_delivery_before_io(self):
        explicit = [server.SearchFilter(key="delivery", values=["1"])]
        for label in ("Сегодня", "Неважно"):
            with self.subTest(label=label), patch.object(server, "client") as factory:
                with self.assertRaisesRegex(ToolError, "FILTER_CONFLICT"):
                    server.search_products(query="молоко", delivery_time=label, filters=explicit)
                factory.assert_not_called()

    def test_invalid_delivery_time_fails_before_io(self):
        for value in ("За 1 час", "за 30 минут", "сегодня", "", True):
            with self.subTest(value=value), patch.object(server, "client") as factory:
                with self.assertRaisesRegex(ToolError, "INVALID_DELIVERY_TIME"):
                    server.search_products(query="молоко", delivery_time=value)
                factory.assert_not_called()

    def test_native_delivery_time_combines_with_minute_deadline(self):
        selected = {"delivery": ["889551867"]}
        active = [{"filter": "Доставка", "values": ["От 1 часа"]}]
        fake = FakeClient([catalog(), result_page([
            {"sku": 1, "delivery": {"text": "От 1 часа"}},
            {"sku": 2, "express_delivery": {"text": "За 30 минут", "eta_minutes_max": 30}},
        ], selected, active)])
        result = self.call(fake, query="молоко", delivery_time="От 1 часа", delivery_max_minutes=30)
        self.assertEqual([item["sku"] for item in result["items"]], [2])
        self.assertEqual(result["delivery_time"], "От 1 часа")
        self.assertEqual(result["delivery_max_minutes"], 30)
        self.assertEqual(result["delivery_unknown"], 1)
        self.assertEqual(fake.search_calls[1][1], {"selected_filters": selected})

    def test_existing_brand_label_needs_no_expansion(self):
        selected = {"brand": ["137859288"]}
        active = [{"filter": "Бренд", "values": ["Parmalat"]}]
        fake = FakeClient([catalog(), result_page([{"sku": 1}], selected, active)])
        result = self.call(fake, query="молоко", filters=[server.SearchFilter(key="brand", values=["parmalat"])], limit=1)
        self.assertEqual(fake.action_calls, [])
        self.assertEqual(result["applied_filters"][0]["values"][0]["label"], "Parmalat")

    def test_canonical_brand_path_confirms_single_brand_and_keeps_other_filters(self):
        page = result_page([{"sku": 1}], {"notcontain": ["81205"]}, [
            {"filter": "Бренд", "values": ["Parmalat"]},
            {"filter": "Требования к составу", "values": ["без лактозы"]},
        ])["parsed"]
        parts = urlsplit(page["effective_url"])
        page["effective_url"] = "https://www.ozon.ru/category/moloko-syr-yaytsa-9276/parmalat-137859288/?" + parts.query
        selected = {"brand": ["137859288"], "notcontain": ["81205"]}
        applied = [
            {"key": "brand", "label": "Бренд", "values": [{"label": "Parmalat"}]},
            {"key": "notcontain", "label": "Требования к составу", "values": [{"label": "без лактозы"}]},
        ]
        server._verify_selected_filters(page, selected, applied)
        page["effective_url"] = page["effective_url"].replace("notcontain=81205", "notcontain=81211")
        with self.assertRaisesRegex(server.OzonError, "FILTER_NOT_APPLIED"):
            server._verify_selected_filters(page, selected, applied)

    def test_canonical_brand_path_cannot_confirm_mismatch_or_multiple_brands(self):
        page = result_page([])["parsed"]
        page["effective_url"] = "https://www.ozon.ru/category/moloko-syr-yaytsa-9276/parmalat-137859288/"
        for values in (["123"], ["137859288", "123"]):
            with self.subTest(values=values), self.assertRaisesRegex(server.OzonError, "FILTER_NOT_APPLIED"):
                server._verify_selected_filters(page, {"brand": values}, [])
        page["effective_url"] += "?brand=123"
        with self.assertRaisesRegex(server.OzonError, "FILTER_NOT_APPLIED"):
            server._verify_selected_filters(page, {"brand": ["137859288"]}, [])

    def test_ignored_or_changed_filter_is_not_returned(self):
        selected = {"notcontain": ["81205"]}
        pages = [result_page([{"sku": 1}], selected, []), result_page([{"sku": 1}], {}, [{"filter": "Требования к составу", "values": ["без лактозы"]}])]
        for response in pages:
            with self.subTest(response=response), self.assertRaisesRegex(ToolError, "FILTER_NOT_APPLIED"):
                self.call(FakeClient([catalog(), response]), query="молоко", lactose_free=True)

    def test_empty_filtered_result_requires_retained_values(self):
        fake = FakeClient([catalog(), result_page([], {"notcontain": ["81205"]})])
        result = self.call(fake, query="молоко", lactose_free=True)
        self.assertEqual(result["returned"], 0)
        self.assertEqual(len(fake.search_calls), 2)
        self.assertIsNone(result.get("next_page"))
        with self.assertRaisesRegex(ToolError, "FILTER_NOT_APPLIED"):
            self.call(FakeClient([catalog(), result_page([])]), query="молоко", lactose_free=True)

    def test_recommendations_on_no_results_page_are_suppressed(self):
        fake = FakeClient([catalog(), result_page([{"sku": 999}], {"notcontain": ["81205"]}, error=True)])
        result = self.call(fake, query="молоко", lactose_free=True)
        self.assertEqual(result["returned"], 0)
        self.assertNotIn("items", result)

    def test_rating_only_search_does_not_return_no_results_recommendations(self):
        fake = FakeClient([result_page([{"sku": 999, "rating": 5}], has_next=True, error=True)])
        result = self.call(fake, query="молоко", rating_min=4.5, limit=1)
        self.assertEqual(result["returned"], 0)
        self.assertNotIn("items", result)
        self.assertIsNone(result.get("next_page"))
        self.assertEqual(len(fake.search_calls), 1)

    def test_expansion_from_another_public_context_is_rejected_before_post(self):
        data = catalog()
        raw = json.loads(next(iter(data["widgetStates"].values())))
        facet = next(f for sec in raw["sections"] for f in sec["filters"] if f["key"] == "notcontain")
        action = facet["checkboxesFilter"]["openingButtons"]["showAllButton"]["action"]
        action["params"]["baseLink"] = action["params"]["baseLink"].replace("moloko-syr-yaytsa-9276", "other-123")
        data["widgetStates"] = {"filtersDesktop-test": json.dumps(raw)}
        fake = FakeClient([data])
        with self.assertRaisesRegex(ToolError, "FILTER_CONTEXT_MISMATCH"):
            self.call(fake, query="молоко", lactose_free=True)
        self.assertEqual(fake.action_calls, [])

    def test_discovery_expands_only_requested_facet_and_strips_action(self):
        fake = FakeClient([catalog()])
        result = self.call(fake, function=server.get_search_filters, query="молоко", expand=["notcontain"])
        dietary = next(f for f in result["filters"] if f["key"] == "notcontain")
        self.assertTrue(dietary["complete"])
        self.assertIn("без лактозы", {o["label"] for o in dietary["options"]})
        self.assertFalse(any("_expansion" in facet for facet in result["filters"]))
        self.assertEqual([body["key"] for _, body in fake.action_calls], ["notcontain"])

    def test_discovery_cap_and_option_query_do_not_claim_complete_list(self):
        options = [{"key": str(i), "title": {"text": f"Brand{i}"}} for i in range(1, 102)]
        expanded = {"brand": {"isOpened": True, "sections": [{"items": options}]}}
        result = self.call(FakeClient([catalog()], expanded), function=server.get_search_filters,
                           query="молоко", expand=["brand"])
        brand = next(f for f in result["filters"] if f["key"] == "brand")
        self.assertEqual(len(brand["options"]), 100)
        self.assertEqual(brand["total_options"], 101)
        self.assertFalse(brand["complete"])
        result = self.call(FakeClient([catalog()], expanded), function=server.get_search_filters,
                           query="молоко", expand=["brand"], option_query="Brand100")
        brand = next(f for f in result["filters"] if f["key"] == "brand")
        self.assertEqual(brand["matching_options"], 1)
        self.assertEqual(brand["total_options"], 101)
        self.assertFalse(brand["complete"])

    def test_discovery_expansion_limit_is_checked_before_io(self):
        with patch.object(server, "client") as factory, self.assertRaisesRegex(ToolError, "UNSUPPORTED_FILTER"):
            server.get_search_filters(query="молоко", expand=["brand", "seller", "notcontain"])
        factory.assert_not_called()

    def test_rating_filter_scans_two_source_pages_and_retains_cursor(self):
        fake = FakeClient([
            result_page([{"sku": 1, "rating": 4}, {"sku": 2}], has_next=True),
            result_page([{"sku": 3, "rating": 4.9}, {"sku": 4, "rating": 4.2}], has_next=True),
        ])
        result = self.call(fake, query="молоко", rating_min=4.5, limit=36)
        self.assertEqual([i["sku"] for i in result["items"]], [3])
        self.assertEqual(result["rating_filtered_out"], 2)
        self.assertEqual(result["rating_unknown"], 1)
        self.assertEqual(result["rating_filter_source"], "search_tile_line_rating")
        self.assertEqual(result["next_page"], 3)
        self.assertEqual(result["stop_reason"], "page_budget")
        self.assertEqual(len(fake.search_calls), 2)

    def test_final_empty_page_clears_previous_cursor(self):
        fake = FakeClient([result_page([{"sku": 1, "rating": 1}], has_next=True), result_page([])])
        result = self.call(fake, query="молоко", rating_min=4.5)
        self.assertEqual(result["returned"], 0)
        self.assertIsNone(result.get("next_page"))
        self.assertIsNone(result.get("next_offset"))

    def test_no_filter_path_has_no_prefetch_and_retains_unread_page_rows(self):
        fake = FakeClient([result_page([{"sku": 1}, {"sku": 2}], has_next=True)])
        result = self.call(fake, query="молоко", limit=1)
        self.assertEqual(result["returned"], 1)
        self.assertEqual(len(fake.search_calls), 1)
        self.assertEqual(fake.action_calls, [])
        self.assertNotIn("filter_source", result)
        self.assertEqual((result["next_page"], result["next_offset"]), (1, 1))

    def test_address_default_fetches_three_pages_and_continues_at_raw_offset(self):
        pages = [result_page([{"sku": i} for i in range(start, start + 36)], has_next=True)
                 for start in (1, 37, 73)]
        with patch.dict("os.environ", {"OZON_EXPECT_ADDRESS": "улица Тестовая, 1"}), patch.object(
                server.courier, "verify_selection"):
            first = self.call(FakeClient(pages), query="товар", limit=100)
            self.assertEqual(first["returned"], 100)
            self.assertEqual((first["next_page"], first["next_offset"]), (3, 28))
            second = self.call(FakeClient([pages[2]]), query="товар", limit=8,
                               page=first["next_page"], offset=first["next_offset"])
        self.assertEqual([x["sku"] for x in first["items"] + second["items"]], list(range(1, 109)))
        self.assertEqual((second["next_page"], second["next_offset"]), (4, 0))

    def test_short_pages_can_reach_100_before_page_budget(self):
        pages = [result_page([{"sku": i} for i in range(start, start + 8)], has_next=True)
                 for start in range(1, 105, 8)]
        with patch.dict("os.environ", {"OZON_EXPECT_ADDRESS": "улица Тестовая, 1"}), patch.object(
                server.courier, "verify_selection"):
            result = self.call(FakeClient(pages), query="товар", limit=100)
        self.assertEqual(result["returned"], 100)
        self.assertEqual((result["next_page"], result["next_offset"]), (13, 4))

    def test_cursor_uses_source_rows_with_filtering_and_repeated_sku(self):
        rows = [{"sku": 1, "rating": 1}, {"sku": 2, "rating": 5},
                {"sku": 2, "rating": 5}, {"sku": 3, "rating": 5},
                {"sku": 4, "rating": 5}]
        response = result_page(rows)
        first = self.call(FakeClient([response]), query="товар", rating_min=4.5, limit=2)
        self.assertEqual([x["sku"] for x in first["items"]], [2, 3])
        self.assertEqual((first["next_page"], first["next_offset"]), (1, 4))
        second = self.call(FakeClient([response]), query="товар", rating_min=4.5, limit=2,
                           page=first["next_page"], offset=first["next_offset"])
        self.assertEqual([x["sku"] for x in second["items"]], [4])
        self.assertIsNone(second.get("next_page"))

    def test_cursor_preserves_last_page_and_limit_boundary(self):
        response = result_page([{"sku": 1}, {"sku": 2}, {"sku": 3}])
        first = self.call(FakeClient([response]), query="товар", limit=2)
        self.assertEqual((first["next_page"], first["next_offset"]), (1, 2))
        second = self.call(FakeClient([response]), query="товар", limit=2,
                           page=first["next_page"], offset=first["next_offset"])
        self.assertEqual([x["sku"] for x in second["items"]], [3])
        self.assertIsNone(second.get("next_page"))

    def test_page_200_never_returns_or_requests_page_201(self):
        response = result_page([{"sku": 1}], has_next=True)
        for limit in (1, 2):
            with self.subTest(limit=limit):
                fake = FakeClient([response])
                result = self.call(fake, query="товар", page=200, limit=limit)
                self.assertEqual(result["returned"], 1)
                self.assertIsNone(result.get("next_page"))
                self.assertEqual(result["stop_reason"], "page_limit")
                self.assertEqual(len(fake.search_calls), 1)

    def test_limit_at_end_of_final_page_clears_previous_cursor(self):
        fake = FakeClient([result_page([{"sku": 1}], has_next=True),
                           result_page([{"sku": 2}], has_next=False)])
        result = self.call(fake, query="товар", limit=2)
        self.assertEqual(result["returned"], 2)
        self.assertIsNone(result.get("next_page"))
        self.assertIsNone(result.get("next_offset"))

    def test_page_limit_clears_previous_cursor(self):
        fake = FakeClient([result_page([{"sku": 1}], has_next=True),
                           result_page([{"sku": 2}], has_next=True)])
        result = self.call(fake, query="товар", page=199, limit=2)
        self.assertEqual(result["stop_reason"], "page_limit")
        self.assertIsNone(result.get("next_page"))
        self.assertIsNone(result.get("next_offset"))

    def test_price_filtered_search_retains_two_page_budget(self):
        fake = FakeClient([result_page([{"sku": 1}], has_next=True),
                           result_page([{"sku": 2}], has_next=True)])
        result = self.call(fake, query="товар", price_max=100, limit=100)
        self.assertEqual(result["returned"], 2)
        self.assertEqual(result["stop_reason"], "page_budget")
        self.assertEqual((result["next_page"], result["next_offset"]), (3, 0))
        self.assertEqual(len(fake.search_calls), 2)

    def test_invalid_cursor_and_limit_fail_before_io(self):
        for kwargs in ({"offset": -1}, {"offset": True}, {"offset": 501},
                       {"limit": 0}, {"limit": 101}, {"limit": True}):
            with self.subTest(kwargs=kwargs), patch.object(server, "client") as factory:
                with self.assertRaises(ToolError):
                    server.search_products(query="товар", **kwargs)
                factory.assert_not_called()

    def test_cursor_past_page_fails_closed(self):
        with self.assertRaisesRegex(ToolError, "INVALID_SEARCH_OFFSET"):
            self.call(FakeClient([result_page([{"sku": 1}])]), query="товар", offset=2)

    def test_delivery_deadline_uses_upper_bound_and_marks_paid_option(self):
        fake = FakeClient([result_page([
            {"sku": 1, "delivery": {"text": "20–30 минут", "eta_minutes_min": 20, "eta_minutes_max": 30}},
            {"sku": 2, "delivery": {"text": "Завтра"}, "express_delivery": {
                "text": "+99 ₽ за 20 минут", "eta_minutes_max": 20, "surcharge_rub": 99}},
            {"sku": 3, "delivery": {"text": "20–40 минут", "eta_minutes_max": 40}},
            {"sku": 4, "delivery": {"text": "Сегодня"}},
            {"sku": 5, "name": "Молоко за 15 минут"},
        ])])
        result = self.call(fake, query="молоко", delivery_max_minutes=30)
        self.assertEqual([i["sku"] for i in result["items"]], [1, 2])
        self.assertEqual(result["items"][0]["delivery_filter_match"]["option"], "delivery")
        self.assertEqual(result["items"][1]["delivery_filter_match"]["option"], "express_delivery")
        self.assertEqual(result["items"][1]["delivery_filter_match"]["surcharge_rub"], 99)
        self.assertEqual(result["delivery_filtered_out"], 1)
        self.assertEqual(result["delivery_unknown"], 2)
        self.assertEqual(result["delivery_filter_source"], "search_tile_delivery_caption")
        self.assertEqual(len(fake.search_calls), 1)

    def test_delivery_filter_combines_rating_drops_repeats_and_retains_cursor(self):
        fast = {"text": "За 30 минут", "eta_minutes_max": 30}
        fake = FakeClient([
            result_page([{"sku": 1, "rating": 5}, {"sku": 2, "rating": 4, "delivery": fast}], has_next=True),
            result_page([{"sku": 1, "rating": 5}, {"sku": 3, "rating": 5, "delivery": fast}], has_next=True),
        ])
        result = self.call(fake, query="молоко", delivery_max_minutes=30, rating_min=4.5)
        self.assertEqual([i["sku"] for i in result["items"]], [3])
        self.assertEqual(result["next_page"], 3)
        self.assertEqual(result["stop_reason"], "page_budget")
        self.assertEqual(result["repeats_dropped"], 1)
        self.assertEqual(result["rating_filtered_out"], 1)
        self.assertEqual(result["delivery_unknown"], 1)

    def test_delivery_only_suppresses_recommendations_and_reports_unknown_honestly(self):
        for response in (result_page([{"sku": 1}], has_next=False),
                         result_page([{"sku": 2, "delivery": {"eta_minutes_max": 20}}], error=True)):
            with self.subTest(response=response):
                result = self.call(FakeClient([response]), query="молоко", delivery_max_minutes=30)
                self.assertEqual(result["returned"], 0)
                self.assertNotIn("items", result)
                self.assertIn("not proof of store-wide absence", result["note"])

    def test_delivery_deadline_validates_before_io(self):
        for value in (0, -1, 1441, True, 30.0, "30"):
            with self.subTest(value=value), patch.object(server, "client") as factory:
                with self.assertRaisesRegex(ToolError, "delivery_max_minutes"):
                    server.search_products(query="молоко", delivery_max_minutes=value)
                factory.assert_not_called()


if __name__ == "__main__":
    unittest.main()
