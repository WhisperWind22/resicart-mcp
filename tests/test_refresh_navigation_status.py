import importlib.util
from pathlib import Path
import pytest
P=Path(__file__).resolve().parents[1]/'src/ozon_mcp/refresh_navigation.py'
@pytest.fixture
def policy():
    spec=importlib.util.spec_from_file_location('renewal_status_test',P)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
@pytest.mark.parametrize('status,expected',[(200,None),(None,'BROWSER_FAILED'),(401,'REAUTH_REQUIRED'),(429,'COOLDOWN'),(403,'INTERACTIVE_AUTH_REQUIRED'),(498,'INTERACTIVE_AUTH_REQUIRED'),(500,'BROWSER_FAILED'),(302,'BROWSER_FAILED'),(True,'BROWSER_FAILED')])
def test_navigation_result_classification(policy,status,expected):
    assert policy.navigation_failure(status)==expected

@pytest.mark.parametrize('status,expected', [(None, 'BROWSER_FAILED'), (401, 'REAUTH_REQUIRED'),
    (429, 'COOLDOWN'), (403, 'INTERACTIVE_AUTH_REQUIRED'), (498, 'INTERACTIVE_AUTH_REQUIRED'),
    (500, 'BROWSER_FAILED')])
def test_actual_refresh_worker_routes_navigation_without_importing_credentials(monkeypatch, tmp_path, status, expected):
    import asyncio
    import time
    from types import SimpleNamespace
    from ozon_mcp import server_refresh as policy
    from ozon_mcp import server_refresh_runtime as runtime
    from test_server_refresh import config, put_seed
    from test_server_refresh_runtime import FakeBrowser, FakePage

    path, _ = put_seed(tmp_path, captured=time.time() - 3500)
    previous = path.read_bytes()
    settings = policy.validate_config(config(tmp_path))
    browser = FakeBrowser()

    async def navigate(self, *_args, **_kwargs):
        return None if status is None else SimpleNamespace(status=status)

    async def launch(_config):
        return browser

    def forbidden(*_args, **_kwargs):
        pytest.fail('Navigation failure must not import credentials')

    monkeypatch.setattr(FakePage, 'goto', navigate)
    monkeypatch.setattr(runtime, 'import_snapshot', forbidden)
    result = asyncio.run(runtime.refresh(settings, settings['jobs'][0], launch=launch))
    assert result['code'] == expected and result['imported'] is False
    assert path.read_bytes() == previous
    assert browser.events[-2:] == ['context_closed', 'browser_closed']
