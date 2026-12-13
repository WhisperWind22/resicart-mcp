"""Offline failure-boundary checks for the real-CDP-tested request guard."""

import asyncio

import pytest

from ozon_mcp import server_refresh as policy
from ozon_mcp import server_refresh_guard as guard_module


class Session:
    def __init__(self):
        self.sent = []
        self.handler = None
        self.fail_method = None

    async def send(self, method, params=None):
        self.sent.append((method, params))
        if method == self.fail_method:
            raise RuntimeError("fixture-private-header")
        if method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "owned-frame"}}}
        return {}

    def on(self, _event, handler):
        self.handler = handler

    def remove_listener(self, _event, handler):
        assert self.handler == handler
        self.handler = None

    async def detach(self):
        self.sent.append(("detach", None))


class Context:
    def __init__(self):
        self.session = Session()
        self.closed = False

    async def route(self, _pattern, handler):
        self.route_handler = handler

    async def new_cdp_session(self, _page):
        return self.session

    async def close(self):
        self.closed = True


def event(path="/allowed", *, frame="owned-frame", response=False, headers=None):
    result = {
        "requestId": "fixture-request",
        "networkId": "fixture-network",
        "frameId": frame,
        "resourceType": "Document",
        "request": {
            "method": "GET",
            "url": "https://fixture.test" + path,
            "headers": {"Cookie": "fixture_cookie=before"},
        },
    }
    if response:
        result.update(responseStatusCode=200, responseHeaders=headers or [])
    return result


@pytest.mark.parametrize(
    "value,expected",
    [
        ("session=value; Secure; Partitioned", True),
        ("session=value; pArTiTiOnEd = ignored", True),
        ("Partitioned=value; Secure; HttpOnly", False),
        ("session=Partitioned; HttpOnly", False),
    ],
)
def test_partition_attribute_is_distinct_from_cookie_name_and_value(value, expected):
    assert guard_module.partitioned_header([{"name": "Set-Cookie", "value": value}]) is expected


def test_raw_response_keeps_request_headers_and_refuses_other_frames():
    async def scenario():
        context = Context()
        captures = []

        async def capture(observed, _session, started_at):
            captures.append((observed["request"]["headers"]["Cookie"], started_at))

        guard = await guard_module.install_request_guard(
            context,
            object(),
            {},
            browser="lightpanda",
            allowed=lambda _job, method, url: method == "GET" and url.endswith("/allowed"),
            on_response=capture,
        )
        try:
            guard.start_navigation()
            context.session.handler(event())
            await guard.drain()
            response = event(response=True)
            response["request"]["headers"]["Cookie"] = "fixture_cookie=after"
            context.session.handler(response)
            await guard.drain()
            assert captures[0][0] == "fixture_cookie=before" and captures[0][1] > 0
            assert guard.navigation_status() == 200
            context.session.handler(event(frame="unowned-frame"))
            await guard.drain()
            assert context.session.sent[-1][0] == "Fetch.failRequest"
            context.session.handler(event(path="/forbidden"))
            await guard.drain()
            assert context.session.sent[-1][0] == "Fetch.failRequest"
        finally:
            await context.close()
            await guard.close()
        assert not any(method == "Fetch.disable" for method, _params in context.session.sent)

    asyncio.run(scenario())


def test_partitioned_response_never_reaches_capture_callback():
    async def scenario():
        context = Context()
        captures = []

        async def capture(*args):
            captures.append(args)

        guard = await guard_module.install_request_guard(
            context,
            object(),
            {},
            browser="lightpanda",
            allowed=lambda *_: True,
            on_response=capture,
        )
        try:
            context.session.handler(event())
            await guard.drain()
            context.session.handler(
                event(
                    response=True,
                    headers=[
                        {"name": "Set-Cookie", "value": "fixture=value; HttpOnly; Partitioned"},
                    ],
                )
            )
            with pytest.raises(policy.ServerRefreshError, match="^COOKIE_PARTITION_DENIED$"):
                await guard.drain()
            assert captures == []
            assert context.session.sent[-1][0] == "Fetch.failRequest"
        finally:
            await context.close()
            await guard.close()

    asyncio.run(scenario())


