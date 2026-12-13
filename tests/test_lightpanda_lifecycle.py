"""Real child processes exercise ownership; no browser or merchant is contacted."""

import asyncio
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import textwrap
import time

import pytest

from ozon_mcp import lightpanda_refresh as lp
from test_lightpanda_server import FakeDriver

pytestmark = pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="Linux process ownership"
)


def test_supervised_close_kills_only_its_child():
    async def scenario():
        driver = FakeDriver()
        processes = []

        async def start_driver():
            return driver

        async def spawn(*args, **kwargs):
            process = await asyncio.create_subprocess_exec(
                sys.executable,
                "-c",
                "import time; time.sleep(60)",
                **kwargs,
            )
            processes.append(process)
            return process

        browser = None
        try:
            browser = await lp.launch(
                {"lightpanda_binary": sys.executable},
                start_driver=start_driver,
                spawn=spawn,
                choose_port=lambda: 47111,
                check_binary=False,
                supervised=True,
            )
            process = processes[0]
            assert os.getpgid(process.pid) == os.getpgrp()
            await browser.close()
            assert process.returncode is not None and driver.stopped
        finally:
            if browser is not None:
                await browser.close()
            for process in processes:
                if process.returncode is None:
                    process.kill()
                await process.wait()

    asyncio.run(scenario())


def test_supervisor_group_kill_reaches_lightpanda_child():
    source = textwrap.dedent("""
        import asyncio, os, sys
        from ozon_mcp import lightpanda_refresh as lp

        class Browser:
            async def close(self):
                pass

        class Driver:
            @property
            def chromium(self):
                return self
            async def connect_over_cdp(self, *args, **kwargs):
                return Browser()
            async def stop(self):
                pass

        async def main():
            async def start_driver():
                return Driver()
            async def spawn(*args, **kwargs):
                process = await asyncio.create_subprocess_exec(
                    sys.executable, '-c', 'import time; time.sleep(60)', **kwargs)
                print(process.pid, os.getpgid(process.pid), flush=True)
                return process
            browser = await lp.launch(
                {'lightpanda_binary': sys.executable}, start_driver=start_driver,
                spawn=spawn, choose_port=lambda: 47111, check_binary=False,
                supervised=True)
            await asyncio.Event().wait()

        asyncio.run(main())
    """)
    worker = subprocess.Popen(
        [sys.executable, "-c", source],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        start_new_session=True,
    )
    child_pid = None
    try:
        assert select.select([worker.stdout], [], [], 5)[0], "worker did not start its child"
        line = worker.stdout.readline().split()
        assert len(line) == 2, "worker exited before starting its child"
        child_pid, child_group = map(int, line)
        assert child_group == worker.pid
        os.killpg(worker.pid, signal.SIGKILL)
        worker.wait(timeout=5)
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            try:
                status = Path(f"/proc/{child_pid}/stat").read_text().split()[2]
            except FileNotFoundError:
                break
            if status == "Z":
                break
            time.sleep(0.01)
        else:
            pytest.fail("Lightpanda child survived supervisor process-group cleanup")
    finally:
        try:
            os.killpg(worker.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        worker.wait(timeout=5)
        worker.stdout.close()
        if child_pid is not None:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
