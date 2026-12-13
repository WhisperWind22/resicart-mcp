"""Opt-in HTTPS CHIPS renewal through the real, hash-verified patched engine.

No public network is reachable: the browser's CONNECT proxy accepts only
www.ozon.ru:443 and relays it to a loopback TLS fixture. Its ephemeral CA is
passed to Lightpanda explicitly; TLS verification is never disabled.
"""

import asyncio
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import select
import shutil
import socket
from socketserver import BaseRequestHandler, ThreadingTCPServer
import ssl
import subprocess
import threading
import time

import pytest

from ozon_mcp import lightpanda_refresh as lightpanda
from ozon_mcp import server_refresh as policy
from ozon_mcp import server_refresh_runtime as runtime
from ozon_mcp import store_sessions

pytestmark = pytest.mark.skipif(
    not (os.environ.get("LOCALCART_LIGHTPANDA_BINARY")
         and os.environ.get("LOCALCART_LIGHTPANDA_MANIFEST")),
    reason="opt in with a hash-verified patched Lightpanda binary and manifest",
)

PARTITION = {"topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": False}


def seed_cookie(name, *, partitioned=False, http_only=False, now):
    row = dict(name=name, value="seeded", domain=".ozon.ru", path="/", secure=True,
               httpOnly=http_only, hostOnly=False, sameSite="no_restriction" if partitioned else "lax",
               session=False, expires=now + 3600)
    if partitioned:
        row["partitionKey"] = deepcopy(PARTITION)
    return row


@pytest.fixture
def https_first_party(tmp_path):
    openssl = shutil.which("openssl")
    assert openssl is not None, "the opted-in HTTPS fixture requires openssl"
    cert, key = tmp_path / "fixture-ca.pem", tmp_path / "fixture-key.pem"
    subprocess.run(
        [openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-keyout", str(key), "-out", str(cert), "-subj", "/CN=www.ozon.ru",
         "-addext", "subjectAltName=DNS:www.ozon.ru",
         "-addext", "basicConstraints=critical,CA:TRUE",
         "-addext", "keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign"],
        check=True, timeout=15, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    key.chmod(0o600)
    cert.chmod(0o600)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certfile=cert, keyfile=key)
    observed, authorities, refused = [], [], []
    controls = {"rotate": True}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            observed.append({"path": self.path, "host": self.headers.get("Host"),
                             "observed_at": time.time(),
                             "cookies": self.headers.get_all("Cookie", [])})
            script_rotation = (
                "document.cookie = 'fixture_js=script-rotated; Domain=.ozon.ru; Path=/; Secure; SameSite=Lax';"
                if controls["rotate"] else ""
            )
            body = ("""<!doctype html><title>ResiCart HTTPS fixture</title>
                <p>Local fixture</p><script>""" + script_rotation + """
                document.cookie = 'fixture_js_partition=must-not-export; Domain=.ozon.ru; Path=/; Secure; SameSite=None; Partitioned';
                localStorage.setItem('fixture-state', 'updated');
                </script>""").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            if controls["rotate"]:
                self.send_header(
                    "Set-Cookie", "fixture_partition=http-rotated; Domain=.ozon.ru; Path=/; "
                    "Secure; HttpOnly; SameSite=None; Max-Age=7200; Partitioned"
                )
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    class TLSServer(ThreadingHTTPServer):
        daemon_threads = True

        def get_request(self):
            connection, address = self.socket.accept()
            connection.settimeout(5)
            try:
                return tls.wrap_socket(connection, server_side=True), address
            except BaseException:
                connection.close()
                raise

    origin = TLSServer(("127.0.0.1", 0), Handler)
    active, workers = set(), []
    active_lock = threading.Lock()

    class ConnectHandler(BaseRequestHandler):
        def handle(self):
            workers.append(threading.current_thread())
            client = self.request
            client.settimeout(5)
            upstream = None
            try:
                data = bytearray()
                while b"\r\n\r\n" not in data:
                    chunk = client.recv(1024)
                    if not chunk:
                        return
                    data.extend(chunk)
                    if len(data) > 16384:
                        return
                line = bytes(data).split(b"\r\n", 1)[0]
                if line != b"CONNECT www.ozon.ru:443 HTTP/1.1":
                    refused.append(line.decode("ascii", "replace"))
                    client.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                    return
                # No DNS resolution or caller-supplied relay destination.
                authorities.append("www.ozon.ru:443")
                upstream = socket.create_connection(("127.0.0.1", origin.server_port), timeout=3)
                with active_lock:
                    active.update((client, upstream))
                client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                deadline = time.monotonic() + 25
                while time.monotonic() < deadline:
                    readable, _, _ = select.select((client, upstream), (), (), 0.1)
                    for source in readable:
                        chunk = source.recv(65536)
                        if not chunk:
                            return
                        (upstream if source is client else client).sendall(chunk)
            except (OSError, ValueError):
                pass  # EOF/cancellation is expected during owned-browser teardown.
            finally:
                with active_lock:
                    active.discard(client)
                    if upstream is not None:
                        active.discard(upstream)
                if upstream is not None:
                    upstream.close()

    class Proxy(ThreadingTCPServer):
        daemon_threads = True

    proxy = Proxy(("127.0.0.1", 0), ConnectHandler)
    threads = [threading.Thread(target=server.serve_forever, daemon=True)
               for server in (origin, proxy)]
    for thread in threads:
        thread.start()
    try:
        yield {"ca": cert, "proxy": f"http://127.0.0.1:{proxy.server_address[1]}",
               "observed": observed, "authorities": authorities, "refused": refused,
               "controls": controls}
    finally:
        with active_lock:
            connections = tuple(active)
        for connection in connections:
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            connection.close()
        for server in (proxy, origin):
            server.shutdown()
            server.server_close()
        for thread in threads + workers:
            thread.join(timeout=6)
        assert not any(thread.is_alive() for thread in threads + workers), "fixture did not stop"


