"""Bounded loopback HTTPS CONNECT -> loopback SOCKS5 remote-DNS bridge.

This endpoint has no HTTP authentication. Its deployment must fence the listener
by kernel UID before starting it; loopback alone does not authenticate callers.
It never parses or logs the relayed TLS stream, HTTP headers or credentials.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import re
import signal
import socket
import sys

MAX_HEADER = 8192
MAX_CONNECTIONS = 8
HOST_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
HEADER_NAME = re.compile(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+")


class InvalidRequest(ValueError):
    pass


def connect_hostname(header):
    """Return a DNS name only; the caller cannot select a target TCP port."""
    if not isinstance(header, bytes) or len(header) > MAX_HEADER or not header.endswith(b"\r\n\r\n"):
        raise InvalidRequest
    lines = header[:-4].split(b"\r\n")
    if not lines or len(lines) > 65:
        raise InvalidRequest
    try:
        method, authority, version = lines[0].decode("ascii").split(" ")
    except (UnicodeDecodeError, ValueError):
        raise InvalidRequest from None
    if method != "CONNECT" or version not in ("HTTP/1.1", "HTTP/1.0"):
        raise InvalidRequest
    host, separator, port = authority.rpartition(":")
    host = host.casefold()
    labels = host.split(".")
    if (not separator or port != "443" or len(host) > 253 or len(labels) < 2
            or any(not HOST_LABEL.fullmatch(label) for label in labels)
            or labels[-1].isdigit() or labels[-1] in ("local", "internal", "localhost")
            or host == "localhost"):
        raise InvalidRequest
    seen = set()
    for line in lines[1:]:
        name, separator, value = line.partition(b":")
        if (not separator or not HEADER_NAME.fullmatch(name)
                or any(c < 32 and c != 9 or c == 127 for c in value)):
            raise InvalidRequest
        name = name.lower()
        value = value.strip(b" \t")
        if name in (b"host", b"content-length", b"transfer-encoding", b"proxy-authorization"):
            if name in seen:
                raise InvalidRequest
            seen.add(name)
            if name == b"host":
                if value.lower() != authority.encode("ascii").lower():
                    raise InvalidRequest
            elif name != b"content-length" or value != b"0":
                raise InvalidRequest
    if version == "HTTP/1.1" and b"host" not in seen:
        raise InvalidRequest
    return host


async def _close(writer):
    writer.close()
    try:
        await asyncio.wait_for(writer.wait_closed(), 1)
    except (OSError, asyncio.TimeoutError):
        pass


class ConnectProxy:
    def __init__(self, socks_port, *, max_connections=MAX_CONNECTIONS,
                 header_timeout=5, handshake_timeout=5, relay_timeout=180):
        if (type(socks_port) is not int or not 1024 <= socks_port <= 65535
                or type(max_connections) is not int or not 1 <= max_connections <= MAX_CONNECTIONS
                or any(type(value) not in (int, float) or not 0 < value <= maximum
                       for value, maximum in ((header_timeout, 30), (handshake_timeout, 30),
                                              (relay_timeout, 180)))):
            raise ValueError("INVALID_PROXY_CONFIG")
        self.socks_port = socks_port
        self.max_connections = max_connections
        self.header_timeout = header_timeout
        self.handshake_timeout = handshake_timeout
        self.relay_timeout = relay_timeout
        self._tasks = set()
        self._writers = set()
        self._closing = False

    async def _response(self, writer, status):
        # Fixed responses never reflect the authority, headers or SOCKS details.
        phrases = {400: "Bad Request", 408: "Request Timeout", 431: "Request Header Fields Too Large",
                   502: "Bad Gateway", 503: "Service Unavailable"}
        writer.write(f"HTTP/1.1 {status} {phrases[status]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
        await asyncio.wait_for(writer.drain(), 1)

    async def _connect(self, host):
        reader, writer = await asyncio.open_connection("127.0.0.1", self.socks_port, limit=MAX_HEADER)
        self._writers.add(writer)
        try:
            writer.write(b"\x05\x01\x00")
            await writer.drain()
            if await reader.readexactly(2) != b"\x05\x00":
                raise OSError("SOCKS_HANDSHAKE_FAILED")
            encoded = host.encode("ascii")
            writer.write(b"\x05\x01\x00\x03" + bytes((len(encoded),)) + encoded + b"\x01\xbb")
            await writer.drain()
            version, result, reserved, address_type = await reader.readexactly(4)
            if version != 5 or result != 0 or reserved != 0:
                raise OSError("SOCKS_CONNECT_FAILED")
            if address_type == 1:
                length = 4
            elif address_type == 4:
                length = 16
            elif address_type == 3:
                length = (await reader.readexactly(1))[0]
                if not length:
                    raise OSError("SOCKS_REPLY_INVALID")
            else:
                raise OSError("SOCKS_REPLY_INVALID")
            await reader.readexactly(length + 2)
            return reader, writer
        except BaseException:
            self._writers.discard(writer)
            await _close(writer)
            raise

    @staticmethod
    async def _pump(reader, writer):
        while True:
            data = await reader.read(16384)
            if not data:
                if writer.can_write_eof():
                    writer.write_eof()
                    await writer.drain()
                return
            writer.write(data)
            await writer.drain()

    async def _relay(self, client_reader, client_writer, remote_reader, remote_writer):
        tasks = [asyncio.create_task(self._pump(client_reader, remote_writer)),
                 asyncio.create_task(self._pump(remote_reader, client_writer))]
        try:
            await asyncio.wait_for(asyncio.gather(*tasks), self.relay_timeout)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def handle(self, reader, writer):
        task = asyncio.current_task()
        if self._closing or len(self._tasks) >= self.max_connections:
            try:
                await self._response(writer, 503)
            except (OSError, asyncio.TimeoutError):
                pass
            await _close(writer)
            return
        self._tasks.add(task)
        self._writers.add(writer)
        remote_writer = None
        try:
            try:
                header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), self.header_timeout)
                if len(header) > MAX_HEADER:
                    await self._response(writer, 431)
                    return
                host = connect_hostname(header)
            except (asyncio.LimitOverrunError, ValueError) as error:
                await self._response(writer, 431 if isinstance(error, asyncio.LimitOverrunError) else 400)
                return
            except asyncio.IncompleteReadError:
                await self._response(writer, 400)
                return
            except asyncio.TimeoutError:
                await self._response(writer, 408)
                return
            try:
                remote_reader, remote_writer = await asyncio.wait_for(
                    self._connect(host), self.handshake_timeout
                )
            except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError):
                await self._response(writer, 502)
                return
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await asyncio.wait_for(writer.drain(), 1)
            await self._relay(reader, writer, remote_reader, remote_writer)
        except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            # Once CONNECT succeeded, failures only close the opaque stream.
            # No data from a TLS tunnel may be interpreted as another request.
            pass
        finally:
            self._tasks.discard(task)
            for target in (remote_writer, writer):
                if target is not None:
                    self._writers.discard(target)
                    await _close(target)

    async def close(self):
        self._closing = True
        for writer in tuple(self._writers):
            writer.close()
        tasks = tuple(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


def _notify(state):
    """Signal only this process's systemd manager; standalone mode is a no-op."""
    address = os.environ.get("NOTIFY_SOCKET")
    if not address:
        return
    if address.startswith("@"):
        address = "\0" + address[1:]
    elif not address.startswith("/"):
        raise OSError("INVALID_NOTIFY_SOCKET")
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as channel:
        channel.settimeout(1)
        channel.sendto(state.encode("ascii"), address)


async def serve(listen_port, socks_port):
    if listen_port == socks_port:
        raise ValueError("INVALID_PROXY_CONFIG")
    proxy = ConnectProxy(socks_port)
    server = await asyncio.start_server(proxy.handle, "127.0.0.1", listen_port,
                                        limit=MAX_HEADER, backlog=MAX_CONNECTIONS,
                                        reuse_address=False)
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for name in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(name, stopped.set)
    try:
        _notify("READY=1")
        await stopped.wait()
    finally:
        server.close()
        await proxy.close()
        await server.wait_closed()
        for name in (signal.SIGTERM, signal.SIGINT):
            loop.remove_signal_handler(name)


def _port(value):
    try:
        number = int(value)
        if 1024 <= number <= 65535:
            return number
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("expected a port between 1024 and 65535")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--listen-port", type=_port, default=19634)
    parser.add_argument("--socks-port", type=_port, default=19633)
    args = parser.parse_args(argv)
    if os.geteuid() == 0:
        print("ROOT_DENIED", file=sys.stderr)
        return 2
    try:
        asyncio.run(serve(args.listen_port, args.socks_port))
        return 0
    except (OSError, ValueError):
        print("LIGHTPANDA_PROXY_START_FAILED", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
