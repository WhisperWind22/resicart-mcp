"""Opt-in private courier state, serialized across local MCP processes.

The imported cookie file stays immutable. A pending state records an uncertain
address mutation and must be reconciled by the caller before another mutation.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import secrets
import stat
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

from .http_transport import BrowserError, MAX_COOKIE_FILE_BYTES, load_cookies, request_lock
from .http_transport import _remaining_budget

_lock = threading.RLock()
_KEYS = {"address", "cookies", "base_cookie_sha256", "status", "generation"}
_OUTSIDE = object()
_active: ContextVar = ContextVar("ozon_address_state", default=_OUTSIDE)


class _CookieExport:
    """Feed the existing export validator bytes already read from a safe fd."""
    def __init__(self, raw: bytes):
        self.raw = raw

    def open(self, mode):
        return io.BytesIO(self.raw)


def _private_file(fd: int) -> None:
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
        raise BrowserError("ADDRESS_STATE_INVALID: expected an owner-only regular file")


def _read(fd: int) -> bytes:
    with os.fdopen(fd, "rb") as stream:
        _private_file(stream.fileno())
        raw = stream.read(MAX_COOKIE_FILE_BYTES + 1)
    if len(raw) > MAX_COOKIE_FILE_BYTES:
        raise BrowserError("ADDRESS_STATE_INVALID: file is too large")
    return raw


def _validate(raw: bytes, base_hash: str) -> dict:
    try:
        doc = json.loads(raw)
    except (ValueError, RecursionError):
        raise BrowserError("ADDRESS_STATE_INVALID: malformed JSON") from None
    if (not isinstance(doc, dict) or set(doc) != _KEYS
            or not isinstance(doc["address"], str) or not 8 <= len(doc["address"]) <= 300
            or not re.search(r"[0-9]", doc["address"])
            or any(ord(c) < 32 or ord(c) == 127 for c in doc["address"])
            or doc["status"] not in ("pending", "verified")
            or type(doc["generation"]) is not int or doc["generation"] < 1
            or not isinstance(doc["base_cookie_sha256"], str)
            or not re.fullmatch(r"[0-9a-f]{64}", doc["base_cookie_sha256"])):
        raise BrowserError("ADDRESS_STATE_INVALID: unexpected state schema")
    load_cookies(_CookieExport(raw))
    if doc["base_cookie_sha256"] != base_hash:
        raise BrowserError("ADDRESS_STATE_STALE: imported cookies changed; rebind private address state")
    return doc


class AddressState:
    def __init__(self, directory: Path, directory_fd: int, base_hash: str):
        self.cookie_path = directory / "state.json"
        self._directory_fd = directory_fd
        self.base_cookie_sha256 = base_hash
        try:
            fd = os.open("state.json", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
        except FileNotFoundError:
            self.document = None
        else:
            self.document = _validate(_read(fd), base_hash)

    def save(self, *, address: str, cookies: list, status: str) -> None:
        document = {"address": address, "cookies": cookies, "status": status,
                    "base_cookie_sha256": self.base_cookie_sha256,
                    "generation": self.document["generation"] + 1 if self.document else 1}
        try:
            raw = json.dumps(document, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (ValueError, TypeError, RecursionError):
            raise BrowserError("ADDRESS_STATE_INVALID: state is not JSON") from None
        if len(raw) > MAX_COOKIE_FILE_BYTES:
            raise BrowserError("ADDRESS_STATE_INVALID: file is too large")
        _validate(raw, self.base_cookie_sha256)
        # Replace only the fixed state entry; never follow a replaced symlink.
        try:
            fd = os.open("state.json", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self._directory_fd)
        except FileNotFoundError:
            pass
        else:
            with os.fdopen(fd):
                _private_file(fd)
        temporary = ".state-" + secrets.token_hex(12)
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=self._directory_fd)
        try:
            with os.fdopen(fd, "wb") as stream:
                os.fchmod(stream.fileno(), 0o600)
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, "state.json", src_dir_fd=self._directory_fd,
                       dst_dir_fd=self._directory_fd)
            os.fsync(self._directory_fd)
        finally:
            try:
                os.unlink(temporary, dir_fd=self._directory_fd)
            except FileNotFoundError:
                pass
        self.document = document


def current() -> AddressState | None:
    """Return the state held by the current operation, without acquiring a lock."""
    value = _active.get()
    return None if value is _OUTSIDE else value


def effective_address() -> str:
    """Use only a verified override; pending mutations block ordinary reads."""
    if _active.get() is _OUTSIDE and os.environ.get("OZON_ADDRESS_STATE_DIR", ""):
        raise BrowserError("ADDRESS_STATE_OPERATION_REQUIRED: hold the Ozon operation lock")
    state = current()
    if state is not None and state.document is not None:
        if state.document["status"] != "verified":
            raise BrowserError("ADDRESS_STATE_PENDING: reconcile the previous address change before reading")
        return state.document["address"]
    return os.environ.get("OZON_EXPECT_ADDRESS", "")


@contextmanager
def operation(*, require_config: bool = False):
    """Hold the lock for the entire Ozon operation, including all HTTP requests.

    Nested calls share the outer state and lock. The configured directory must
    already exist; this module never creates it.
    """
    with request_lock(_lock):
        active = _active.get()
        if active is not _OUTSIDE:
            if require_config and active is None:
                raise BrowserError("ADDRESS_STATE_REQUIRED: configure OZON_ADDRESS_STATE_DIR")
            yield active
            return
        configured = os.environ.get("OZON_ADDRESS_STATE_DIR", "")
        if not configured:
            if require_config:
                raise BrowserError("ADDRESS_STATE_REQUIRED: configure OZON_ADDRESS_STATE_DIR")
            token = _active.set(None)
            try:
                yield None
            finally:
                _active.reset(token)
            return
        folder = Path(configured)
        try:
            if not folder.is_absolute() or folder.resolve(strict=True) != folder:
                raise BrowserError("ADDRESS_STATE_INVALID: directory must be absolute without symlinks")
            directory_fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                info = os.fstat(directory_fd)
                if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                    raise BrowserError("ADDRESS_STATE_INVALID: directory must be owner-only mode 0700")
                lock_fd = os.open("lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
                                  0o600, dir_fd=directory_fd)
                try:
                    _private_file(lock_fd)
                    import fcntl  # This opt-in runtime state is supported on POSIX only.
                    deadline = time.monotonic() + min(90, _remaining_budget())
                    while True:
                        try:
                            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            break
                        except BlockingIOError:
                            remaining = min(deadline - time.monotonic(), _remaining_budget())
                            if remaining <= 0:
                                raise BrowserError("ADDRESS_STATE_LOCK_TIMEOUT: no request sent")
                            time.sleep(min(0.05, remaining))
                    source = os.environ.get("OZON_COOKIE_FILE", "")
                    if not source:
                        raise BrowserError("ADDRESS_STATE_REQUIRED: configure OZON_COOKIE_FILE")
                    raw = _read(os.open(source, os.O_RDONLY | os.O_NOFOLLOW))
                    load_cookies(_CookieExport(raw))
                    state = AddressState(folder, directory_fd, hashlib.sha256(raw).hexdigest())
                    token = _active.set(state)
                    try:
                        yield state
                    finally:
                        _active.reset(token)
                finally:
                    os.close(lock_fd)
            finally:
                os.close(directory_fd)
        except (OSError, ImportError):
            raise BrowserError("ADDRESS_STATE_INVALID: private POSIX state is unavailable") from None
