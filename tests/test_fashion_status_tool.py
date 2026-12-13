"""Exercise local fashion readiness through the real MCP SDK without network access."""
import asyncio
import json
import socket
import time

import pytest
from curl_cffi import requests
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

from ozon_mcp import fashion, fashion_tools, wb_capture, wb_session


@pytest.fixture
def status_tool(monkeypatch, tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path / 'config'))
    def deny(*args, **kwargs):
        pytest.fail('local status must not contact a retailer')
    monkeypatch.setattr(socket.socket, 'connect', deny)
    monkeypatch.setattr(socket, 'create_connection', deny)
    monkeypatch.setattr(requests.Session, 'request', deny)
    monkeypatch.setattr(fashion, 'search', deny)
    monkeypatch.setattr(fashion, 'card', deny)
    mcp = MCPServer('local-fashion-status-test')
    fashion_tools.register_tools(mcp)
    return mcp


def call(mcp, store='wildberries', **kwargs):
    result = asyncio.run(mcp.call_tool('get_fashion_status', {'store': store, **kwargs}))
    assert not result.is_error
    return json.loads(result.content[0].text)


def write_private(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(wb_capture.encode(data))
    path.chmod(0o600)


def install_capture(tmp_path):
    capture = tmp_path / 'capture.json'
    write_private(capture, {
        'version': 1, 'store': 'wildberries', 'captured_at': time.time(),
        'source_path': wb_session.SEARCH_PATH, 'status': 200,
        'content_type': 'application/json', 'dest': '-1',
        'headers': {'authorization': 'Bearer fixture-not-real-credentials-123',
                    'deviceid': 'fixture-device', 'x-userid': '123456',
                    'x-spa-version': '1.2.3', 'user-agent': 'Fixture Browser',
                    'cookie': 'fixture_cookie=fixture-value'},
    })
    wb_capture.import_capture(capture, tmp_path / 'config')
    return tmp_path / 'config' / 'contexts' / 'home'


def assert_unverified_and_private(result):
    assert result['authenticated_verified'] is False
    assert result['live_verified'] is False
    assert result.get('address_verified', False) is False
    encoded = json.dumps(result)
    for secret in ('fixture-device', 'fixture-value', 'Bearer', 'cookie_sha256', '123456'):
        assert secret not in encoded


def test_status_is_registered_with_bounded_schema_and_read_only_annotations(status_tool):
    tools = {tool.name: tool for tool in asyncio.run(status_tool.list_tools())}
    assert 'get_fashion_status' in tools
    tool = tools['get_fashion_status']
    assert tool.annotations.read_only_hint is True
    assert tool.annotations.destructive_hint is False
    assert tool.annotations.idempotent_hint is True
    properties = tool.input_schema['properties']
    assert properties['store']['enum'] == ['wildberries', 'lamoda', 'aliexpress']
    assert properties['context_id']['pattern'] == r'^[a-z0-9][a-z0-9_-]{0,31}$'
    assert properties['context_id']['default'] == 'home'


@pytest.mark.parametrize('store', ['wildberries', 'lamoda', 'aliexpress'])
def test_status_missing_configuration_is_local_and_unverified(status_tool, tmp_path, store):
    result = call(status_tool, store)
    assert_unverified_and_private(result)
    if store == 'wildberries':
        assert result['configured'] is False
        assert result['session_error'] == 'WB_DEST_REQUIRED'
        assert result['refresh_required'] is True
    else:
        assert result['cookies_present'] is False
    assert not (tmp_path / 'config').exists()


def test_status_fresh_bound_capture_is_ready_without_live_or_address_claims(status_tool, tmp_path):
    base = install_capture(tmp_path)
    before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in base.iterdir()}
    result = call(status_tool)
    assert result['auth_context_valid'] is True
    assert result['ready_for_authenticated_request'] is True
    assert result['refresh_required'] is False
    assert 0 < result['expires_in_seconds'] <= 3600
    assert_unverified_and_private(result)
    assert {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in base.iterdir()} == before


def test_status_expired_capture_requires_refresh(status_tool, tmp_path):
    base = install_capture(tmp_path)
    path = base / 'wildberries-session.json'
    data = json.loads(path.read_bytes())
    data.update(captured_at=time.time() - 200, valid_until=time.time() - 1)
    write_private(path, data)
    result = call(status_tool)
    assert result['auth_context_valid'] is False
    assert result['ready_for_authenticated_request'] is False
    assert result['refresh_required'] is True
    assert result['session_error'] == 'WB_SESSION_EXPIRED'
    assert_unverified_and_private(result)


def test_status_invalid_local_profile_does_not_echo_values(status_tool, tmp_path):
    path = tmp_path / 'config' / 'contexts' / 'home' / 'lamoda-fashion.json'
    write_private(path, {'user_agent': 'fixture-value\nBearer fixture-device'})
    result = call(status_tool, 'lamoda')
    assert result['configured'] is False
    assert result['error'] == 'FASHION_PROFILE_INVALID'
    assert_unverified_and_private(result)


@pytest.mark.parametrize('args', [{'store': 'unknown'}, {'store': 'lamoda', 'context_id': '../secret'}])
def test_status_rejects_invalid_store_or_context(status_tool, args):
    with pytest.raises(ToolError, match='validation error'):
        call(status_tool, **args)
