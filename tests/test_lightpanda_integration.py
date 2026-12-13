"""Opt-in real Lightpanda contract; loopback HTTP and synthetic cookies only.

LOCALCART_LIGHTPANDA_BINARY=/absolute/path/lightpanda .venv/bin/python -m pytest \
    -q tests/test_lightpanda_integration.py
"""

import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import threading
import time
from urllib.parse import urlsplit

import pytest

from ozon_mcp import lightpanda_refresh as lightpanda
from ozon_mcp import server_refresh as policy
from ozon_mcp import server_refresh_runtime as runtime
from ozon_mcp.server_refresh_guard import install_request_guard

pytestmark = pytest.mark.skipif(
    not os.environ.get("LOCALCART_LIGHTPANDA_BINARY"),
    reason="opt in with LOCALCART_LIGHTPANDA_BINARY; no merchant requests",
)


def engine_settings(binary=None):
    settings = {"lightpanda_binary": binary or os.environ["LOCALCART_LIGHTPANDA_BINARY"]}
    if os.environ.get("LOCALCART_LIGHTPANDA_MANIFEST"):
        settings["lightpanda_manifest"] = os.environ["LOCALCART_LIGHTPANDA_MANIFEST"]
    return settings


@pytest.fixture
def local_site():
    observed = []
    received_http_only = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            observed.append((self.command, self.path))
            received_http_only.append("fixture_http=seeded" in self.headers.get("Cookie", ""))
            redirect = {"/redirect": "/forbidden", "/safe-redirect": "/allowed"}.get(self.path)
            if redirect is not None:
                self.send_response(302)
                self.send_header("Location", redirect)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self.path == "/wb?dest=-1":
                body = b'{"products":[]}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header(
                    "Set-Cookie", "fixture_http=rotated; Path=/; HttpOnly; SameSite=Lax"
                )
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            if self.path in ("/", "/renew-http-only"):
                self.send_header(
                    "Set-Cookie", "fixture_http=rotated; Path=/; HttpOnly; SameSite=Lax"
                )
            if self.path == "/":
                self.send_header("Set-Cookie", "fixture_removed=; Max-Age=0; Path=/")
            elif self.path == "/partitioned":
                self.send_header(
                    "Set-Cookie",
                    "fixture_partitioned=seeded; Path=/; Secure; SameSite=None; Partitioned",
                )
            body = b"""<!doctype html><title>ResiCart fixture</title>
                <input type="password" hidden><p>Local fixture</p>
                <script>
                document.cookie = 'fixture_js=rotated; Path=/; SameSite=Strict';
                localStorage.setItem('fixture-state', 'rotated');
                Promise.all([
                    fetch('/allowed'),
                    fetch('/forbidden').catch(() => null),
                    fetch('/allowed', {method: 'POST'}).catch(() => null)
                ]).then(() => document.body.dataset.ready = 'true');
                </script>"""
            if self.path != "/":
                body = b"<!doctype html><title>ResiCart empty fixture</title>"
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            observed.append((self.command, self.path))
            self.send_error(405)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://localhost:{server.server_port}", observed, received_http_only
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive(), "local fixture did not stop"


def cookie(name, *, domain="localhost", http_only=False, persistent=False, secure=False):
    return {
        "name": name,
        "value": "seeded",
        "domain": domain,
        "path": "/",
        "secure": secure,
        "httpOnly": http_only,
        "hostOnly": not domain.startswith("."),
        "sameSite": "lax",
        "session": not persistent,
        "expires": int(time.time()) + 3600 if persistent else None,
    }


async def close_owned(browser, context, guard=None):
    try:
        if context is not None:
            await asyncio.wait_for(context.close(), 5)
    finally:
        try:
            if guard is not None:
                await asyncio.wait_for(guard.close(), 5)
        finally:
            await asyncio.wait_for(browser.close(), 10)
    assert browser._proc.returncode is not None, "owned Lightpanda process was not reaped"


