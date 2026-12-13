"""HTTP-client query construction; no browser policy or live requests."""
import threading
import time
import unittest
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

from ozon_mcp import http_transport
from ozon_mcp.client import OzonClient, OzonError


class ClientFilterTests(unittest.TestCase):
    def setUp(self):
        self.client = OzonClient.__new__(OzonClient)
        self.paths = []

        def page(path):
            self.paths.append(path)
            return 200, {"widgetStates": {}}

        self.client.page = page

    def test_native_values_use_comma_and_keep_price_range_semicolon(self):
        self.client.search("молоко", 2, "price_asc", 50, 100, True,
                           selected_filters={"brand": ["137859288", "100124265"], "notcontain": ["81205"]})
        query = parse_qs(urlsplit(self.paths[0]).query)
        self.assertEqual(query["brand"], ["137859288,100124265"])
        self.assertEqual(query["notcontain"], ["81205"])
        self.assertEqual(query["currency_price"], ["50.000;100.000"])
        self.assertEqual(query["sorting"], ["price"])
        self.assertEqual(query["page"], ["2"])
        self.assertEqual(query["text"], ["молоко"])

    def test_no_filter_call_keeps_legacy_query_shape(self):
        self.client.search("молоко", 1, "popular", None, None, True)
        self.assertEqual(parse_qs(urlsplit(self.paths[0]).query), {"text": ["молоко"], "from_global": ["true"]})

    def test_category_choice_is_preserved(self):
        self.client.search("молоко", 1, "rating", None, None, False, selected_filters={"seller": ["0"]})
        query = parse_qs(urlsplit(self.paths[0]).query)
        self.assertEqual(query["deny_category_prediction"], ["true"])
        self.assertEqual(query["seller"], ["0"])

    def test_native_filter_cannot_override_query_or_price(self):
        for key in ("text", "currency_price", "url", "changeAddress"):
            with self.subTest(key=key), self.assertRaises(OzonError):
                self.client.search("молоко", 1, "popular", None, None, True, selected_filters={key: ["1"]})
        self.assertEqual(self.paths, [])

    def test_request_budget_bounds_wait_for_client_lock_before_http(self):
        self.client._lock = threading.RLock()
        self.client._thread = Mock()
        self.client._thread.call.side_effect = AssertionError("HTTP must not run while its budget is exhausted")
        held = threading.Event()
        release = threading.Event()
        released = threading.Event()

        def hold_lock():
            with self.client._lock:
                held.set()
                release.wait(timeout=1)
                released.set()

        holder = threading.Thread(target=hold_lock)
        holder.start()
        try:
            self.assertTrue(held.wait(timeout=1))
            started = time.monotonic()
            with http_transport.request_budget(0.05), self.assertRaisesRegex(OzonError, "REQUEST_BUDGET_EXCEEDED"):
                self.client._request("https://www.ozon.ru/api/composer-api.bx/page/json/v2?url=%2F")
            self.assertLess(time.monotonic() - started, 0.3)
            self.assertFalse(released.is_set())
            self.client._thread.call.assert_not_called()
        finally:
            release.set()
            holder.join(timeout=2)
        self.assertFalse(holder.is_alive())


if __name__ == "__main__":
    unittest.main()
