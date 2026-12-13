#!/usr/bin/env python3
"""Local, explicit, one-shot shopping cookie receiver; Python standard library only.

Never expose this listener through a tunnel. It is deliberately separate from MCP.
"""
from __future__ import annotations

import argparse
import hmac
import json
import math
import os
import re
import secrets
import stat
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

HOST, PORT = "127.0.0.1", 18765
ROUTE = "/v1/ozon/import"
MAX_BYTES = 512 * 1024
STORE_HOSTS = {
    "ozon": ("ozon.ru", "www.ozon.ru"),
    "samokat": ("samokat.ru", "www.samokat.ru", "web.samokat.ru"),
    "lavka": ("lavka.yandex.ru",),
    "kuper": ("kuper.ru", "www.kuper.ru", "web.kuper.ru"),
    "ozon_fresh": ("ozon.ru", "www.ozon.ru"),
    "lenta": ("lenta.com", "www.lenta.com"),
    "perekrestok": ("perekrestok.ru", "www.perekrestok.ru"),
    "pyaterochka": ("5ka.ru", "www.5ka.ru"),
    "magnit": ("magnit.ru", "www.magnit.ru", "dostavka.magnit.ru"),
    "wildberries": ("www.wildberries.ru", "wildberries.ru"),
    "lamoda": ("www.lamoda.ru", "lamoda.ru"),
    "aliexpress": ("aliexpress.ru", "www.aliexpress.ru"),
    "dixy": ("dixy.ru", "www.dixy.ru", "dostavka.dixy.ru"),
}
DOMAINS = {d for h in STORE_HOSTS["ozon"] for d in (h, "." + h)}
TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}")
NAME_PATTERN = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")


class ImportRejected(ValueError):
    """An intentionally value-free error, safe to show to a caller."""


def private_directory(path: Path) -> None:
    """Reject symlink components; do not chmod pre-existing user directories."""
    path = path.absolute()
    for part in (path, *path.parents):
        if part.is_symlink():
            raise ImportRejected("CONFIG_SYMLINK")
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ImportRejected("CONFIG_PERMISSIONS: directory must be owned by you and mode 0700")


def private_file(path: Path) -> None:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ImportRejected("FILE_PERMISSIONS: use an owned regular file with mode 0600")


def pairing_key(path: Path) -> str:
    private_directory(path.parent)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        private_file(path)
    else:
        with os.fdopen(fd, "w", encoding="ascii") as stream:
            stream.write(secrets.token_urlsafe(32) + "\n")
    private_file(path)
    with path.open("r", encoding="ascii") as stream:
        token = stream.read(128).strip()
    if not TOKEN_PATTERN.fullmatch(token):
        raise ImportRejected("PAIRING_KEY_INVALID")
    return token


