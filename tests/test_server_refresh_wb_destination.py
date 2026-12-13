"""Saved destination affects the actual paused request, never response labels."""

import asyncio
import os
from urllib.parse import urlsplit

import pytest

from ozon_mcp import server_refresh as policy
from ozon_mcp import server_refresh_wb_destination as destination
from ozon_mcp.server_refresh_guard import install_request_guard
from test_server_refresh_guard import Context, event

JOB = {"store": "wildberries", "scope": "catalog"}
PATH = "/__internal/u-search/exactmatch/ru/common/v18/search"
BASE = "https://www.wildberries.ru" + PATH


def test_saved_destination_preserves_other_query_bytes():
    before = BASE + "?query=a%20b&dest=-1&x=%2F&x=2"
    assert destination.request_destination(JOB, {"method": "GET", "url": before}, "-2,3") == (
        BASE + "?query=a%20b&dest=-2,3&x=%2F&x=2")


@pytest.mark.parametrize("saved", ["bad", "", 4])
def test_invalid_saved_destination_refused(saved):
    with pytest.raises(policy.ServerRefreshError, match="WB_DESTINATION_CHANGED"):
        destination.request_destination(JOB, {"method": "GET", "url": BASE + "?dest=-1"}, saved)


def test_matching_destination_does_not_normalize_query():
    url = BASE + "?%64est=-2%2C3&query=a+b"
    assert destination.request_destination(JOB, {"method": "GET", "url": url}, "-2,3") == url


@pytest.mark.parametrize("query", ["x=1", "dest=", "dest=no", "dest=-1&dest=-2",
                                  "dest=-1&%64est=-2", "dest=-1%0A", "dest"])
def test_missing_duplicate_or_malformed_destination_refused(query):
    with pytest.raises(policy.ServerRefreshError, match="WB_DESTINATION_CHANGED"):
        destination.request_destination(JOB, {"method": "GET", "url": BASE + "?" + query}, "-2")


@pytest.mark.parametrize("job,method,url", [
    ({"store": "ozon", "scope": "catalog"}, "GET", BASE + "?dest=-1"),
    (JOB, "POST", BASE + "?dest=-1"),
    (JOB, "GET", "https://evil.test" + PATH + "?dest=-1"),
    (JOB, "GET", "https://www.wildberries.ru/other?dest=-1"),
])
def test_override_is_narrow(job, method, url):
    assert destination.request_destination(job, {"method": method, "url": url}, "-2") == url


def test_guard_sends_and_captures_effective_url_with_original_credentials():
    async def scenario():
        context = Context()
        captures = []

        async def captured(observed, _session, _time):
            captures.append(observed["request"])

        guard = await install_request_guard(context, object(), JOB, browser="lightpanda",
                                            wb_dest="-2", on_response=captured)
        try:
            request = event()
            request["resourceType"] = "Fetch"
            request["request"].update(url=BASE + "?dest=-1&query=a%20b",
                                     headers={"Cookie": "synthetic=before", "Authorization": "synthetic"})
            await guard._handle_paused(request)
            effective = BASE + "?dest=-2&query=a%20b"
            assert context.session.sent[-1] == ("Fetch.continueRequest", {
                "requestId": "fixture-request", "url": effective})
            response = {**request, "responseStatusCode": 200, "responseHeaders": []}
            response["request"] = {**request["request"], "url": effective,
                                   "headers": {"Cookie": "synthetic=rotated"}}
            await guard._handle_paused(response)
            assert captures == [{**request["request"], "url": effective}]
        finally:
            await context.close()
            await guard.close()
    asyncio.run(scenario())


def test_guard_never_sends_malformed_or_newly_forbidden_destination():
    async def scenario(query, allowed, failure):
        context = Context()
        guard = await install_request_guard(context, object(), JOB, browser="lightpanda",
                                            wb_dest="-2", allowed=allowed)
        try:
            request = event()
            request["request"]["url"] = BASE + query
            await guard._handle_paused(request)
            assert guard.failure == failure
            assert not any(method == "Fetch.continueRequest" for method, _ in context.session.sent)
        finally:
            await context.close()
            await guard.close()
    asyncio.run(scenario("?query=x", lambda *_: True, "WB_DESTINATION_CHANGED"))
    asyncio.run(scenario("?dest=-1", lambda _job, _method, url: "dest=-1" in url, "POLICY_DENIED"))


@pytest.mark.skipif(not os.environ.get("LOCALCART_LIGHTPANDA_BINARY"), reason="real loopback opt-in")
def test_real_lightpanda_destination_is_rewritten_on_wire(monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    from ozon_mcp import lightpanda_refresh as lightpanda

    observed, captured = [], []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            observed.append((self.path, self.headers.get("Cookie"), self.headers.get("Authorization")))
            body = b'{"products":[]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://localhost:{server.server_port}"
    # Only this fixture replaces the production exact HTTPS host matcher.
    monkeypatch.setattr(destination, "wb_url", lambda url: urlsplit(url).path == PATH
                        and url.startswith(base + "/"))

    async def scenario():
        browser = await lightpanda.launch({"lightpanda_binary": os.environ["LOCALCART_LIGHTPANDA_BINARY"]})
        context = guard = None
        try:
            context = await browser.new_context(accept_downloads=False, service_workers="block")
            page = await context.new_page()

            async def response(event, _session, _time):
                captured.append(event["request"])

            guard = await install_request_guard(context, page, JOB, browser="lightpanda", wb_dest="-2",
                allowed=lambda _job, method, url: method == "GET" and url.startswith(base + "/"),
                on_response=response)
            await context.set_storage_state({"cookies": [{"name": "synthetic", "value": "before",
                "domain": "localhost", "path": "/", "secure": False, "httpOnly": True,
                "sameSite": "Lax", "expires": -1}], "origins": []})
            await guard.rearm()
            await guard.session.send("Network.setExtraHTTPHeaders", {"headers": {"Authorization": "synthetic"}})
            await page.goto(base + PATH + "?dest=-1&query=a%20b", wait_until="domcontentloaded", timeout=10000)
            await guard.drain()
            assert observed == [(PATH + "?dest=-2&query=a%20b", "synthetic=before", "synthetic")]
            assert captured[0]["url"] == base + observed[0][0]
            assert captured[0]["headers"]["Cookie"] == observed[0][1]
            assert {k.lower(): v for k, v in captured[0]["headers"].items()}["authorization"] == observed[0][2]
        finally:
            if context is not None:
                await context.close()
            if guard is not None:
                await guard.close()
            await browser.close()
            assert browser._proc.returncode is not None
    try:
        asyncio.run(scenario())
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()
