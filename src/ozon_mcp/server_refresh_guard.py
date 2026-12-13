"""Fail-closed request boundary for one disposable server-refresh page.

Playwright automatically continues redirects after its first route callback.
Lightpanda therefore needs an owned CDP Fetch handler which checks every hop.
The context or owned browser must be stopped before this guard is detached:
detaching from a live page could release requests which have not passed policy.
"""

from __future__ import annotations

import asyncio
import time
from urllib.parse import urlsplit

from . import server_refresh as policy
from . import diagnostics
from .server_refresh_wb_destination import request_destination

MAX_PENDING = 64
MAX_REQUEST_TIMES = 128
COMMAND_TIMEOUT = 3
BLOCKED_RESOURCES = frozenset(("image", "media", "font"))


def partitioned_header(headers):
    """Inspect attributes, never retain or log cookie/header values."""
    if not isinstance(headers, list):
        raise ValueError
    for header in headers:
        if not isinstance(header, dict):
            raise ValueError
        name, value = header.get("name"), header.get("value")
        if not isinstance(name, str) or not isinstance(value, str):
            raise ValueError
        if name.casefold() == "set-cookie":
            if any(
                part.strip().split("=", 1)[0].strip().casefold() == "partitioned"
                for part in value.split(";")[1:]
            ):
                return True
    return False