def test_real_lightpanda_cookie_route_and_isolation_contract(local_site):
    binary = os.environ["LOCALCART_LIGHTPANDA_BINARY"]
    assert Path(binary).is_absolute(), "LOCALCART_LIGHTPANDA_BINARY must be absolute"
    base, observed, received_http_only = local_site
    seeds = [
        cookie("fixture_http", http_only=True),
        cookie("fixture_persistent", domain=".localhost", http_only=True, persistent=True),
        cookie("fixture_secure", http_only=True, secure=True),
        cookie("fixture_js"),
        cookie("fixture_removed"),
    ]

    async def scenario():
        browser = await lightpanda.launch(engine_settings(binary))
        context = guard = None
        try:
            context = await browser.new_context(
                accept_downloads=False,
                service_workers="block",
            )
            blocked = []

            def allowed(_job, method, address):
                url = urlsplit(address)
                if (
                    method != "GET"
                    or f"{url.scheme}://{url.netloc}" != base
                    or url.path not in ("/", "/allowed")
                ):
                    blocked.append((method, url.path))
                    return False
                return True

            page = await context.new_page()
            guard = await install_request_guard(
                context, page, {}, browser="lightpanda", allowed=allowed
            )
            restored = {
                "origin": base,
                "localStorage": [
                    {"name": "fixture-state", "value": "seeded"},
                ],
            }
            await context.set_storage_state({"cookies": [], "origins": [restored]})
            assert observed == [] and blocked == [], "storage restore made a network request"
            assert restored in (await context.storage_state())["origins"]
            await guard.rearm()
            context_id = await runtime.seed_context(context, page, [], browser="lightpanda")
            cookies, agent = await runtime.cdp_cookies(context, page, context_id=context_id)
            assert cookies == []
            assert isinstance(agent, str) and agent
            assert (
                await runtime.seed_context(context, page, seeds, browser="lightpanda") == context_id
            )
            captured, _ = await runtime.cdp_cookies(context, page, context_id=context_id)
            policy.check_browser_seed(seeds, captured)
            initial = {item["name"]: item for item in captured}
            assert set(initial) == {item["name"] for item in seeds}
            for seed in seeds:
                saved = initial[seed["name"]]
                for key in ("value", "domain", "path", "secure", "httpOnly", "session"):
                    assert saved[key] == seed[key], (seed["name"], key)
                assert saved["expires"] == (-1 if seed["session"] else seed["expires"])
                assert saved["sameSite"] == "Lax"

            guard.start_navigation()
            await page.goto(base + "/", wait_until="domcontentloaded", timeout=10000)
            assert guard.navigation_status() == 200
            await page.wait_for_function("document.body.dataset.ready === 'true'", timeout=10000)
            assert await page.title() == "ResiCart fixture"
            assert not await page.locator('input[type="password"]').first.is_visible()
            await page.evaluate("document.querySelector('input').hidden = false")
            assert await page.locator('input[type="password"]').first.is_visible()
            assert not await page.locator('iframe[src*="captcha"]').first.is_visible()
            assert await page.evaluate("!document.cookie.includes('fixture_http=')")
            assert received_http_only[0], "HttpOnly seed did not reach the loopback server"
            assert set(blocked) == {("GET", "/forbidden"), ("POST", "/allowed")}
            assert observed == [("GET", "/"), ("GET", "/allowed")]

            # HttpOnly provenance is relied upon by the publication policy.
            await page.evaluate("""() => {
                document.cookie = 'fixture_http=forged; Path=/';
                document.cookie = 'fixture_http=; Max-Age=0; Path=/';
                document.cookie = 'fixture_forged=created; Path=/; HttpOnly; Secure; Partitioned';
            }""")
            await guard.drain()

            captured, _ = await runtime.cdp_cookies(context, page, context_id=context_id)
            updated = {item["name"]: item for item in captured}
            assert updated["fixture_http"]["value"] == "rotated"
            assert updated["fixture_http"]["httpOnly"] is True
            assert updated["fixture_http"]["session"] is True
            assert updated["fixture_js"]["value"] == "rotated"
            assert updated["fixture_js"]["sameSite"] == "Strict"
            assert updated["fixture_persistent"] == initial["fixture_persistent"]
            assert updated["fixture_secure"] == initial["fixture_secure"]
            assert "fixture_removed" not in updated
            assert "fixture_forged" not in updated
            state = await context.storage_state()
            assert {
                "origin": base,
                "localStorage": [
                    {"name": "fixture-state", "value": "rotated"},
                ],
            } in state["origins"]
        finally:
            await close_owned(browser, context, guard)

        # A separate process/connection must never inherit the previous cookies.
        browser = await lightpanda.launch(engine_settings(binary))
        context = None
        try:
            context = await browser.new_context(
                accept_downloads=False,
                service_workers="block",
            )
            page = await context.new_page()
            context_id = await runtime.seed_context(context, page, [], browser="lightpanda")
            captured, _ = await runtime.cdp_cookies(context, page, context_id=context_id)
            assert captured == []
            assert (await context.storage_state())["origins"] == []
        finally:
            await close_owned(browser, context)

    asyncio.run(asyncio.wait_for(scenario(), 45))