def normalize_payload(data: Any, *, now: float, max_age: int = 86400, expected_store: str = "ozon", context_id: str | None = None) -> dict:
    if expected_store not in STORE_HOSTS:
        raise ImportRejected("UNKNOWN_STORE")
    domains = {d for h in STORE_HOSTS[expected_store] for d in (h, "." + h)}
    fields = {"version", "store", "incognito", "cookies"}
    if context_id is not None:
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", context_id):
            raise ImportRejected("INVALID_CONTEXT_ID")
        fields.add("context_id")
    if (not isinstance(data, dict) or set(data) != fields
            or type(data["version"]) is not int or data["version"] != (2 if context_id else 1)
            or data["store"] != expected_store or data["incognito"] is not True
            or (context_id is not None and data.get("context_id") != context_id)):
        raise ImportRejected("INVALID_ENVELOPE")
    values = data["cookies"]
    if not isinstance(values, list) or not 1 <= len(values) <= 512:
        raise ImportRejected("INVALID_COOKIE_COUNT")
    out, seen = [], set()
    for item in values:
        if not isinstance(item, dict):
            raise ImportRejected("INVALID_COOKIE")
        if "partitionKey" in item:
            raise ImportRejected("PARTITIONED_COOKIE_UNSUPPORTED")
        domain, name, value = item.get("domain"), item.get("name"), item.get("value")
        path = item.get("path", "/")
        if not isinstance(domain, str) or domain not in domains:
            raise ImportRejected("COOKIE_DOMAIN_DENIED")
        if not isinstance(name, str) or len(name) > 1024 or not NAME_PATTERN.fullmatch(name):
            raise ImportRejected("COOKIE_NAME_INVALID")
        if (not isinstance(value, str) or len(value) > 16384
                or any(ord(c) < 32 or ord(c) == 127 for c in value)):
            raise ImportRejected("COOKIE_VALUE_INVALID")
        if (not isinstance(path, str) or not path.startswith("/") or len(path) > 2048
                or any(ord(c) < 32 or ord(c) == 127 for c in path)):
            raise ImportRejected("COOKIE_PATH_INVALID")
        for field in ("hostOnly", "httpOnly", "secure"):
            if field in item and type(item[field]) is not bool:
                raise ImportRejected("COOKIE_FLAG_INVALID")
        expiry = item.get("expires", now + max_age)
        if isinstance(expiry, bool) or not isinstance(expiry, (int, float)) or not math.isfinite(expiry):
            raise ImportRejected("COOKIE_EXPIRY_INVALID")
        if expiry <= now:
            continue
        key = domain, path, name
        if key in seen:
            raise ImportRejected("DUPLICATE_COOKIE")
        seen.add(key)
        cookie = {"name": name, "value": value, "domain": domain, "path": path,
                  "expires": min(expiry, int(now + max_age)),
                  "hostOnly": item.get("hostOnly", not domain.startswith(".")),
                  "httpOnly": item.get("httpOnly", False), "secure": True}
        out.append(cookie)
    if not out:
        raise ImportRejected("NO_LIVE_COOKIES")
    result = {"store": expected_store, "cookies": out, "imported_at": int(now), "session_scope": "unknown",
              "source": "explicit_incognito_export", "valid_until": int(now + max_age)}
    if context_id is not None:
        result["context_id"] = context_id
    if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > MAX_BYTES:
        raise ImportRejected("OUTPUT_TOO_LARGE")
    return result