class RequestGuard:
    def __init__(self, context, page, job, browser, allowed, on_response=None, partition_jar=None,
                 capture_first_party=False, wb_dest=None, diagnostic_root=None):
        self.context = context
        self.page = page
        self.job = job
        self.browser = browser
        self.allowed = allowed
        self.on_response = on_response
        self.partition_jar = partition_jar
        self.capture_first_party = capture_first_party
        self.wb_dest = wb_dest
        self.diagnostic_root = diagnostic_root
        self._catalog_witness = None
        self.failure = None
        self.session = None
        self.frame_id = None
        self.closed = False
        self.pending = set()
        self.shutdown_task = None
        self.requests = {}
        self._navigation_status = None

    def check(self):
        if self.failure is not None:
            raise policy.ServerRefreshError(self.failure)

    def start_navigation(self):
        self.check()
        self._navigation_status = None
        self._catalog_witness = None

    def catalog_witness(self):
        self.check()
        return dict(self._catalog_witness) if self._catalog_witness is not None else None

    def navigation_status(self):
        self.check()
        return self._navigation_status

    async def drain(self):
        """Settle already intercepted responses before examining or publishing cookies."""
        deadline = time.monotonic() + COMMAND_TIMEOUT
        try:
            while self.pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise asyncio.TimeoutError
                await asyncio.wait_for(
                    asyncio.gather(*tuple(self.pending), return_exceptions=True),
                    remaining,
                )
            self.check()
        except asyncio.TimeoutError:
            self._stop()
            self.check()

    def _stop(self):
        if self.failure is None:
            self.failure = "BROWSER_FAILED"
        if self.shutdown_task is None and not self.closed:
            self.shutdown_task = asyncio.create_task(self._close_context())

    async def _close_context(self):
        try:
            await asyncio.wait_for(self.context.close(), COMMAND_TIMEOUT)
        except Exception:
            pass  # Pending Fetch requests stay paused; the owner also kills its child.

    async def route_request(self, route):
        try:
            request = route.request
            permit = (
                self.failure is None
                and not self.closed
                and request.frame.page is self.page
                and request.resource_type not in BLOCKED_RESOURCES
                and self.allowed(self.job, request.method, request.url)
            )
        except Exception:
            permit = False
            self._stop()
        try:
            if permit:
                await route.continue_()
            else:
                await route.abort()
        except Exception:
            self._stop()

    async def rearm(self):
        """Restore primary Fetch ownership after Playwright's storage-state pages."""
        self.check()
        if self.closed:
            raise policy.ServerRefreshError("BROWSER_FAILED")
        if self.browser != "lightpanda":
            return
        if self.session is None:
            self.session = await self.context.new_cdp_session(self.page)
            self.session.on("Fetch.requestPaused", self.request_paused)
        tree = await asyncio.wait_for(self.session.send("Page.getFrameTree"), COMMAND_TIMEOUT)
        self.frame_id = tree.get("frameTree", {}).get("frame", {}).get("id")
        if not isinstance(self.frame_id, str) or not self.frame_id:
            raise policy.ServerRefreshError("POLICY_DENIED")
        await asyncio.wait_for(
            self.session.send(
                "Fetch.enable",
                {
                    "patterns": [
                        {"urlPattern": "*", "requestStage": "Request"},
                        {"urlPattern": "*", "requestStage": "Response"},
                    ]
                },
            ),
            COMMAND_TIMEOUT,
        )

    def request_paused(self, event):
        if self.closed:
            return
        if len(self.pending) >= MAX_PENDING:
            self._stop()
            return
        task = asyncio.create_task(self._handle_paused(event))
        self.pending.add(task)
        task.add_done_callback(self.pending.discard)

    async def _handle_paused(self, event):
        try:
            identity = event.get("requestId")
            if not isinstance(identity, str) or not identity:
                raise ValueError
            request = event.get("request", {})
            response = "responseStatusCode" in event or "responseErrorReason" in event
            document = (
                event.get("resourceType", "").casefold() == "document"
                and event.get("frameId") == self.frame_id
            )
            request_key = event.get("networkId", identity)
            if not isinstance(request_key, str) or not request_key:
                raise ValueError
            original = self.requests.pop(request_key, None) if response else None
            if document and not response:
                self._navigation_status = None
                self._catalog_witness = None
            permit = (
                self.failure is None
                and not self.closed
                and event.get("frameId") == self.frame_id
                and isinstance(request, dict)
                and isinstance(event.get("resourceType"), str)
                and event["resourceType"].casefold() not in BLOCKED_RESOURCES
                and self.allowed(self.job, request.get("method"), request.get("url"))
            )
            if response and partitioned_header(event.get("responseHeaders", [])):
                if self.partition_jar is None:
                    diagnostics.partitioned_cookie_refused(
                        event.get("responseHeaders", []), request.get("url"), self.job.get("store"),
                        permit, root=self.diagnostic_root)
                    self.failure = "COOKIE_PARTITION_DENIED"
                    permit = False
                elif permit:
                    try:
                        self.partition_jar.observe_response(event.get("responseHeaders", []), request.get("url"))
                    except policy.ServerRefreshError as exc:
                        if str(exc) == "COOKIE_PARTITION_DENIED":
                            diagnostics.partitioned_cookie_refused(
                                event.get("responseHeaders", []), request.get("url"), self.job.get("store"),
                                permit, root=self.diagnostic_root)
                        raise
            headers = None
            effective_url = request.get("url")
            if permit and not response:
                effective_url = request_destination(self.job, request, self.wb_dest)
                if not self.allowed(self.job, request.get("method"), effective_url):
                    raise policy.ServerRefreshError("POLICY_DENIED")
                if self.partition_jar is not None:
                    headers = self.partition_jar.request_headers(request.get("headers", {}), request.get("url"))
                if len(self.requests) >= MAX_REQUEST_TIMES:
                    self.requests.pop(next(iter(self.requests)))
                captured_request = dict(request)
                captured_request["url"] = effective_url
                if isinstance(request.get("headers"), dict):
                    captured_request["headers"] = dict(request["headers"])
                if headers is not None:
                    captured_request["headers"] = {h["name"]: h["value"] for h in headers}
                self.requests[request_key] = (time.time(), captured_request)
            if permit and response:
                if document:
                    status = event.get("responseStatusCode")
                    self._navigation_status = (
                        status if type(status) is int and 100 <= status <= 599 else None
                    )
                    if (self.capture_first_party and status == 200 and original is not None
                            and request.get("method") == "GET"
                            and urlsplit(request.get("url", "")).hostname in policy.HOSTS[self.job["store"]]):
                        sent_headers = original[1].get("headers", {})
                        cookie_headers = [v for k, v in sent_headers.items() if k.casefold() == "cookie"]
                        if len(cookie_headers) != 1:
                            raise policy.ServerRefreshError("LIVE_CAPTURE_REQUIRED")
                        self._catalog_witness = {"url": request["url"], "method": "GET", "status": 200,
                                                 "observed_at": time.time(), "cookie_header": cookie_headers[0]}
                if self.on_response is not None and original is not None:
                    # Lightpanda rebuilds response-stage request headers from
                    # its current jar. Preserve the headers actually sent.
                    started_at, captured_request = original
                    await self.on_response(
                        {**event, "request": captured_request}, self.session, started_at
                    )
                if self.failure is not None:
                    permit = False
            params = {"requestId": identity}
            if permit:
                method = "Fetch.continueResponse" if response else "Fetch.continueRequest"
                if not response and effective_url != request.get("url"):
                    params["url"] = effective_url
                if headers is not None:
                    params["headers"] = headers
            else:
                method = "Fetch.failRequest"
                params["errorReason"] = "BlockedByClient"
            await asyncio.wait_for(self.session.send(method, params), COMMAND_TIMEOUT)
        except asyncio.CancelledError:
            raise
        except policy.ServerRefreshError as exc:
            self.failure = str(exc) if str(exc) in policy.CODES else "POLICY_DENIED"
            self._stop()
        except Exception:
            # Never resume a request after malformed data, an uncertain command
            # outcome, or an exception in the allowlist callback.
            self._stop()

    async def close(self):
        if self.closed:
            return
        self.closed = True
        if self.session is not None:
            self.session.remove_listener("Fetch.requestPaused", self.request_paused)
        tasks = tuple(self.pending)
        if self.shutdown_task is not None:
            tasks += (self.shutdown_task,)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), COMMAND_TIMEOUT)
        if self.session is not None:
            try:
                await asyncio.wait_for(self.session.detach(), COMMAND_TIMEOUT)
            except Exception:
                pass  # Closing the context already detaches its sessions.


async def install_request_guard(
    context, page, job, *, browser="chromium", allowed=policy.request_allowed, on_response=None,
    partition_jar=None,
    capture_first_party=False,
    wb_dest=None,
    diagnostic_root=None,
):
    guard = RequestGuard(context, page, job, browser, allowed, on_response, partition_jar, capture_first_party, wb_dest, diagnostic_root)
    await context.route("**/*", guard.route_request)
    await guard.rearm()
    return guard
