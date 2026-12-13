import asyncio
from contextlib import asynccontextmanager

import pytest

from ozon_mcp.lightpanda_proxy import ConnectProxy, MAX_HEADER, InvalidRequest, connect_hostname


def request(authority="www.ozon.ru:443"):
    return f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode()


@asynccontextmanager
async def running_proxy(*, socks_mode="echo", **options):
    observed, handlers = [], set()

    async def socks(reader, writer):
        task = asyncio.current_task()
        handlers.add(task)
        try:
            assert await reader.readexactly(3) == b"\x05\x01\x00"
            if socks_mode == "timeout":
                await asyncio.Event().wait()
            writer.write(b"\x05\x02" if socks_mode == "auth" else b"\x05\x00")
            await writer.drain()
            if socks_mode == "auth":
                return
            assert await reader.readexactly(4) == b"\x05\x01\x00\x03"
            size = (await reader.readexactly(1))[0]
            host = (await reader.readexactly(size)).decode("ascii")
            port = int.from_bytes(await reader.readexactly(2), "big")
            observed.append((host, port))
            if socks_mode == "refused":
                writer.write(b"\x05\x05\x00\x01\x7f\x00\x00\x01\x01\xbb")
                await writer.drain()
                return
            writer.write(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x01\xbb")
            await writer.drain()
            while data := await reader.read(16384):
                if socks_mode != "silent":
                    writer.write(data)
                    await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            handlers.discard(task)
            writer.close()
            await writer.wait_closed()

    upstream = await asyncio.start_server(socks, "127.0.0.1", 0)
    proxy = ConnectProxy(upstream.sockets[0].getsockname()[1], **options)
    listener = await asyncio.start_server(proxy.handle, "127.0.0.1", 0, limit=MAX_HEADER)
    try:
        yield listener.sockets[0].getsockname()[1], observed, proxy
    finally:
        listener.close()
        await listener.wait_closed()
        await asyncio.wait_for(proxy.close(), 2)
        upstream.close()
        tasks = tuple(handlers)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await upstream.wait_closed()


async def client(port, data):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(data)
    await writer.drain()
    head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 2)
    return reader, writer, head


def test_socks_remote_dns_and_binary_relay_preserve_half_close():
    async def run():
        async with running_proxy() as (port, observed, _proxy):
            reader, writer, head = await client(port, request())
            assert head == b"HTTP/1.1 200 Connection Established\r\n\r\n"
            payload = b"\x16\x03\x01\x00\xffopaque\x00tls"
            writer.write(payload)
            await writer.drain()
            assert await asyncio.wait_for(reader.readexactly(len(payload)), 2) == payload
            writer.write_eof()
            assert await asyncio.wait_for(reader.read(), 2) == b""
            writer.close()
            await writer.wait_closed()
            assert observed == [("www.ozon.ru", 443)]
    asyncio.run(run())


@pytest.mark.parametrize("authority", [
    "127.0.0.1:443", "127.1:443", "0x7f.0.0.1:443", "[::1]:443", "www.ozon.ru:80",
    "localhost:443", "host.local:443", "host.internal:443", "host.localhost:443",
    "user@www.ozon.ru:443", "www.ozon.ru.:443", "-bad.example:443", "bad-.example:443",
    "a..example:443", "www.ozon.ru:0443", "www.ozon.ru:443/", "foo:443",
])
def test_authority_refusals_never_contact_socks(authority):
    async def run():
        async with running_proxy() as (port, observed, _proxy):
            reader, writer, head = await client(port, request(authority))
            assert head.startswith(b"HTTP/1.1 400 ")
            assert await asyncio.wait_for(reader.read(), 2) == b""
            writer.close()
            await writer.wait_closed()
            assert observed == []
    asyncio.run(run())


@pytest.mark.parametrize("data", [
    b"GET http://www.ozon.ru/ HTTP/1.1\r\nHost: www.ozon.ru\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/2.0\r\nHost: www.ozon.ru:443\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\nHost: other.example:443\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\nHost: www.ozon.ru:443\r\nHost: www.ozon.ru:443\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\nHost: www.ozon.ru:443\r\nTransfer-Encoding: chunked\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\nHost: www.ozon.ru:443\r\nContent-Length: 1\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\nHost: www.ozon.ru:443\r\nProxy-Authorization: unused\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\nHost: www.ozon.ru:443\r\nbad header: value\r\n\r\n",
    b"CONNECT www.ozon.ru:443 HTTP/1.1\r\nHost: www.ozon.ru:443\r\nX-Test: bad\x00value\r\n\r\n",
])
def test_plain_http_and_malformed_connect_are_not_a_general_proxy(data):
    with pytest.raises(InvalidRequest):
        connect_hostname(data)


