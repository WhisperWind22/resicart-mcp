#!/usr/bin/env python3
"""Build a standalone Browser MCP ZIP from tracked working-tree files, not Git history."""

import argparse
import fnmatch
import hashlib
from html.parser import HTMLParser
import io
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import stat
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit
import zipfile


EXTENSION = "extensions/resicart-browser-mcp/"
STAMP = (1980, 1, 1, 0, 0, 0)


class ReleaseError(Exception):
    pass


def fail(code):
    raise ReleaseError("BROWSER_RELEASE_" + code)


def git(*args, cwd=None):
    try:
        return subprocess.run(
            ["git", *args], cwd=cwd, check=True, capture_output=True,
        ).stdout
    except (OSError, subprocess.CalledProcessError):
        fail("NOT_GIT_CHECKOUT")


def safe_path(value):
    if (not isinstance(value, str) or not value or "\\" in value or ":" in value
            or any(ord(c) < 32 for c in value) or value.startswith("/")
            or any(part in {"", ".", "..", ".git"} for part in value.split("/"))):
        fail("SOURCE_INVALID")
    return PurePosixPath(value)


def sources(repo):
    files = {}
    # ls-files reads the current index, including staged additions; no revision or history is read.
    entries = git("ls-files", "--stage", "-z", "--", "LICENSE", EXTENSION, cwd=repo)
    for entry in entries.split(b"\0"):
        if not entry:
            continue
        metadata, raw_path = entry.split(b"\t", 1)
        mode, _, stage = metadata.split()
        name = raw_path.decode("utf-8")
        if mode not in {b"100644", b"100755"} or stage != b"0":
            fail("SOURCE_INVALID")
        safe_path(name)
        if name == "LICENSE":
            archive_name = name
        elif name.startswith(EXTENSION):
            archive_name = name[len(EXTENSION):]
        else:
            fail("SOURCE_INVALID")
        safe_path(archive_name)
        path = repo
        try:
            for part in PurePosixPath(name).parts:
                path = path / part
                if stat.S_ISLNK(path.lstat().st_mode):
                    fail("SOURCE_INVALID")
            if not stat.S_ISREG(path.stat().st_mode):
                fail("SOURCE_INVALID")
            if archive_name in files:
                fail("SOURCE_INVALID")
            files[archive_name] = path.read_bytes()
        except FileNotFoundError:
            fail("SOURCE_MISSING")
    if not {"manifest.json", "schema.mjs", "README.md", "LICENSE"} <= files.keys():
        fail("SOURCE_MISSING")
    return files


def resource(files, parent, reference, *, glob=False):
    """Resolve a packaged resource; a URL or parent traversal is not a file to copy."""
    if not isinstance(reference, str) or not reference:
        fail("RESOURCE_INVALID")
    value = unquote(reference)
    parsed = urlsplit(value)
    if (parsed.scheme or parsed.netloc or value.startswith("/") or "\\" in value
            or any(ord(c) < 32 for c in value)):
        fail("RESOURCE_INVALID")
    name = posixpath.normpath(posixpath.join(posixpath.dirname(parent), parsed.path))
    if name in {".", ".."} or name.startswith("../") or ".git" in name.split("/"):
        fail("RESOURCE_INVALID")
    matches = any(fnmatch.fnmatchcase(n, name) for n in files) if glob else name in files
    if not matches:
        fail("RESOURCE_MISSING")


def manifest_resources(manifest):
    for field in ("options_page", "devtools_page"):
        if field in manifest:
            yield manifest[field], False
    for field, keys in {
        "background": ("service_worker", "page"),
        "action": ("default_popup",), "options_ui": ("page",),
        "side_panel": ("default_path",),
    }.items():
        for key in keys:
            if key in manifest.get(field, {}):
                yield manifest[field][key], False
    for icons in (manifest.get("icons", {}), manifest.get("action", {}).get("default_icon", {})):
        for path in (icons.values() if isinstance(icons, dict) else [icons]):
            yield path, False
    for path in manifest.get("background", {}).get("scripts", []):
        yield path, False
    for path in manifest.get("chrome_url_overrides", {}).values():
        yield path, False
    for path in manifest.get("sandbox", {}).get("pages", []):
        yield path, False
    for item in manifest.get("content_scripts", []):
        for path in item.get("js", []) + item.get("css", []):
            yield path, False
    for item in manifest.get("web_accessible_resources", []):
        for path in item["resources"]:
            yield path, True
    for item in manifest.get("declarative_net_request", {}).get("rule_resources", []):
        yield item["path"], False
    if "default_locale" in manifest:
        yield f"_locales/{manifest['default_locale']}/messages.json", False


