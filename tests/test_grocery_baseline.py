import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "grocery-baseline.py"


def command(*args):
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True)


def score(raw):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "observations.json"
        path.write_text(raw if isinstance(raw, str) else json.dumps(raw), encoding="utf-8")
        return command("score", str(path))


def offer(amount, unit, price=10000):
    return {"pack": {"amount": amount, "unit": unit}, "available": True, "ordinary_pack_minor": price}


def breakfast(milk=1000, **overrides):
    return {"status": "observed", "items": {"milk": offer(milk, "ml"), "eggs": offer(10, "pcs"),
                                            "oats": offer(500, "g")},
            "delivery_minor": 0, "fees_minor": 0, "minimum_goods_minor": 0, **overrides}


def observation(**stores):
    return {"lists": {"breakfast": {"stores": stores}}}


class GroceryBaselineTest(unittest.TestCase):
    def report(self, raw):
        result = score(raw)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_order_arguments_preserve_the_ten_lists_and_accept_only_manual_observations(self):
        source = command("lists")
        generated = command("orders")
        self.assertEqual(source.returncode, 0, source.stderr)
        self.assertEqual(generated.returncode, 0, generated.stderr)
        lists = json.loads(source.stdout)["lists"]
        orders = json.loads(generated.stdout)["lists"]
        self.assertEqual(len(orders), 10)
        self.assertEqual(list(orders), list(lists))
        for list_key, row in orders.items():
            with self.subTest(list_key=list_key):
                original = lists[list_key]
                self.assertEqual(row["name"], original["name"])
                self.assertEqual(row["matching"], [
                    {"key": key, "criterion": item["name"]} for key, item in original["items"].items()
                ])
                arguments = row["arguments"]
                self.assertEqual(set(arguments), {"stores", "groups"})
                self.assertEqual(arguments["stores"], [
                    {"store": "lavka"}, {"store": "samokat"}, {"store": "vkusvill"},
                ])
                self.assertEqual(len(arguments["groups"]), 1)
                self.assertEqual(set(arguments["groups"][0]), {"lines"})
                lines = arguments["groups"][0]["lines"]
                self.assertEqual(len(lines), len(original["items"]))
                for item, line in zip(original["items"].values(), lines):
                    self.assertEqual(line["need"], {
                        "amount": item["amount"], "unit": "pieces" if item["unit"] == "pcs" else item["unit"],
                    })
                    self.assertEqual(line["urls_by_store"], [[], [], []])
                    self.assertLessEqual(set(line), {"need", "urls_by_store", "rules"})

    def test_search_arguments_preserve_matching_and_quantities_with_exact_queries(self):
        expected_queries = {
            "breakfast": ["молоко", "яйцо С1", "хлопья овсяные"],
            "pasta": ["спагетти", "томаты рубленые", "сыр российский"],
            "pilaf": ["рис длиннозёрный", "филе куриной грудки", "морковь", "масло подсолнечное"],
            "quick_lunch": ["пельмени с говядиной и свининой", "сметана", "фасоль стручковая"],
            "soup": ["картофель", "лук репчатый", "морковь", "чечевица красная"],
            "lunchbox": ["яблоки", "йогурт натуральный", "миндаль"],
            "baking": ["мука пшеничная", "масло сливочное", "сахар песок", "яйцо С1"],
            "salad": ["огурцы", "томаты", "брынза"],
            "pantry": ["гречка ядрица", "горошек зелёный", "тунец в собственном соку", "масло подсолнечное"],
            "tea": ["чай чёрный листовой", "печенье овсяное", "лимоны"],
        }
        reference = command("orders")
        self.assertEqual(reference.returncode, 0, reference.stderr)
        orders = json.loads(reference.stdout)["lists"]
        for store, flags in (("lavka", ()), ("vkusvill", ()), ("samokat", ()), ("samokat", ("--guest-only",))):
            with self.subTest(store=store, flags=flags):
                generated = command("searches", "--store", store, *flags)
                self.assertEqual(generated.returncode, 0, generated.stderr)
                searches = json.loads(generated.stdout)["lists"]
                self.assertEqual(list(searches), list(expected_queries))
                for key, queries in expected_queries.items():
                    original = orders[key]
                    lines = [
                        {"query": query, **{k: v for k, v in line.items() if k != "urls_by_store"}}
                        for line, query in zip(original["arguments"]["groups"][0]["lines"], queries, strict=True)
                    ]
                    arguments = {"store": store, "lines": lines, "search_limit": 5, "detail": "full"}
                    if flags:
                        arguments["guest_only"] = True
                    self.assertEqual(searches[key], {
                        "name": original["name"], "matching": original["matching"], "arguments": arguments,
                    }, key)

    def test_search_arguments_reject_missing_or_unsupported_store_and_non_samokat_guest(self):
        for flags in ((), ("--store", "ozon"), ("--store", "lavka", "--guest-only"),
                      ("--store", "vkusvill", "--guest-only")):
            with self.subTest(flags=flags):
                result = command("searches", *flags)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout, "")

    def test_guest_and_free_delivery_are_independent_samokat_scenarios(self):
        def breakfast(*flags):
            result = command("orders", *flags)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)["lists"]["breakfast"]["arguments"]

        guest = breakfast("--samokat-guest")
        self.assertEqual(guest["stores"], [{"store": "samokat", "guest_only": True}])
        self.assertTrue(all(line["urls_by_store"] == [[]] for line in guest["groups"][0]["lines"]))
        free = breakfast("--samokat-free-delivery")
        self.assertEqual([s["store"] for s in free["stores"] if "terms" in s], ["samokat"])
        both = breakfast("--samokat-guest", "--samokat-free-delivery")
        self.assertEqual(both["stores"], [{"store": "samokat", "guest_only": True, "terms": {"delivery_minor": 0}}])

    def test_order_rules_encode_only_explicit_fat_ranges(self):
        result = command("orders")
        self.assertEqual(result.returncode, 0, result.stderr)
        orders = json.loads(result.stdout)["lists"]
        rules = {
            (list_key, item["key"]): line["rules"]
            for list_key, row in orders.items()
            for item, line in zip(row["matching"], row["arguments"]["groups"][0]["lines"])
            if "rules" in line
        }
        self.assertEqual(rules, {
            ("breakfast", "milk"): {"fat_min_pct": 2.5, "fat_max_pct": 3.2},
            ("quick_lunch", "sour_cream"): {"fat_min_pct": 15, "fat_max_pct": 20},
            ("baking", "butter"): {"fat_min_pct": 82, "fat_max_pct": 82.5},
        })

    def test_empty_template_does_not_supply_any_observations_or_reviews(self):
        result = command("template")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = self.report(result.stdout)
        self.assertEqual((report["comparable_lists"], report["total_lists"]), (0, 10))
        self.assertEqual(report["store_status_counts"], {"not_run": 30, "blocked": 0, "observed": 0})
        self.assertIsNone(report["erroneous_recommendations"])

    def test_different_packs_with_equal_amounts_compare_final_prices_after_fees(self):
        lavka = breakfast(delivery_minor=1800, fees_minor=700, minimum_goods_minor=40000)
        lavka["items"]["milk"]["conditional_pack_minor"] = 1000
        samokat = breakfast(milk=2000, minimum_goods_minor=41500)
        samokat["items"]["milk"]["ordinary_pack_minor"] = 21500
        report = self.report(observation(lavka=lavka, samokat=samokat, vkusvill={"status": "blocked"}))
        row = report["lists"]["breakfast"]
        self.assertEqual((report["comparable_lists"], report["total_lists"]), (1, 10))
        self.assertEqual(report["store_status_counts"], {"not_run": 27, "blocked": 1, "observed": 2})
        self.assertEqual(row["stores"]["lavka"]["total_minor"], 42500)
        self.assertEqual(row["comparisons"], [{"stores": ["lavka", "samokat"],
                                              "lowest_total_stores": ["samokat"], "lowest_total_minor": 41500}])

    def test_pack_rounding_and_quantity_mismatch_cannot_create_a_cheaper_winner(self):
        samokat = breakfast(milk=900)
        samokat["items"]["milk"]["ordinary_pack_minor"] = 5000
        raw = observation(lavka=breakfast(), samokat=samokat)
        report = self.report(raw)
        row = report["lists"]["breakfast"]
        self.assertEqual((report["comparable_lists"], row["comparisons"]), (0, []))
        self.assertEqual(row["stores"]["samokat"]["items"]["milk"],
                         {"amount": 2700, "excess": 700, "goods_minor": 15000, "packs": 3,
                          "unit": "ml", "issues": []})
        raw["lists"]["breakfast"]["stores"]["vkusvill"] = breakfast()
        row = self.report(raw)["lists"]["breakfast"]
        self.assertEqual(row["stores"]["samokat"]["total_minor"], 35000)
        self.assertEqual(row["comparisons"], [{"stores": ["lavka", "vkusvill"],
                                              "lowest_total_stores": ["lavka", "vkusvill"],
                                              "lowest_total_minor": 40000}])

    def test_unknown_or_infeasible_orders_have_no_full_total(self):
        for basket, issue in (
            (breakfast(delivery_minor=None), "unknown_delivery"),
            (breakfast(fees_minor=None), "unknown_fees"),
            (breakfast(minimum_goods_minor=None), "unknown_minimum"),
            # Delivery must not help pass the minimum goods subtotal.
            (breakfast(minimum_goods_minor=40001, delivery_minor=1000), "below_minimum"),
        ):
            with self.subTest(issue=issue):
                report = self.report(observation(lavka=breakfast(), samokat=basket))
                row = report["lists"]["breakfast"]
                self.assertEqual(row["comparisons"], [])
                self.assertIsNone(row["stores"]["samokat"]["total_minor"])
                self.assertEqual(row["stores"]["samokat"]["issues"], [issue])

    def test_partial_or_ineligible_lines_do_not_become_full_totals(self):
        for replacement, issue in (
            (None, "missing_item"),
            ({"pack": {"amount": 1000, "unit": "ml"}, "available": True, "conditional_pack_minor": 100},
             "conditional_price_only"),
            ({**offer(1000, "ml"), "available": None}, "unknown_availability"),
            ({**offer(1000, "ml"), "available": False}, "unavailable"),
            ({**offer(1000, "ml"), "pack": None}, "unknown_pack"),
            (offer(1000, "g"), "pack_unit_mismatch"),
            (offer(20, "ml"), "pack_count_limit"),
        ):
            with self.subTest(issue=issue):
                basket = breakfast()
                if replacement is None:
                    del basket["items"]["milk"]
                else:
                    basket["items"]["milk"] = replacement
                report = self.report(observation(lavka=breakfast(), samokat=basket))
                row = report["lists"]["breakfast"]
                self.assertEqual(row["comparisons"], [])
                self.assertIsNone(row["stores"]["samokat"]["total_minor"])
                self.assertIn(issue, row["stores"]["samokat"]["items"]["milk"]["issues"])
                if issue not in ("unknown_availability", "unavailable"):
                    self.assertEqual(row["stores"]["samokat"]["known_goods_minor"], 20000)

    def test_false_recommendations_have_separate_review_denominator(self):
        raw = {"lists": {"breakfast": {"recommendation_review": "conditional_as_ordinary"},
                         "pilaf": {"recommendation_review": "no_recommendation"},
                         "soup": {"recommendation_review": "wrong_winner"}}}
        report = self.report(raw)
        self.assertEqual((report["reviewed_lists"], report["erroneous_recommendations"]), (3, 2))
        self.assertEqual((report["comparable_lists"], report["total_lists"]), (0, 10))

    def test_bad_input_fails_instead_of_silently_biasing_the_metric(self):
        for raw in ('{"lists":{},"lists":{}}', {"lists": {"unknown_list": {}}},
                    observation(lavka=breakfast(delivery_minor=False)),
                    observation(lavka=breakfast(fees_minor=-1))):
            with self.subTest(raw=raw):
                result = score(raw)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout, "")
