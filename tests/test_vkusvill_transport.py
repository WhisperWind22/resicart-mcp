"""Exercise the real MCP and HTTP clients against an in-memory storefront."""

import asyncio
import json
import logging

import anyio
import httpx2
import pytest

from ozon_mcp import vkusvill_transport as transport

_ENDPOINT = "https://mcp.vkusvill.ru/mcp"
_SEARCH = "vkusvill_products_search"
_DETAILS = "vkusvill_product_details"
_SAMPLE = "fixture-private-payload"


def _rpc(request, **fields):
    return httpx2.Response(200, json={"jsonrpc": "2.0", "id": request["id"], **fields})


def _success(call):
    return _rpc(call, result={"content": [], "structuredContent": {"ok": True, "data": {"items": []}}})


@pytest.fixture
def mock_store(monkeypatch):
    async_client = httpx2.AsyncClient

    def install(reply=_success, *, initialize=None, listen=None):
        requests = []

        async def handle(request):
            assert str(request.url) == _ENDPOINT
            assert "authorization" not in request.headers
            assert "cookie" not in request.headers
            assert "proxy-authorization" not in request.headers
            assert request.headers["accept-encoding"] == "identity"
            if request.method == "GET":
                requests.append(("GET", request.headers))
                return listen() if listen else httpx2.Response(405)
            assert request.method == "POST"
            message = json.loads(request.content)
            requests.append((message["method"], message.get("params")))
            if message["method"] == "initialize":
                if initialize is not None:
                    response = initialize(message)
                    return await response if asyncio.iscoroutine(response) else response
                response = _rpc(message, result={
                    "protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                    "serverInfo": {"name": "Offline VkusVill", "version": "1"},
                })
                response.headers["set-cookie"] = "guest=fixture; Secure; Path=/"
                return response
            if message["method"] == "notifications/initialized":
                return httpx2.Response(202)
            assert message["method"] == "tools/call"
            response = reply(message)
            return await response if asyncio.iscoroutine(response) else response

        def client(**kwargs):
            # Supplying MockTransport alone would hide an accidental trust_env=True.
            assert kwargs["trust_env"] is False
            return async_client(transport=httpx2.MockTransport(handle), **kwargs)

        monkeypatch.setattr(transport.httpx2, "AsyncClient", client)
        return requests

    return install


@pytest.mark.parametrize("tool", [_SEARCH, _DETAILS])
def test_reads_catalog_once_without_session_credentials(mock_store, caplog, tool):
    def sse(message):
        body = _rpc(message, result={"content": [], "structuredContent": {
            "ok": True, "data": {"marker": _SAMPLE}, "other": "not returned",
        }}).text
        return httpx2.Response(200, headers={"content-type": "text/event-stream"},
                               text=f"event: message\ndata: {body}\n\n")

    requests = mock_store(sse)
    with caplog.at_level(logging.DEBUG):
        assert anyio.run(transport.fetch, tool, {}) == {"marker": _SAMPLE}
    assert [method for method, _ in requests] == ["initialize", "notifications/initialized", "tools/call"]
    assert requests[-1][1]["name"] == tool
    assert _SAMPLE not in caplog.text


def test_disallowed_tool_never_connects(monkeypatch):
    def connect(**_kwargs):
        pytest.fail("disallowed tool opened an HTTP client")

    monkeypatch.setattr(transport.httpx2, "AsyncClient", connect)
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_TOOL_NOT_ALLOWED$"):
        anyio.run(transport.fetch, _SAMPLE, {})


@pytest.mark.parametrize("structured", [None, {}, {"ok": False, "data": {}}, {"ok": 1, "data": {}},
                                       {"ok": True}, {"ok": True, "data": []}])
def test_rejects_invalid_envelope(mock_store, structured):
    mock_store(lambda call: _rpc(call, result={"content": [], "structuredContent": structured}))
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_INVALID_RESULT$"):
        anyio.run(transport.fetch, _SEARCH, {})


def test_tool_error_overrides_successful_envelope(mock_store):
    mock_store(lambda call: _rpc(call, result={
        "isError": True, "content": [{"type": "text", "text": _SAMPLE}],
        "structuredContent": {"ok": True, "data": {}},
    }))
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_INVALID_RESULT$"):
        anyio.run(transport.fetch, _SEARCH, {})


@pytest.mark.parametrize("location", ["/mcp/", _ENDPOINT, "https://other.invalid/mcp", None])
def test_redirect_is_not_followed_even_to_the_same_endpoint(mock_store, location):
    headers = {"location": location} if location else {}
    requests = mock_store(initialize=lambda _call: httpx2.Response(307, headers=headers))
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$"):
        anyio.run(transport.fetch, _SEARCH, {})
    assert [method for method, _ in requests] == ["initialize"]


@pytest.mark.parametrize("phase", ["initialize", "tools/call"])
def test_network_failure_is_not_retried(mock_store, phase):
    def broken(_call):
        raise httpx2.ConnectError(_SAMPLE)

    requests = mock_store(broken) if phase == "tools/call" else mock_store(initialize=broken)
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$") as error:
        anyio.run(transport.fetch, _SEARCH, {})
    assert error.value.__context__ is None
    assert [method for method, _ in requests].count(phase) == 1


