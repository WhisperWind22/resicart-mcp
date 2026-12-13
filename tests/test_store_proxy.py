"""Explicit store proxy must cover all HTTP readers and never fall back."""
import socket
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from curl_cffi.requests import Session
from ozon_mcp import addressed_catalog, client, fashion, grocery, lavka_native
from ozon_mcp.http_transport import BrowserError
from ozon_mcp.store_proxy import session_options, store_proxy


@pytest.mark.parametrize('value', ['', 'http://127.0.0.1:1080', 'socks5://127.0.0.1:1080',
                                    'socks5h://localhost:1080', 'socks5h://127.0.0.1:0',
                                    'socks5h://127.0.0.1:65536', 'socks5h://user@127.0.0.1:1080'])
def test_invalid_proxy_fails_closed(monkeypatch, value):
    monkeypatch.setenv('LOCALCART_PROXY', value)
    with pytest.raises(BrowserError, match='CONFIG_INVALID'):
        store_proxy()


def test_unset_does_not_enable_proxy(monkeypatch):
    monkeypatch.delenv('LOCALCART_PROXY', raising=False)
    monkeypatch.setenv('HTTPS_PROXY', 'http://invalid.example:8080')
    assert session_options() == {}


def test_all_default_store_sessions_receive_proxy(monkeypatch):
    proxy = 'socks5h://127.0.0.1:1080'
    monkeypatch.setenv('LOCALCART_PROXY', proxy)
    made = []
    class Stop(Exception): pass
    def constructor(**kwargs):
        made.append(kwargs)
        raise Stop
    monkeypatch.setattr('curl_cffi.requests.Session', constructor)
    with pytest.raises(Stop):
        with lavka_native._Guest(): pass
    monkeypatch.setattr(grocery, 'load_profile', lambda *a: {})
    monkeypatch.setattr(grocery, 'load_session', lambda *a: [])
    with pytest.raises(Stop): grocery.Reader('lavka')
    monkeypatch.setattr(fashion, 'profile', lambda *a: ({}, None))
    monkeypatch.setattr(fashion, 'cookies', lambda *a: [])
    with pytest.raises(Stop): fashion.Reader('lamoda', 'home')
    ctx = SimpleNamespace(profile={'pages': []})
    monkeypatch.setattr(addressed_catalog.dc, 'load_context', lambda *a: ctx)
    with pytest.raises(Stop): addressed_catalog.query_catalog('lavka', 'tea')
    assert len(made) == 4
    assert all(x == {'impersonate':'chrome','trust_env':False,'verify':True,'proxy':proxy} for x in made)


def test_ozon_uses_common_proxy_in_preference_to_legacy(monkeypatch, tmp_path):
    proxy = 'socks5h://127.0.0.1:1080'
    monkeypatch.setenv('LOCALCART_PROXY', proxy)
    monkeypatch.setenv('OZON_PROXY', 'http://legacy.invalid:8080')
    monkeypatch.setattr(client, 'cache_dir', lambda: tmp_path)
    captured = {}
    def make_browser(*a, **kw): captured.update(kw); return Mock()
    monkeypatch.setattr(client.browser, 'Browser', make_browser)
    monkeypatch.setattr(client.browser, 'BrowserThread', lambda factory, **kw: SimpleNamespace(stop=lambda: None, factory=factory))
    c = client.OzonClient()
    c._thread.factory()
    assert captured['proxy'] == proxy


def test_unavailable_proxy_does_not_fall_back_to_direct(monkeypatch):
    with socket.socket() as target, socket.socket() as unused:
        target.bind(('127.0.0.1', 0)); target.listen(); target.settimeout(.2)
        unused.bind(('127.0.0.1', 0)); port = unused.getsockname()[1]; unused.close()
        monkeypatch.setenv('LOCALCART_PROXY', f'socks5h://127.0.0.1:{port}')
        with Session(trust_env=False, **session_options()) as s:
            with pytest.raises(Exception):
                s.get(f'http://127.0.0.1:{target.getsockname()[1]}/', timeout=2)
        with pytest.raises(TimeoutError): target.accept()


def test_socks_proxy_receives_store_hostname_without_local_resolution(monkeypatch):
    import threading
    seen = []
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0)); listener.listen(); listener.settimeout(3)
        monkeypatch.setenv('LOCALCART_PROXY', f'socks5h://127.0.0.1:{listener.getsockname()[1]}')
        def proxy():
            conn, _ = listener.accept()
            with conn:
                conn.settimeout(3)
                greeting = conn.recv(2)
                assert greeting[0] == 5
                conn.recv(greeting[1]); conn.sendall(b'\x05\x00')
                header = conn.recv(4)
                assert header == b'\x05\x01\x00\x03'
                size = conn.recv(1)[0]
                host = b''
                while len(host) < size:
                    host += conn.recv(size - len(host))
                seen.append(host.decode('ascii'))
                conn.recv(2)
                conn.sendall(b'\x05\x05\x00\x01\x00\x00\x00\x00\x00\x00')
        worker = threading.Thread(target=proxy); worker.start()
        with Session(trust_env=False, **session_options()) as s:
            with pytest.raises(Exception): s.get('https://store.example.invalid/', timeout=3)
        worker.join(timeout=4)
        assert not worker.is_alive() and seen == ['store.example.invalid']