def atomic_save(path: Path, data: dict) -> None:
    private_directory(path.parent)
    if path.exists() or path.is_symlink():
        private_file(path)
    fd, temporary = tempfile.mkstemp(prefix=".session-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(data, stream, ensure_ascii=False, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


class Receiver(HTTPServer):
    allow_reuse_address = False

    def __init__(self, address, *, origin: str, token: str, output: Path, max_age: int = 86400, store: str = "ozon", context_id: str | None = None):
        if store not in STORE_HOSTS:
            raise ImportRejected("UNKNOWN_STORE")
        self.context_id = context_id
        self.store, self.route = store, f"/v1/{store}/import"
        self.origin, self.token, self.output = origin, token, output
        self.max_age, self.imported = max_age, False
        super().__init__(address, Handler)
        self.timeout = 0.5


class Handler(BaseHTTPRequestHandler):
    server: Receiver
    server_version, sys_version = "SessionReceiver", ""

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def log_message(self, format, *args):
        pass  # No cookies, headers, URLs or keys in access logs.

    def reply(self, code: int, data: dict | None = None, *, cors: bool = False):
        body = json.dumps(data or {}, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        if cors:
            self.send_header("Access-Control-Allow-Origin", self.server.origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
        self.close_connection = True

    def trusted(self) -> bool:
        expected_host = f"127.0.0.1:{self.server.server_port}"
        return (self.path == self.server.route and self.client_address[0] == HOST
                and self.headers.get_all("Host", []) == [expected_host]
                and self.headers.get_all("Origin", []) == [self.server.origin])

    def do_OPTIONS(self):
        if not self.trusted():
            self.reply(403)
            return
        wanted = {part.strip().lower() for part in self.headers.get("Access-Control-Request-Headers", "").split(",") if part.strip()}
        if (self.headers.get("Access-Control-Request-Method") != "POST"
                or not wanted.issubset({"authorization", "content-type"})):
            self.reply(403)
            return
        self.reply(200, cors=True)

    def do_GET(self):
        self.reply(405)

    do_HEAD = do_GET
    do_DELETE = do_GET
    do_PUT = do_GET

    def do_POST(self):
        if not self.trusted():
            self.reply(403)
            return
        auth = self.headers.get_all("Authorization", [])
        expected = ("Bearer " + self.server.token).encode("ascii")
        if len(auth) != 1 or not hmac.compare_digest(auth[0].encode("utf-8"), expected):
            self.reply(401, cors=True)
            return
        if self.server.imported:
            self.reply(409, cors=True)
            return
        lengths = self.headers.get_all("Content-Length", [])
        types = self.headers.get_all("Content-Type", [])
        if (self.headers.get_all("Transfer-Encoding") or len(lengths) != 1
                or not lengths[0].isascii() or not lengths[0].isdigit()
                or types != ["application/json"]):
            self.reply(400, cors=True)
            return
        length = int(lengths[0])
        if not 0 < length <= MAX_BYTES:
            self.reply(413, cors=True)
            return
        try:
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ImportRejected("INCOMPLETE_BODY")
            def unique_object(pairs):
                obj = {}
                for key, value in pairs:
                    if key in obj:
                        raise ImportRejected("DUPLICATE_JSON_KEY")
                    obj[key] = value
                return obj
            data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
            result = normalize_payload(data, now=time.time(), max_age=self.server.max_age, expected_store=self.server.store, context_id=self.server.context_id)
            atomic_save(self.server.output, result)
        except (ValueError, UnicodeError, RecursionError, TimeoutError):
            self.reply(400, {"ok": False, "error": "INVALID_IMPORT"}, cors=True)
            return
        except OSError:
            self.reply(500, {"ok": False, "error": "LOCAL_WRITE_FAILED"}, cors=True)
            return
        self.server.imported = True
        self.reply(200, {"ok": True, "imported": len(result["cookies"]),
                         "restart_required": True, "verified": False}, cors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extension-id", required=True, help="ID shown by chrome://extensions")
    parser.add_argument("--store", choices=tuple(STORE_HOSTS), default="ozon")
    parser.add_argument("--context-id", help="Optional private address profile, e.g. home; must match the extension")
    parser.add_argument("--timeout", type=int, default=300, help="Listen for at most 30-900 seconds")
    parser.add_argument("--max-age", type=int, default=86400, help="Cap imported cookie life in seconds (60-604800)")
    args = parser.parse_args()
    if os.name != "posix" or not hasattr(os, "O_NOFOLLOW"):
        parser.error("Run this helper on Linux/WSL, not native Windows.")
    if os.getuid() == 0:
        parser.error("Run as the same ordinary Linux/WSL user as rootless Podman, not root.")
    if not re.fullmatch(r"[a-p]{32}", args.extension_id):
        parser.error("Invalid Chrome/Edge extension ID.")
    if not 30 <= args.timeout <= 900 or not 60 <= args.max_age <= 604800:
        parser.error("Invalid time limit.")
    if args.context_id is not None and not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", args.context_id):
        parser.error("Invalid context ID.")
    root = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "ozon-mcp"
    os.umask(0o077)
    try:
        token = pairing_key(root / "pairing-key")
        with Receiver((HOST, PORT), origin="chrome-extension://" + args.extension_id,
                      token=token, output=(root / "contexts" / args.context_id if args.context_id else root) / f"{args.store}-cookies.json", max_age=args.max_age, store=args.store, context_id=args.context_id) as receiver:
            print("Local import only. Do not tunnel this port or share the pairing key.", file=sys.stderr)
            print("Pairing key (paste into the extension locally): " + token, file=sys.stderr)
            print(f"Listening on {HOST}:{PORT} for one import; timeout {args.timeout}s.", file=sys.stderr)
            deadline = time.monotonic() + args.timeout
            while not receiver.imported and time.monotonic() < deadline:
                receiver.handle_request()
            if not receiver.imported:
                print("No import received. Nothing changed.", file=sys.stderr)
                return 1
        print("Saved locally. Restart existing MCP/tunnel processes, then run a probe for the selected store. No live probe was performed.", file=sys.stderr)
        return 0
    except (OSError, ImportRejected, UnicodeError):
        print("Receiver failed. Check private directory permissions, pairing-key format and localhost port availability.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
