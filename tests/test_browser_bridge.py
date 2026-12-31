"""Offline browser bridge tests using its actual OS transport and native framing."""

import asyncio
import json
import os
import stat
import struct
import sys
import tempfile
from pathlib import Path

import pytest

from ozon_mcp import browser_bridge as native

VERSION = "1.2.3"
EXTENSION_ID = "a" * 32
ORIGIN = f"chrome-extension://{EXTENSION_ID}/"


@pytest.fixture
def installation(monkeypatch, tmp_path):
    home = tmp_path / "home"
    home.mkdir(mode=0o700)
    monkeypatch.setattr(native._vault, "_home", lambda: home)
    if sys.platform == "win32":
        monkeypatch.setattr(native._vault, "_windows_local_app_data", lambda: home)
        runtime = home / "run"
        monkeypatch.setattr(native, "_runtime_dir", lambda: runtime)
        yield home, runtime
    else:
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="rb-") as folder:
            runtime = Path(folder) / "run"
            monkeypatch.setattr(native, "_runtime_dir", lambda: runtime)
            yield home, runtime


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, 5))


def request(id=41, **params):
    return {"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params}


def response(id=41, content=None):
    return {"jsonrpc": "2.0", "id": id, "result": {"content": content}}


async def send(writer, message):
    writer.write(native._encode_frame(message, native.MAX_RESPONSE))
    await writer.drain()


async def browser(version=VERSION):
    reader, writer = await native._connect()
    await send(writer, {"type": "ready", "version": version})
    if version == VERSION:
        assert await native._read_frame(reader, native.MAX_REQUEST) == {"type": "connected", "version": VERSION}
    return reader, writer


def test_native_host_roundtrip_and_idle_browser_exit(installation):
    home, runtime = installation
    config, _ = native._paths()
    native._vault._make_dirs(config.parent, private=True)
    native._vault._write_private_json(config, {"schema": 1, "origin": ORIGIN})
    child = """
import sys
from pathlib import Path
from ozon_mcp import browser_bridge as bridge
home, runtime = sys.argv[1:3]
bridge._vault._home = lambda: Path(home)
bridge._vault._windows_local_app_data = lambda: Path(home)
bridge._runtime_dir = lambda: Path(runtime)
sys.argv = ['resicart-browser-host', *sys.argv[3:]]
raise SystemExit(bridge.host_main())
"""

    async def scenario():
        async with native.Bridge(VERSION) as bridge:
            with pytest.raises(native.BridgeError, match="^BROWSER_NOT_CONNECTED$"):
                await bridge.call(request())
            forbidden = await asyncio.create_subprocess_exec(
                sys.executable, "-c", child, str(home), str(runtime), ORIGIN.replace("a" * 32, "b" * 32),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            assert await forbidden.communicate() == (b"", b"")
            assert forbidden.returncode == 1
            host = await asyncio.create_subprocess_exec(
                sys.executable, "-c", child, str(home), str(runtime), ORIGIN, "--parent-window=123",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            try:
                await send(host.stdin, {"type": "ready", "version": VERSION})
                assert await native._read_frame(host.stdout, native.MAX_REQUEST) == {
                    "type": "connected", "version": VERSION,
                }
                for sequence, message_id in enumerate((41, 8), start=1):
                    query = request(message_id, name="search", sample="поиск")
                    call = asyncio.create_task(bridge.call(query))
                    assert await native._read_frame(host.stdout, native.MAX_REQUEST) == {
                        "type": "request", "id": sequence, "message": query,
                    }
                    expected = response(message_id, "x" * (600 * 1024))
                    await send(host.stdin, {"type": "response", "id": sequence, "response": expected})
                    assert await call == expected
                # Closing Chrome stdin while idle must close the IPC peer without needing a call.
                host.stdin.close()
                assert await host.wait() == 0
                assert await host.stderr.read() == b""
                with pytest.raises(native.BridgeError, match="^BROWSER_NOT_CONNECTED$"):
                    await bridge.call(request())
            finally:
                if host.returncode is None:
                    host.kill()
                    await host.wait()

    run(scenario())


def test_stale_browser_is_rejected_and_listener_survives(installation):
    async def scenario():
        async with native.Bridge(VERSION) as bridge:
            reader, writer = await browser("0.1.0")
            try:
                assert await reader.read() == b""
                with pytest.raises(native.BridgeError, match="^BROWSER_NOT_CONNECTED$"):
                    await bridge.call(request())
            finally:
                writer.close()
            reader, writer = await browser()
            try:
                with pytest.raises(asyncio.IncompleteReadError):
                    await native._connect()
                call = asyncio.create_task(bridge.call(request()))
                assert (await native._read_frame(reader, native.MAX_REQUEST))["id"] == 1
                await send(writer, {"type": "response", "id": 1, "response": response()})
                assert await call == response()
            finally:
                writer.close()

    run(scenario())


@pytest.mark.parametrize("failure", ["wrong-sequence", "wrong-jsonrpc-id", "oversize", "timeout", "browser-disconnect"])
def test_failure_drops_session_without_replaying_queued_call(installation, monkeypatch, failure):
    if failure == "timeout":
        monkeypatch.setattr(native, "_CALL_TIMEOUT", 0.15)

    async def scenario():
        async with native.Bridge(VERSION) as bridge:
            reader, writer = await browser()
            first = asyncio.create_task(bridge.call(request()))
            assert (await native._read_frame(reader, native.MAX_REQUEST))["message"] == request()
            queued = asyncio.create_task(bridge.call(request(99)))
            await asyncio.sleep(0)  # Let the queued call capture the current session.
            expected = "BROWSER_PROTOCOL_ERROR"
            if failure == "wrong-sequence":
                await send(writer, {"type": "response", "id": 2, "response": response()})
            elif failure == "wrong-jsonrpc-id":
                await send(writer, {"type": "response", "id": 1, "response": response(42)})
            elif failure == "oversize":
                writer.write(struct.pack("=I", native.MAX_RESPONSE + 1))
                await writer.drain()
            elif failure == "timeout":
                expected = "BROWSER_TIMEOUT"
            else:
                expected = "BROWSER_NOT_CONNECTED"
                writer.close()
            with pytest.raises(native.BridgeError, match=f"^{expected}$"):
                await first
            assert await reader.read() == b""
            writer.close()
            new_reader, new_writer = await browser()
            try:
                with pytest.raises(native.BridgeError, match="^BROWSER_NOT_CONNECTED$"):
                    await queued
                call = asyncio.create_task(bridge.call(request(42)))
                assert await native._read_frame(new_reader, native.MAX_REQUEST) == {
                    "type": "request", "id": 1, "message": request(42),
                }
                await send(new_writer, {"type": "response", "id": 1, "response": response(42)})
                assert await call == response(42)
            finally:
                new_writer.close()

    run(scenario())


def test_queued_call_cannot_cross_into_a_live_replacement_session(installation):
    async def scenario():
        async with native.Bridge(VERSION) as bridge:
            _, old_writer = await browser()
            old_receiver = bridge._peer.task
            async with bridge._queue:
                queued = asyncio.create_task(bridge.call(request(99)))
                await asyncio.sleep(0)
                old_writer.close()
                await old_receiver
                new_reader, new_writer = await browser()
            try:
                with pytest.raises(native.BridgeError, match="^BROWSER_NOT_CONNECTED$"):
                    await queued
                call = asyncio.create_task(bridge.call(request()))
                assert await native._read_frame(new_reader, native.MAX_REQUEST) == {
                    "type": "request", "id": 1, "message": request(),
                }
                await send(new_writer, {"type": "response", "id": 1, "response": response()})
                assert await call == response()
            finally:
                new_writer.close()

    run(scenario())


def test_oversized_request_never_reaches_browser(installation):
    async def scenario():
        async with native.Bridge(VERSION) as bridge:
            reader, writer = await browser()
            try:
                with pytest.raises(native.BridgeError, match="^BROWSER_REQUEST_TOO_LARGE$"):
                    await bridge.call(request(payload="x" * native.MAX_REQUEST))
                call = asyncio.create_task(bridge.call(request()))
                assert await native._read_frame(reader, native.MAX_REQUEST) == {
                    "type": "request", "id": 1, "message": request(),
                }
                await send(writer, {"type": "response", "id": 1, "response": response()})
                assert await call == response()
            finally:
                writer.close()

    run(scenario())


def test_listener_is_exclusive_and_old_browser_cannot_reach_replacement(installation):
    _, runtime = installation

    async def scenario():
        async with native.Bridge(VERSION):
            reader, writer = await browser()
            with pytest.raises(native.BridgeError, match="^BROWSER_BRIDGE_BUSY$"):
                async with native.Bridge(VERSION):
                    pytest.fail("Second listener replaced the active endpoint")
        assert await reader.read() == b""
        assert not (runtime / "endpoint.json").exists()
        writer.close()
        async with native.Bridge(VERSION) as restored:
            with pytest.raises(native.BridgeError, match="^BROWSER_NOT_CONNECTED$"):
                await restored.call(request())

    run(scenario())


@pytest.mark.skipif(os.name == "nt", reason="Tests POSIX file modes and symlinks")
@pytest.mark.parametrize("mutation", ["shared-directory", "symlink-directory", "shared-marker", "symlink-marker"])
def test_unsafe_rendezvous_is_refused(installation, mutation):
    _, runtime = installation
    outside = runtime.with_name("outside")
    outside.write_text("untouched", encoding="ascii")
    marker = runtime / "endpoint.json"
    if mutation == "symlink-directory":
        runtime.symlink_to(outside)
    else:
        runtime.mkdir(mode=0o700)
        if mutation == "shared-directory":
            runtime.chmod(0o755)
        elif mutation == "shared-marker":
            marker.write_text("{}", encoding="ascii")
            marker.chmod(0o644)
        else:
            marker.symlink_to(outside)

    async def scenario():
        with pytest.raises(native.BridgeError, match="^BROWSER_BRIDGE_DENIED$"):
            async with native.Bridge(VERSION):
                pytest.fail("Unsafe rendezvous accepted")
        assert outside.read_text(encoding="ascii") == "untouched"

    run(scenario())


@pytest.mark.skipif(os.name == "nt", reason="Offline install test must not touch the real Windows registry")
def test_installer_registers_only_the_chosen_extension(installation, monkeypatch, capsys):
    home, _ = installation
    executable = home / "bin" / "resicart-browser-host"
    executable.parent.mkdir(mode=0o700)
    executable.touch(mode=0o700)
    monkeypatch.setattr(native, "_entrypoint", lambda: executable)
    config, manifest = native._paths()
    assert native.install_main(["--extension-id", "*"]) == 1
    assert capsys.readouterr().err == "INVALID_ARGUMENTS\n"
    assert not config.exists() and not manifest.exists()
    assert native.install_main(["--extension-id", EXTENSION_ID]) == 0
    assert native._load_origin() == ORIGIN
    installed = json.loads(manifest.read_bytes())
    assert (installed["name"], installed["type"], installed["path"], installed["allowed_origins"]) == (
        "com.resicart.mcp_bridge", "stdio", str(executable), [ORIGIN],
    )
    assert stat.S_IMODE(config.stat().st_mode) == 0o600
    assert stat.S_IMODE(config.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(manifest.stat().st_mode) == 0o600
