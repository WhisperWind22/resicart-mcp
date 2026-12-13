"""Lightpanda must be opt-in, loopback-only and short-lived (no merchant requests)."""
import asyncio
import os
import pytest
from ozon_mcp import server_refresh as policy
from ozon_mcp import lightpanda_refresh as lp
from test_server_refresh import config


class FakeBrowser:
    def __init__(self): self.closed = False
    async def close(self): self.closed = True
    async def new_context(self, **kwargs): return kwargs


class FakeDriver:
    def __init__(self, *, success=True):
        self.browser=FakeBrowser();self.calls=[];self.stopped=False;self.success=success
        self.chromium=self
    async def connect_over_cdp(self,url,timeout=None):
        self.calls.append(url)
        if not self.success:raise RuntimeError('private token test')
        return self.browser
    async def stop(self): self.stopped=True


class FakeProc:
    def __init__(self): self.pid=987654;self.returncode=None;self.waited=False
    async def wait(self): self.waited=True;self.returncode=0


def test_config_lightpanda_is_explicit(tmp_path):
    raw=config(tmp_path);raw.update(browser='lightpanda',lightpanda_binary='/opt/localcart/lightpanda')
    got=policy.validate_config(raw)
    assert got['browser']=='lightpanda' and got['lightpanda_binary']=='/opt/localcart/lightpanda'
    for bad in ('lightpanda', '/opt/../bin/lightpanda', '/tmp/evil\n'):
        v=dict(raw,lightpanda_binary=bad)
        with pytest.raises(policy.ServerRefreshError,match='CONFIG_INVALID'):policy.validate_config(v)
    v=dict(raw);v.pop('lightpanda_binary')
    with pytest.raises(policy.ServerRefreshError,match='CONFIG_INVALID'):policy.validate_config(v)


def test_no_unexpected_lightpanda_path_in_chromium(tmp_path):
    raw=config(tmp_path);raw['lightpanda_binary']='/usr/bin/false'
    with pytest.raises(policy.ServerRefreshError,match='CONFIG_INVALID'):policy.validate_config(raw)


def test_launch_loopback_cdp_and_cleanup(monkeypatch,tmp_path):
    raw=config(tmp_path);raw.update(browser='lightpanda',lightpanda_binary='/opt/localcart/lightpanda')
    c=policy.validate_config(raw);d=FakeDriver();p=FakeProc();calls=[];signals=[]
    async def spawn(*args,**kw):calls.append((args,kw));return p
    async def start_driver():return d
    async def pause(t):pass
    monkeypatch.setattr(lp.os,'killpg',lambda pid,sig:signals.append((pid,sig)))
    async def scenario():
        b=await lp.launch(c, start_driver=start_driver,spawn=spawn,choose_port=lambda:47111,sleep=pause,check_binary=False)
        assert b is not None
        await b.close()
    asyncio.run(scenario())
    args,kw=calls[0]
    assert args[:2]==('/opt/localcart/lightpanda','serve')
    assert args[args.index('--host')+1]=='127.0.0.1'
    assert args[args.index('--port')+1]=='47111'
    assert kw['start_new_session'] is True
    assert kw['env']['LIGHTPANDA_DISABLE_TELEMETRY']=='true'
    assert kw['env']['LIGHTPANDA_DISABLE_CORE_DUMP']=='1'
    assert 'OPENAI_API_KEY' not in kw['env'] and 'SSH_AUTH_SOCK' not in kw['env']
    assert d.calls[0]=='ws://127.0.0.1:47111/'
    assert d.browser.closed and d.stopped and p.waited and signals


def test_failed_cdp_connection_destroys_child(monkeypatch,tmp_path):
    raw=config(tmp_path);raw.update(browser='lightpanda',lightpanda_binary='/opt/localcart/lightpanda')
    c=policy.validate_config(raw);d=FakeDriver(success=False);p=FakeProc();calls=[]
    async def spawn(*args,**kw):return p
    async def start_driver():return d
    async def pause(t):pass
    monkeypatch.setattr(lp.os,'killpg',lambda pid,sig:calls.append(sig))
    async def scenario():
        with pytest.raises(policy.ServerRefreshError,match='BROWSER_START_FAILED'):
            await lp.launch(c,start_driver=start_driver,spawn=spawn,choose_port=lambda:47111,sleep=pause,check_binary=False,attempts=2)
    asyncio.run(scenario())
    assert len(d.calls)==2 and d.stopped and p.waited and calls