def test_real_lightpanda_checks_every_redirect_before_request(local_site):
    from playwright.async_api import Error

    base, observed, _ = local_site

    def allowed(_job, method, url):
        parsed = urlsplit(url)
        return (
            method == "GET"
            and f"{parsed.scheme}://{parsed.netloc}" == base
            and parsed.path in ("/redirect", "/safe-redirect", "/allowed")
        )

    async def scenario():
        browser = await lightpanda.launch(
            engine_settings()
        )
        context = guard = None
        try:
            context = await browser.new_context(accept_downloads=False, service_workers="block")
            page = await context.new_page()
            guard = await install_request_guard(
                context, page, {}, browser="lightpanda", allowed=allowed
            )
            guard.start_navigation()
            with pytest.raises(Error):
                await page.goto(base + "/redirect", timeout=5000)
            assert observed == [("GET", "/redirect")], "forbidden redirect left the browser"
            guard.start_navigation()
            await page.goto(base + "/safe-redirect", timeout=5000)
            await guard.drain()
            assert guard.navigation_status() == 200
            assert page.url == base + "/allowed"
            assert observed == [
                ("GET", "/redirect"),
                ("GET", "/safe-redirect"),
                ("GET", "/allowed"),
            ]
            extra = await context.new_page()
            with pytest.raises(Error):
                await extra.goto(base + "/safe-redirect", timeout=5000)
            await extra.close()
            assert observed == [
                ("GET", "/redirect"),
                ("GET", "/safe-redirect"),
                ("GET", "/allowed"),
            ]
            guard.start_navigation()
            with pytest.raises(Error):
                await page.goto(base + "/redirect", timeout=5000)
            assert observed[-1] == ("GET", "/redirect")
            assert ("GET", "/forbidden") not in observed
            guard.check()
        finally:
            await close_owned(browser, context, guard)

    asyncio.run(asyncio.wait_for(scenario(), 30))


def test_real_lightpanda_refuses_new_partitioned_cookie(local_site):
    from playwright.async_api import Error

    base, observed, _ = local_site

    async def scenario():
        browser = await lightpanda.launch(
            engine_settings()
        )
        context = guard = None
        try:
            context = await browser.new_context(accept_downloads=False, service_workers="block")
            page = await context.new_page()
            guard = await install_request_guard(
                context,
                page,
                {},
                browser="lightpanda",
                allowed=lambda _job, method, url: method == "GET" and url == base + "/partitioned",
            )
            with pytest.raises(Error):
                await page.goto(base + "/partitioned", timeout=5000)
            with pytest.raises(policy.ServerRefreshError, match="^COOKIE_PARTITION_DENIED$"):
                guard.check()
            assert observed == [("GET", "/partitioned")]
        finally:
            await close_owned(browser, context, guard)

    asyncio.run(asyncio.wait_for(scenario(), 30))