def test_cdp_error_stops_context_and_reports_only_fixed_code():
    async def scenario():
        context = Context()
        guard = await guard_module.install_request_guard(
            context,
            object(),
            {},
            browser="lightpanda",
            allowed=lambda *_: True,
        )
        try:
            context.session.fail_method = "Fetch.continueRequest"
            context.session.handler(event())
            with pytest.raises(policy.ServerRefreshError, match="^BROWSER_FAILED$"):
                await guard.drain()
            await guard.shutdown_task
            assert context.closed
        finally:
            await context.close()
            await guard.close()

    asyncio.run(scenario())


def test_event_flood_is_bounded_and_stops_context():
    async def scenario():
        context = Context()
        guard = await guard_module.install_request_guard(
            context,
            object(),
            {},
            browser="lightpanda",
            allowed=lambda *_: True,
        )
        try:
            for _ in range(guard_module.MAX_PENDING + 1):
                context.session.handler(event())
            assert len(guard.pending) == guard_module.MAX_PENDING
            with pytest.raises(policy.ServerRefreshError, match="^BROWSER_FAILED$"):
                await guard.drain()
            await guard.shutdown_task
            assert context.closed
        finally:
            await context.close()
            await guard.close()

    asyncio.run(scenario())


def test_partition_compatibility_uses_sent_headers_and_observes_each_response():
    class Jar:
        def __init__(self): self.urls = []; self.responses = []
        def request_headers(self, headers, url):
            self.urls.append(url)
            return [{'name': 'Cookie', 'value': headers['Cookie'] + '; scoped_fixture=partitioned'}]
        def observe_response(self, headers, url): self.responses.append((headers, url))
    async def scenario():
        context = Context(); jar = Jar(); captured = []
        async def capture(value, *_): captured.append(value['request']['headers']['Cookie'])
        guard = await guard_module.install_request_guard(context, object(), {}, browser='lightpanda',
            allowed=lambda *_: True, on_response=capture, partition_jar=jar)
        try:
            context.session.handler(event()); await guard.drain()
            assert context.session.sent[-1] == ('Fetch.continueRequest', {
                'requestId': 'fixture-request', 'headers': [{'name': 'Cookie',
                    'value': 'fixture_cookie=before; scoped_fixture=partitioned'}]})
            response = event(response=True, headers=[{'name': 'Set-Cookie',
                'value': 'scoped_fixture=rotated; Secure; HttpOnly; Partitioned'}])
            context.session.handler(response); await guard.drain()
            assert captured == ['fixture_cookie=before; scoped_fixture=partitioned']
            assert jar.urls == ['https://fixture.test/allowed']
            assert jar.responses == [(response['responseHeaders'], 'https://fixture.test/allowed')]
            assert context.session.sent[-1][0] == 'Fetch.continueResponse'
        finally:
            await context.close(); await guard.close()
    asyncio.run(scenario())


def test_partition_compatibility_failure_closes_without_releasing_request():
    class Jar:
        def request_headers(self, *_): raise policy.ServerRefreshError('COOKIE_PARTITION_DENIED')
    async def scenario():
        context = Context()
        guard = await guard_module.install_request_guard(context, object(), {}, browser='lightpanda',
            allowed=lambda *_: True, partition_jar=Jar())
        context.session.handler(event())
        with pytest.raises(policy.ServerRefreshError, match='^COOKIE_PARTITION_DENIED$'):
            await guard.drain()
        await asyncio.sleep(0)
        assert context.closed
        assert not any(method == 'Fetch.continueRequest' for method, _ in context.session.sent)
        await guard.close()
    asyncio.run(scenario())
