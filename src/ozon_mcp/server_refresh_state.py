"""Private browser state and session commits, separate from browser orchestration."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import tempfile

from . import server_refresh as p
from .browser_capture import strict_json
from .store_sessions import HOSTS, read_private, save_private


def checked_origins(origins, job):
    if not isinstance(origins, list) or len(origins) > 8:
        raise ValueError
    seen = set()
    out = []
    for item in origins:
        if not isinstance(item, dict) or set(item) != {"origin", "localStorage"}:
            raise ValueError
        if item["origin"] not in {"https://" + h for h in HOSTS[job["store"]]}:
            raise ValueError
        if item["origin"] in seen:
            raise ValueError
        seen.add(item["origin"])
        entries = item["localStorage"]
        if not isinstance(entries, list) or len(entries) > 128:
            raise ValueError
        names = set()
        for entry in entries:
            if (
                not isinstance(entry, dict)
                or set(entry) != {"name", "value"}
                or not isinstance(entry["name"], str)
                or not isinstance(entry["value"], str)
                or len(entry["name"]) > 1024
                or len(entry["value"]) > 32768
                or entry["name"] in names
            ):
                raise ValueError
            names.add(entry["name"])
        out.append(item)
    if len(p.canonical(out).encode()) > 256 * 1024:
        raise ValueError
    return out


def load_origins(c, j, source_digest):
    path = Path(c["state_dir"]) / (p.job_key(j) + ".browser-state.json")
    if not path.exists():
        return []
    try:
        value = read_private(path)
        if set(value) != {"source_digest", "origins"} or value["source_digest"] != source_digest:
            return []
        return checked_origins(value["origins"], j)
    except Exception:
        return []


def save_origins(c, j, state, source_digest):
    # Private renewal state, NOT the HTTP/MCP credential export. Do not retain IDB/passkeys.
    allowed = {"https://" + h for h in HOSTS[j["store"]]}
    origins = [
        x for x in state.get("origins", []) if isinstance(x, dict) and x.get("origin") in allowed
    ]
    origins = checked_origins(origins, j)
    save_private(
        Path(c["state_dir"]) / (p.job_key(j) + ".browser-state.json"),
        {"source_digest": source_digest, "origins": origins},
    )


def publish_wb(c, j, seed, capture):
    """Keep WB's existing serializer, cookie SHA binding, guest/bearer policy and TTL."""
    from . import wb_capture, wb_session

    headers = capture.get("headers", {})
    if seed.get("wb_bearer_required") and not headers.get("authorization"):
        raise p.ServerRefreshError("REAUTH_REQUIRED")
    if seed.get("wb_user") is not None and headers.get("x-userid") != seed["wb_user"]:
        raise p.ServerRefreshError("IDENTITY_CHANGED")
    raw_cookie, raw_session, profile = wb_capture.normalize_capture(capture, j["context_id"])
    base = Path(seed["path"]).parent
    current_profile = read_private(base / "wildberries-fashion.json", 32768)
    if profile["dest"] != seed.get("wb_dest") or current_profile.get("dest") != profile["dest"]:
        raise p.ServerRefreshError("WB_DESTINATION_CHANGED")
    lock = base / ".wb-import.lock"
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise p.ServerRefreshError("BUSY") from None
    try:
        if p.digest(read_private(seed["path"])) != seed["source_digest"]:
            raise p.ServerRefreshError("SOURCE_CHANGED")
        if p.digest(read_private(base / "wildberries-fashion.json", 32768)) != seed.get(
            "wb_profile_digest"
        ) or p.digest(read_private(base / "wildberries-session.json", 32768)) != seed.get(
            "wb_session_digest"
        ):
            raise p.ServerRefreshError("SOURCE_CHANGED")
        # Validate before replacing any of the three files; exact bytes are bound together.
        with tempfile.TemporaryDirectory(prefix=".server-wb-", dir=base) as folder:
            staging = Path(folder)
            for name, raw in (
                ("wildberries-cookies.json", raw_cookie),
                ("wildberries-session.json", raw_session),
            ):
                fd = os.open(staging / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "wb") as f:
                    f.write(raw)
                    f.flush()
                    os.fsync(f.fileno())
            wb_session.load(staging, j["context_id"], hashlib.sha256(raw_cookie).hexdigest())
            # Retain the previous known snapshot. A crash between replaces fails SHA validation.
            for name in (
                "wildberries-cookies.json",
                "wildberries-session.json",
                "wildberries-fashion.json",
            ):
                path = base / name
                if path.exists():
                    save_private(path.with_name(name + ".previous"), read_private(path))
            save_private(base / "wildberries-fashion.json", profile)
            os.replace(staging / "wildberries-cookies.json", base / "wildberries-cookies.json")
            os.replace(staging / "wildberries-session.json", base / "wildberries-session.json")
        return p.digest(strict_json(raw_cookie))
    finally:
        lock.rmdir()