@pytest.mark.parametrize("mode", ["rotation", "capture", "missing-wire-identity"])
def test_real_https_partition_renewal_preserves_scope_and_commits(tmp_path, https_first_party, mode):
    binary = os.environ["LOCALCART_LIGHTPANDA_BINARY"]
    manifest = os.environ["LOCALCART_LIGHTPANDA_MANIFEST"]
    assert Path(binary).is_absolute() and Path(manifest).is_absolute()
    selected = dict(store="ozon", scope="catalog", context_id="home",
                    account_consent=False, yandex_sso_consent=False,
                    renew_cookie_names=["fixture_partition"], identity_cookie_names=[])
    if mode != "rotation":
        selected.update(refresh_mode="capture", renew_cookie_names=[],
                        identity_cookie_names=["fixture_http"])
        https_first_party["controls"]["rotate"] = False
    settings = policy.validate_config(dict(
        version=1, enabled=True, config_dir=str(tmp_path / "config"),
        state_dir=str(tmp_path / "state"), jobs=[selected], browser="lightpanda",
        lightpanda_binary=binary, lightpanda_manifest=manifest,
        lightpanda_http_proxy=https_first_party["proxy"], timeout=30,
    ))
    assert {"cdp_cookie_header_exact", "reject_partitioned_cookie"} <= lightpanda.verified_capabilities(settings)
    now = time.time()
    captured = now - 3500
    source = policy.source_path(Path(settings["config_dir"]), selected)
    original = dict(store="ozon", imported_at=captured, valid_until=captured + 3600,
                    user_agent="ResiCart HTTPS fixture", cookies=[
                        seed_cookie("fixture_http", http_only=True, now=now),
                        seed_cookie("fixture_js", now=now),
                        seed_cookie("fixture_partition", partitioned=True, http_only=True, now=now),
                    ])
    if mode == "missing-wire-identity":
        # The retained identity is valid in the jar but does not apply to '/'.
        # A guest HTTP200 must not be accepted as observing that identity.
        original["cookies"][0]["path"] = "/identity-only"
    store_sessions.save_private(source, original)
    before = source.read_bytes()
    launched, browser_jars = [], []

    class ObservedContext:
        def __init__(self, inner):
            self.inner, self.closed = inner, False

        def __getattr__(self, name):
            return getattr(self.inner, name)

        async def close(self):
            if not self.closed:
                self.closed = True
                try:
                    browser_jars.append(await self.inner.cookies())
                finally:
                    await self.inner.close()

    class ObservedBrowser:
        def __init__(self, inner):
            self.inner = inner

        async def new_context(self, **options):
            return ObservedContext(await self.inner.new_context(**options))

        async def close(self):
            await self.inner.close()

    async def launch(config):
        async def spawn(*command, **options):
            assert "--http-proxy" in command
            return await asyncio.create_subprocess_exec(
                *command, "--ca-cert", str(https_first_party["ca"]), **options
            )
        owned = await lightpanda.launch(config, spawn=spawn)
        launched.append(owned)
        return ObservedBrowser(owned)

    result = asyncio.run(asyncio.wait_for(
        runtime.refresh(settings, selected, launch=launch, observation_seconds=0.2), 30
    ))
    expected = "IDENTITY_UNVERIFIED" if mode == "missing-wire-identity" else "UPDATED_UNVERIFIED"
    assert result["code"] == expected, result
    assert result["imported"] is (mode != "missing-wire-identity")
    assert result["live_http_verified"] is False
    assert len(launched) == 1 and launched[0]._proc.returncode is not None
    assert https_first_party["authorities"] and not https_first_party["refused"]
    assert https_first_party["observed"]
    first = https_first_party["observed"][0]
    assert first["host"] == "www.ozon.ru" and first["path"] == "/"
    assert len(first["cookies"]) == 1
    wire = [part.strip().split("=", 1) for part in first["cookies"][0].split(";")]
    assert len(wire) == len({name for name, _value in wire})
    assert dict(wire)["fixture_partition"] == "seeded"
    if mode == "missing-wire-identity":
        assert "fixture_http" not in dict(wire)
        assert source.read_bytes() == before
        assert not source.with_name(source.name + ".previous").exists()
        return
    if mode == "capture":
        assert dict(wire)["fixture_http"] == "seeded"
    saved = store_sessions.read_private(source)
    cookies = {cookie["name"]: cookie for cookie in saved["cookies"]}
    assert cookies["fixture_partition"]["value"] == ("http-rotated" if mode == "rotation" else "seeded")
    assert cookies["fixture_partition"]["partitionKey"] == PARTITION
    for field in ("domain", "path", "secure", "httpOnly", "hostOnly", "sameSite"):
        assert cookies["fixture_partition"][field] == original["cookies"][2][field]
    assert cookies["fixture_js"]["value"] == ("script-rotated" if mode == "rotation" else "seeded")
    if mode == "capture":
        assert saved.get("captured_at", saved.get("imported_at")) >= first["observed_at"]
        for row in original["cookies"]:
            assert cookies[row["name"]]["expires"] == pytest.approx(row["expires"], abs=1)
    assert "fixture_js_partition" not in cookies
    assert browser_jars and all(
        cookie["name"] not in ("fixture_partition", "fixture_js_partition")
        for jar in browser_jars for cookie in jar
    ), "HttpOnly CHIPS and rejected JS CHIPS must never enter the unpartitioned browser jar"
    assert source.with_name(source.name + ".previous").read_bytes() == before
