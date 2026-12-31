import json
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "market-benchmark.py"
RESICART = "resicart"
OTHER = "ru-marketplace-mcp"


def command(*args):
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, encoding="utf-8")


def score(raw):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "market.json"
        path.write_text(raw if isinstance(raw, str) else json.dumps(raw), encoding="utf-8")
        return command("score", str(path))


def first(match="confirmed", reported=159900, pdp=159900):
    return {"match": match, "reported_ordinary_minor": reported, "pdp_ordinary_minor": pdp}


def observed(*, winner="no_winner", **overrides):
    return {"status": "observed", "elapsed_ms": 1000, "tool_calls": 3, "response_bytes": 3200,
            "first_result": first(), "winner_review": winner, **overrides}


def run(queries, **overrides):
    return {"markets": ["ozon", "wildberries"], "queries": queries, **overrides}


class MarketBenchmarkTest(unittest.TestCase):
    def result(self, process):
        self.assertEqual(process.returncode, 0, process.stderr)
        return json.loads(process.stdout)

    def test_fixed_cohort_has_ten_queries_per_category_and_no_observations(self):
        queries = self.result(command("lists"))["queries"]
        self.assertEqual(Counter(row["category"] for row in queries.values()),
                         {"electronics": 10, "clothing": 10, "packaged": 10})
        self.assertEqual(len({row["prompt"] for row in queries.values()}), 30)
        template = self.result(command("template"))
        self.assertEqual(template["queries"].keys(), queries.keys())
        report = self.result(score(template))
        self.assertEqual((report["total_queries"], report["paired_attempts"]), (30, 0))
        for project in (RESICART, OTHER):
            summary = report["projects"][project]
            self.assertEqual(summary["status_counts"], {"not_run": 30, "blocked": 0, "failed": 0, "observed": 0})
            self.assertEqual(summary["correct_first"], 0)
            for field in ("median_elapsed_ms", "tool_calls", "response_bytes", "target_met"):
                self.assertIsNone(summary[field])

    def test_first_result_requires_the_exact_variant_and_equal_ordinary_prices(self):
        observations = {
            "iphone15": (first(), "correct"),
            "galaxy_a55": (first(match="mismatch"), "mismatch"),
            "levis_501": (first(match="unverified"), "unverified"),
            "levis_511": (first(pdp=None), "ordinary_price_unconfirmed"),
            "nescafe_gold": (first(reported=None), "ordinary_price_unconfirmed"),
            "lavazza_oro": (first(reported=139900), "ordinary_price_mismatch"),
            "barilla_spaghetti": (None, "no_result"),
        }
        raw = run({key: {RESICART: observed(first_result=result)} for key, (result, _) in observations.items()})
        report = self.result(score(raw))
        for key, (_, verdict) in observations.items():
            self.assertEqual(report["queries"][key][RESICART]["first_result_verdict"], verdict)
        summary = report["projects"][RESICART]
        self.assertEqual(summary["correct_first"], 1)
        self.assertAlmostEqual(summary["correct_first_rate"], 1 / 30)

    def test_blocked_failed_and_not_run_keep_denominator_and_attempt_metrics(self):
        raw = run({
            "iphone15": {RESICART: observed(elapsed_ms=1001), OTHER: observed(elapsed_ms=4501)},
            "galaxy_a55": {RESICART: {"status": "blocked", "elapsed_ms": 2000, "tool_calls": 2,
                                      "response_bytes": 1200}},
            "redmi_note13": {OTHER: {"status": "failed", "elapsed_ms": 2000, "tool_calls": 0,
                                     "response_bytes": 0}},
        }, sessions={RESICART: {"ozon": "guest", "wildberries": "guest"}, OTHER: {"ozon": "signed_in"}})
        report = self.result(score(raw))
        self.assertEqual(report["paired_attempts"], 1)
        self.assertEqual(report["session_comparison"], {"ozon": "different_mode", "wildberries": "unknown"})
        a, b = (report["projects"][project] for project in (RESICART, OTHER))
        self.assertEqual(a["status_counts"], {"not_run": 28, "blocked": 1, "failed": 0, "observed": 1})
        self.assertEqual(b["status_counts"], {"not_run": 28, "blocked": 0, "failed": 1, "observed": 1})
        self.assertEqual((a["median_elapsed_ms"], a["tool_calls"], a["response_bytes"]), (1500.5, 5, 4400))
        self.assertEqual((b["median_elapsed_ms"], b["tool_calls"], b["response_bytes"]), (3250.5, 3, 3200))

    def test_p1_target_requires_27_of_30_and_no_false_or_unverified_winners(self):
        cohort = self.result(command("lists"))["queries"]
        rows = {key: {RESICART: observed() if index < 27 else observed(first_result=None)}
                for index, key in enumerate(cohort)}
        raw = run(rows)
        summary = self.result(score(raw))["projects"][RESICART]
        self.assertEqual(summary["correct_first"], 27)
        self.assertIs(summary["target_met"], True)
        for review, false_winners in (("false_winner", 1), ("unverified", 0)):
            with self.subTest(review=review):
                rows["iphone15"][RESICART] = observed(winner=review)
                summary = self.result(score(raw))["projects"][RESICART]
                self.assertEqual(summary["correct_first"], 27)
                self.assertEqual(summary["false_winners"], false_winners)
                self.assertEqual(summary["winner_review_counts"][review], 1)
                self.assertIs(summary["target_met"], False)
        rows["iphone15"][RESICART] = observed(first_result=None)
        self.assertIs(self.result(score(raw))["projects"][RESICART]["target_met"], False)

    def test_rejects_unusable_or_non_anonymous_observations_without_echoing_values(self):
        private = "private-value-do-not-echo"
        incomplete = observed()
        del incomplete["first_result"]
        invalid = (
            '{"markets":["ozon"], "queries": {}, "queries": {}}',
            run({}, markets=["ozon", "ozon"]),
            run({}, markets=[private]),
            run({}, sessions={RESICART: {"ozon": private}}),
            run({private: {}}),
            run({"iphone15": {RESICART: {"status": "not_run", "elapsed_ms": 0}}}),
            run({"iphone15": {RESICART: {"status": "blocked"}}}),
            run({"iphone15": {RESICART: incomplete}}),
            run({"iphone15": {RESICART: observed(elapsed_ms=True)}}),
            run({"iphone15": {RESICART: observed(tool_calls=0)}}),
            run({"iphone15": {RESICART: observed(first_result=first(pdp=0))}}),
            run({"iphone15": {RESICART: observed(first_result={**first(), "url": private})}}),
            run({"iphone15": {RESICART: observed(winner=private)}}),
        )
        for raw in invalid:
            with self.subTest(raw=raw):
                result = score(raw)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout, "")
                self.assertNotIn(private, result.stderr)
