"""Offline tests. Fake HTTP and location parser, not a live Ozon integration test."""
import ast
import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import time
import unittest
from http.cookiejar import CookieJar
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ozon_mcp import http_transport as h

PRODUCT = h.API + quote("/product/123/", safe="")
CITY = "Санкт-Петербург"
REGION = {"_test_location": {"city": CITY, "area_id": 123}}


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []
        self.closed = False
        self.cookies = SimpleNamespace(jar=CookieJar())

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        spec = self.responses.pop(0)
        if isinstance(spec, Exception):
            raise spec
        status, content, content_type, *extra = spec
        if not isinstance(content, bytes):
            content = json.dumps(content, ensure_ascii=False).encode()
        n = kwargs["content_callback"](content)
        if n == 0xFFFFFFFF:
            raise RuntimeError("callback aborted")
        return SimpleNamespace(status_code=status, headers={"content-type": content_type,
                                                           **(extra[0] if extra else {})})

    def close(self):
        self.closed = True


def ok(data):
    return 200, data, "application/json; charset=utf-8"


def redirect(location, status=307):
    return status, b"", "text/html", {"location": location}


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {"OZON_EXPECT_CITY": CITY, "OZON_COOKIE_FILE": ""})
        self.env.start()
        self.sleep = patch.object(h.time, "sleep")
        self.sleep.start()
        self.location = patch.object(h, "extract_location", side_effect=lambda data: data.get("_test_location"))
        self.location.start()
        self.addCleanup(self.env.stop)
        self.addCleanup(self.sleep.stop)
        self.addCleanup(self.location.stop)

    def browser(self, responses):
        fake = FakeSession(responses)
        browser = h.Browser(Path("/unused"))
        browser._new_session = lambda: fake
        self.addCleanup(browser.close)
        return browser, fake

    def partitioned_browser(self, responses):
        browser, fake = self.browser(responses)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "export.json"
            path.write_text(json.dumps([{
                "name": "abt_data", "value": "initial", "domain": ".ozon.ru", "path": "/",
                "secure": True, "partitionKey": {"topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": False},
            }]))
            browser.cookie_path = str(path)
            browser.start()
        return browser, fake

    def test_expired_imported_snapshot_refuses_before_any_request(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(h.time, 'time', return_value=1000):
            path = Path(temp) / 'snapshot.json'
            path.write_text(json.dumps({'cookies': [], 'imported_at': 900, 'valid_until': 999}))
            browser, fake = self.browser([])
            browser.cookie_path = str(path)
            with self.assertRaisesRegex(h.BrowserError, 'SESSION_EXPIRED'):
                browser.fetch(PRODUCT)
            self.assertEqual(fake.calls, [])

    def test_running_session_cannot_outlive_imported_snapshot(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(h.time, 'time', return_value=1000) as clock:
            path = Path(temp) / 'snapshot.json'
            path.write_text(json.dumps({'cookies': [], 'imported_at': 900, 'valid_until': 1001}))
            browser, fake = self.browser([ok(REGION), ok({'widgetStates': {}})])
            browser.cookie_path = str(path)
            browser.fetch(PRODUCT)
            clock.return_value = 1001
            with self.assertRaisesRegex(h.BrowserError, 'SESSION_EXPIRED'):
                browser.fetch(PRODUCT)
            self.assertEqual(len(fake.calls), 2)
            self.assertTrue(fake.closed)

    def test_snapshot_expiring_after_region_probe_blocks_the_product_request(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(h.time, 'time', return_value=1000) as clock:
            path = Path(temp) / 'snapshot.json'
            path.write_text(json.dumps({'cookies': [], 'imported_at': 900, 'valid_until': 1001}))
            browser, fake = self.browser([ok(REGION)])
            browser.cookie_path = str(path)
            request = fake.request
            def expire_after_probe(*args, **kwargs):
                result = request(*args, **kwargs)
                clock.return_value = 1001
                return result
            fake.request = expire_after_probe
            with self.assertRaisesRegex(h.BrowserError, 'SESSION_EXPIRED'):
                browser.fetch(PRODUCT)
            self.assertEqual(len(fake.calls), 1)

    def test_imported_user_agent_is_used_with_its_cookie_snapshot(self):
        for configured in ('', 'Configured Browser'):
            with self.subTest(configured=configured), tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {'OZON_USER_AGENT': configured}):
                path = Path(temp) / 'snapshot.json'
                path.write_text(json.dumps({'cookies': [], 'imported_at': time.time(),
                                            'valid_until': time.time()+100, 'user_agent': 'Captured Browser'}))
                browser, fake = self.browser([ok(REGION), ok({'widgetStates': {}})])
                browser.cookie_path = str(path)
                browser.fetch(PRODUCT)
                self.assertEqual(fake.calls[-1][2]['headers'].get('User-Agent'), 'Captured Browser')

    def test_legacy_snapshot_uses_configured_user_agent_when_capture_has_none(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {'OZON_USER_AGENT': 'Configured Browser'}):
            path = Path(temp) / 'snapshot.json'
            path.write_text(json.dumps({'cookies': []}))
            browser, fake = self.browser([ok(REGION), ok({'widgetStates': {}})])
            browser.cookie_path = str(path)
            browser.fetch(PRODUCT)
            self.assertEqual(fake.calls[-1][2]['headers']['User-Agent'], 'Configured Browser')

    def test_address_overlay_cannot_extend_the_base_snapshot_deadline(self):
        from ozon_mcp import address_state
        with tempfile.TemporaryDirectory() as temp, patch.object(h.time, 'time', return_value=1000) as clock:
            base, overlay = Path(temp)/'base.json', Path(temp)/'state.json'
            base.write_text(json.dumps({'cookies': [], 'imported_at': 900, 'valid_until': 1001,
                                        'user_agent': 'Base Browser'}))
            overlay.write_text(json.dumps({'cookies': []}))
            state = SimpleNamespace(cookie_path=overlay, document={'generation': 1},
                                    base_cookie_sha256=hashlib.sha256(base.read_bytes()).hexdigest())
            browser, fake = self.browser([ok(REGION), ok({'widgetStates': {}})])
            browser.cookie_path = str(base)
            with patch.object(address_state, 'current', return_value=state):
                browser.fetch(PRODUCT)
            self.assertEqual(fake.calls[-1][2]['headers']['User-Agent'], 'Base Browser')
            clock.return_value = 1001
            with self.assertRaisesRegex(h.BrowserError, 'SESSION_EXPIRED'):
                browser.fetch(PRODUCT)
            self.assertEqual(len(fake.calls), 2)

    def test_base_snapshot_change_after_address_lock_refuses_before_network(self):
        from ozon_mcp import address_state
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)/'base.json'
            base.write_text('[]')
            state = SimpleNamespace(cookie_path=base, document=None,
                                    base_cookie_sha256=hashlib.sha256(base.read_bytes()).hexdigest())
            base.write_text(json.dumps({'cookies': [], 'imported_at': time.time(), 'valid_until': time.time()+100}))
            browser, fake = self.browser([])
            browser.cookie_path = str(base)
            with patch.object(address_state, 'current', return_value=state), self.assertRaisesRegex(h.BrowserError, 'ADDRESS_STATE_STALE'):
                browser.fetch(PRODUCT)
            self.assertEqual(fake.calls, [])

    def test_partitioned_response_renewal_restores_metadata_before_next_request(self):
        b, f = self.partitioned_browser([
            (*ok(REGION), {"set-cookie": "abt_data=renewed; Domain=.ozon.ru; Path=/; Secure; Partitioned"}),
            ok({"widgetStates": {}}),
        ])
        original = f.request

        def rebuilding_jar(*args, **kwargs):
            if f.calls:
                cookie = next(iter(f.cookies.jar))
                self.assertTrue(cookie.has_nonstandard_attr("PartitionKey"))
                return original(*args, **kwargs)
            result = original(*args, **kwargs)
            cookie = next(iter(f.cookies.jar))
            cookie.value = "renewed"
            cookie._rest.clear()  # curl_cffi's rebuilt Cookie loses nonstandard fields.
            return result

        f.request = rebuilding_jar
        self.assertEqual(b.fetch(PRODUCT).status, 200)
        self.assertEqual(len(f.calls), 2)
        cookie = next(iter(f.cookies.jar))
        self.assertEqual(cookie.value, "renewed")
        self.assertEqual(json.loads(cookie.get_nonstandard_attr("PartitionKey")), h.OZON_PARTITION_KEY)

    def test_partition_namespace_collision_stops_redirect_and_poisoned_session(self):
        b, f = self.partitioned_browser([
            (307, b"", "text/html", {"location": h.API + quote("/", safe="") + "&__rr=1",
                                     "set-cookie": "abt_data=ordinary; Domain=.ozon.ru; Path=/; Secure"}),
        ])
        with self.assertRaisesRegex(h.BrowserError, "COOKIE_IDENTITY_COLLISION"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 1)
        self.assertTrue(f.closed)
        self.assertEqual(len(f.cookies.jar), 0)
        self.assertIsNone(b._session)
        with self.assertRaisesRegex(h.BrowserError, "COOKIE_NAMESPACE_INVALID"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 1)

    def test_response_partition_requires_secure_and_rejects_mixed_repeated_headers(self):
        for header in ("abt_data=new; Domain=.ozon.ru; Path=/; Partitioned",
                       "abt_data=new; Domain=.ozon.ru; Path=/; Secure; Partitioned=true",
                       "abt_data=new; Domain=.ozon.ru; Path=/; Secure; Partitioned; Partitioned",
                       "abt_data=new; Domain=.ozon.ru; Domain=www.ozon.ru; Path=/; Secure; Partitioned"):
            b, f = self.partitioned_browser([(*ok(REGION), {"set-cookie": header})])
            with self.subTest(header=header), self.assertRaisesRegex(h.BrowserError, "COOKIE_PARTITION_DENIED"):
                b.fetch(PRODUCT)
            self.assertTrue(f.closed)
        b, f = self.browser([])
        b.start()
        headers = SimpleNamespace(multi_items=lambda: [
            ("set-cookie", "a=partitioned; Domain=.ozon.ru; Path=/; Secure; Partitioned"),
            ("set-cookie", "a=ordinary; Domain=ozon.ru; Path=/; Secure"),
        ])
        with self.assertRaisesRegex(h.BrowserError, "COOKIE_IDENTITY_COLLISION"):
            b._guard_response_cookies(headers, PRODUCT)

    def test_partitioned_transfer_failure_cannot_reuse_uninspected_cookie_updates(self):
        b, f = self.partitioned_browser([RuntimeError("SECRET NETWORK DETAILS")])
        with self.assertRaisesRegex(h.BrowserError, "HTTP_REQUEST_FAILED"):
            b.fetch(PRODUCT)
        self.assertTrue(f.closed)
        with self.assertRaisesRegex(h.BrowserError, "COOKIE_NAMESPACE_INVALID"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 1)

    @unittest.skipUnless(importlib.util.find_spec("curl_cffi"), "curl_cffi is required for backend conversion check")
    def test_real_curl_cookie_conversion_loses_metadata_and_guard_restores_it(self):
        from curl_cffi.requests.cookies import Cookies, CurlMorsel
        b, f = self.partitioned_browser([])
        backend = Cookies()
        original = next(iter(f.cookies.jar))
        backend.jar.set_cookie(original)
        renewal = CurlMorsel.from_cookiejar_cookie(original)
        renewal.value = "renewed"
        backend.update_cookies_from_curl([renewal])
        self.assertFalse(next(iter(backend.jar)).has_nonstandard_attr("PartitionKey"))
        f.cookies = backend
        b._guard_response_cookies({"set-cookie": "abt_data=renewed; Domain=.ozon.ru; Path=/; Secure; Partitioned"}, PRODUCT)
        cookie = next(iter(backend.jar))
        self.assertEqual(cookie.value, "renewed")
        self.assertEqual(json.loads(cookie.get_nonstandard_attr("PartitionKey")), h.OZON_PARTITION_KEY)

    def test_region_probe_precedes_product(self):
        b, f = self.browser([ok(REGION), ok({"widgetStates": {}})])
        self.assertEqual(b.fetch(PRODUCT).status, 200)
        self.assertEqual(len(f.calls), 2)
        self.assertEqual(f.calls[0][1], h.API + quote("/", safe=""))
        self.assertEqual(b.location_status["observed"]["city"], CITY)

    def test_mismatch_stops_before_product(self):
        b, f = self.browser([ok({"_test_location": {"city": "Москва"}})])
        with self.assertRaisesRegex(h.BrowserError, "REGION_MISMATCH"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 1)

    def test_missing_region_stops_before_product(self):
        b, f = self.browser([ok({})])
        with self.assertRaisesRegex(h.BrowserError, "REGION_UNVERIFIED"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 1)

    def test_product_region_mismatch_is_not_returned(self):
        b, f = self.browser([ok(REGION), ok({"_test_location": {"city": "Москва"}})])
        with self.assertRaisesRegex(h.BrowserError, "REGION_MISMATCH"):
            b.fetch(PRODUCT)

    def test_blocked_probe_does_not_retry(self):
        b, f = self.browser([(403, b"SECRET HTML", "text/html")])
        result = b.fetch(PRODUCT)
        self.assertEqual(result.status, 403)
        self.assertEqual(result.text, "")
        self.assertEqual(len(f.calls), 1)
        with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 1)

    def test_json_html_challenge_fails(self):
        b, f = self.browser([(200, b"<html>SECRET</html>", "text/html")])
        with self.assertRaisesRegex(h.ChallengeFailed, "BROWSER_REQUIRED") as err:
            b.fetch(PRODUCT)
        self.assertNotIn("SECRET", str(err.exception))

    def test_invalid_json_fails(self):
        b, _ = self.browser([(200, b"not JSON SECRET", "application/json")])
        with self.assertRaisesRegex(h.ChallengeFailed, "BROWSER_REQUIRED"):
            b.fetch(PRODUCT)

    def test_invalid_encoding_is_sanitized(self):
        b, _ = self.browser([(200, b"\xffSECRET", "application/json")])
        with self.assertRaisesRegex(h.BrowserError, "INVALID_RESPONSE_ENCODING") as err:
            b.fetch(PRODUCT)
        self.assertNotIn("SECRET", str(err.exception))

    def test_tls_verified_redirects_disabled(self):
        b, f = self.browser([ok(REGION), ok({})])
        b.fetch(PRODUCT)
        for _, _, kw in f.calls:
            self.assertIs(kw["verify"], True)
            self.assertIs(kw["allow_redirects"], False)

    def test_refused_redirect_records_value_free_target_and_cooldown_without_retry(self):
        from ozon_mcp import diagnostics
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {'LOCALCART_DIAGNOSTICS_DIR': temp + '/diagnostics'}):
            b, f = self.browser([redirect('https://www.ozon.ru/login?token=PRIVATE_TOKEN', 302)])
            self.assertEqual(b.fetch(PRODUCT).status, 302)
            with self.assertRaisesRegex(h.ChallengeFailed, 'COOLDOWN'):
                b.fetch(PRODUCT)
            self.assertEqual(len(f.calls), 1)
            log = diagnostics.read_log(Path(temp))
            self.assertEqual([r['event'] for r in log['events']], ['redirect', 'cooldown_started', 'cooldown_blocked'])
            self.assertEqual(log['events'][0]['target']['path'], '/login')
            self.assertEqual(log['events'][0]['code'], 'HTTP_302')
            self.assertEqual(log['events'][1]['seconds'], 20)
            self.assertNotIn('PRIVATE_TOKEN', json.dumps(log))

    def test_cooldown_expires_after_twenty_seconds_without_automatic_retry(self):
        with patch.object(h.time, 'monotonic', return_value=100) as clock:
            b, f = self.browser([redirect('https://www.ozon.ru/login', 302), ok(REGION), ok({})])
            self.assertEqual(b.fetch(PRODUCT).status, 302)
            clock.return_value = 119.9
            with self.assertRaisesRegex(h.ChallengeFailed, 'COOLDOWN'):
                b.fetch(PRODUCT)
            self.assertEqual(len(f.calls), 1)
            clock.return_value = 120
            self.assertEqual(b.fetch(PRODUCT).status, 200)
            self.assertEqual(len(f.calls), 3)

    def test_bad_redirect_location_keeps_original_refusal(self):
        b, f = self.browser([redirect('https://[broken', 302)])
        self.assertEqual(b.fetch(PRODUCT).status, 302)
        self.assertEqual(len(f.calls), 1)

    def test_redirect_diagnostics_show_semantic_changes_without_values(self):
        from ozon_mcp import diagnostics
        source = h.API + quote('/search/?text=PRIVATE_SEARCH&brand=123&from_global=true', safe='')
        target = h.API + quote('/search/?text=OTHER_PRIVATE&brand=123&from_global=true', safe='')
        details = h._redirect_parameters(source, target)
        event = diagnostics.sanitize_event(dict(timestamp_ms=1, component='ozon_http', event='redirect', **details))
        self.assertEqual(event['changed_params'], ['text'])
        self.assertEqual(event['outer_changed_params'], ['url'])
        self.assertEqual(event['source_params'], ['brand', 'from_global', 'text'])
        self.assertNotIn('PRIVATE', json.dumps(event))

    def test_one_rr_redirect_for_region_and_search(self):
        region = h.API + quote("/", safe="")
        search = h.API + quote("/search/?text=milk&page=2", safe="")
        b, f = self.browser([redirect(region + "&__rr=1"), ok(REGION),
                             redirect(search + "&__rr=2"), ok({"widgetStates": {"items": {}}})])
        result = b.fetch(search)
        self.assertEqual(result.status, 200)
        self.assertTrue(result.redirected)
        self.assertEqual(result.url, search + "&__rr=2")
        self.assertEqual(b.location_status["observed"]["city"], CITY)
        self.assertEqual([url for _, url, _ in f.calls],
                         [region, region + "&__rr=1", search, search + "&__rr=2"])
        for method, _, kwargs in f.calls:
            self.assertEqual(method, "GET")
            self.assertIs(kwargs["allow_redirects"], False)
            self.assertIs(kwargs["verify"], True)

    def test_rr_redirect_denies_other_targets_and_query_changes(self):
        region = h.API + quote("/", safe="")
        targets = [
            "https://evil.example/api/composer-api.bx/page/json/v2?url=%2F&__rr=1",
            "//evil.example/api/composer-api.bx/page/json/v2?url=%2F&__rr=1",
            "http://www.ozon.ru/api/composer-api.bx/page/json/v2?url=%2F&__rr=1",
            "https://www.ozon.ru@evil.example/?__rr=1",
            h.SITE + "/my/orderlist/?__rr=1",
            h.SITE + "/api/composer-api.bx/_action/addToCart?__rr=1",
            h.API + quote("/product/123/", safe="") + "&__rr=1",
            region + "&extra=1&__rr=1",
            region + "&__rr=1&__rr=2",
            region + "&__rr=0", region + "&__rr=10", region + "&__rr=-1",
            region + "&__rr=1.0", region + "&__rr=١", region + "&__rr=",
            region + "&__rr=1#fragment", region,
            "\n" + region + "&__rr=1", region + "&__rr=1\r\n",
            region + "&__rr=1\x7f",
        ]
        for target in targets:
            with self.subTest(target=target):
                b, f = self.browser([redirect(target)])
                self.assertEqual(b.fetch(PRODUCT).status, 307)
                self.assertEqual(len(f.calls), 1)
                with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
                    b.fetch(PRODUCT)
                self.assertEqual(len(f.calls), 1)

    def test_relative_rr_redirect_keeps_decoded_query(self):
        b, f = self.browser([redirect("?__rr=1&url=%2f"), ok(REGION), ok({})])
        self.assertEqual(b.fetch(PRODUCT).status, 200)
        self.assertEqual(f.calls[1][1], h.API.split("?")[0] + "?__rr=1&url=%2f")

    def test_repeated_rr_redirect_stops_after_one_hop(self):
        region = h.API + quote("/", safe="")
        b, f = self.browser([redirect(region + "&__rr=1"), redirect(region + "&__rr=2")])
        result = b.fetch(PRODUCT)
        self.assertEqual(result.status, 307)
        self.assertTrue(result.redirected)
        self.assertEqual(result.text, "")
        self.assertEqual(len(f.calls), 2)
        with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 2)

    def test_rr_same_counter_loop_is_not_followed(self):
        region = h.API + quote("/", safe="") + "&__rr=1"
        b, f = self.browser([redirect(region.replace("__rr=1", "__rr=%31"))])
        b.start()
        self.assertEqual(b._raw(region).status, 307)
        self.assertEqual(len(f.calls), 1)

    def test_post_redirect_does_not_replay_body(self):
        url = h.SITE + "/api/composer-api.bx/widget/json/v2?widgetStateId=123"
        b, f = self.browser([redirect(url + "&__rr=1")])
        b.start()
        body = {"asyncData": "read operation"}
        self.assertEqual(b._raw(url, "POST", body).status, 307)
        self.assertEqual(len(f.calls), 1)
        self.assertEqual(f.calls[0][2]["json"], body)

    def test_403_after_rr_redirect_sets_cooldown(self):
        region = h.API + quote("/", safe="")
        b, f = self.browser([redirect(region + "&__rr=1"), (403, b"SECRET", "text/html")])
        result = b.fetch(PRODUCT)
        self.assertEqual(result.status, 403)
        self.assertEqual(result.text, "")
        with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 2)

    def test_rr_redirect_preserves_json_and_size_checks(self):
        region = h.API + quote("/", safe="")
        for final, error in [((200, b"<html>SECRET</html>", "text/html"), "BROWSER_REQUIRED"),
                             ((200, b"x" * (h.MAX_RESPONSE_BYTES + 1), "application/json"),
                              "RESPONSE_TOO_LARGE")]:
            with self.subTest(error=error):
                b, f = self.browser([redirect(region + "&__rr=1"), final])
                with self.assertRaisesRegex(h.BrowserError, error):
                    b.fetch(PRODUCT)
                self.assertEqual(len(f.calls), 2)

    def test_rr_redirect_preserves_pacing(self):
        region = h.API + quote("/", safe="")
        b, f = self.browser([redirect(region + "&__rr=1"), ok(REGION), ok({})])
        b._last_request = time.monotonic()
        with patch.object(h.time, "sleep") as sleep:
            self.assertEqual(b.fetch(PRODUCT).status, 200)
            self.assertEqual(sleep.call_count, 3)
        self.assertEqual(len(f.calls), 3)

    def test_search_rr_then_category_redirect(self):
        query = "text=milk&page=2&sorting=price&currency_price=10;20&from_global=true"
        search = h.API + quote("/search/?" + query, safe="")
        category = h.API + quote("/category/morozhenoe-9465/?" + query
                                + "&__rr=1&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        b, f = self.browser([ok(REGION), redirect(search + "&__rr=1"),
                             redirect(category, 302), ok({"widgetStates": {"items": {}}})])
        result = b.fetch(search)
        self.assertEqual(result.status, 200)
        self.assertEqual(result.url, category)
        self.assertTrue(result.redirected)
        self.assertEqual(len(f.calls), 4)
        self.assertEqual(f.calls[-1][1], category)
        for method, _, kwargs in f.calls:
            self.assertEqual(method, "GET")
            self.assertIs(kwargs["allow_redirects"], False)
            self.assertIs(kwargs["verify"], True)

    def test_search_category_redirect_without_rr_hop(self):
        search = h.API + quote("/search/?text=milk", safe="")
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&__rr=1"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=1"
        b, f = self.browser([ok(REGION), redirect(category, 302), ok({})])
        self.assertEqual(b.fetch(search).status, 200)
        self.assertEqual(len(f.calls), 3)

    def test_observed_brand_prediction_redirect_preserves_query_and_filters(self):
        query = 'text=FixtureBrand&from_global=true&sorting=price&currency_price=10;20&seller=123'
        search = h.API + quote('/search/?'+query, safe='')
        inner = '/category/dom-i-sad-14500/fixture-brand-123456/?'+query+'&brand_was_predicted=true&category_was_predicted=true&deny_category_prediction=true'
        target = h.API + quote(inner, safe='')+'&page_changed=true'
        b, f = self.browser([ok(REGION), redirect(target, 302), ok({})])
        self.assertEqual(b.fetch(search).status, 200)
        self.assertEqual(f.calls[-1][1], target)
        for invalid in (inner.replace('brand_was_predicted=true','brand_was_predicted=false'),
                        inner.replace('/fixture-brand-123456/','/'),
                        inner.replace('seller=123','seller=456'),
                        inner.replace('text=FixtureBrand','text=OtherBrand')):
            self.assertIsNone(h._redirect_target(search, h.API+quote(invalid,safe='')+'&page_changed=true',302))

    def test_observed_brand_prediction_can_remain_on_search_path(self):
        query = 'text=FixtureBrand&from_global=true&seller=123&sorting=price&currency_price=10;20'
        search = h.API+quote('/search/?'+query,safe='')
        inner = '/search/?'+query+'&brand=123456&brand_was_predicted=true&deny_category_prediction=true'
        target = h.API+quote(inner,safe='')+'&page_changed=true'
        b, f = self.browser([ok(REGION),redirect(target,302),ok({})])
        self.assertEqual(b.fetch(search).status,200)
        self.assertEqual(f.calls[-1][1],target)
        for invalid in (inner.replace('brand_was_predicted=true','brand_was_predicted=false'),
                        inner.replace('brand=123456','brand=123456,654321'),
                        inner.replace('seller=123','seller=456'),
                        inner.replace('text=FixtureBrand','text=OtherBrand')):
            self.assertIsNone(h._redirect_target(search,h.API+quote(invalid,safe='')+'&page_changed=true',302))
        denied = h.API+quote('/search/?'+query+'&deny_category_prediction=true',safe='')
        self.assertIsNone(h._redirect_target(denied,target,302))
        explicit = h.API+quote('/search/?'+query+'&brand=999',safe='')
        self.assertIsNone(h._redirect_target(explicit,target,302))

    def test_search_category_without_inner_rr_after_region_rr(self):
        region = h.API + quote("/", safe="")
        search = h.API + quote("/search/?text=milk&from_global=true", safe="")
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&from_global=true"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        b, f = self.browser([redirect(region + "&__rr=1"), ok(REGION),
                             redirect(category, 302), ok({"widgetStates": {"items": {}}})])
        result = b.fetch(search)
        self.assertEqual(result.status, 200)
        self.assertEqual(result.url, category)
        self.assertTrue(result.redirected)
        self.assertEqual([url for _, url, _ in f.calls],
                         [region, region + "&__rr=1", search, category])

    def test_rr_category_chain_cannot_add_a_third_hop(self):
        search = h.API + quote("/search/?text=milk", safe="")
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&__rr=1"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        b, f = self.browser([redirect(search + "&__rr=1"), redirect(category, 302),
                             redirect(category + "&__rr=1")])
        b.start()
        self.assertEqual(b._raw(search).status, 307)
        self.assertEqual(len(f.calls), 3)
        with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
            b._raw(search)
        self.assertEqual(len(f.calls), 3)

    def test_get_body_is_not_replayed_on_either_redirect(self):
        search = h.API + quote("/search/?text=milk", safe="")
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&__rr=1"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        for target, status in [(search + "&__rr=1", 307), (category, 302)]:
            with self.subTest(status=status):
                b, f = self.browser([redirect(target, status)])
                b.start()
                self.assertEqual(b._raw(search, body={"opaque": "read"}).status, status)
                self.assertEqual(len(f.calls), 1)

    def test_category_redirect_denies_tampering_and_other_paths(self):
        query = "text=milk&page=2&sorting=price&currency_price=10;20&from_global=true"
        search = h.API + quote("/search/?" + query, safe="") + "&__rr=1"
        inner = ("/category/morozhenoe-9465/?" + query
                 + "&__rr=1&category_was_predicted=true&deny_category_prediction=true")
        valid = h.API + quote(inner, safe="") + "&page_changed=true"
        targets = [
            valid.replace("www.ozon.ru", "evil.example"),
            valid.replace("https://", "http://"),
            h.API + quote(inner.replace("/category/morozhenoe-9465/", "/my/orderlist/"), safe="")
            + "&page_changed=true",
            h.API + quote(inner.replace("morozhenoe-9465", "9465"), safe="") + "&page_changed=true",
            h.API + quote(inner.replace("text=milk", "text=bread"), safe="") + "&page_changed=true",
            h.API + quote(inner.replace("page=2", "page=3"), safe="") + "&page_changed=true",
            h.API + quote(inner.replace("sorting=price", "sorting=popular"), safe="") + "&page_changed=true",
            h.API + quote(inner.replace("currency_price=10;20", "currency_price=1;5"), safe="")
            + "&page_changed=true",
            h.API + quote(inner.replace("from_global=true", "from_global=false"), safe="")
            + "&page_changed=true",
            h.API + quote(inner.replace("category_was_predicted=true", "category_was_predicted=false"),
                          safe="") + "&page_changed=true",
            h.API + quote(inner.replace("deny_category_prediction=true", "deny_category_prediction=false"),
                          safe="") + "&page_changed=true",
            h.API + quote(inner.replace("__rr=1", "__rr=10"), safe="") + "&page_changed=true",
            valid.replace("page_changed=true", "page_changed=false"),
            valid.replace("page_changed=true", "page_changed=2"),
            valid.replace("&page_changed=true", ""),
            valid + "&page_changed=1", valid + "&extra=1", valid + "&__rr=2",
            "\n" + valid, valid + "\r\n", valid + "\x7f",
        ]
        for target in targets:
            with self.subTest(target=target):
                b, f = self.browser([redirect(target, 302)])
                b.start()
                self.assertEqual(b._raw(search).status, 302)
                self.assertEqual(len(f.calls), 1)

    def test_explicit_category_prediction_disabled_is_preserved(self):
        search = h.API + quote("/search/?text=milk&deny_category_prediction=true", safe="")
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&__rr=1"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        b, f = self.browser([redirect(category, 302)])
        b.start()
        self.assertEqual(b._raw(search).status, 302)
        self.assertEqual(len(f.calls), 1)

    def test_category_redirect_does_not_start_from_region_or_post(self):
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&__rr=1"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        for url, method, body in [(h.API + quote("/", safe=""), "GET", None),
                                  (h.SITE + "/api/composer-api.bx/widget/json/v2?widgetStateId=123",
                                   "POST", {"asyncData": "read"})]:
            with self.subTest(method=method):
                b, f = self.browser([redirect(category, 302)])
                b.start()
                self.assertEqual(b._raw(url, method, body).status, 302)
                self.assertEqual(len(f.calls), 1)

    def test_repeated_category_redirect_stops_with_cooldown(self):
        search = h.API + quote("/search/?text=milk", safe="")
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&__rr=1"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        b, f = self.browser([redirect(category, 302), redirect(category, 302)])
        b.start()
        self.assertEqual(b._raw(search).status, 302)
        self.assertEqual(len(f.calls), 2)
        with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
            b._raw(search)
        self.assertEqual(len(f.calls), 2)

    def test_category_redirect_preserves_caps_and_cooldown(self):
        search = h.API + quote("/search/?text=milk", safe="")
        category = h.API + quote("/category/morozhenoe-9465/?text=milk&__rr=1"
                                "&category_was_predicted=true&deny_category_prediction=true",
                                safe="") + "&page_changed=true"
        for final, error in [((200, b"x" * (h.MAX_RESPONSE_BYTES + 1), "application/json"),
                              "RESPONSE_TOO_LARGE"),
                             ((200, b"HTML SECRET", "text/html"), "BROWSER_REQUIRED")]:
            with self.subTest(error=error):
                b, f = self.browser([redirect(category, 302), final])
                b.start()
                with self.assertRaisesRegex(h.BrowserError, error):
                    b._raw(search)
                self.assertEqual(len(f.calls), 2)
        b, f = self.browser([redirect(category, 302), (403, b"SECRET", "text/html")])
        b.start()
        self.assertEqual(b._raw(search).status, 403)
        with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
            b._raw(search)
        self.assertEqual(len(f.calls), 2)

    def test_rate_limit_cooldown(self):
        b, f = self.browser([(429, b"rate limit", "text/html")])
        self.assertEqual(b.fetch(PRODUCT).status, 429)
        with self.assertRaisesRegex(h.ChallengeFailed, "COOLDOWN"):
            b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 1)

    def test_no_browser_fallback(self):
        b, f = self.browser([])
        with self.assertRaisesRegex(h.ChallengeFailed, "BROWSER_REQUIRED"):
            b.rechallenge()
        self.assertEqual(f.calls, [])

    def test_network_exception_redacted(self):
        b, _ = self.browser([RuntimeError("password=SECRET cookie=SECRET")])
        with self.assertRaisesRegex(h.BrowserError, "HTTP_REQUEST_FAILED") as err:
            b.fetch(PRODUCT)
        self.assertNotIn("SECRET", str(err.exception))

    def test_response_size_limit(self):
        b, _ = self.browser([(200, b"x" * (h.MAX_RESPONSE_BYTES + 1), "application/json")])
        with self.assertRaisesRegex(h.BrowserError, "RESPONSE_TOO_LARGE"):
            b.fetch(PRODUCT)

    def test_body_size_limit(self):
        b, f = self.browser([])
        b.start()
        url = h.SITE + "/api/composer-api.bx/widget/json/v2?widgetStateId=123"
        with self.assertRaisesRegex(h.BrowserError, "REQUEST_TOO_LARGE"):
            b._raw(url, "POST", {"asyncData": "x" * h.MAX_BODY_BYTES})
        self.assertEqual(f.calls, [])

    def test_unsafe_url_does_not_even_probe(self):
        b, f = self.browser([])
        with self.assertRaises(h.BrowserError):
            b.fetch("https://evil.example/")
        self.assertEqual(f.calls, [])

    def test_location_setting_not_silently_ignored(self):
        with self.assertRaisesRegex(h.BrowserError, "HTTP_ONLY_LOCATION"):
            h.Browser(Path("/unused"), location="sankt-peterburg")

    def test_expected_city_required(self):
        with patch.dict(os.environ, {"OZON_EXPECT_CITY": ""}):
            with self.assertRaisesRegex(h.BrowserError, "CONFIG_REQUIRED"):
                h.Browser(Path("/unused"))

    def test_request_pacing_has_minimum(self):
        b = h.Browser(Path("/unused"), min_interval=0)
        self.assertEqual(b.min_interval, 1.0)

    def test_serial_adapter_closes_session(self):
        b, f = self.browser([ok(REGION), ok({})])
        t = h.BrowserThread(lambda: b)
        t.call(lambda x: x.fetch(PRODUCT))
        self.assertEqual(t.location_status["observed"]["city"], CITY)
        t.stop()
        self.assertTrue(f.closed)

    def test_region_ttl_skips_redundant_probe(self):
        b, f = self.browser([ok(REGION), ok({}), ok({})])
        b.fetch(PRODUCT)
        b.fetch(PRODUCT)
        self.assertEqual(len(f.calls), 3)


