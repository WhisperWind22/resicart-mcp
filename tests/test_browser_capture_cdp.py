"""Read a WB response from the same paused CDP request, without request replay."""

import asyncio
import base64
import time

import pytest

from ozon_mcp import browser_capture as capture


def paused_response():
    return {
        "requestId": "fixture-intercept",
        "responseStatusCode": 200,
        "request": {
            "method": "GET",
            "url": "https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search?dest=-1",
            "headers": {"Cookie": "fixture=original-request", "User-Agent": "Fixture"},
        },
        "responseHeaders": [{"name": "Content-Type", "value": "application/json"}],
    }


class Session:
    def __init__(self, body, *, encoded=True):
        self.body = body
        self.encoded = encoded
        self.calls = []

    async def send(self, method, params):
        self.calls.append((method, params))
        return {"body": self.body, "base64Encoded": self.encoded}


def test_raw_cdp_capture_uses_original_request_headers_and_actual_response():
    started = time.time()
    session = Session(base64.b64encode(b'{"products":[]}').decode())
    result = asyncio.run(capture.cdp_wb_response(paused_response(), session, started))
    assert result["headers"]["cookie"] == "fixture=original-request"
    assert result["captured_at"] == started and result["dest"] == "-1"
    assert session.calls == [("Fetch.getResponseBody", {"requestId": "fixture-intercept"})]


@pytest.mark.parametrize("body", ["not base64!", base64.b64encode(b"challenge").decode()])
def test_invalid_body_cannot_become_a_capture(body):
    assert (
        asyncio.run(capture.cdp_wb_response(paused_response(), Session(body), time.time())) is None
    )


def test_large_content_length_is_rejected_before_body_read():
    event = paused_response()
    event["responseHeaders"].append({"name": "Content-Length", "value": str(capture.MAX_BODY + 1)})
    session = Session("")
    assert asyncio.run(capture.cdp_wb_response(event, session, time.time())) is None
    assert not session.calls


def test_wrong_status_cannot_read_or_renew_response():
    event = paused_response()
    event["responseStatusCode"] = 403
    session = Session("")
    assert asyncio.run(capture.cdp_wb_response(event, session, time.time())) is None
    assert not session.calls
