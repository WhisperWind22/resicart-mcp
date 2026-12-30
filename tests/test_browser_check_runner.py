"""Offline runner regressions; these do not claim to launch Chromium."""
from __future__ import annotations

import importlib.util
import ast
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from types import SimpleNamespace
import venv

import pytest


ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "scripts/check-browser.py"
HARNESSES = [
    "check-browser-mcp-dom.py",
    "check-browser-mcp-ui.py",
    "check-browser-restart.py",
    "check-ozon-order.py",
    "check-ozon-fresh-cart.py",
    "check-aliexpress-order.py",
    "check-marketplace-edits.py",
    "check-browser-parity-dom.py",
    "check-browser-parity-ui.py",
    "check-browser-product-accuracy-dom.py",
    "check-grocery-ml-dom.py",
]


@pytest.fixture
def recorder(tmp_path: Path) -> tuple[Path, Path]:
    scripts = tmp_path / 'checkout with spaces' / 'scripts'
    scripts.mkdir(parents=True)
    runner = scripts / RUNNER.name
    shutil.copyfile(RUNNER, runner)
    log = tmp_path / "calls.jsonl"
    for name in HARNESSES:
        (scripts / name).write_text(
            "import json, os, pathlib, sys\n"
            "name = pathlib.Path(__file__).name\n"
            "with open(os.environ['FIXTURE_CALLS'], 'a', encoding='utf-8') as out:\n"
            " out.write(json.dumps({'name': name, 'cwd': os.getcwd(), 'python': sys.executable, "
            "'extension': os.getenv('LOCALCART_EXTENSION_ROOT'), "
            "'chromium': os.getenv('LOCALCART_TEST_CHROMIUM')}) + '\\n')\n"
            "sys.exit(37 if name == os.getenv('FIXTURE_FAIL') else 0)\n",
            encoding='utf-8',
        )
    return runner, log


def run(runner: Path, tmp_path: Path, python: Path | None, log: Path, **env):
    environment = {k: v for k, v in os.environ.items() if not k.startswith('LOCALCART_')}
    environment.update(FIXTURE_CALLS=str(log), **env)
    if python is not None:
        environment['LOCALCART_PYTHON'] = str(python)
    return subprocess.run(
        [sys.executable, str(runner)], cwd=tmp_path, env=environment,
        capture_output=True, text=True, timeout=20, check=False,
    )


def test_runner_uses_selected_python_and_runs_all_harnesses_from_checkout(tmp_path, recorder):
    runner, log = recorder
    environment = tmp_path / 'selected python'
    venv.create(environment, with_pip=False, symlinks=os.name != 'nt')
    python = environment / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
    result = run(runner, tmp_path, python, log,
                 LOCALCART_EXTENSION_ROOT=str(tmp_path / 'unpacked extension'),
                 LOCALCART_TEST_CHROMIUM=str(tmp_path / 'selected chromium'))
    assert result.returncode == 0, result.stderr
    calls = [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]
    assert [call['name'] for call in calls] == HARNESSES
    assert all(Path(call['cwd']) == runner.parent.parent for call in calls)
    assert all(Path(call['python']) == python for call in calls)
    assert all(call['extension'] == str(tmp_path / 'unpacked extension') for call in calls)
    assert all(call['chromium'] == str(tmp_path / 'selected chromium') for call in calls)


@pytest.mark.parametrize('failed', HARNESSES)
def test_runner_preserves_failure_and_does_not_run_later_harnesses(tmp_path, recorder, failed):
    runner, log = recorder
    result = run(runner, tmp_path, None, log, FIXTURE_FAIL=failed)
    assert result.returncode == 37, result.stderr
    calls = [json.loads(line)['name'] for line in log.read_text(encoding='utf-8').splitlines()]
    assert calls == HARNESSES[:HARNESSES.index(failed) + 1]
    assert 'passed' not in result.stdout.lower()


def test_runner_defaults_to_its_current_interpreter(tmp_path, recorder):
    runner, log = recorder
    result = run(runner, tmp_path, None, log)
    assert result.returncode == 0, result.stderr
    calls = [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]
    assert len(calls) == len(HARNESSES)
    assert all(Path(call['python']) == Path(sys.executable) for call in calls)


def test_runner_rejects_missing_python_without_successful_skip(tmp_path, recorder):
    runner, log = recorder
    result = run(runner, tmp_path, tmp_path / 'missing-python', log)
    assert result.returncode != 0
    assert not log.exists()
    assert 'LOCALCART_PYTHON' in result.stderr
    assert 'passed' not in result.stdout.lower()


