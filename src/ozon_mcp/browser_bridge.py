"""Private local transport between a stdio server and Chrome's native host."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import secrets
import stat
import struct
import sys
import sysconfig
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

from . import browser_vault as _vault

HOST_NAME = "com.resicart.mcp_bridge"
MAX_REQUEST = 512 * 1024
MAX_RESPONSE = 8 * 1024 * 1024
_CALL_TIMEOUT = 60
_HANDSHAKE_TIMEOUT = 5
_HEADER = struct.Struct("=I")  # Chrome native messaging uses native byte order.
_ENDPOINT = re.compile(r"[a-f0-9]{24}\Z")
_TOKEN = re.compile(r"[a-f0-9]{32}\Z")
_CODES = frozenset({
    "BROWSER_NOT_CONNECTED", "BROWSER_TIMEOUT", "BROWSER_PROTOCOL_ERROR",
    "BROWSER_REQUEST_TOO_LARGE", "BROWSER_BRIDGE_BUSY", "BROWSER_BRIDGE_UNAVAILABLE",
    "BROWSER_BRIDGE_DENIED", "INVALID_ARGUMENTS",
})


class BridgeError(Exception):
    """A safe error code; raw IPC, OS and browser errors are never exposed."""

    def __init__(self, code: str):
        self.code = code if code in _CODES else "BROWSER_BRIDGE_UNAVAILABLE"
        super().__init__(self.code)


def _encode_frame(message: dict, limit: int) -> bytes:
    try:
        body = json.dumps(message, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("ascii")
    except (ValueError, TypeError, RecursionError):
        raise BridgeError("BROWSER_PROTOCOL_ERROR") from None
    if len(body) > limit:
        raise BridgeError("BROWSER_REQUEST_TOO_LARGE")
    return _HEADER.pack(len(body)) + body


def _frame_length(header: bytes, limit: int) -> int:
    length, = _HEADER.unpack(header)
    if not 0 < length <= limit:
        raise BridgeError("BROWSER_PROTOCOL_ERROR")
    return length


def _object(body: bytes) -> dict:
    try:
        value = _vault._decode_json(body)
    except (ValueError, RecursionError):
        raise BridgeError("BROWSER_PROTOCOL_ERROR") from None
    if not isinstance(value, dict):
        raise BridgeError("BROWSER_PROTOCOL_ERROR")
    return value


async def _read_frame(reader: asyncio.StreamReader, limit: int) -> dict:
    length = _frame_length(await reader.readexactly(_HEADER.size), limit)
    return _object(await reader.readexactly(length))


def _paths() -> tuple[Path, Path]:
    platform = _vault._platform()
    if platform == "darwin":
        support = _vault._home() / "Library" / "Application Support"
        root = support / "LocalCart" / "BrowserBridge"
        manifest = support / "Google" / "Chrome" / "NativeMessagingHosts" / f"{HOST_NAME}.json"
    elif platform == "win32":
        root = _vault._windows_local_app_data() / "LocalCart" / "BrowserBridge"
        manifest = root / f"{HOST_NAME}.json"
    elif platform.startswith("linux"):
        root = _vault._home() / ".config" / "LocalCart" / "BrowserBridge"
        manifest = _vault._home() / ".config" / "google-chrome" / "NativeMessagingHosts" / f"{HOST_NAME}.json"
    else:
        raise BridgeError("BROWSER_BRIDGE_UNAVAILABLE")
    return root / "registration.json", manifest


def _runtime_dir() -> Path:
    if _vault._platform() == "win32":
        config, _ = _paths()
        return config.parent / "run"
    # Do not use TMPDIR: Chrome and the stdio client need the same short socket path.
    parent = Path("/tmp").resolve(strict=True)
    info = parent.stat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or not info.st_mode & stat.S_ISVTX):
        raise BridgeError("BROWSER_BRIDGE_DENIED")
    return parent / f"resicart-mcp-{os.getuid()}"


def _prepare(directory: Path) -> None:
    if _vault._platform() == "win32":
        _vault._make_dirs(directory, private=True)
    else:
        try:
            directory.mkdir(mode=0o700)
        except FileExistsError:
            pass
    _vault._check_path(directory, private=True, directory=True)


def _secure_new(fd: int, path: Path) -> None:
    if _vault._platform() == "win32":
        _vault._windows_security(path, private=True, protect=True)
    else:
        os.fchmod(fd, 0o600)


@contextlib.contextmanager
def _exclusive(directory: Path):
    path = directory / "lock"
    flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    created = False
    try:
        fd = os.open(path, flags | os.O_CREAT | os.O_EXCL, 0o600)
        created = True
    except FileExistsError:
        _vault._check_path(path, private=True)
        fd = os.open(path, flags)
    locked = False
    try:
        if created:
            _secure_new(fd, path)
        previous = _vault._check_path(path, private=True)
        current = os.fstat(fd)
        if (previous.st_dev, previous.st_ino) != (current.st_dev, current.st_ino):
            raise BridgeError("BROWSER_BRIDGE_DENIED")
        try:
            _vault._lock_slot_fd(fd)
        except _vault.VaultError as error:
            if str(error) == "VAULT_BUSY":
                raise BridgeError("BROWSER_BRIDGE_BUSY") from None
            raise
        locked = True
        yield
    finally:
        try:
            if locked:
                _vault._lock_slot_fd(fd, unlock=True)
        finally:
            # Keep the lock inode stable across server exits and process crashes.
            os.close(fd)


def _read_endpoint(path: Path) -> tuple[str, str]:
    if _vault._platform() == "win32":
        _vault._check_chain(path.parent)
    _vault._check_path(path.parent, private=True, directory=True)
    info = _vault._check_path(path, private=True)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as source:
        opened = os.fstat(source.fileno())
        if (info.st_dev, info.st_ino) != (opened.st_dev, opened.st_ino):
            raise BridgeError("BROWSER_BRIDGE_DENIED")
        body = source.read(129)
    if len(body) > 128:
        raise BridgeError("BROWSER_BRIDGE_DENIED")
    value = _object(body)
    name, token = value.get("name"), value.get("token")
    if (set(value) != {"name", "token"} or not isinstance(name, str) or not _ENDPOINT.fullmatch(name)
            or not isinstance(token, str) or not _TOKEN.fullmatch(token)):
        raise BridgeError("BROWSER_BRIDGE_DENIED")
    return name, token


def _publish(path: Path, name: str, token: str) -> None:
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".endpoint-")
    temp_path = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as output:
            _secure_new(output.fileno(), temp_path)
            output.write(json.dumps({"name": name, "token": token}).encode("ascii"))
        os.replace(temp_path, path)
    finally:
        temp_path.unlink(missing_ok=True)


def _socket_path(directory: Path, name: str) -> Path:
    return directory / name


def _check_socket(path: Path) -> None:
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
        raise BridgeError("BROWSER_BRIDGE_DENIED")


def _remove_socket(path: Path) -> None:
    with contextlib.suppress(FileNotFoundError):
        _check_socket(path)
        path.unlink()


def _pipe_name(name: str) -> str:
    return rf"\\.\pipe\resicart-mcp-{name}"


def _windows_pipe(name: str, *, first: bool):
    """Create an overlapped byte pipe, rejecting remote clients and other user SIDs."""
    import ctypes
    from asyncio.windows_utils import PipeHandle
    from ctypes import wintypes as w

    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    ptr = ctypes.c_void_p
    signatures = (
        (advapi.OpenProcessToken, [w.HANDLE, w.DWORD, ctypes.POINTER(w.HANDLE)], w.BOOL),
        (advapi.GetTokenInformation, [w.HANDLE, ctypes.c_int, ptr, w.DWORD, ctypes.POINTER(w.DWORD)], w.BOOL),
        (advapi.ConvertSidToStringSidW, [ptr, ctypes.POINTER(ptr)], w.BOOL),
        (advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW,
         [w.LPCWSTR, w.DWORD, ctypes.POINTER(ptr), ctypes.POINTER(w.DWORD)], w.BOOL),
        (kernel.GetCurrentProcess, [], w.HANDLE),
        (kernel.CloseHandle, [w.HANDLE], w.BOOL),
        (kernel.LocalFree, [ptr], ptr),
        (kernel.CreateNamedPipeW, [w.LPCWSTR, *([w.DWORD] * 6), ptr], w.HANDLE),
    )
    for function, args, result in signatures:
        function.argtypes, function.restype = args, result

    class SecurityAttributes(ctypes.Structure):
        _fields_ = [("length", w.DWORD), ("descriptor", ptr), ("inherit", w.BOOL)]

    def require(success):
        if not success:
            raise ctypes.WinError(ctypes.get_last_error())

    token, length = w.HANDLE(), w.DWORD()
    require(advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x0008, ctypes.byref(token)))  # TOKEN_QUERY
    try:
        advapi.GetTokenInformation(token, 1, None, 0, ctypes.byref(length))  # TokenUser
        require(0 < length.value < 65536)
        data = ctypes.create_string_buffer(length.value)
        require(advapi.GetTokenInformation(token, 1, data, length, ctypes.byref(length)))
        sid = ptr()
        require(advapi.ConvertSidToStringSidW(ctypes.cast(data, ctypes.POINTER(ptr))[0], ctypes.byref(sid)))
        try:
            descriptor = ptr()
            user = ctypes.wstring_at(sid)
            require(advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                f"O:{user}D:P(A;;GA;;;{user})", 1, ctypes.byref(descriptor), None))
        finally:
            kernel.LocalFree(sid)
    finally:
        kernel.CloseHandle(token)
    try:
        attrs = SecurityAttributes(ctypes.sizeof(SecurityAttributes), descriptor, False)
        # PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | optional FILE_FLAG_FIRST_PIPE_INSTANCE.
        flags = 0x40000003 | (0x00080000 if first else 0)
        handle = kernel.CreateNamedPipeW(name, flags, 0x08, 255, 65536, 65536, 0, ctypes.byref(attrs))
        require(handle not in (None, ptr(-1).value))
        return PipeHandle(handle)
    finally:
        kernel.LocalFree(descriptor)


def _pipe_streams(loop, pipe, callback=None):
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader, callback)
    transport = loop._make_duplex_pipe_transport(pipe, protocol)
    if callback is None:
        return reader, asyncio.StreamWriter(transport, protocol, reader, loop)


async def _accept_pipes(loop, name: str, pipe, callback) -> None:
    try:
        while True:
            try:
                await loop._proactor.accept_pipe(pipe)
            except OSError as error:
                # The client may have closed its handle before ConnectNamedPipe ran.
                if getattr(error, "winerror", None) != 232:  # ERROR_NO_DATA
                    raise
                disconnected, pipe = pipe, None
                try:
                    pipe = _windows_pipe(name, first=False)
                finally:
                    disconnected.close()
                continue
            accepted, pipe = pipe, None
            try:
                # Keep an instance open so no other principal can claim the name.
                pipe = _windows_pipe(name, first=False)
                _pipe_streams(loop, accepted, callback)
            except BaseException:
                accepted.close()
                raise
    finally:
        if pipe is not None:
            pipe.close()


async def _connect() -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    directory = _runtime_dir()
    name, token = _read_endpoint(directory / "endpoint.json")
    if _vault._platform() == "win32":
        import _winapi
        from asyncio.windows_utils import PipeHandle

        # Open once, without granting the server Windows impersonation rights.
        flags = _winapi.FILE_FLAG_OVERLAPPED | 0x00110000  # SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
        handle = _winapi.CreateFile(_pipe_name(name), _winapi.GENERIC_READ | _winapi.GENERIC_WRITE,
                                    0, _winapi.NULL, _winapi.OPEN_EXISTING, flags, _winapi.NULL)
        reader, writer = _pipe_streams(asyncio.get_running_loop(), PipeHandle(handle))
    else:
        path = _socket_path(directory, name)
        _check_socket(path)
        reader, writer = await asyncio.open_unix_connection(path)
    try:
        proof = await asyncio.wait_for(reader.readexactly(len(token)), _HANDSHAKE_TIMEOUT)
        if not secrets.compare_digest(proof, token.encode("ascii")):
            raise BridgeError("BROWSER_BRIDGE_DENIED")
        return reader, writer
    except BaseException:
        writer.transport.abort()
        raise


@dataclass
class _Peer:
    writer: asyncio.StreamWriter
    next_id: int = 1
    pending: tuple[int, int, asyncio.Future] | None = None
    task: asyncio.Task | None = None


class Bridge:
    """One explicitly connected browser per private stdio listener."""

    def __init__(self, version: str):
        self.version = version
        self._queue = asyncio.Lock()
        self._peer: _Peer | None = None
        self._candidate: _Peer | None = None
        self._lifetime: contextlib.AsyncExitStack | None = None
        self._token = b""

    async def __aenter__(self) -> Bridge:
        if self._lifetime is not None:
            raise BridgeError("BROWSER_BRIDGE_BUSY")
        try:
            directory = _runtime_dir()
            _prepare(directory)
            marker = directory / "endpoint.json"
            async with contextlib.AsyncExitStack() as lifetime:
                lifetime.enter_context(_exclusive(directory))
                if marker.exists() or marker.is_symlink():
                    previous, _ = _read_endpoint(marker)
                    if _vault._platform() != "win32":
                        _remove_socket(_socket_path(directory, previous))
                    marker.unlink()
                name, token = secrets.token_hex(12), secrets.token_hex(16)
                self._token = token.encode("ascii")
                if _vault._platform() == "win32":
                    loop = asyncio.get_running_loop()
                    if not hasattr(loop, "_proactor"):
                        raise BridgeError("BROWSER_BRIDGE_UNAVAILABLE")
                    pipe = _windows_pipe(_pipe_name(name), first=True)
                    task = asyncio.create_task(_accept_pipes(loop, _pipe_name(name), pipe, self._accept))
                    lifetime.push_async_callback(self._stop_pipes, pipe, task)
                else:
                    path = _socket_path(directory, name)
                    lifetime.callback(path.unlink, missing_ok=True)
                    server = await asyncio.start_unix_server(self._accept, path, start_serving=False)
                    lifetime.push_async_callback(self._stop_server, server)
                    path.chmod(0o600)
                    await server.start_serving()
                lifetime.push_async_callback(self._stop_peer)
                lifetime.callback(marker.unlink, missing_ok=True)
                _publish(marker, name, token)
                self._lifetime = lifetime.pop_all()
        except _vault.VaultError as error:
            code = "BROWSER_BRIDGE_DENIED" if str(error) == "VAULT_DENIED" else "BROWSER_BRIDGE_UNAVAILABLE"
            raise BridgeError(code) from None
        except (OSError, ValueError):
            raise BridgeError("BROWSER_BRIDGE_UNAVAILABLE") from None
        return self

    async def __aexit__(self, *_exc) -> None:
        lifetime = self._lifetime
        self._lifetime = None
        if lifetime is not None:
            await lifetime.aclose()

    @staticmethod
    async def _stop_server(server) -> None:
        server.close()
        await server.wait_closed()

    @staticmethod
    async def _stop_pipes(pipe, task) -> None:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        # The task might have been cancelled before it first ran.
        pipe.close()

    async def _stop_peer(self) -> None:
        peer = self._candidate
        if peer is not None:
            self._drop(peer, "BROWSER_NOT_CONNECTED")
            peer.task.cancel()
            await asyncio.gather(peer.task, return_exceptions=True)

    def _accept(self, reader, writer) -> None:
        if self._lifetime is None or self._candidate is not None:
            writer.transport.abort()
            return
        peer = self._candidate = _Peer(writer)
        peer.task = asyncio.create_task(self._receive(reader, peer))

    def _drop(self, peer: _Peer, code: str) -> None:
        if self._candidate is peer:
            self._candidate = None
        if self._peer is peer:
            self._peer = None
        if peer.pending is not None:
            future = peer.pending[2]
            if not future.done():
                future.set_exception(BridgeError(code))
        peer.writer.transport.abort()

    async def _receive(self, reader, peer: _Peer) -> None:
        writer = peer.writer
        code = "BROWSER_NOT_CONNECTED"
        try:
            writer.write(self._token)
            await writer.drain()
            ready = await asyncio.wait_for(_read_frame(reader, MAX_REQUEST), _HANDSHAKE_TIMEOUT)
            if ready != {"type": "ready", "version": self.version}:
                return
            writer.write(_encode_frame({"type": "connected", "version": self.version}, MAX_REQUEST))
            self._peer = peer
            await writer.drain()
            while True:
                value = await _read_frame(reader, MAX_RESPONSE)
                response = value.get("response")
                pending = peer.pending
                if (set(value) != {"type", "id", "response"} or value["type"] != "response"
                        or pending is None or pending[2].done() or type(value["id"]) is not int
                        or value["id"] != pending[0] or not isinstance(response, dict)
                        or response.get("jsonrpc") != "2.0" or type(response.get("id")) is not int
                        or response["id"] != pending[1] or ("result" in response) == ("error" in response)):
                    raise BridgeError("BROWSER_PROTOCOL_ERROR")
                pending[2].set_result(response)
        except BridgeError as error:
            code = error.code
        except (OSError, EOFError, asyncio.TimeoutError):
            pass
        finally:
            self._drop(peer, code)

    async def call(self, message: dict) -> dict:
        peer = self._peer
        if peer is None:
            raise BridgeError("BROWSER_NOT_CONNECTED")
        async with self._queue:
            # A queued call belongs to the peer it observed before taking the lock.
            if self._peer is not peer:
                raise BridgeError("BROWSER_NOT_CONNECTED")
            if (not isinstance(message, dict) or message.get("jsonrpc") != "2.0"
                    or not isinstance(message.get("method"), str) or type(message.get("id")) is not int
                    or message["id"] <= 0):
                raise BridgeError("BROWSER_PROTOCOL_ERROR")
            request_id = peer.next_id
            frame = _encode_frame({"type": "request", "id": request_id, "message": message}, MAX_REQUEST)
            peer.next_id += 1
            response = asyncio.get_running_loop().create_future()
            peer.pending = request_id, message["id"], response

            async def exchange() -> dict:
                peer.writer.write(frame)
                await peer.writer.drain()
                return await response

            try:
                return await asyncio.wait_for(exchange(), _CALL_TIMEOUT)
            except asyncio.TimeoutError:
                self._drop(peer, "BROWSER_TIMEOUT")
                raise BridgeError("BROWSER_TIMEOUT") from None
            except (OSError, EOFError):
                self._drop(peer, "BROWSER_NOT_CONNECTED")
                raise BridgeError("BROWSER_NOT_CONNECTED") from None
            except asyncio.CancelledError:
                self._drop(peer, "BROWSER_NOT_CONNECTED")
                raise
            finally:
                peer.pending = None
                if response.done() and not response.cancelled():
                    response.exception()  # Drain a drop error even if the write failed first.
                else:
                    response.cancel()


def _read_native(fd: int, size: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < size:
        chunk = os.read(fd, size - len(chunks))
        if not chunk:
            raise EOFError
        chunks.extend(chunk)
    return bytes(chunks)


def _write_native(fd: int, body: bytes) -> None:
    remaining = memoryview(body)
    while remaining:
        remaining = remaining[os.write(fd, remaining):]


async def _relay(source: int, output: int) -> None:
    reader, writer = await _connect()
    loop = asyncio.get_running_loop()

    async def forward(header: bytes, body: bytes) -> None:
        writer.write(header)
        writer.write(body)
        await writer.drain()

    def from_chrome() -> None:
        limit = MAX_REQUEST  # The first frame must be ready, not a large response.
        try:
            while True:
                header = _read_native(source, _HEADER.size)
                body = _read_native(source, _frame_length(header, limit))
                coroutine = forward(header, body)
                try:
                    pending = asyncio.run_coroutine_threadsafe(coroutine, loop)
                except RuntimeError:
                    coroutine.close()
                    return
                pending.result()
                limit = MAX_RESPONSE
        except Exception:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(writer.transport.abort)

    # Raw os.read does not hold Python's buffered stdin lock on interpreter exit.
    threading.Thread(target=from_chrome, daemon=True).start()
    try:
        while True:
            header = await reader.readexactly(_HEADER.size)
            body = await reader.readexactly(_frame_length(header, MAX_REQUEST))
            _write_native(output, header)
            _write_native(output, body)
    finally:
        writer.transport.abort()


def _load_origin() -> str:
    config, _ = _paths()
    value = _vault._read_private_json(config)
    if (not isinstance(value, dict) or set(value) != {"schema", "origin"}
            or type(value["schema"]) is not int or value["schema"] != 1
            or not isinstance(value["origin"], str) or not _vault._ORIGIN.fullmatch(value["origin"])):
        raise BridgeError("BROWSER_BRIDGE_DENIED")
    return value["origin"]


def host_main() -> int:
    """Chrome native host entry point. The only stdout is native wire frames."""
    try:
        args = sys.argv[1:]
        if (len(args) not in (1, 2) or args[0] != _load_origin()
                or len(args) == 2 and not re.fullmatch(r"--parent-window=[0-9]{1,20}", args[1])):
            return 1
        source, output = sys.stdin.fileno(), sys.stdout.fileno()
        if _vault._platform() == "win32":
            import msvcrt
            msvcrt.setmode(source, os.O_BINARY)
            msvcrt.setmode(output, os.O_BINARY)
        asyncio.run(_relay(source, output))
    except (EOFError, BrokenPipeError):
        return 0
    except (BridgeError, _vault.VaultError, OSError, asyncio.TimeoutError, ValueError):
        return 1
    return 0


def _entrypoint() -> Path:
    name = "resicart-browser-host.exe" if _vault._platform() == "win32" else "resicart-browser-host"
    return Path(sysconfig.get_path("scripts")) / name


def _register_windows(manifest: Path) -> None:
    import winreg

    location = rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_NAME}"
    access = winreg.KEY_SET_VALUE | winreg.KEY_QUERY_VALUE | winreg.KEY_WOW64_32KEY
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, location, 0, access) as key:
        winreg.SetValueEx(key, None, 0, winreg.REG_SZ, str(manifest))
        if winreg.QueryValueEx(key, None) != (str(manifest), winreg.REG_SZ):
            raise BridgeError("BROWSER_BRIDGE_UNAVAILABLE")


def _install(extension_id: str) -> None:
    if not re.fullmatch(r"[a-p]{32}", extension_id):
        raise BridgeError("INVALID_ARGUMENTS")
    config, manifest = _paths()
    platform = _vault._platform()
    exe = _entrypoint()
    _vault._check_chain(exe.parent)
    _vault._check_path(exe)
    if platform == "win32" and exe.suffix.lower() != ".exe" or platform != "win32" and not os.access(exe, os.X_OK):
        raise BridgeError("BROWSER_BRIDGE_DENIED")
    _vault._make_dirs(config.parent, private=True)
    _vault._make_dirs(manifest.parent, private=platform == "win32")
    origin = f"chrome-extension://{extension_id}/"
    _vault._write_private_json(config, {"schema": 1, "origin": origin})
    _vault._write_private_json(manifest, {
        "name": HOST_NAME,
        "description": "ResiCart Browser MCP local bridge",
        "path": str(exe),
        "type": "stdio",
        "allowed_origins": [origin],
    })
    if platform == "win32":
        _register_windows(manifest)


def install_main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args == ["--help"]:
        print("Установка: resicart-browser-install --extension-id <Chrome extension ID>")
        return 0
    try:
        if len(args) != 2 or args[0] != "--extension-id":
            raise BridgeError("INVALID_ARGUMENTS")
        _install(args[1])
    except BridgeError as error:
        print(error.code, file=sys.stderr)
        return 1
    except _vault.VaultError as error:
        code = "BROWSER_BRIDGE_DENIED" if str(error) == "VAULT_DENIED" else "BROWSER_BRIDGE_UNAVAILABLE"
        print(code, file=sys.stderr)
        return 1
    except OSError:
        print("BROWSER_BRIDGE_UNAVAILABLE", file=sys.stderr)
        return 1
    print("Локальный мост Browser MCP зарегистрирован для выбранного расширения текущего пользователя.")
    return 0
