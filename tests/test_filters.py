"""Offline facet parsing and exact resolver contracts from observed food facets."""
import copy
import json
import unittest
from pathlib import Path

from ozon_mcp.filters import FACET_KEYS, parse_facets, resolve_filters

FIXTURES = Path(__file__).parent / "fixtures"


def fixture(name):
    return json.loads((FIXTURES / name).read_text())


class FacetTests(unittest.TestCase):
    def setUp(self):
        self.page = fixture("facets-milk-sanitized.json")
        self.expanded = fixture("notcontain-expanded-sanitized.json")

    def facets(self, expanded=False):
        return parse_facets(self.page, {"notcontain": self.expanded} if expanded else None)

    def test_observed_facets_remain_partial_and_preserve_radio_selection(self):
        facets = {item["key"]: item for item in self.facets()}
        self.assertEqual(set(facets), FACET_KEYS)
        self.assertFalse(facets["notcontain"]["complete"])
        self.assertEqual(len(facets["notcontain"]["options"]), 5)
        self.assertTrue(facets["delivery"]["complete"])
        self.assertEqual(facets["delivery"]["selection"], "single")
        self.assertEqual(facets["delivery"]["options"][0],
                         {"value": "0", "label": "Неважно", "selected": True})
        self.assertEqual(facets["notcontain"]["_expansion"]["key"], "notcontain")
        self.assertNotIn("trackingInfo", json.dumps(facets, ensure_ascii=False))

    def test_expansion_replaces_options_and_exposes_observed_dietary_values(self):
        facets = {item["key"]: item for item in self.facets(True)}
        self.assertTrue(facets["notcontain"]["complete"])
        self.assertEqual(len(facets["notcontain"]["options"]), 22)
        options = {option["value"]: option["label"] for option in facets["notcontain"]["options"]}
        self.assertEqual(options["81205"], "без лактозы")
        self.assertEqual(options["81211"], "без сахара")
        self.assertFalse(facets["brand"]["complete"])

    def test_parser_does_not_mutate_the_recorded_response(self):
        before = copy.deepcopy((self.page, self.expanded))
        self.facets(True)
        self.assertEqual((self.page, self.expanded), before)

    def test_expansion_schema_failure_is_not_reported_complete(self):
        for expanded in ({}, {"isOpened": False, "sections": []}, {"isOpened": True},
                         {"isOpened": True, "sections": [{"items": "wrong"}]}):
            with self.subTest(expanded=expanded), self.assertRaisesRegex(ValueError, "FILTER_SCHEMA"):
                parse_facets(self.page, {"notcontain": expanded})

    def test_expanded_unknown_or_absent_facets_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "UNSUPPORTED_FILTER"):
            parse_facets(self.page, {"account": self.expanded})
        with self.assertRaisesRegex(ValueError, "FILTER_UNAVAILABLE"):
            parse_facets({"widgetStates": {}}, {"notcontain": self.expanded})

    def test_malformed_base_facet_schema_is_rejected(self):
        for widget in ({"sections": {}}, {"sections": ["wrong"]},
                       {"sections": [{"filters": "wrong"}]}, {"sections": [{"filters": [1]}]}):
            with self.subTest(widget=widget), self.assertRaisesRegex(ValueError, "FILTER_SCHEMA"):
                parse_facets({"widgetStates": {"filtersDesktop-test": widget}})

    def test_malformed_expansion_action_is_rejected(self):
        page = copy.deepcopy(self.page)
        widget = json.loads(next(iter(page["widgetStates"].values())))
        brand = next(f for s in widget["sections"] for f in s["filters"] if f["key"] == "brand")
        brand["checkboxesFilter"]["openingButtons"]["showAllButton"]["action"] = []
        page["widgetStates"] = {"filtersDesktop-test": widget}
        with self.assertRaisesRegex(ValueError, "FILTER_SCHEMA"):
            parse_facets(page)

    def test_only_exact_expansion_action_is_retained(self):
        page = copy.deepcopy(self.page)
        widget = json.loads(next(iter(page["widgetStates"].values())))
        brand = next(f for s in widget["sections"] for f in s["filters"] if f["key"] == "brand")
        brand["checkboxesFilter"]["openingButtons"]["showAllButton"]["action"]["link"] = "addToCart"
        page["widgetStates"] = {"filtersDesktop-test": widget}
        parsed = {f["key"]: f for f in parse_facets(page)}
        self.assertNotIn("_expansion", parsed["brand"])

    def test_expansion_must_match_its_facet(self):
        page = copy.deepcopy(self.page)
        widget = json.loads(next(iter(page["widgetStates"].values())))
        brand = next(f for s in widget["sections"] for f in s["filters"] if f["key"] == "brand")
        brand["checkboxesFilter"]["openingButtons"]["showAllButton"]["action"]["params"]["key"] = "seller"
        page["widgetStates"] = {"filtersDesktop-test": widget}
        with self.assertRaisesRegex(ValueError, "FILTER_SCHEMA"):
            parse_facets(page)

    def test_non_ascii_or_non_numeric_option_ids_fail_closed(self):
        for value in ("abc", "١", "1;2", "1" * 13):
            expanded = copy.deepcopy(self.expanded)
            expanded["sections"][0]["items"][0]["key"] = value
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "ASCII digits"):
                parse_facets(self.page, {"notcontain": expanded})

    def test_conflicting_duplicate_ids_are_rejected(self):
        expanded = copy.deepcopy(self.expanded)
        duplicate = copy.deepcopy(expanded["sections"][0]["items"][0])
        duplicate["title"]["text"] = "another label"
        expanded["sections"][0]["items"].append(duplicate)
        with self.assertRaisesRegex(ValueError, "conflicting duplicate"):
            parse_facets(self.page, {"notcontain": expanded})

    def test_exact_ids_and_normalized_labels_resolve_to_native_values(self):
        resolved, applied = resolve_filters(self.facets(), {"brand": [" PARMALAT "], "delivery": ["1"]}, None)
        self.assertEqual(resolved, {"brand": ["137859288"], "delivery": ["1"]})
        self.assertEqual(applied[0]["values"], [{"value": "137859288", "label": "Parmalat"}])

    def test_yo_and_whitespace_normalization_are_exact_not_substring(self):
        facets = [{"key": "brand", "label": "Бренд", "selection": "multiple", "complete": True,
                   "options": [{"value": "1", "label": "Село Зелёное", "selected": False}]}]
        self.assertEqual(resolve_filters(facets, {"brand": [" село  зеленое "]}, None)[0], {"brand": ["1"]})
        with self.assertRaisesRegex(ValueError, "UNKNOWN_FILTER_VALUE"):
            resolve_filters(facets, {"brand": ["Зеленое"]}, None)

    def test_dietary_shortcuts_map_to_observed_ids(self):
        for name, value, label in (("lactose_free", "81205", "без лактозы"),
                                   ("sugar_free", "81211", "без сахара")):
            with self.subTest(name=name):
                resolved, applied = resolve_filters(self.facets(True), None, [name])
                self.assertEqual(resolved, {"notcontain": [value]})
                self.assertEqual(applied[0]["values"], [{"value": value, "label": label}])

    def test_joint_dietary_conditions_reject_shortcuts_and_generic_id_bypass(self):
        for selections, dietary in ((None, ["lactose_free", "sugar_free"]),
                                    ({"notcontain": ["81205", "81211"]}, None),
                                    ({"notcontain": [" БЕЗ  ЛАКТОЗЫ ", "без сахара"]}, None)):
            with self.subTest(selections=selections, dietary=dietary), self.assertRaisesRegex(
                ValueError, "DIETARY_COMBINATION_UNVERIFIED.*supported separately"
            ):
                resolve_filters(self.facets(True), selections, dietary)

    def test_joint_dietary_guard_uses_observed_labels_not_fixed_ids(self):
        facets = [{"key": "notcontain", "label": "Состав", "selection": "multiple", "complete": True,
                   "options": [{"value": "1", "label": " БЕЗ  ЛАКТОЗЫ "},
                               {"value": "2", "label": "Без Сахара"},
                               {"value": "81211", "label": "без добавления сахара"}]}]
        with self.assertRaisesRegex(ValueError, "DIETARY_COMBINATION_UNVERIFIED"):
            resolve_filters(facets, {"notcontain": ["1", "2"]}, None)
        self.assertEqual(resolve_filters(facets, {"notcontain": ["1", "81211"]}, None)[0],
                         {"notcontain": ["1", "81211"]})

    def test_sugar_free_is_not_no_added_sugar(self):
        facets = [{"key": "notcontain", "label": "Требования к составу", "selection": "multiple",
                   "complete": True, "options": [{"value": "9", "label": "без добавления сахара", "selected": False}]}]
        with self.assertRaisesRegex(ValueError, "UNKNOWN_FILTER_VALUE"):
            resolve_filters(facets, None, ["sugar_free"])
        self.assertEqual(resolve_filters(facets, {"notcontain": ["без добавления сахара"]}, None)[0],
                         {"notcontain": ["9"]})

    def test_missing_partial_value_requires_expansion(self):
        with self.assertRaisesRegex(ValueError, "FILTER_VALUES_INCOMPLETE"):
            resolve_filters(self.facets(), None, ["lactose_free"])
        with self.assertRaisesRegex(ValueError, "UNKNOWN_FILTER_VALUE"):
            resolve_filters(self.facets(True), {"notcontain": ["not present"]}, None)

    def test_ambiguous_labels_require_an_id(self):
        facets = [{"key": "brand", "label": "Бренд", "selection": "multiple", "complete": True,
                   "options": [{"value": "1", "label": "Same"}, {"value": "2", "label": " SAME "}]}]
        with self.assertRaisesRegex(ValueError, "AMBIGUOUS_FILTER_VALUE"):
            resolve_filters(facets, {"brand": ["same"]}, None)
        self.assertEqual(resolve_filters(facets, {"brand": ["2"]}, None)[0], {"brand": ["2"]})

    def test_radio_allows_only_one_distinct_value(self):
        with self.assertRaisesRegex(ValueError, "FILTER_CARDINALITY"):
            resolve_filters(self.facets(), {"delivery": ["1", "2"]}, None)
        self.assertEqual(resolve_filters(self.facets(), {"delivery": ["1", "Сегодня"]}, None)[0],
                         {"delivery": ["1"]})

    def test_unsupported_or_unavailable_facets_and_dietary_names(self):
        with self.assertRaisesRegex(ValueError, "UNSUPPORTED_FILTER"):
            resolve_filters(self.facets(), {"arbitrary": ["1"]}, None)
        with self.assertRaisesRegex(ValueError, "FILTER_UNAVAILABLE"):
            resolve_filters([], {"brand": ["1"]}, None)
        with self.assertRaisesRegex(ValueError, "INVALID_DIETARY_FILTER"):
            resolve_filters(self.facets(True), None, ["no_added_sugar"])

    def test_dietary_and_explicit_composition_selection_conflict(self):
        with self.assertRaisesRegex(ValueError, "FILTER_CONFLICT"):
            resolve_filters(self.facets(True), {"notcontain": ["81211"]}, ["lactose_free"])

    def test_invalid_selection_shapes_and_limits(self):
        for values in ([], "1", [""], [1], ["1"] * 11):
            with self.subTest(values=values), self.assertRaisesRegex(ValueError, "INVALID_FILTER_SELECTION"):
                resolve_filters(self.facets(), {"delivery": values}, None)
        with self.assertRaisesRegex(ValueError, "INVALID_DIETARY_FILTER"):
            resolve_filters(self.facets(True), None, "lactose_free")


if __name__ == "__main__":
    unittest.main()