# A small lexer for the extension's static imports and literal resource calls, not a JS bundler.
# Strings/comments are separate tokens so examples in comments/text are not imported as code.
JS_TOKENS = re.compile(
    r"(?P<comment>//[^\n]*|/\*[\s\S]*?\*/)"
    r"|(?P<string>'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\")"
    r"|(?P<template>`(?:\\.|[^`\\])*`)"
    r"|(?P<word>[A-Za-z_$][A-Za-z0-9_$]*)|(?P<symbol>[^\s])"
)


def js_resources(source):
    tokens = [(m.lastgroup, m.group()) for m in JS_TOKENS.finditer(source) if m.lastgroup != "comment"]
    values = [value for _, value in tokens]

    def literal(index):
        if index >= len(tokens) or tokens[index][0] != "string":
            fail("UNSUPPORTED_REFERENCE")
        return values[index][1:-1]

    for i, (kind, value) in enumerate(tokens):
        if kind != "word":
            continue
        after = values[i + 1:i + 15]
        if value == "import" and after and after[0] != ".":
            if after[0] == "(":
                if after[2:3] != [")"]:
                    fail("UNSUPPORTED_REFERENCE")
                yield literal(i + 2), False
            elif tokens[i + 1][0] == "string":
                yield literal(i + 1), False
            else:
                end = next((j for j in range(i + 1, len(values)) if values[j] in {"from", ";"}), len(values))
                if end == len(values) or values[end] != "from":
                    fail("UNSUPPORTED_REFERENCE")
                yield literal(end + 1), False
        if value == "export" and after and after[0] in {"{", "*"}:
            end = next((j for j in range(i + 1, len(values)) if values[j] in {"from", ";"}), len(values))
            if end < len(values) and values[end] == "from":
                yield literal(end + 1), False
        if value == "getURL" and after[:1] == ["("] and i + 2 < len(tokens) and tokens[i + 2][0] == "string":
            if after[2:3] != [")"]:
                fail("UNSUPPORTED_REFERENCE")
            yield literal(i + 2), True
        if value in {"Worker", "SharedWorker"} and i and values[i - 1] == "new" and after[:1] == ["("]:
            if i + 2 < len(tokens) and tokens[i + 2][0] == "string":
                if len(after) < 3 or after[2] not in {",", ")"}:
                    fail("UNSUPPORTED_REFERENCE")
                yield literal(i + 2), False
            elif after[1:4] == ["new", "URL", "("]:
                if after[5:12] != [",", "import", ".", "meta", ".", "url", ")"]:
                    fail("UNSUPPORTED_REFERENCE")
                literal(i + 5)  # Resolved by the import.meta.url case below.
            elif after[1:7] == ["chrome", ".", "runtime", ".", "getURL", "("]:
                literal(i + 8)  # Resolved relative to the extension by getURL above.
            else:
                fail("UNSUPPORTED_REFERENCE")
        if value == "URL" and i and values[i - 1] == "new" and after[:1] == ["("]:
            if after[2:9] == [",", "import", ".", "meta", ".", "url", ")"]:
                yield literal(i + 2), False
        if value == "createDocument" and values[max(0, i - 2):i] == ["offscreen", "."]:
            end = next((j for j in range(i + 1, len(values)) if values[j] in {"url", "}"}), len(values))
            if end == len(values) or values[end:end + 2] != ["url", ":"]:
                fail("UNSUPPORTED_REFERENCE")
            if end + 3 >= len(values) or values[end + 3] not in {",", "}"}:
                fail("UNSUPPORTED_REFERENCE")
            yield literal(end + 2), True