def test_real_lightpanda_cdp_cookie_header_matches_engine_contract(local_site):
    from ozon_mcp.browser_capture import cdp_wb_response

    base, observed, received_http_only = local_site
    captures = []

    async def capture(event, session, started_at):
        # Only the validator's logical URL changes. Actual traffic stays on
        # this loopback fixture, and Fetch.getResponseBody uses its real ID.
        request = {
            **event["request"],
            "url": "https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search?dest=-1",
        }
        captures.append(await cdp_wb_response({**event, "request": request}, session, started_at))

    async def scenario():
        browser = await lightpanda.launch(
            engine_settings()
        )
        context = guard = None
        try:
            context = await browser.new_context(accept_downloads=False, service_workers="block")
            page = await context.new_page()
            guard = await install_request_guard(
                context,
                page,
                {},
                browser="lightpanda",
                on_response=capture,
                allowed=lambda _job, method, url: method == "GET" and url == base + "/wb?dest=-1",
            )
            context_id = await runtime.seed_context(
                context,
                page,
                [cookie("fixture_http", http_only=True)],
                browser="lightpanda",
            )
            before = time.time()
            guard.start_navigation()
            await page.goto(base + "/wb?dest=-1", timeout=5000)
            await guard.drain()
            assert guard.navigation_status() == 200
            assert len(captures) == 1 and captures[0] is not None
            captured = captures[0]
            if "cdp_cookie_header_exact" in lightpanda.verified_capabilities(engine_settings()):
                assert captured["headers"]["cookie"] == "fixture_http=seeded"
                policy.check_capture_cookies(captured, [cookie("fixture_http", http_only=True)])
            else:
                # Keep the stock 1.0.4 defect visible; never reconstruct credentials.
                assert captured["headers"]["cookie"] == "fixture_http=seede"
                with pytest.raises(policy.ServerRefreshError, match="^POLICY_DENIED$"):
                    policy.check_capture_cookies(captured, [cookie("fixture_http", http_only=True)])
            assert before <= captured["captured_at"] <= time.time()
            current, _ = await runtime.cdp_cookies(context, page, context_id=context_id)
            assert current[0]["value"] == "rotated"
            assert observed == [("GET", "/wb?dest=-1")] and received_http_only == [True]
        finally:
            await close_owned(browser, context, guard)

    asyncio.run(asyncio.wait_for(scenario(), 30))


@pytest.mark.parametrize(
    "path,code",
    [
        ("/renew-http-only", "UPDATED_UNVERIFIED"),
        ("/", "POLICY_DENIED"),
        ("/partitioned", "COOKIE_PARTITION_DENIED"),
    ],
)
def test_real_lightpanda_refresh_commit_and_refusal(local_site, tmp_path, monkeypatch, path, code):
    from ozon_mcp import store_sessions
    from test_server_refresh import config, job

    base, observed, _ = local_site
    # Explicit test-only store substitution: production merchant policy and
    # real credentials are never used by this local integration fixture.
    monkeypatch.setitem(store_sessions.HOSTS, "ozon", ("localhost",))
    selected = job()
    selected["renew_cookie_names"] = ["fixture_http"]
    raw_config = config(tmp_path, [selected])
    raw_config.update(
        browser="lightpanda",
        timeout=30,
        **engine_settings(),
    )
    settings = policy.validate_config(raw_config)
    if path == "/" and "reject_partitioned_cookie" in lightpanda.verified_capabilities(settings):
        code = "UPDATED_UNVERIFIED"  # Patched engine can safely retain normal JS cookie changes.
    captured_at = time.time() - 3500
    source = policy.source_path(Path(settings["config_dir"]), selected)
    original = {
        "store": "ozon",
        "cookies": [cookie("fixture_http", http_only=True)],
        "imported_at": captured_at,
        "valid_until": captured_at + 3600,
    }
    store_sessions.save_private(source, original)
    before = source.read_bytes()
    launched = []

    async def launch(settings):
        browser = await lightpanda.launch(settings)
        launched.append(browser)
        return browser

    async def install(context, page, selected, **options):
        return await install_request_guard(
            context,
            page,
            selected,
            **options,
            allowed=lambda _job, method, url: method == "GET" and url == base + path,
        )

    async def local_interactive(page, _job):
        # Keep actual title/selector behavior; only HTTPS/merchant host matching
        # is replaced for this HTTP loopback page.
        assert page.url == base + path
        assert await page.title() in ("ResiCart fixture", "ResiCart empty fixture")
        return await page.locator('input[type="password"]').first.is_visible()

    monkeypatch.setattr(policy, "entry_url", lambda _job: base + path)
    monkeypatch.setattr(runtime, "install_request_guard", install)
    monkeypatch.setattr(runtime, "interactive", local_interactive)
    result = asyncio.run(
        asyncio.wait_for(
            runtime.refresh(settings, selected, launch=launch, observation_seconds=0.1),
            30,
        )
    )
    assert result["code"] == code
    assert len(launched) == 1 and launched[0]._proc.returncode is not None
    assert observed == [("GET", path)]
    if code == "UPDATED_UNVERIFIED":
        assert result["imported"] is True and not result["live_http_verified"]
        assert store_sessions.read_private(source)["cookies"][0]["value"] == "rotated"
        assert store_sessions.read_private(source.with_name(source.name + ".previous")) == original
    else:
        assert result["imported"] is False
        assert source.read_bytes() == before
        assert not source.with_name(source.name + ".previous").exists()