class SafetyTests(unittest.TestCase):
    def test_snapshot_ttl_metadata_is_strict_and_bounded(self):
        good = {'cookies': [], 'imported_at': 900, 'valid_until': 1100}
        with patch.object(h.time, 'time', return_value=1000):
            self.assertEqual(self.cookies(good), [])
            for change in ({'valid_until': True}, {'valid_until': '1100'}, {'valid_until': float('nan')},
                           {'valid_until': 4501}, {'imported_at': 1031}, {'imported_at': None},
                           {'captured_at': 901}, {'user_agent': 'bad\r\nheader'}):
                with self.subTest(change=change), self.assertRaisesRegex(h.BrowserError, 'COOKIE_FILE_INVALID'):
                    self.cookies({**good, **change})
            for partial in ({'cookies': [], 'valid_until': 1100}, {'cookies': [], 'imported_at': 900}):
                with self.assertRaisesRegex(h.BrowserError, 'COOKIE_FILE_INVALID'):
                    self.cookies(partial)

    def test_deny_arbitrary_destinations_and_actions(self):
        cases = [
            ("http://www.ozon.ru/", "GET"),
            ("https://www.ozon.ru.evil.test/", "GET"),
            ("https://www.ozon.ru@evil.test/", "GET"),
            ("https://www.ozon.ru:443/api/composer-api.bx/page/json/v2?url=%2F", "GET"),
            (h.SITE + "/api/composer-api.bx/_action/addToCart", "POST"),
            (h.API + quote("/my/orderlist/", safe=""), "GET"),
            (h.API + quote("/modal/addressbook", safe=""), "GET"),
            (h.API + quote("https://evil.test/", safe=""), "GET"),
            (h.API + quote("//evil.test/", safe=""), "GET"),
            (h.API + quote("/search/?text=x&text=y", safe=""), "GET"),
            (h.API + quote("/search/?changeAddress=123", safe=""), "GET"),
            (PRODUCT + "&url=%2F", "GET"), (PRODUCT, "DELETE"),
        ]
        for url, method in cases:
            with self.subTest(url=url), self.assertRaises(h.BrowserError):
                h.validate_url(url, method)

    def test_allow_known_reads(self):
        for path in ("/", "/product/123/", "/product/123/reviews/?sort=published_at_desc",
                     "/search/?text=abc&page=2", "/modal/otherOffersFromSellers?product_id=123&sort=price",
                     "/modal/aspectsNew?from_sku=123&product_id=123"):
            h.validate_url(h.API + quote(path, safe=""), "GET")
        h.validate_url(h.SITE + "/api/composer-api.bx/_action/v2/pdpGetButtonTexts?product_id=123", "POST")
        h.validate_url(h.SITE + "/api/composer-api.bx/_action/rpGetCommentsByReviewUuid", "POST")

    def cookies(self, document):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "export.json"
            path.write_text(json.dumps(document), encoding="utf-8")
            return h.load_cookies(path)

    def test_cookie_domain_filter(self):
        with self.assertRaisesRegex(h.BrowserError, "COOKIE_DOMAIN_DENIED"):
            self.cookies([{"name": "a", "value": "SECRET", "domain": "mail.google.com"}])

    def test_cookie_expiry_and_host_scope(self):
        values = self.cookies({"cookies": [
            {"name": "expired", "value": "x", "domain": ".ozon.ru", "expires": 10},
            {"name": "session", "value": "x", "domain": "www.ozon.ru", "expires": -1},
        ]})
        self.assertEqual(len(values), 1)
        self.assertEqual(values[0].name, "session")
        self.assertFalse(values[0].domain_specified)
        self.assertTrue(values[0].secure)

    def test_cookie_newline_rejected(self):
        with self.assertRaises(h.BrowserError):
            self.cookies([{"name": "a", "value": "x\r\nINJECT", "domain": ".ozon.ru"}])

    def test_first_party_partition_metadata_is_preserved(self):
        value = {"name": "a", "value": "x", "domain": ".ozon.ru", "secure": True,
                 "partitionKey": {"topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": False}}
        cookie = self.cookies([value])[0]
        self.assertEqual(json.loads(cookie.get_nonstandard_attr("PartitionKey")), value["partitionKey"])

    def test_unsupported_partitions_are_rejected_even_when_expired(self):
        good = {"topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": False}
        for key in (None, {}, {"topLevelSite": "https://ozon.ru"},
                    {**good, "hasCrossSiteAncestor": 0}, {**good, "hasCrossSiteAncestor": True},
                    {**good, "topLevelSite": "https://example.com"}, {**good, "extra": True}):
            with self.subTest(key=key), self.assertRaisesRegex(h.BrowserError, "COOKIE_PARTITION_DENIED"):
                self.cookies([{"name": "a", "value": "x", "domain": ".ozon.ru", "secure": True,
                               "expires": 10, "partitionKey": key}])
        for secure in (False, None, 1):
            with self.subTest(secure=secure), self.assertRaisesRegex(h.BrowserError, "COOKIE_PARTITION_DENIED"):
                self.cookies([{"name": "a", "value": "x", "domain": ".ozon.ru", "secure": secure,
                               "partitionKey": good}])

    def test_cookie_identity_collisions_are_not_flattened(self):
        plain = {"name": "a", "value": "x", "domain": ".ozon.ru", "path": "/"}
        partitioned = {**plain, "domain": "ozon.ru", "secure": True,
                       "partitionKey": {"topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": False}}
        for second in (plain, partitioned, {**partitioned, "expires": 10}):
            with self.subTest(second=second), self.assertRaisesRegex(h.BrowserError, "COOKIE_IDENTITY_COLLISION"):
                self.cookies([plain, second])

    def test_invalid_json_export_redacted(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "cookies.json"
            path.write_text("SECRET-INVALID-JSON")
            with self.assertRaises(h.BrowserError) as err:
                h.load_cookies(path)
            self.assertNotIn("SECRET", str(err.exception))

    def test_code_does_not_import_browser_or_subprocess(self):
        tree = ast.parse((ROOT / "src/ozon_mcp/http_transport.py").read_text())
        names = []
        for n in ast.walk(tree):
            if isinstance(n, ast.Import):
                names.extend(a.name for a in n.names)
            elif isinstance(n, ast.ImportFrom):
                names.append(n.module or "")
        self.assertNotIn("playwright", names)
        self.assertNotIn("subprocess", names)

if __name__ == "__main__":
    unittest.main(verbosity=2)
