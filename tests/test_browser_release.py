"""Exercise the release CLI against a real, current-tree-only Git index."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile

import pytest


ROOT = Path(__file__).resolve().parents[1]
PACKAGER = ROOT / "scripts/package-browser-mcp.py"
EXTENSION = Path("extensions/resicart-browser-mcp")
VERSION = "1.2.3"
ARCHIVE = f"resicart-browser-mcp-{VERSION}.zip"


def git(repo, *args):
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True,
    )


def put(repo, relative, content):
    path = repo / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content.encode() if isinstance(content, str) else content)
    return path


@pytest.fixture
def checkout(tmp_path):
    repo = tmp_path / "checkout"
    repo.mkdir()
    git(repo, "init", "--quiet")
    git(repo, "config", "core.autocrlf", "false")
    files = {
        "manifest.json": json.dumps({
            "manifest_version": 3, "name": "Fixture Browser MCP", "version": VERSION,
            "background": {"service_worker": "background.mjs", "type": "module"},
            "action": {"default_title": "Fixture"},
        }),
        "schema.mjs": f"export const VERSION='{VERSION}';\n",
        "background.mjs": (
            "import {VERSION} from './schema.mjs';\n"
            "chrome.runtime.getURL('connect.html');\n"
            "chrome.offscreen.createDocument({url:'offscreen.html',reasons:['WORKERS']});\n"
        ),
        "connect.html": (
            '<!doctype html><link rel="stylesheet" href="style.css">'
            '<script type="module" src="connect.mjs"></script>'
        ),
        "connect.mjs": "export {VERSION} from './schema.mjs';\n",
        "offscreen.html": '<script type="module" src="offscreen.mjs"></script>',
        "offscreen.mjs": (
            "new Worker(chrome.runtime.getURL('transport-worker.mjs'),{type:'module'});\n"
        ),
        "transport-worker.mjs": "import {VERSION} from './schema.mjs';\n",
        "style.css": "body { color: black; }\n",
        "README.md": "# Fixture extension\nLoad this folder in Chrome.\n",
    }
    for name, value in files.items():
        put(repo, EXTENSION / name, value)
    put(repo, "LICENSE", (ROOT / "LICENSE").read_bytes())
    for name in ["config/runtime.json", "tests/fixtures/page.json", "src/server.py",
                 "patches/lightpanda.patch"]:
        put(repo, name, "outside the browser package\n")
    git(repo, "add", "--", ".")
    # A secret/config accidentally left beside the extension is not a release input.
    put(repo, EXTENSION / "private-config.json", '{"fixture":"LOCAL_ONLY"}')
    put(repo, EXTENSION / ".env", "FIXTURE=LOCAL_ONLY\n")
    return repo


def build(repo, output):
    return subprocess.run(
        [sys.executable, str(PACKAGER), "--output", str(output)],
        cwd=repo, capture_output=True, text=True, timeout=30,
    )


def assert_rejected(result, code, output):
    assert result.returncode != 0
    assert code in result.stderr, result.stderr
    assert not list(output.glob("*.zip")), "An invalid release must not leave an archive."


def test_zip_is_installable_and_excludes_untracked_and_server_files(checkout, tmp_path):
    output = tmp_path / "release"
    result = build(checkout, output)
    assert result.returncode == 0, result.stderr
    receipt = json.loads(result.stdout)
    data = (output / ARCHIVE).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    assert receipt == {"version": VERSION, "archive": ARCHIVE, "sha256": digest}
    assert json.loads((output / f"resicart-browser-mcp-{VERSION}.json").read_text()) == receipt
    assert (output / f"{ARCHIVE}.sha256").read_text() == f"{digest}  {ARCHIVE}\n"
    with zipfile.ZipFile(output / ARCHIVE) as archive:
        assert set(archive.namelist()) == {
            "manifest.json", "schema.mjs", "background.mjs", "connect.html", "connect.mjs",
            "offscreen.html", "offscreen.mjs", "transport-worker.mjs", "style.css",
            "README.md", "LICENSE",
        }
        assert archive.read("LICENSE") == (ROOT / "LICENSE").read_bytes()
        assert archive.read("README.md") == (checkout / EXTENSION / "README.md").read_bytes()
        assert json.loads(archive.read("manifest.json"))["version"] == VERSION
        assert b"LOCAL_ONLY" not in b"".join(archive.read(name) for name in archive.namelist())


def test_identical_contents_have_identical_zip_despite_mtime_mode_and_output_path(checkout, tmp_path):
    first, second = tmp_path / "first", tmp_path / "second"
    assert build(checkout, first).returncode == 0
    for path in (checkout / EXTENSION).iterdir():
        if path.is_file():
            os.utime(path, (1700000000, 1700000000))
            path.chmod(0o755)
    result = build(checkout, second)
    assert result.returncode == 0, result.stderr
    assert (first / ARCHIVE).read_bytes() == (second / ARCHIVE).read_bytes()
    with zipfile.ZipFile(second / ARCHIVE) as archive:
        assert archive.namelist() == sorted(archive.namelist())
        assert len({entry.date_time for entry in archive.infolist()}) == 1


@pytest.mark.parametrize("sidecar", [f"{ARCHIVE}.sha256", f"resicart-browser-mcp-{VERSION}.json"])
@pytest.mark.parametrize("replacement", ["symlink", "directory"])
def test_rejected_rebuild_keeps_previous_release_when_a_sidecar_is_not_regular(
    checkout, tmp_path, sidecar, replacement,
):
    output = tmp_path / "release"
    first = build(checkout, output)
    assert first.returncode == 0, first.stderr
    previous = {path.name: path.read_bytes() for path in output.iterdir()}
    saved = tmp_path / "previous-sidecar"
    target = output / sidecar
    target.rename(saved)
    if replacement == "symlink":
        target.symlink_to(saved)
    else:
        target.mkdir()
        (target / "keep.txt").write_text("do not replace this directory")
    put(checkout, EXTENSION / "README.md", "# Changed release contents\n")

    result = build(checkout, output)

    assert result.returncode != 0
    for name, contents in previous.items():
        if name != sidecar:
            assert (output / name).read_bytes() == contents, "Rejected rebuild changed the previous release."
    assert saved.read_bytes() == previous[sidecar]
    if replacement == "symlink":
        assert target.is_symlink() and target.read_bytes() == previous[sidecar]
    else:
        assert target.is_dir() and (target / "keep.txt").read_text() == "do not replace this directory"
    assert "BROWSER_RELEASE_OUTPUT_INVALID" in result.stderr
    assert not list(output.glob(".browser-release-*"))


def test_failed_temp_preparation_keeps_the_entire_previous_release(checkout, tmp_path, monkeypatch):
    output = tmp_path / "release"
    first = build(checkout, output)
    assert first.returncode == 0, first.stderr
    previous = {path.name: path.read_bytes() for path in output.iterdir()}
    put(checkout, EXTENSION / "README.md", "# Changed release contents\n")

    spec = importlib.util.spec_from_file_location("browser_release_fixture", PACKAGER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    real_temporary = module.tempfile.NamedTemporaryFile
    created = 0

    def fail_second_temporary(*args, **kwargs):
        nonlocal created
        created += 1
        if created == 2:
            raise OSError("simulated temporary-file failure")
        return real_temporary(*args, **kwargs)

    monkeypatch.chdir(checkout)
    monkeypatch.setattr(module.tempfile, "NamedTemporaryFile", fail_second_temporary)
    with pytest.raises(OSError, match="simulated temporary-file failure"):
        module.package(output)
    assert {path.name: path.read_bytes() for path in output.iterdir()} == previous


def test_working_tree_bytes_are_used_without_reading_commit_history(checkout, tmp_path):
    # This repository has an index but no commit. A staged old version must not win.
    manifest_path = checkout / EXTENSION / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["version"] = "2.0.0"
    manifest_path.write_text(json.dumps(manifest))
    put(checkout, EXTENSION / "schema.mjs", "export const VERSION = '2.0.0';\n")
    output = tmp_path / "release"
    result = build(checkout, output)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["archive"] == "resicart-browser-mcp-2.0.0.zip"


def test_version_mismatch_is_rejected_before_writing_an_archive(checkout, tmp_path):
    put(checkout, EXTENSION / "schema.mjs", "export const VERSION='9.0.0';\n")
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_VERSION_MISMATCH", output)


@pytest.mark.parametrize("version", ["../outside", "1.2.3/bad", "", 123])
def test_version_cannot_escape_the_output_filename(checkout, tmp_path, version):
    path = checkout / EXTENSION / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest["version"] = version
    path.write_text(json.dumps(manifest))
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_VERSION_INVALID", output)


@pytest.mark.parametrize("source", [
    "import {value} from './missing.mjs';",
    "import './missing.mjs';",
    "export {value} from './missing.mjs';",
    "const value=import('./missing.mjs');",
    "new Worker('./missing.mjs',{type:'module'});",
    "new Worker(new URL('./missing.mjs',import.meta.url),{type:'module'});",
    "chrome.runtime.getURL('missing.mjs');",
    "chrome.offscreen.createDocument({url:'missing.html',reasons:['WORKERS']});",
])
def test_missing_or_untracked_runtime_dependency_is_not_silently_dropped(checkout, tmp_path, source):
    put(checkout, EXTENSION / "connect.mjs", source)
    put(checkout, EXTENSION / "missing.mjs", "export const value=1;")  # Deliberately untracked.
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_RESOURCE_MISSING", output)


@pytest.mark.parametrize("field,value", [
    ("background", {"service_worker": "missing.mjs", "type": "module"}),
    ("icons", {"16": "missing.png"}),
    ("action", {"default_popup": "missing.html"}),
    ("content_scripts", [{"matches": ["https://example.test/*"], "js": ["missing.js"]}]),
    ("web_accessible_resources", [{"resources": ["images/*.png"], "matches": ["https://example.test/*"]}]),
])
def test_manifest_resources_must_exist_in_the_archive(checkout, tmp_path, field, value):
    path = checkout / EXTENSION / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest[field] = value
    path.write_text(json.dumps(manifest))
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_RESOURCE_MISSING", output)


@pytest.mark.parametrize("name,source", [
    ("connect.html", '<script type="module" src="missing.mjs"></script>'),
    ("connect.html", '<link rel="stylesheet" href="missing.css">'),
    ("style.css", "@import './missing.css';"),
    ("style.css", "body { background: url('missing.svg'); }"),
])
def test_html_and_css_cannot_reference_files_missing_from_the_zip(checkout, tmp_path, name, source):
    put(checkout, EXTENSION / name, source)
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_RESOURCE_MISSING", output)


@pytest.mark.parametrize("reference", ["../../config/runtime.json", "/tmp/outside.mjs", "https://example.test/code.mjs"])
def test_runtime_import_cannot_escape_the_extension(checkout, tmp_path, reference):
    put(checkout, EXTENSION / "connect.mjs", f"import '{reference}';")
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_RESOURCE_INVALID", output)


@pytest.mark.parametrize("source", [
    "const loaded=import('./schema.mjs' + suffix);",
    "new Worker(new URL('./schema.mjs',document.baseURI),{type:'module'});",
    "new Worker(chrome.runtime.getURL('transport-worker.mjs' + suffix),{type:'module'});",
    "chrome.offscreen.createDocument({url:'offscreen.html' + suffix,reasons:['WORKERS']});",
])
def test_computed_runtime_paths_are_not_misreported_as_a_closed_bundle(checkout, tmp_path, source):
    put(checkout, EXTENSION / "connect.mjs", source)
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_UNSUPPORTED_REFERENCE", output)


@pytest.mark.parametrize("staged", [False, True])
def test_tracked_source_symlink_is_rejected_in_index_or_worktree(checkout, tmp_path, staged):
    outside = put(tmp_path, "outside.mjs", "outside file must not be included")
    source = checkout / EXTENSION / "connect.mjs"
    source.unlink()
    source.symlink_to(outside)
    if staged:
        git(checkout, "add", "--", str(EXTENSION / "connect.mjs"))
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_SOURCE_INVALID", output)


def test_symlinked_source_directory_cannot_smuggle_external_files(checkout, tmp_path):
    put(checkout, EXTENSION / "parts/entry.mjs", "export const fixture=1;")
    git(checkout, "add", "--", str(EXTENSION / "parts/entry.mjs"))
    directory = checkout / EXTENSION / "parts"
    directory.rename(tmp_path / "outside-parts")
    directory.symlink_to(tmp_path / "outside-parts", target_is_directory=True)
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_SOURCE_INVALID", output)


def test_missing_tracked_license_is_not_replaced_with_an_unlicensed_archive(checkout, tmp_path):
    (checkout / "LICENSE").unlink()
    output = tmp_path / "release"
    assert_rejected(build(checkout, output), "BROWSER_RELEASE_SOURCE_MISSING", output)


def test_non_git_directory_is_rejected(tmp_path):
    output = tmp_path / "release"
    assert_rejected(build(tmp_path, output), "BROWSER_RELEASE_NOT_GIT_CHECKOUT", output)