@pytest.fixture
def support(monkeypatch):
    for name in ('LOCALCART_EXTENSION_ROOT', 'LOCALCART_TEST_CHROMIUM'):
        monkeypatch.delenv(name, raising=False)
    spec = importlib.util.spec_from_file_location('browser_test_support', ROOT / 'scripts/browser_test_support.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_extension_defaults_to_checkout_and_reads_manifest(support):
    extension = support.extension_root()
    assert extension == ROOT / 'extensions/resicart-browser-mcp'
    assert support.manifest_version(extension) == json.loads((extension / 'manifest.json').read_text(encoding='utf-8'))['version']


def test_extension_override_reads_the_unpacked_artifact(support, tmp_path, monkeypatch):
    extension = tmp_path / 'unpacked extension'
    extension.mkdir()
    (extension / 'manifest.json').write_text('{"version":"9.8.7"}')
    monkeypatch.setenv('LOCALCART_EXTENSION_ROOT', str(extension))
    assert support.extension_root() == extension
    assert support.manifest_version(extension) == '9.8.7'


@pytest.mark.parametrize('value', ['', 'extensions/resicart-browser-mcp', '/missing-localcart-fixture'])
def test_extension_override_must_exist_and_be_absolute(support, monkeypatch, value):
    monkeypatch.setenv('LOCALCART_EXTENSION_ROOT', value)
    with pytest.raises(SystemExit, match='LOCALCART_EXTENSION_ROOT'):
        support.extension_root()


def test_chromium_defaults_to_playwright_not_a_system_binary(support, tmp_path, monkeypatch):
    bundled = tmp_path / 'playwright chromium'
    bundled.write_text('fixture executable')
    bundled.chmod(0o700)
    monkeypatch.setenv('PATH', '/usr/bin')
    options = support.launch_options(SimpleNamespace(chromium=SimpleNamespace(executable_path=str(bundled))))
    assert options['executable_path'] == str(bundled)
    assert options['headless'] is True


def test_explicit_chromium_override_wins(support, tmp_path, monkeypatch):
    explicit = tmp_path / 'selected chromium'
    explicit.write_text('fixture executable')
    explicit.chmod(0o700)
    monkeypatch.setenv('LOCALCART_TEST_CHROMIUM', str(explicit))
    options = support.launch_options(SimpleNamespace(chromium=SimpleNamespace(executable_path='/missing-bundled')))
    assert options['executable_path'] == str(explicit)


@pytest.mark.parametrize('override', [None, '', '/missing-localcart-browser'])
def test_missing_chromium_fails_with_install_or_override_guidance(support, monkeypatch, override):
    if override is not None:
        monkeypatch.setenv('LOCALCART_TEST_CHROMIUM', override)
    with pytest.raises(SystemExit, match='LOCALCART_TEST_CHROMIUM|playwright install'):
        support.launch_options(SimpleNamespace(chromium=SimpleNamespace(executable_path='/missing-playwright-browser')))


def test_missing_optional_playwright_explains_test_dependency(support, monkeypatch):
    monkeypatch.setattr(support.importlib.util, 'find_spec', lambda name: None)
    with pytest.raises(SystemExit, match='requirements-server-refresh.txt'):
        support.require_playwright()


def test_dom_fixture_routes_current_connection_ipc_without_a_browser():
    """Catch controller/fixture drift without importing optional Playwright."""
    tree = ast.parse((ROOT / 'scripts/check-browser-mcp-dom.py').read_text(encoding='utf-8'))
    fixture = next(ast.literal_eval(node.value) for node in tree.body
                   if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name)
                   and target.id == 'CONTROLLER_FIXTURE' for target in node.targets))
    script = r'''
      import assert from 'node:assert/strict';
      import {pathToFileURL} from 'node:url';
      import path from 'node:path';
      globalThis.window=globalThis;
      const stored={};
      globalThis.__fixture=async(method,args)=>{
        if(method==='storage_get')return args===null?structuredClone(stored):Object.hasOwn(stored,args)?{[args]:structuredClone(stored[args])}:{};
        if(method==='storage_set'){Object.assign(stored,structuredClone(args));return;}
        if(method==='storage_remove'){delete stored[args];return;}
        throw Error('Unexpected browser API call in offline controller check');
      };
      globalThis.fixtureImport=name=>import(pathToFileURL(path.join(process.argv[2],name)));
      await (FIXTURE)();
      const control=(action,data={})=>chrome.runtime.sendMessage({target:'localcart-control',action,...data});
      const key='fixture-personal-runtime-key-not-real';
      assert.equal((await control('status')).data.active,false);
      const started=await control('start',{config:{tunnelId:'tunnel_'+'a'.repeat(32),apiKey:key},stores:['ozon'],consent:true,remember:false,storage:'browser'});
      assert.equal(started.ok,true);assert.equal(started.data.active,true);
      assert.equal(started.data.remembered.storage,null);
      const reply=await fixtureCommand({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'localcart_echo',arguments:{text:'fixture IPC'}}});
      assert.equal(reply.result.isError,false);assert.equal(reply.result.structuredContent.text,'fixture IPC');
      const replay=await fixtureCommand({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'localcart_echo',arguments:{text:'fixture IPC'}}});
      assert.equal(replay.result.structuredContent.error,'TUNNEL_REQUEST_ALREADY_SEEN');
      assert.ok(!JSON.stringify(stored).includes(key));assert.ok(!JSON.stringify(started).includes(key));
      assert.equal((await control('stop')).data.active,false);
      assert.equal((await control('status')).data.active,false);
    '''.replace('FIXTURE', fixture)
    result = subprocess.run(['node', '--input-type=module', '-', str(ROOT / 'extensions/resicart-browser-mcp')],
                            input=script, text=True, capture_output=True, check=False, timeout=20)
    assert result.returncode == 0, result.stderr
