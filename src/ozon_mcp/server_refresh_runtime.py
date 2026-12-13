"""One short-lived headless browser on the MCP Linux host. No interactive UI or shopping."""

from __future__ import annotations

import asyncio
from functools import partial
import os
from pathlib import Path
import sys
import time
import weakref
from urllib.parse import urlsplit

from . import server_refresh as p
from .refresh_navigation import navigation_failure
from . import browser_refresh as desktop_policy
from .browser_capture import (
    cdp_cookies,
    cdp_wb_response,
    strict_json,
    wb_snapshot,
    wb_url,
    MAX_BODY,
)
from .store_sessions import HOSTS, SnapshotImportError, import_snapshot, read_private
from .server_refresh_guard import install_request_guard

# Re-export the existing helpers for callers of the former single-file runtime.
from .server_refresh_state import checked_origins, load_origins, save_origins, publish_wb


async def launch(config, *, supervised=False):
    if not sys.platform.startswith("linux"):
        raise p.ServerRefreshError("POLICY_DENIED")
    if os.geteuid() == 0:
        raise p.ServerRefreshError("ROOT_DENIED")
    if config["browser"] == "lightpanda":
        from .lightpanda_refresh import launch as launch_lightpanda

        return await launch_lightpanda(config, supervised=supervised)
    try:
        from playwright.async_api import async_playwright
    except ImportError:
        raise p.ServerRefreshError("DEPENDENCY_MISSING") from None
    driver = await async_playwright().start()
    try:
        browser = await driver.chromium.launch(**p.launch_options(config))
    except BaseException:
        await driver.stop()
        raise p.ServerRefreshError("BROWSER_START_FAILED") from None

    class OwnedBrowser:
        async def new_context(self, **kw):
            return await browser.new_context(**kw)

        async def close(self):
            try:
                await browser.close()
            finally:
                await driver.stop()

    return OwnedBrowser()


async def seed_context(context, page, cookies, *, browser="chromium"):
    session = await context.new_cdp_session(page)
    try:
        info = await session.send("Target.getTargetInfo")
        identity = info.get("targetInfo", {}).get("browserContextId")
        if browser == "lightpanda":
            # Lightpanda 1.0.4 returns the startup browser target without a
            # context ID here. Our disposable connection owns exactly one
            # context; reject ambiguity instead of selecting an arbitrary one.
            contexts = (await session.send("Target.getBrowserContexts")).get("browserContextIds")
            if not isinstance(contexts, list) or len(contexts) != 1:
                raise p.ServerRefreshError("POLICY_DENIED")
            identity = contexts[0]
        if not isinstance(identity, str) or not identity:
            raise p.ServerRefreshError("POLICY_DENIED")
        await session.send(
            "Storage.setCookies",
            {"browserContextId": identity, "cookies": p.cdp_seed_cookies(cookies)},
        )
        return identity
    finally:
        await session.detach()


async def interactive(page, job):
    u = urlsplit(page.url)
    if (
        u.scheme != "https"
        or u.netloc not in HOSTS[job["store"]]
        or any(
            x in u.path.lower() for x in ("showcaptcha", "captcha", "/login", "/signin", "/auth/")
        )
    ):
        return True
    title = (await page.title()).casefold()
    if any(
        x in title for x in ("access denied", "captcha", "доступ ограничен", "подтвердите, что")
    ):
        return True
    # Only visible controls: many stores keep a hidden login modal in every page.
    for selector in (
        'input[type="password"]',
        'iframe[src*="captcha"]',
        'input[autocomplete="one-time-code"]',
    ):
        if await page.locator(selector).first.is_visible():
            return True
    return False


