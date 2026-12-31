"""Guest-only access to the public VkusVill MCP catalog."""

import logging
from collections.abc import AsyncIterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import cast

import anyio
import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.exceptions import MCPError
from mcp.types import CallToolResult
from pydantic import ValidationError

try:
    from builtins import BaseExceptionGroup
except ImportError:  # AnyIO's task-group backport for Python 3.10.
    from exceptiongroup import BaseExceptionGroup

_ENDPOINT = "https://mcp.vkusvill.ru/mcp"
_TOOLS = frozenset({"vkusvill_products_search", "vkusvill_product_details"})
_TIMEOUT_SECONDS = 10.0
_MAX_BODY_BYTES = 2 * 1024 * 1024
_SDK_LOGGERS = (
    "mcp.client.streamable_http",
    "client",
    "mcp.shared.jsonrpc_dispatcher",
)
_LOG_SCOPE: ContextVar[object | None] = ContextVar("vkusvill_log_scope", default=None)


class VkusvillError(RuntimeError):
    """A fixed, public error code with no upstream details."""


_REMOTE_ERRORS = (httpx2.RequestError, MCPError, ValidationError, VkusvillError)
_UNSUPPORTED_VERSION = "Unsupported protocol version from the server: "


class _CatalogSession(ClientSession):
    data: dict | None = None

    async def validate_tool_result(self, name: str, result: CallToolResult) -> None:
        # Validate the fixed envelope instead of requesting tools/list and
        # trusting a remote output schema. The SDK calls this only on success.
        payload = result.structured_content
        if payload is not None and payload.get("ok") is True:
            data = payload.get("data")
            if isinstance(data, dict):
                self.data = data


@contextmanager
def _quiet_sdk():
    # The SDK logs whole messages and validation errors. Filter only our tasks,
    # leaving simultaneous SDK use outside this fetch unchanged.
    scope = object()
    token = _LOG_SCOPE.set(scope)
    loggers = [logging.getLogger(name) for name in _SDK_LOGGERS]

    def outside_fetch(_record):
        return _LOG_SCOPE.get() is not scope

    for logger in loggers:
        logger.addFilter(outside_fetch)
    try:
        yield
    finally:
        for logger in loggers:
            logger.removeFilter(outside_fetch)
        _LOG_SCOPE.reset(token)


class _LimitedBody(httpx2.AsyncByteStream):
    def __init__(self, stream: httpx2.AsyncByteStream, request: httpx2.Request):
        self._stream = stream
        self._request = request

    async def __aiter__(self) -> AsyncIterator[bytes]:
        remaining = _MAX_BODY_BYTES
        async for chunk in self._stream:
            remaining -= len(chunk)
            if remaining < 0:
                raise httpx2.RequestError("Response too large", request=self._request)
            yield chunk

    async def aclose(self) -> None:
        await self._stream.aclose()


async def _guard_response(response: httpx2.Response) -> None:
    request = response.request
    if 300 <= response.status_code < 400:
        raise httpx2.RequestError("Redirect disabled", request=request)
    if response.headers.get("Content-Encoding", "identity").strip().lower() != "identity":
        raise httpx2.RequestError("Content encoding not allowed", request=request)
    length = response.headers.get("Content-Length")
    if length is not None:
        try:
            size = int(length)
        except ValueError:
            raise httpx2.RequestError("Invalid response size", request=request) from None
        if not 0 <= size <= _MAX_BODY_BYTES:
            raise httpx2.RequestError("Response too large", request=request)
    # This hook runs before the SDK reads the body; bound bytes without relying
    # on Content-Length, including when a JSON error uses chunked encoding.
    response.stream = _LimitedBody(cast(httpx2.AsyncByteStream, response.stream), request)


async def fetch(tool: str, arguments: dict) -> dict:
    if tool not in _TOOLS:
        raise VkusvillError("VKUSVILL_TOOL_NOT_ALLOWED")

    opened_get = False

    async def prepare_request(request: httpx2.Request) -> None:
        nonlocal opened_get
        if request.url != _ENDPOINT:
            raise httpx2.RequestError("Endpoint not allowed", request=request)
        if request.method == "GET":
            # The SDK reconnects both its listener and interrupted POST SSE.
            if opened_get or "Last-Event-ID" in request.headers:
                raise httpx2.RequestError("Reconnect disabled", request=request)
            opened_get = True
        request.headers.pop("Cookie", None)

    try:
        with _quiet_sdk(), anyio.move_on_after(_TIMEOUT_SECONDS) as deadline:
            async with httpx2.AsyncClient(
                trust_env=False,
                follow_redirects=False,
                max_redirects=0,
                timeout=None,
                headers={"Accept-Encoding": "identity"},
                event_hooks={"request": [prepare_request], "response": [_guard_response]},
            ) as http:
                async with streamable_http_client(
                    _ENDPOINT, http_client=http, terminate_on_close=False,
                ) as (read, write):
                    async with _CatalogSession(read, write) as session:
                        try:
                            await session.initialize()
                        except RuntimeError as exc:
                            if not str(exc).startswith(_UNSUPPORTED_VERSION):
                                raise
                            raise VkusvillError("VKUSVILL_UNAVAILABLE") from None
                        await session.call_tool(tool, arguments, allow_input_required=True)
    except _REMOTE_ERRORS:
        pass
    except BaseExceptionGroup as exc:
        handled, unexpected = exc.split(_REMOTE_ERRORS)
        if handled is None:
            raise
        if unexpected is not None:
            raise unexpected from None
    else:
        if deadline.cancelled_caught:
            raise VkusvillError("VKUSVILL_TIMEOUT")
        if session.data is not None:
            return session.data
        raise VkusvillError("VKUSVILL_INVALID_RESULT")
    raise VkusvillError("VKUSVILL_UNAVAILABLE")