def test_session_listener_does_not_reconnect(mock_store):
    async def exercise():
        listener_opened = anyio.Event()

        def initialize(call):
            response = _rpc(call, result={
                "protocolVersion": "2025-06-18", "capabilities": {},
                "serverInfo": {"name": "Offline VkusVill", "version": "1"},
            })
            response.headers["mcp-session-id"] = "fixture-session"
            return response

        def listen():
            listener_opened.set()
            return httpx2.Response(200, headers={"content-type": "text/event-stream"},
                                   text="retry: 0\n\n")

        async def reply(call):
            await listener_opened.wait()
            await anyio.sleep(0.01)
            return _success(call)

        requests = mock_store(reply, initialize=initialize, listen=listen)
        assert await transport.fetch(_DETAILS, {}) == {"items": []}
        assert [method for method, _ in requests].count("GET") == 1

    anyio.run(exercise)


def test_authentication_challenge_is_not_answered(mock_store):
    requests = mock_store(initialize=lambda _call: httpx2.Response(
        401, headers={"www-authenticate": 'Bearer resource_metadata="https://other.invalid/auth"'},
    ))
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$"):
        anyio.run(transport.fetch, _SEARCH, {})
    assert [method for method, _ in requests] == ["initialize"]


def test_unsupported_protocol_version_is_safe(mock_store):
    mock_store(initialize=lambda call: _rpc(call, result={
        "protocolVersion": _SAMPLE, "capabilities": {},
        "serverInfo": {"name": "Offline VkusVill", "version": "1"},
    }))
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$") as error:
        anyio.run(transport.fetch, _SEARCH, {})
    assert error.value.__context__ is None


def test_interrupted_sse_is_not_resumed(mock_store, caplog):
    requests = mock_store(lambda _call: httpx2.Response(
        200, headers={"content-type": "text/event-stream"},
        text="id: fixture-event\nretry: 0\nevent: message\ndata:\n\n",
    ))
    with caplog.at_level(logging.DEBUG), pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$"):
        anyio.run(transport.fetch, _SEARCH, {})
    assert [method for method, _ in requests] == ["initialize", "notifications/initialized", "tools/call"]


def test_rpc_error_and_unparseable_response_hide_remote_details(mock_store, caplog):
    responses = [
        lambda call: _rpc(call, error={"code": -32603, "message": _SAMPLE}),
        lambda _call: httpx2.Response(200, headers={"content-type": "application/json"}, text=_SAMPLE),
    ]
    for reply in responses:
        mock_store(reply)
        with caplog.at_level(logging.DEBUG), pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$") as error:
            anyio.run(transport.fetch, _SEARCH, {"fixture": _SAMPLE})
        assert error.value.__context__ is None
        assert _SAMPLE not in caplog.text


class _Chunks(httpx2.AsyncByteStream):
    def __init__(self, chunks):
        self.chunks = chunks
        self.read = 0
        self.closed = False

    async def __aiter__(self):
        for chunk in self.chunks:
            self.read += 1
            yield chunk

    async def aclose(self):
        self.closed = True


@pytest.mark.parametrize("status", [200, 400])
def test_chunked_body_stops_at_limit_before_json_parsing(mock_store, monkeypatch, status):
    monkeypatch.setattr(transport, "_MAX_BODY_BYTES", 256)
    chunks = _Chunks([b" " * 128, b" " * 128, b" ", b"unread"])
    mock_store(lambda _call: httpx2.Response(
        status, headers={"content-type": "application/json", "transfer-encoding": "chunked"},
        stream=chunks,
    ))
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$"):
        anyio.run(transport.fetch, _SEARCH, {})
    assert chunks.read == 3
    assert chunks.closed


def test_chunked_body_at_exact_limit_is_accepted(mock_store, monkeypatch):
    monkeypatch.setattr(transport, "_MAX_BODY_BYTES", 256)

    def reply(message):
        body = _success(message).content.ljust(256, b" ")
        return httpx2.Response(200, headers={"content-type": "application/json"},
                               stream=_Chunks([body[:128], body[128:]]))

    mock_store(reply)
    assert anyio.run(transport.fetch, _SEARCH, {}) == {"items": []}


@pytest.mark.parametrize("headers", [
    {"content-length": str(2 * 1024 * 1024 + 1)},
    {"content-encoding": "gzip"},
])
def test_oversized_or_encoded_body_is_not_read(mock_store, headers):
    chunks = _Chunks([b"unread"])
    mock_store(lambda _call: httpx2.Response(
        200, headers={"content-type": "application/json", **headers}, stream=chunks,
    ))
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_UNAVAILABLE$"):
        anyio.run(transport.fetch, _SEARCH, {})
    assert chunks.read == 0
    assert chunks.closed


def test_fetch_deadline_includes_initialization(mock_store, monkeypatch):
    async def never(_call):
        await anyio.sleep_forever()

    monkeypatch.setattr(transport, "_TIMEOUT_SECONDS", 0.05)
    mock_store(initialize=never)
    with pytest.raises(transport.VkusvillError, match="^VKUSVILL_TIMEOUT$"):
        anyio.run(transport.fetch, _SEARCH, {})


def test_external_cancellation_propagates(mock_store):
    async def exercise():
        started = asyncio.Event()

        async def never(_call):
            started.set()
            await anyio.sleep_forever()

        mock_store(never)
        task = asyncio.create_task(transport.fetch(_SEARCH, {}))
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    anyio.run(exercise)


def test_programming_error_is_not_converted(mock_store, monkeypatch):
    class BrokenSession(transport._CatalogSession):
        async def call_tool(self, *_args, **_kwargs):
            raise TypeError("programming error")

    mock_store()
    monkeypatch.setattr(transport, "_CatalogSession", BrokenSession)
    with pytest.raises(transport.BaseExceptionGroup) as error:
        anyio.run(transport.fetch, _SEARCH, {})
    assert error.value.subgroup(TypeError) is not None
    assert error.value.subgroup(transport.VkusvillError) is None