async def refresh(c, j, *, launch=launch, observation_seconds=None, refresh_now=False):
    browser = None
    context = None
    guard = None
    pending = set()
    capture = None
    dispatched = False
    committed = False
    starts = weakref.WeakKeyDictionary()
    try:
        overall_deadline = time.monotonic() + c["timeout"] - 5
        seed = p.load_seed(c, j)
        if type(refresh_now) is not bool:
            raise p.ServerRefreshError("CONFIG_INVALID")
        if not seed["due"] and not refresh_now:
            return p.receipt(j, "NOT_DUE")
        lightpanda = c.get("browser") == "lightpanda"
        capabilities = frozenset()
        if lightpanda:
            from .lightpanda_refresh import verified_capabilities
            capabilities = verified_capabilities(c)
        compatible = {"cdp_cookie_header_exact", "reject_partitioned_cookie"} <= capabilities
        capture_mode = j.get("refresh_mode", "rotation") == "capture"
        if capture_mode and not compatible:
            raise p.ServerRefreshError("POLICY_DENIED")
        partition_jar = None
        if compatible and j["store"] in ("ozon", "ozon_fresh") and j["scope"] == "catalog":
            from .lightpanda_partition import FirstPartyPartitionJar
            # Fresh shares the same first-party Ozon catalog cookie destination.
            partition_jar = FirstPartyPartitionJar(dict(j, store="ozon"), seed["snapshot"]["cookies"])
        if lightpanda and partition_jar is None and any(
            "partitionKey" in row for row in seed["snapshot"]["cookies"]
        ):
            raise p.ServerRefreshError("COOKIE_PARTITION_DENIED")
        wb = j["store"] == "wildberries" and j["scope"] == "catalog"
        browser = await launch(c)
        origins = load_origins(c, j, seed["source_digest"])
        context = await browser.new_context(accept_downloads=False, service_workers="block")
        page = await context.new_page()

        async def captured_response(event, session, captured_at):
            nonlocal capture
            observed_capture = await cdp_wb_response(event, session, captured_at)
            if observed_capture is not None:
                capture = observed_capture

        guard = await install_request_guard(
            context,
            page,
            j,
            browser=c.get("browser", "chromium"),
            on_response=captured_response if lightpanda and wb else None,
            **({"wb_dest": seed["wb_dest"]} if lightpanda and wb else {}),
            **({"diagnostic_root": c["config_dir"]} if "config_dir" in c else {}),
            **({"partition_jar": partition_jar} if partition_jar is not None else {}),
            **({"capture_first_party": True} if capture_mode else {}),
        )
        if origins:
            # Restore only after interception is active, before adding seed
            # cookies: set_storage_state clears the existing cookie jar.
            await context.set_storage_state({"cookies": [], "origins": origins})
            await guard.rearm()
        browser_seed = (partition_jar.browser_seed() if partition_jar is not None
                        else seed["snapshot"]["cookies"])
        context_id = await seed_context(context, page, browser_seed, browser=c.get("browser", "chromium"))
        observed, _ = await cdp_cookies(context, page, context_id=context_id)
        p.check_browser_seed(browser_seed, observed)
        baseline = desktop_policy.cookie_rows(j, observed) if lightpanda else None
        if wb and not lightpanda:

            def started(request):
                if request.method == "GET" and wb_url(request.url):
                    starts[request] = time.time()

            async def received(response):
                nonlocal capture
                request = response.request
                if request not in starts or response.status != 200:
                    return
                try:
                    headers = await response.all_headers()
                    if "content-length" in headers and int(headers["content-length"]) > MAX_BODY:
                        return
                    capture = wb_snapshot(
                        request.url,
                        response.status,
                        headers.get("content-type", ""),
                        await request.all_headers(),
                        await response.body(),
                        starts[request],
                    )
                except Exception:
                    pass

            def response_seen(response):
                if not pending and response.request in starts:
                    task = asyncio.create_task(received(response))
                    pending.add(task)
                    task.add_done_callback(pending.discard)

            context.on("request", started)
            context.on("response", response_seen)
        remaining = overall_deadline - time.monotonic()
        if remaining <= 0:
            raise p.ServerRefreshError("BROWSER_TIMEOUT")
        guard.start_navigation()
        try:
            response = await page.goto(
                p.entry_url(j),
                wait_until="domcontentloaded",
                timeout=min(30000, int(remaining * 1000)),
            )
        except Exception:
            guard.check()
            raise
        await guard.drain()
        status = (
            guard.navigation_status()
            if lightpanda
            else (None if response is None else response.status)
        )
        failure = navigation_failure(status)
        if failure:
            raise p.ServerRefreshError(failure)
        duration = min(30, c["timeout"] / 2) if observation_seconds is None else observation_seconds
        deadline = min(time.monotonic() + duration, overall_deadline)
        while True:
            await guard.drain()
            if page.is_closed():
                raise p.ServerRefreshError("BROWSER_FAILED")
            if await interactive(page, j):
                raise p.ServerRefreshError("INTERACTIVE_AUTH_REQUIRED")
            if lightpanda or not wb:
                cookies, agent = await cdp_cookies(context, page, context_id=context_id)
            if lightpanda:
                current = desktop_policy.cookie_rows(j, cookies)
                if partition_jar is not None:
                    current = partition_jar.merge_browser(current)
                elif not compatible:
                    p.check_lightpanda_cookies(baseline, current)
            candidate = None
            if wb:
                if capture is not None:
                    # Never renew an old capture just because it was re-read from disk.
                    if time.time() - capture["captured_at"] > 60:
                        raise p.ServerRefreshError("WB_REQUEST_REQUIRED")
                    if lightpanda:
                        p.check_capture_cookies(capture, current)
                    candidate = capture
            else:
                snapshot = (dict(seed["snapshot"], cookies=current, captured_at=time.time(), user_agent=agent)
                            if compatible
                            else desktop_policy.cookie_snapshot(j, cookies, agent))
                witness = guard.catalog_witness() if capture_mode else None
                if capture_mode:
                    if witness is None or witness["url"] != page.url:
                        raise p.ServerRefreshError("LIVE_CAPTURE_REQUIRED")
                    snapshot["captured_at"] = witness["observed_at"]
                try:
                    candidate = p.check_candidate(j, seed, snapshot,
                                                  **({"capture_witness": witness} if capture_mode else {}))
                except p.ServerRefreshError as exc:
                    if str(exc) != "NO_CREDENTIAL_ROTATION":
                        raise
            if candidate is not None:
                # Snapshot only our origin storage; do not expose it in MCP results.
                state = await context.storage_state()
                await guard.drain()
                guard.check()
                dispatched = True
                own_digest = None
                if wb:
                    own_digest = publish_wb(c, j, seed, candidate)
                else:
                    import_snapshot(
                        candidate, Path(c["config_dir"]), expected_digest=seed["source_digest"]
                    )
                committed = True
                try:
                    current = read_private(seed["path"])
                    # Never attach pre-import localStorage to a later manual account import.
                    same = (
                        (p.digest(current) == own_digest)
                        if wb
                        else (
                            current.get("captured_at", current.get("imported_at"))
                            == candidate["captured_at"]
                            and current.get("cookies") == candidate["cookies"]
                        )
                    )
                    if same:
                        save_origins(c, j, state, p.digest(current))
                except Exception:
                    pass  # The credential commit succeeded; don't pretend to roll it back.
                return p.receipt(
                    j, "UPDATED_UNVERIFIED", imported=True, reload_required=j["scope"] == "catalog"
                )
            if time.monotonic() >= deadline:
                raise p.ServerRefreshError(
                    "WB_REQUEST_REQUIRED" if wb else "NO_CREDENTIAL_ROTATION"
                )
            await asyncio.sleep(min(1, max(0.001, deadline - time.monotonic())))
    except asyncio.CancelledError:
        raise
    except SnapshotImportError as exc:
        # The importer records whether a destination write was attempted. A
        # known lock/prewrite refusal must not latch an unknown outcome forever.
        if exc.imported is True:
            return p.receipt(
                j, "UPDATED_UNVERIFIED", imported=True, reload_required=j["scope"] == "catalog"
            )
        if exc.imported is None:
            return p.receipt(j, "IMPORT_OUTCOME_UNKNOWN", imported=None)
        code = "BUSY" if str(exc) == "SESSION_IMPORT_BUSY" else str(exc)
        return p.receipt(j, code if code in p.CODES else "POLICY_DENIED")
    except BaseException as exc:
        if guard is not None:
            try:
                guard.check()
            except p.ServerRefreshError as failure:
                exc = failure
        code = (
            str(exc)
            if isinstance(exc, (p.ServerRefreshError, p.AccountError)) and str(exc) in p.CODES
            else "BROWSER_FAILED"
        )
        if committed:
            return p.receipt(
                j, "UPDATED_UNVERIFIED", imported=True, reload_required=j["scope"] == "catalog"
            )
        if dispatched and code not in ("SOURCE_CHANGED", "WB_DESTINATION_CHANGED", "BUSY"):
            return p.receipt(j, "IMPORT_OUTCOME_UNKNOWN", imported=None)
        return p.receipt(j, code)
    finally:
        capture = None
        for task in tuple(pending):
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        page_stopped = context is None
        for resource in (context, browser):
            if resource:
                try:
                    await asyncio.wait_for(resource.close(), 5)
                except BaseException:
                    pass
                else:
                    page_stopped = True
        # Detaching CDP resumes requests on a surviving page. Keep interception
        # attached if both close operations failed; the worker supervisor still
        # owns and terminates that process group.
        if guard is not None and page_stopped:
            try:
                await asyncio.wait_for(guard.close(), 5)
            except BaseException:
                pass


def main():
    os.umask(0o077)
    try:
        raw = sys.stdin.buffer.read(65537)
        if len(raw) > 65536:
            raise ValueError
        data = strict_json(raw)
        if (not isinstance(data, dict) or not {"config", "job"} <= set(data)
                or set(data) - {"config", "job", "refresh_now"}
                or type(data.get("refresh_now", False)) is not bool):
            raise ValueError
        c = p.validate_config(data["config"])
        j = data["job"]
        if j not in c["jobs"]:
            raise ValueError

        async def bounded():
            try:
                return await asyncio.wait_for(
                    refresh(c, j, launch=partial(launch, supervised=True), refresh_now=data.get("refresh_now", False)), c["timeout"]
                )
            except asyncio.TimeoutError:
                return p.receipt(j, "IMPORT_OUTCOME_UNKNOWN", imported=None)

        print(p.canonical(p.validate_receipt(asyncio.run(bounded()), j)))
        return 0
    except Exception:
        return 2  # No browser/credential exceptions printed.


if __name__ == "__main__":
    raise SystemExit(main())
