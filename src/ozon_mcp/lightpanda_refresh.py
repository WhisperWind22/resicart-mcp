"""Disposable loopback Lightpanda CDP process for server-side credential renewal.

This never serves MCP tools or starts Chromium. All store traffic remains governed
by server_refresh_runtime's existing request allowlist and cookie validation.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
from pathlib import Path
import signal
import socket
import stat

from . import server_refresh as policy
from .browser_capture import strict_json


def verified_capabilities(config):
    """Opt in only to an operator-installed, hash-bound patched engine."""
    name = config.get("lightpanda_manifest")
    if name is None:
        return frozenset()
    try:
        path = Path(name)
        if not path.is_absolute() or ".." in path.parts:
            raise ValueError
        for parent in path.parents:
            if not stat.S_ISDIR(parent.lstat().st_mode):
                raise ValueError
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.getuid())
                    or info.st_mode & 0o022 or info.st_size > 16384):
                raise ValueError
            manifest = strict_json(stream.read(16385))
        fields = {"version", "engine", "source_commit", "patch_sha256", "binary_sha256", "capabilities"}
        if (not isinstance(manifest, dict) or set(manifest) != fields
                or type(manifest["version"]) is not int or manifest["version"] != 1
                or manifest["engine"] != "lightpanda"
                or manifest["source_commit"] != "44d096b9a910456faddbafc2b61a90de067a70d7"):
            raise ValueError
        for key in ("patch_sha256", "binary_sha256"):
            if (not isinstance(manifest[key], str) or len(manifest[key]) != 64
                    or any(c not in "0123456789abcdef" for c in manifest[key])):
                raise ValueError
        capabilities = manifest["capabilities"]
        allowed = {"cdp_cookie_header_exact", "reject_partitioned_cookie"}
        if (not isinstance(capabilities, list) or not capabilities
                or any(not isinstance(c, str) or c not in allowed for c in capabilities)
                or len(set(capabilities)) != len(capabilities)):
            raise ValueError
        executable = trusted_binary(config["lightpanda_binary"])
        with open(executable, "rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if digest != manifest["binary_sha256"]:
            raise ValueError
        return frozenset(capabilities)
    except (OSError, ValueError, TypeError, KeyError):
        raise policy.ServerRefreshError("POLICY_DENIED") from None


def trusted_binary(path: str) -> str:
    """Check an operator-managed executable without following path symlinks.

    Ownership and write-permission checks apply to the executable. Its installation
    directories must remain under the operator's control; this preflight does not
    pin an inode against a concurrent replacement by that operator.
    """
    try:
        executable = Path(path)
        if not executable.is_absolute() or ".." in executable.parts:
            raise ValueError
        for parent in executable.parents:
            if not stat.S_ISDIR(parent.lstat().st_mode):
                raise ValueError
        info = executable.lstat()
        if (
            not stat.S_ISREG(info.st_mode)
            or not info.st_mode & 0o111
            or info.st_mode & 0o022
            or info.st_uid not in (0, os.getuid())
        ):
            raise ValueError
        return str(executable)
    except (OSError, ValueError, TypeError):
        raise policy.ServerRefreshError("BROWSER_START_FAILED") from None


def free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def _signal_process(proc, sig, *, owns_process_group):
    try:
        if owns_process_group:
            # Only a child started with start_new_session=True owns this group.
            os.killpg(proc.pid, sig)
        elif proc.returncode is None:
            # The supervisor owns the inherited group, including this worker.
            proc.send_signal(sig)
    except ProcessLookupError:
        pass


async def _stop(proc, driver, browser=None, *, owns_process_group=True):
    if browser is not None:
        try:
            await asyncio.wait_for(browser.close(), 3)
        except Exception:
            pass
    if driver is not None:
        try:
            await asyncio.wait_for(driver.stop(), 3)
        except Exception:
            pass
    if proc is not None:
        _signal_process(proc, signal.SIGTERM, owns_process_group=owns_process_group)
        try:
            await asyncio.wait_for(proc.wait(), 2)
        except asyncio.TimeoutError:
            _signal_process(proc, signal.SIGKILL, owns_process_group=owns_process_group)
            try:
                await asyncio.wait_for(proc.wait(), 2)
            except asyncio.TimeoutError:
                pass
        finally:
            if owns_process_group:
                # A child may have exited while one of its descendants survived.
                _signal_process(proc, signal.SIGKILL, owns_process_group=True)


async def _finish_cleanup(task):
    """Finish bounded teardown even if its caller is cancelled again."""
    cancelled = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            cancelled = exc
    task.result()
    if cancelled is not None:
        raise cancelled


class OwnedLightpanda:
    def __init__(self, proc, driver, browser, *, owns_process_group=True):
        self._proc = proc
        self._driver = driver
        self._browser = browser
        self._owns_process_group = owns_process_group
        self._close_task = None

    async def new_context(self, **kwargs):
        if self._close_task is not None:
            raise policy.ServerRefreshError("BROWSER_FAILED")
        return await self._browser.new_context(**kwargs)

    async def close(self):
        if self._close_task is None:
            self._close_task = asyncio.create_task(
                _stop(
                    self._proc,
                    self._driver,
                    self._browser,
                    owns_process_group=self._owns_process_group,
                )
            )
        await _finish_cleanup(self._close_task)


async def launch(
    config,
    *,
    start_driver=None,
    spawn=None,
    choose_port=free_loopback_port,
    sleep=asyncio.sleep,
    check_binary=True,
    attempts=None,
    supervised=False,
):
    """Start an owned loopback CDP endpoint, never a configured remote URL.

    The worker entrypoint passes supervised=True to keep Lightpanda inside the
    supervisor's process group. Standalone callers own a separate child group.
    """
    if check_binary:
        trusted_binary(config["lightpanda_binary"])
        verified_capabilities(config)
    if start_driver is None:
        try:
            from playwright.async_api import async_playwright
        except ImportError:
            raise policy.ServerRefreshError("DEPENDENCY_MISSING") from None

        async def start_driver():
            return await async_playwright().start()

    if spawn is None:
        spawn = asyncio.create_subprocess_exec
    driver = proc = browser = None
    owner = None
    owns_process_group = not supervised
    try:
        port = choose_port()
        if type(port) is not int or not 1024 <= port <= 65535:
            raise ValueError
        driver = await start_driver()
        cmd = [
            config["lightpanda_binary"],
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--disable-metrics",
        ]
        if config.get("lightpanda_http_proxy"):
            cmd.extend(["--http-proxy", config["lightpanda_http_proxy"]])
        env = {
            **policy.worker_environment(),
            "LIGHTPANDA_DISABLE_TELEMETRY": "true",
            "LIGHTPANDA_DISABLE_CORE_DUMP": "1",
        }
        proc = await spawn(
            *cmd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            env=env,
            start_new_session=owns_process_group,
        )
        for _ in range(attempts if attempts is not None else 6):
            if proc.returncode is not None:
                break
            try:
                browser = await driver.chromium.connect_over_cdp(
                    f"ws://127.0.0.1:{port}/",
                    timeout=2000,
                )
                break
            except Exception:
                await sleep(0.2)
        if browser is None:
            raise policy.ServerRefreshError("BROWSER_START_FAILED")
        owner = OwnedLightpanda(proc, driver, browser, owns_process_group=owns_process_group)
        return owner
    except Exception:
        raise policy.ServerRefreshError("BROWSER_START_FAILED") from None
    finally:
        if owner is None:
            await _finish_cleanup(
                asyncio.create_task(
                    _stop(
                        proc,
                        driver,
                        browser,
                        owns_process_group=owns_process_group,
                    )
                )
            )
