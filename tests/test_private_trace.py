"""Private fixture credentials only; no real store traffic or replay."""
import base64
import json
import os
from types import SimpleNamespace

import pytest

from ozon_mcp import private_trace as t


@pytest.fixture
def private_root(tmp_path, monkeypatch):
    root = tmp_path/'config'
    root.mkdir(mode=0o700)
    config = root/'private-trace.json'
    config.write_text(json.dumps({'version': 1, 'enabled': True}))
    config.chmod(0o600)
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(root))
    return root


def browser(until=None):
    return SimpleNamespace(_snapshot_valid_until=until, impersonate='chrome', user_agent='Fixture Browser',
        proxy='socks5h://127.0.0.1:1234', address_state_base_hash='a'*64,
        export_cookies=lambda: [{'name': 'fixture-token', 'value': 'PRIVATE_COOKIE', 'domain': '.ozon.ru'}])


def capture():
    return t.begin(browser(), 'https://www.ozon.ru/search/?text=PRIVATE_QUERY', 'GET', None,
                   {'Authorization': 'PRIVATE_HEADER'})


def test_disabled_by_default_does_not_create_files(tmp_path, monkeypatch):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path/'absent'))
    assert capture() is None
    assert list(tmp_path.iterdir()) == []


def test_enabled_retains_private_reproduction_fields_in_owner_only_files(private_root):
    trace = capture()
    assert trace is not None
    response = SimpleNamespace(status_code=302, headers={'Set-Cookie': 'secret=value', 'Location': '/search/?token=PRIVATE_LOCATION'})
    assert t.finish(trace, response, b'PRIVATE_BODY')
    folder = private_root/'private-traces'
    files = list(folder.glob('trace-*.json'))
    assert len(files) == 1 and folder.stat().st_mode & 0o777 == 0o700
    assert files[0].stat().st_mode & 0o777 == 0o600
    data = json.loads(files[0].read_text())
    assert data['request']['cookie_jar'][0]['value'] == 'PRIVATE_COOKIE'
    assert data['request']['headers']['Authorization'] == 'PRIVATE_HEADER'
    assert base64.b64decode(data['response']['body_base64']) == b'PRIVATE_BODY'
    assert data['transport']['proxy_configured'] is True
    assert 'proxy' not in data['transport']
    assert not (private_root/'diagnostics').exists()


def test_expiry_cannot_outlive_original_session(private_root, monkeypatch):
    monkeypatch.setattr(t.time, 'time', lambda: 1000)
    trace = t.begin(browser(1010), 'https://www.ozon.ru/', 'GET', None, {})
    assert trace['expires_at'] == 1010
    assert t.begin(browser(999), 'https://www.ozon.ru/', 'GET', None, {}) is None
    assert t.finish(trace)
    monkeypatch.setattr(t.time, 'time', lambda: 1011)
    assert t.prune() == 1
    assert not list((private_root/'private-traces').glob('trace-*.json'))


def test_retention_and_count_limits_preserve_foreign_files(private_root, monkeypatch):
    monkeypatch.setattr(t.time, 'time', lambda: 1000)
    monkeypatch.setattr(t, 'MAX_FILES', 2)
    for _ in range(4):
        assert t.finish(capture())
    folder = private_root/'private-traces'
    foreign = folder/'unrelated.txt'
    foreign.write_text('retain')
    assert len(list(folder.glob('trace-*.json'))) == 2
    monkeypatch.setattr(t.time, 'time', lambda: 2801)
    assert t.prune() == 2
    assert foreign.read_text() == 'retain'


def test_byte_limit_and_disabled_cleanup(private_root, monkeypatch):
    assert t.finish(capture())
    (private_root/'private-trace.json').write_text(json.dumps({'version': 1, 'enabled': False}))
    assert capture() is None
    monkeypatch.setattr(t.time, 'time', lambda: 9999999999)
    assert t.prune() == 1  # Cleanup remains active with recording disabled.


def test_unsafe_configuration_or_trace_destination_is_refused(private_root, tmp_path):
    config = private_root/'private-trace.json'
    config.chmod(0o644)
    assert capture() is None
    config.chmod(0o600)
    trace = capture()
    foreign = tmp_path/'foreign'
    foreign.mkdir()
    (private_root/'private-traces').symlink_to(foreign, target_is_directory=True)
    assert t.finish(trace) is False
    assert list(foreign.iterdir()) == []


def test_oversized_trace_fails_without_creating_partial_record(private_root, monkeypatch):
    monkeypatch.setattr(t, 'MAX_FILE', 10)
    assert t.finish(capture()) is False
    assert not (private_root/'private-traces').exists()


@pytest.mark.parametrize('raw', ['{"version":true,"enabled":1}',
    '{"version":1,"enabled":1}', '{"version":1,"enabled":false,"enabled":true}'])
def test_opt_in_requires_unambiguous_exact_types(private_root, raw):
    (private_root/'private-trace.json').write_text(raw)
    assert capture() is None


def test_total_bytes_evicts_old_trace(private_root, monkeypatch):
    assert t.finish(capture())
    folder = private_root/'private-traces'
    first = next(folder.glob('trace-*.json'))
    monkeypatch.setattr(t, 'MAX_TOTAL', first.stat().st_size + 32)
    assert t.finish(capture())
    files = list(folder.glob('trace-*.json'))
    assert len(files) == 1 and files[0] != first
    assert sum(p.stat().st_size for p in files) <= t.MAX_TOTAL


def test_partial_network_response_is_retained_privately(private_root):
    assert t.finish(capture(), payload=b'PRIVATE_PARTIAL', error=TimeoutError(), truncated=True)
    data = json.loads(next((private_root/'private-traces').glob('trace-*.json')).read_text())
    assert data['error_type'] == 'TimeoutError'
    assert base64.b64decode(data['incomplete_response']['body_base64']) == b'PRIVATE_PARTIAL'
    assert data['incomplete_response']['truncated'] is True


def test_wb_refusal_is_opt_in_private_bounded_and_never_a_request(private_root, monkeypatch):
    monkeypatch.setattr(t.time, 'time', lambda: 1000)
    response = SimpleNamespace(status_code=498, headers={'Set-Cookie':'PRIVATE_COOKIE'})
    assert t.fashion_refusal('wildberries', 'search', response, b'PRIVATE_REFUSAL', 1010)
    path = next((private_root/'private-traces').glob('trace-*.json'))
    value = json.loads(path.read_text())
    assert value['scope'] == 'wildberries_refused_response' and value['expires_at'] == 1010
    assert 'request' not in value and value['snapshot_valid_until'] == 1010
    assert base64.b64decode(value['response']['body_base64']) == b'PRIVATE_REFUSAL'
    assert path.stat().st_mode & 0o777 == 0o600
    for store, operation, deadline in [('lamoda','search',1010),('wildberries','orders',1010),
                                       ('wildberries','search',999),('wildberries','search',None)]:
        assert not t.fashion_refusal(store, operation, response, b'ignored', deadline)
    (private_root/'private-trace.json').write_text('{"version":1,"enabled":false}')
    assert not t.fashion_refusal('wildberries','search',response,b'ignored',1010)