def test_binary_symlink_or_world_writable_refused(tmp_path):
    target=tmp_path/'lightpanda';target.write_text('#!/bin/sh\n');target.chmod(0o755)
    assert lp.trusted_binary(str(target))==str(target)
    link=tmp_path/'other';link.symlink_to(target)
    with pytest.raises(policy.ServerRefreshError,match='BROWSER_START_FAILED'):lp.trusted_binary(str(link))
    target.chmod(0o777)
    with pytest.raises(policy.ServerRefreshError,match='BROWSER_START_FAILED'):lp.trusted_binary(str(target))


def test_binary_under_symlinked_directory_is_refused(tmp_path):
    directory = tmp_path / 'installation'
    directory.mkdir()
    target = directory / 'lightpanda'
    target.write_text('#!/bin/sh\n')
    target.chmod(0o755)
    shortcut = tmp_path / 'shortcut'
    shortcut.symlink_to(directory, target_is_directory=True)

    with pytest.raises(policy.ServerRefreshError, match='BROWSER_START_FAILED'):
        lp.trusted_binary(str(shortcut / 'lightpanda'))


def test_cancelled_connection_cleans_up_and_preserves_cancellation(monkeypatch, tmp_path):
    c = policy.validate_config(dict(config(tmp_path), browser='lightpanda',
                                   lightpanda_binary='/opt/localcart/lightpanda'))
    driver = FakeDriver()
    proc = FakeProc()
    signals = []
    monkeypatch.setattr(lp.os, 'killpg', lambda pid, sig: signals.append((pid, sig)))

    async def scenario():
        connecting = asyncio.Event()

        async def connect(*args, **kwargs):
            connecting.set()
            await asyncio.Event().wait()

        driver.connect_over_cdp = connect

        async def start_driver():
            return driver

        async def spawn(*args, **kwargs):
            return proc

        task = asyncio.create_task(lp.launch(
            c, start_driver=start_driver, spawn=spawn, choose_port=lambda: 47111,
            check_binary=False,
        ))
        await asyncio.wait_for(connecting.wait(), 1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    assert driver.stopped and proc.waited and signals


def test_cancelled_close_finishes_cleanup_before_propagating(monkeypatch, tmp_path):
    c = policy.validate_config(dict(config(tmp_path), browser='lightpanda',
                                   lightpanda_binary='/opt/localcart/lightpanda'))
    driver = FakeDriver()
    proc = FakeProc()
    monkeypatch.setattr(lp.os, 'killpg', lambda *args: None)

    async def scenario():
        closing = asyncio.Event()
        release = asyncio.Event()

        async def close_browser():
            closing.set()
            await release.wait()
            driver.browser.closed = True

        driver.browser.close = close_browser

        async def start_driver():
            return driver

        async def spawn(*args, **kwargs):
            return proc

        browser = await lp.launch(
            c, start_driver=start_driver, spawn=spawn, choose_port=lambda: 47111,
            check_binary=False,
        )
        task = asyncio.create_task(browser.close())
        await asyncio.wait_for(closing.wait(), 1)
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert driver.browser.closed and driver.stopped and proc.waited
        await browser.close()

    asyncio.run(scenario())


def test_concurrent_close_waits_for_the_same_cleanup(monkeypatch, tmp_path):
    c = policy.validate_config(dict(config(tmp_path), browser='lightpanda',
                                   lightpanda_binary='/opt/localcart/lightpanda'))
    driver = FakeDriver()
    proc = FakeProc()
    monkeypatch.setattr(lp.os, 'killpg', lambda *args: None)

    async def scenario():
        closing = asyncio.Event()
        release = asyncio.Event()
        close_calls = 0

        async def close_browser():
            nonlocal close_calls
            close_calls += 1
            closing.set()
            await release.wait()

        driver.browser.close = close_browser

        async def start_driver():
            return driver

        async def spawn(*args, **kwargs):
            return proc

        browser = await lp.launch(
            c, start_driver=start_driver, spawn=spawn, choose_port=lambda: 47111,
            check_binary=False,
        )
        first = asyncio.create_task(browser.close())
        await asyncio.wait_for(closing.wait(), 1)
        second = asyncio.create_task(browser.close())
        await asyncio.sleep(0)
        try:
            assert not second.done()
        finally:
            release.set()
            await asyncio.gather(first, second)
        assert close_calls == 1 and driver.stopped and proc.waited

    asyncio.run(scenario())
