"""Shared configuration for the optional, isolated Chromium fixture checks."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[1]


def extension_root() -> Path:
    override = os.environ.get('LOCALCART_EXTENSION_ROOT')
    root = Path(override) if override is not None else ROOT / 'extensions/resicart-browser-mcp'
    if not root.is_absolute() or not root.is_dir() or not (root / 'manifest.json').is_file():
        raise SystemExit('LOCALCART_EXTENSION_ROOT must be an absolute unpacked extension directory with manifest.json.')
    return root.resolve()


def manifest_version(root: Path) -> str:
    try:
        version = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))['version']
        if not isinstance(version, str) or not re.fullmatch(r'\d+(?:\.\d+){0,3}', version):
            raise ValueError('invalid version')
        return version
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise SystemExit('The selected extension must have a valid manifest.json version.') from exc


def require_playwright() -> None:
    if importlib.util.find_spec('playwright') is None:
        raise SystemExit(
            'Browser checks require optional Playwright: install requirements-server-refresh.txt '
            'with the selected Python, then run python -m playwright install chromium.'
        )


def launch_options(playwright) -> dict:
    override = os.environ.get('LOCALCART_TEST_CHROMIUM')
    binary = Path(override) if override is not None else Path(playwright.chromium.executable_path)
    if not binary.is_file() or not os.access(binary, os.X_OK):
        raise SystemExit(
            'Chromium is unavailable. Run the selected Python with -m playwright install chromium, '
            'or set LOCALCART_TEST_CHROMIUM to an executable browser path.'
        )
    # Use the full bundled Chromium, including in headless extension checks.
    # Never select an unrelated system browser implicitly. The resolver guard is
    # an extra offline barrier; every fixture also aborts or fulfills its requests.
    args = ['--host-resolver-rules=MAP * ~NOTFOUND']
    if hasattr(os, 'geteuid') and os.geteuid() == 0:
        args.append('--no-sandbox')  # Disposable fixture profiles only.
    return {'executable_path': str(binary.resolve()), 'headless': True, 'args': args}


class ChromiumTestCase(unittest.TestCase):
    """One browser per suite, isolated contexts per fixture."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        require_playwright()
        from playwright.sync_api import sync_playwright

        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        cls.browser = pw.chromium.launch(**launch_options(pw))
        cls.addClassCleanup(cls.browser.close)

    def fixture_context(self, **options):
        context = self.browser.new_context(service_workers='block', **options)
        context.route('**/*', lambda route: route.abort())
        return context


def page_reader_script(root: Path) -> str:
    # Supply a synthetic location without navigating to a merchant.
    source = (root / 'page-reader.mjs').read_text(encoding='utf-8').replace(
        'export function readPage', 'function readPage', 1,
    )
    return '(args)=>{const location={href:args.expectedURL};' + source + ';return readPage(args)}'


def connection_html(root: Path) -> str:
    html = (root / 'connect.html').read_text(encoding='utf-8')
    html = re.sub(r'<script\b[^>]*\bsrc=[^>]+></script>', '', html)
    return re.sub(r'<link\b[^>]*>', '', html)


def module_sources(root: Path) -> dict[str, str]:
    return {path.relative_to(root).as_posix(): path.read_text(encoding='utf-8') for path in root.rglob('*.mjs')}


# Evaluate only checked-in fixture inputs. Blob modules preserve one module
# instance per file without the exponentially duplicated data URLs of old tests.
MODULE_LOADER = r'''sources=>{
  const urls=new Map(),visiting=new Set();
  window.fixtureImport=async name=>import(build(name));
  function build(name){
    if(urls.has(name))return urls.get(name);
    if(visiting.has(name)||!Object.hasOwn(sources,name))throw Error('fixture module graph invalid');
    visiting.add(name);
    const parent=name.includes('/')?name.slice(0,name.lastIndexOf('/')+1):'';
    const code=sources[name].replace(/from ['"]\.\/([^'"]+)['"]/g,(_,dep)=>'from '+JSON.stringify(build(parent+dep)));
    const url=URL.createObjectURL(new Blob([code],{type:'text/javascript'}));
    visiting.delete(name);urls.set(name,url);return url;
  }
}'''