def test_long_header_and_incomplete_header_timeout_close_connection():
    async def run():
        async with running_proxy(header_timeout=0.03) as (port, observed, _proxy):
            for data, code in ((b"X" * (MAX_HEADER + 4), 431), (b"CONNECT partial", 408)):
                reader, writer, head = await client(port, data)
                assert head.startswith(f"HTTP/1.1 {code} ".encode())
                assert await asyncio.wait_for(reader.read(), 2) == b""
                writer.close()
                await writer.wait_closed()
            assert observed == []
    asyncio.run(run())


@pytest.mark.parametrize("mode", ["auth", "refused", "timeout"])
def test_failed_or_timed_out_socks_handshake_never_returns_connect_success(mode):
    async def run():
        async with running_proxy(socks_mode=mode, handshake_timeout=0.03) as (port, _seen, _proxy):
            reader, writer, head = await client(port, request())
            assert head.startswith(b"HTTP/1.1 502 ")
            assert await asyncio.wait_for(reader.read(), 2) == b""
            writer.close()
            await writer.wait_closed()
    asyncio.run(run())


def test_connection_limit_rejects_excess_callers_without_socks_contact():
    async def run():
        async with running_proxy(max_connections=1) as (port, observed, _proxy):
            first_reader, first_writer = await asyncio.open_connection("127.0.0.1", port)
            first_writer.write(b"CONNECT partial")
            await first_writer.drain()
            await asyncio.sleep(0.01)
            reader, writer, head = await client(port, request())
            assert head.startswith(b"HTTP/1.1 503 ")
            assert observed == []
            writer.close()
            first_writer.close()
            await writer.wait_closed()
            await first_writer.wait_closed()
    asyncio.run(run())


def test_relay_deadline_and_shutdown_close_both_sides():
    async def run():
        async with running_proxy(socks_mode="silent", relay_timeout=0.03) as (port, _seen, _proxy):
            reader, writer, head = await client(port, request())
            assert b" 200 " in head
            writer.write(b"\x16\x03\x01opaque")
            await writer.drain()
            assert await asyncio.wait_for(reader.read(), 2) == b""
            writer.close()
            await writer.wait_closed()
        async with running_proxy() as (port, _seen, proxy):
            reader, writer, head = await client(port, request())
            assert b" 200 " in head
            await asyncio.wait_for(proxy.close(), 2)
            assert await asyncio.wait_for(reader.read(), 2) == b""
            writer.close()
            await writer.wait_closed()
    asyncio.run(run())


@pytest.mark.parametrize("notify", [False, True])
def test_cli_sigterm_closes_an_incomplete_active_connection(notify, tmp_path):
    import os
    from pathlib import Path
    import signal
    import socket
    import sys
    import tempfile

    if not hasattr(os, "geteuid") or os.geteuid() == 0:
        pytest.skip("CLI intentionally refuses root")

    async def run():
        ports = []
        for _ in range(2):
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                ports.append(sock.getsockname()[1])
        env = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parents[1] / "src"))
        notify_dir = tempfile.TemporaryDirectory(prefix="lc-nfy-", dir="/tmp")
        channel = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        channel.setblocking(False)
        if notify:
            address = str(Path(notify_dir.name) / "notify.sock")
            channel.bind(address)
            env["NOTIFY_SOCKET"] = address
        else:
            env.pop("NOTIFY_SOCKET", None)
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-m", "ozon_mcp.lightpanda_proxy",
            "--listen-port", str(ports[0]), "--socks-port", str(ports[1]),
            env=env, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
        )
        writer = None
        try:
            if notify:
                assert await asyncio.wait_for(
                    asyncio.get_running_loop().sock_recv(channel, 128), 2
                ) == b"READY=1"
                # No readiness retries: the notification must follow bind/listen.
                reader, writer = await asyncio.open_connection("127.0.0.1", ports[0])
            for _ in range(0 if notify else 100):
                try:
                    reader, writer = await asyncio.open_connection("127.0.0.1", ports[0])
                    break
                except OSError:
                    if process.returncode is not None:
                        pytest.fail("proxy exited before accepting connections")
                    await asyncio.sleep(0.01)
            assert writer is not None
            writer.write(b"CONNECT partial")
            await writer.drain()
            await asyncio.sleep(0.01)
            process.send_signal(signal.SIGTERM)
            assert await asyncio.wait_for(process.wait(), 2) == 0
            assert await asyncio.wait_for(reader.read(), 1) == b""
            assert await process.stderr.read() == b""
        finally:
            if writer is not None:
                writer.close()
                await writer.wait_closed()
            if process.returncode is None:
                process.kill()
                await process.wait()
            channel.close()
            notify_dir.cleanup()
    asyncio.run(run())