class HTMLResources(HTMLParser):
    def __init__(self):
        super().__init__()
        self.references = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        field = "href" if tag == "link" else "src" if tag in {"script", "img", "iframe", "source", "audio", "video"} else None
        if field and field in attrs:
            self.references.append(attrs[field])


def validate(files):
    try:
        manifest = json.loads(files["manifest.json"])
        if not isinstance(manifest, dict) or manifest.get("manifest_version") != 3:
            fail("MANIFEST_INVALID")
        version = manifest.get("version")
        if not isinstance(version, str) or not re.fullmatch(r"[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}", version):
            fail("VERSION_INVALID")
        declared = re.findall(r"\bexport\s+const\s+VERSION\s*=\s*['\"]([^'\"]+)['\"]", files["schema.mjs"].decode("utf-8"))
        if declared != [version]:
            fail("VERSION_MISMATCH")
        for path, glob in manifest_resources(manifest):
            resource(files, "manifest.json", path, glob=glob)
        for name, data in files.items():
            suffix = PurePosixPath(name).suffix
            if suffix in {".js", ".mjs"}:
                for path, from_root in js_resources(data.decode("utf-8")):
                    resource(files, "manifest.json" if from_root else name, path)
            elif suffix == ".html":
                parser = HTMLResources()
                parser.feed(data.decode("utf-8"))
                for path in parser.references:
                    resource(files, name, path)
            elif suffix == ".css":
                source = re.sub(r"/\*[\s\S]*?\*/", "", data.decode("utf-8"))
                for match in re.finditer(r"url\(\s*(['\"]?)([^)'\"\s]+)\1\s*\)|@import\s+(['\"])([^'\"]+)\3", source):
                    path = match.group(2) or match.group(4)
                    if not path.startswith("data:"):
                        resource(files, name, path)
        return version
    except (ValueError, KeyError, TypeError, AttributeError, UnicodeError):
        fail("MANIFEST_INVALID")


def write_files(artifacts):
    # Validate the complete destination set before replacing any previous artifact.
    for path, _ in artifacts:
        try:
            mode = path.lstat().st_mode
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(mode):
            fail("OUTPUT_INVALID")
    prepared = []
    try:
        for path, data in artifacts:
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".browser-release-", delete=False) as stream:
                temporary = Path(stream.name)
                prepared.append((temporary, path))
                stream.write(data)
        # All writes/close operations succeeded. These are separate filesystem replacements,
        # not a transaction that can recover from every OS failure between replacements.
        for temporary, path in prepared:
            os.replace(temporary, path)
    finally:
        for temporary, _ in prepared:
            temporary.unlink(missing_ok=True)


def package(output):
    repo = Path(os.fsdecode(git("rev-parse", "--show-toplevel")).strip()).resolve()
    files = sources(repo)
    version = validate(files)
    buffer = io.BytesIO()
    # Stored entries avoid differences between zlib versions; the small source-only ZIP stays portable.
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_STORED) as archive:
        for name, data in sorted(files.items()):
            entry = zipfile.ZipInfo(name, STAMP)
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(entry, data)
    data = buffer.getvalue()
    stem = f"resicart-browser-mcp-{version}"
    receipt = {"version": version, "archive": stem + ".zip", "sha256": hashlib.sha256(data).hexdigest()}
    if output.is_symlink():
        fail("OUTPUT_INVALID")
    output.mkdir(parents=True, exist_ok=True)
    write_files([
        (output / receipt["archive"], data),
        (output / (receipt["archive"] + ".sha256"), f"{receipt['sha256']}  {receipt['archive']}\n".encode()),
        (output / (stem + ".json"), (json.dumps(receipt, indent=2) + "\n").encode()),
    ])
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("dist/browser-mcp"), help="Output directory (default: dist/browser-mcp)")
    args = parser.parse_args()
    try:
        receipt = package(args.output)
    except ReleaseError as error:
        print(error, file=sys.stderr)
        return 2
    except (OSError, UnicodeError):
        print("BROWSER_RELEASE_IO_ERROR", file=sys.stderr)
        return 2
    print(json.dumps(receipt, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
