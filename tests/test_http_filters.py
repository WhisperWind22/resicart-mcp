"""Offline transport boundaries for advertised public storefront facets."""
import os
import threading
from contextvars import Context
from pathlib import Path
import unittest
from unittest.mock import Mock, patch
from urllib.parse import quote, urlencode

from ozon_mcp import http_transport as h
from test_http import CITY, REGION, FakeSession, ok, redirect


ACTION = h.SITE + "/api/composer-api.bx/_action/getCatalogFilterValues"


def page(path="/search/", **query):
    inner = path + "?" + urlencode({"text": "milk", **query})
    return h.API + quote(inner, safe="") + ("&page_changed=true" if path.startswith("/category/") else "")


def expansion(**changes):
    return {"baseLink": "/search/?text=milk&brand=137859288", "key": "notcontain",
            "isOpened": "true", "pageType": "search", **changes}


class FilterTransportTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"OZON_EXPECT_CITY": CITY, "OZON_COOKIE_FILE": ""})
        env.start()
        self.addCleanup(env.stop)
        self.sleep = patch.object(h.time, "sleep")
        self.sleep.start()
        self.addCleanup(self.sleep.stop)
        location = patch.object(h, "extract_location", side_effect=lambda data: data.get("_test_location"))
        location.start()
        self.addCleanup(location.stop)

    def browser(self, responses):
        fake = FakeSession(responses)
        browser = h.Browser(Path("/unused"))
        browser._new_session = lambda: fake
        self.addCleanup(browser.close)
        return browser, fake

    def test_supported_facets_on_search_and_public_category(self):
        for key in ("brand", "seller", "delivery", "notcontain", "newfeatures"):
            with self.subTest(key=key):
                value = "1" if key == "delivery" else "0,81205"
                h.validate_url(page(**{key: value}), "GET")
                h.validate_url(page("/category/moloko-9283/", category_was_predicted="true",
                                    deny_category_prediction="true", **{key: value}), "GET")

    def test_facets_rejected_outside_search_context(self):
        for path in ("/", "/product/123/", "/product/123/reviews/", "/modal/aspectsNew"):
            with self.subTest(path=path), self.assertRaises(h.BrowserError):
                h.validate_url(page(path, notcontain="81205"), "GET")

    def test_invalid_ids_duplicates_and_selection_limits(self):
        invalid = ("", "abc", "١", "-1", "1.0", "1,", "1,1", "1;2", "1|2", "1%2C2",
                   "1\n2", "1234567890123", ",".join(map(str, range(11))))
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(h.BrowserError):
                h.validate_url(page(brand=value), "GET")
        h.validate_url(page(brand=",".join(map(str, range(10)))), "GET")
        h.validate_url(page(currency_price="50.000;100.000", notcontain="81205,81211"), "GET")
        with self.assertRaises(h.BrowserError):
            h.validate_url(page(notcontain="81205;81211"), "GET")
        with self.assertRaises(h.BrowserError):
            h.validate_url(page(delivery="1,2"), "GET")
        with self.assertRaises(h.BrowserError):
            h.validate_url(page(**{"brand&changeAddress": "123"}), "GET")

    def test_expansion_search_and_category_context(self):
        h.validate_url(ACTION, "POST", expansion())
        h.validate_url(ACTION, "POST", expansion(
            baseLink="/category/moloko-9283/?text=milk&category_was_predicted=true&deny_category_prediction=true&notcontain=81205%2C81211",
            pageType="category", key="brand"))
        b, f = self.browser([ok(REGION), ok({"isOpened": True, "sections": []})])
        self.assertEqual(b.fetch(ACTION, "POST", expansion()).status, 200)
        self.assertEqual(len(f.calls), 2)
        self.assertEqual(f.calls[-1][0], "POST")
        self.assertEqual(f.calls[-1][2]["json"], expansion())

    def test_bad_expansion_body_refused_before_region_or_session(self):
        bodies = [None, [], {}, expansion(extra="value"), expansion(key="cart"), expansion(key=[]),
                  expansion(isOpened=True), expansion(isOpened="false"), expansion(pageType="product"),
                  expansion(baseLink="https://www.ozon.ru/search/?text=milk"),
                  expansion(baseLink="//www.ozon.ru/search/?text=milk"),
                  expansion(baseLink="/search/?text=milk#fragment"),
                  expansion(baseLink="/search/?text=milk\n"),
                  expansion(baseLink="/search/?text=milk\x7f"),
                  expansion(baseLink="/search/?text=milk&changeAddress=123"),
                  expansion(baseLink="/search/?text=milk&brand=x"),
                  expansion(baseLink="/search/?text=milk&text=other"),
                  expansion(baseLink="/product/123/"), expansion(baseLink="/my/orderlist/"),
                  expansion(baseLink="/category/moloko-9283/?text=milk", pageType="category"),
                  expansion(pageType="category"), expansion(baseLink="/" + "x" * 12000)]
        for body in bodies:
            with self.subTest(body=body):
                b, f = self.browser([])
                with self.assertRaises(h.BrowserError):
                    b.fetch(ACTION, "POST", body)
                self.assertEqual(f.calls, [])
                self.assertIsNone(b._session)
        with self.assertRaises(h.BrowserError):
            h.validate_url(ACTION + "?key=brand", "POST", expansion())
        with self.assertRaises(h.BrowserError):
            h.validate_url(ACTION, "GET", expansion())

    def test_expansion_post_redirect_never_replays_body(self):
        b, f = self.browser([ok(REGION), redirect(page() + "&__rr=1")])
        self.assertEqual(b.fetch(ACTION, "POST", expansion()).status, 307)
        self.assertEqual(len(f.calls), 2)
        self.assertEqual([call[0] for call in f.calls], ["GET", "POST"])

    def test_redirect_chain_preserves_multiple_facets(self):
        selections = {"brand": "137859288", "notcontain": "81205,81211", "delivery": "1"}
        search = page(**selections)
        category = page("/category/moloko-9283/", **selections,
                        category_was_predicted="true", deny_category_prediction="true")
        b, f = self.browser([ok(REGION), redirect(search + "&__rr=1"),
                             redirect(category, 302), ok({"widgetStates": {}})])
        self.assertEqual(b.fetch(search).status, 200)
        self.assertEqual(len(f.calls), 4)
        self.assertEqual(f.calls[-1][1], category)
        for method, _, kwargs in f.calls:
            self.assertEqual(method, "GET")
            self.assertFalse(kwargs["allow_redirects"])
            self.assertTrue(kwargs["verify"])

    def test_redirect_does_not_change_or_remove_facet_selection(self):
        search = page(notcontain="81205", brand="137859288")
        targets = [page(notcontain="81211", brand="137859288") + "&__rr=1",
                   page(brand="137859288") + "&__rr=1",
                   page("/category/moloko-9283/", notcontain="81211", brand="137859288",
                        category_was_predicted="true", deny_category_prediction="true"),
                   page("/category/moloko-9283/", notcontain="81205",
                        category_was_predicted="true", deny_category_prediction="true")]
        for target in targets:
            status = 302 if "page_changed" in target else 307
            with self.subTest(target=target):
                b, f = self.browser([ok(REGION), redirect(target, status)])
                self.assertEqual(b.fetch(search).status, status)
                self.assertEqual(len(f.calls), 2)

    def test_canonical_brand_landing_preserves_search_filters(self):
        search = page(brand="137859288", notcontain="81205", currency_price="0.000;250.000",
                      from_global="true")
        for brand in ({}, {"brand": "137859288"}):
            category = page("/category/moloko-syr-yaytsa-9276/parmalat-137859288/",
                            notcontain="81205", currency_price="0.000;250.000", from_global="true",
                            category_was_predicted="true", deny_category_prediction="true", **brand)
            with self.subTest(brand=brand):
                b, f = self.browser([ok(REGION), redirect(search + "&__rr=1"),
                                     redirect(category, 302), ok({})])
                self.assertEqual(b.fetch(search).status, 200)
                self.assertEqual(len(f.calls), 4)
                self.assertEqual(f.calls[-1][1], category)

    def test_canonical_brand_landing_rejects_mismatch_narrowing_and_changed_queries(self):
        search = page(brand="137859288", notcontain="81205", currency_price="0.000;250.000")
        path = "/category/moloko-9276/parmalat-137859288/"
        common = {"notcontain": "81205", "currency_price": "0.000;250.000",
                  "category_was_predicted": "true", "deny_category_prediction": "true"}
        cases = [(search, page("/category/moloko-9276/parmalat-123/", **common)),
                 (search, page(path, brand="123", **common)),
                 (search, page(path, **{**common, "notcontain": "81211"})),
                 (search, page(path, **{**common, "currency_price": "0.000;251.000"})),
                 (search, page(path, **{**common, "text": "cheese"})),
                 (page(brand="137859288,123", notcontain="81205", currency_price="0.000;250.000"),
                  page(path, **common)),
                 (page(brand="137859288,123", notcontain="81205", currency_price="0.000;250.000"),
                  page(path, brand="137859288,123", **common)),
                 (search, page("/category/moloko-9276/my/orders-137859288/", **common))]
        for source, target in cases:
            with self.subTest(source=source, target=target):
                b, f = self.browser([ok(REGION), redirect(target, 302)])
                self.assertEqual(b.fetch(source).status, 302)
                self.assertEqual(len(f.calls), 2)

    def test_auto_prediction_brand_landing_does_not_add_query_brand(self):
        path = "/category/moloko-9276/parmalat-137859288/"
        markers = {"category_was_predicted": "true", "deny_category_prediction": "true"}
        target = page(path, notcontain="81205", **markers)
        self.assertEqual(h._redirect_target(page(notcontain="81205"), target, 302), target)
        self.assertEqual(h._redirect_target(page(notcontain="81205", deny_category_prediction="false"), target, 302), target)
        self.assertIsNone(h._redirect_target(page(notcontain="81205", deny_category_prediction="true"), target, 302))
        self.assertIsNone(h._redirect_target(page(notcontain="81205"),
                                            page(path, notcontain="81205", brand="137859288", **markers), 302))

    def test_category_brand_path_helper_and_expansion_context(self):
        path = "/category/moloko-syr-yaytsa-9276/parmalat-137859288/"
        self.assertEqual(h.category_brand_id(path), "137859288")
        for invalid in ("/category/moloko-9276/", "/my/orders-123/", path + "private/",
                        "/category/moloko-9276/Parmalat-123/", "/category/moloko-9276/a-1234567890123/"):
            self.assertIsNone(h.category_brand_id(invalid))
        h.validate_url(ACTION, "POST", expansion(
            baseLink=path + "?text=milk&category_was_predicted=true&deny_category_prediction=true",
            pageType="category"))

    def test_timeout_shrinks_to_operation_budget(self):
        b, f = self.browser([ok({})])
        b.start()
        with patch.object(h.time, "monotonic", return_value=100), h.request_budget(5):
            self.assertEqual(b._raw(page()).status, 200)
        self.assertEqual(f.calls[0][2]["timeout"], 5)

    def test_expired_budget_and_excessive_pacing_send_nothing(self):
        b, f = self.browser([])
        b.start()
        b.min_interval = 2
        with patch.object(h.time, "monotonic", return_value=100) as clock, h.request_budget(1):
            clock.return_value = 102
            with self.assertRaisesRegex(h.BrowserError, "REQUEST_BUDGET_EXCEEDED"):
                b._raw(page())
        with patch.object(h.time, "monotonic", return_value=100), h.request_budget(1):
            b._last_request = 99.5
            with self.assertRaisesRegex(h.BrowserError, "REQUEST_BUDGET_EXCEEDED"):
                b._raw(page())
        self.assertEqual(f.calls, [])

    def test_budget_checked_again_after_pacing(self):
        b, f = self.browser([])
        b.start()
        b.min_interval = 2
        b._last_request = 99
        with patch.object(h.time, "monotonic", return_value=100) as clock, h.request_budget(2):
            with patch.object(h.time, "sleep", side_effect=lambda _: setattr(clock, "return_value", 102)):
                with self.assertRaisesRegex(h.BrowserError, "REQUEST_BUDGET_EXCEEDED"):
                    b._raw(page())
        self.assertEqual(f.calls, [])

    def test_redirect_reuses_remaining_budget(self):
        start = page()
        b, f = self.browser([redirect(start + "&__rr=1"), ok({})])
        b.start()
        original = f.request
        with patch.object(h.time, "monotonic", return_value=100) as clock, h.request_budget(5):
            def request(*args, **kwargs):
                result = original(*args, **kwargs)
                clock.return_value = 104
                return result
            f.request = request
            self.assertEqual(b._raw(start).status, 200)
        self.assertEqual([call[2]["timeout"] for call in f.calls], [5, 1])

    def test_nested_budget_never_extends_and_resets(self):
        b, f = self.browser([ok({}), ok({}), ok({})])
        b.start()
        with patch.object(h.time, "monotonic", return_value=100) as clock:
            with h.request_budget(5):
                with h.request_budget(90):
                    b._raw(page())
                clock.return_value = 104
                b._raw(page())
            b._raw(page())
        self.assertEqual([call[2]["timeout"] for call in f.calls], [5, 1, 30])

    def test_budget_does_not_leak_to_an_independent_context(self):
        b, f = self.browser([ok({})])
        b.start()
        with patch.object(h.time, "monotonic", return_value=100), h.request_budget(1):
            Context().run(b._raw, page())
        self.assertEqual(f.calls[0][2]["timeout"], 30)

    def test_unbudgeted_long_pacing_keeps_previous_behavior(self):
        b, f = self.browser([ok({})])
        b.start()
        b.min_interval = 60
        b._last_request = 100
        with patch.object(h.time, "monotonic", return_value=100), patch.object(h.time, "sleep") as sleep:
            self.assertEqual(b._raw(page()).status, 200)
        sleep.assert_called_once_with(60)
        self.assertEqual(f.calls[0][2]["timeout"], 30)

    def test_invalid_budgets_are_rejected(self):
        for seconds in (0, -1, 91, True, float("inf"), float("nan")):
            with self.subTest(seconds=seconds), self.assertRaises(h.BrowserError):
                with h.request_budget(seconds):
                    pass

    def test_browser_call_lock_wait_obeys_budget_before_factory_or_network(self):
        self._assert_browser_lock_budget(lambda adapter: adapter.call(lambda browser: browser.fetch(page())))

    def test_location_status_lock_wait_obeys_budget(self):
        self._assert_browser_lock_budget(lambda adapter: adapter.location_status)

    def test_lock_rechecks_deadline_after_acquiring_and_releases(self):
        lock = Mock()
        with patch.object(h.time, "monotonic", return_value=100) as clock, h.request_budget(5):
            def acquire(**kwargs):
                clock.return_value = 105
                return True
            lock.acquire.side_effect = acquire
            with self.assertRaisesRegex(h.BrowserError, "REQUEST_BUDGET_EXCEEDED"):
                with h.request_lock(lock):
                    self.fail("expired operation entered lock body")
        lock.acquire.assert_called_once_with(timeout=5)
        lock.release.assert_called_once_with()

    def test_unbudgeted_lock_keeps_normal_acquisition_and_releases_on_error(self):
        lock = Mock()
        with self.assertRaisesRegex(ValueError, "body error"):
            with h.request_lock(lock):
                raise ValueError("body error")
        lock.acquire.assert_called_once_with()
        lock.release.assert_called_once_with()

    def _assert_browser_lock_budget(self, operation):
        factory = Mock()
        adapter = h.BrowserThread(factory)
        started, done = threading.Event(), threading.Event()
        errors = []

        def worker():
            try:
                with h.request_budget(.05):
                    started.set()
                    operation(adapter)
            except Exception as exc:
                errors.append(exc)
            finally:
                done.set()

        adapter._lock.acquire()
        thread = threading.Thread(target=worker)
        thread.start()
        try:
            self.assertTrue(started.wait(1), "worker did not start")
            self.assertTrue(done.wait(1), "operation waited for held lock beyond its budget")
            self.assertEqual(len(errors), 1)
            self.assertIsInstance(errors[0], h.BrowserError)
            self.assertIn("REQUEST_BUDGET_EXCEEDED", str(errors[0]))
            factory.assert_not_called()
        finally:
            adapter._lock.release()
            thread.join(2)
        self.assertFalse(thread.is_alive())


if __name__ == "__main__":
    unittest.main()
