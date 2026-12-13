"""Read-only refresh status; only fixed codes and configured job labels leave the host."""

from __future__ import annotations
import json
import math
import os
from pathlib import Path
import re
import shlex
import subprocess
import stat
import time
import uuid

from . import server_refresh as refresh
from .store_native import trusted_target
from .store_sessions import read_private

# Only these known states prompt the user to complete auth in the real browser.
PENDING = frozenset(
    {
        "INTERACTIVE_AUTH_REQUIRED",
        "REAUTH_REQUIRED",
        "IDENTITY_CHANGED",
        "IDENTITY_UNVERIFIED",
        "WB_REQUEST_REQUIRED",
        "NO_CREDENTIAL_ROTATION",
        "LIVE_CAPTURE_REQUIRED",
    }
)
STATUS_CODES = refresh.CODES | {"NOT_ATTEMPTED", "STATUS_UNAVAILABLE"}
BROWSERS = frozenset({"lightpanda", "chromium", "headless-shell"})
_NO_STATE = object()
_NO_CONFIG = object()
RECEIVER = """import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
try:
 if sys.argv[3]=='1':
  from ozon_mcp.server_refresh_status import pending_from_dir as project
 elif sys.argv[3]=='2':
  from ozon_mcp.server_refresh_status import status_from_dir as project
 else:
  raise ValueError
 print(json.dumps(project(Path(sys.argv[2])),separators=(',',':')))
except Exception:
 print(json.dumps({'error':'STATUS_UNAVAILABLE'}))
 sys.exit(2)
"""


def pending_jobs(config):
    """Projection of the renewal state; never returns expiry, credentials or paths."""
    result = []
    for j in config["jobs"]:
        code = None
        try:
            seed = refresh.load_seed(config, j)
        except refresh.ServerRefreshError as error:
            if str(error) in PENDING:
                code = str(error)
                try:
                    state = _read_state(config, j)
                except Exception:
                    pass
                else:
                    if isinstance(state, dict) and state.get("code") == "IMPORT_OUTCOME_UNKNOWN":
                        try:
                            code = _failed_seed_status(config, j, state, code)
                        except Exception:
                            code = None
                        if code not in PENDING:
                            code = None
        except Exception:
            pass
        else:
            path = Path(config["state_dir"]) / (refresh.job_key(j) + ".status.json")
            if path.exists():
                try:
                    state = read_private(path, 8192)
                    if (
                        state.get("source_digest") == seed["source_digest"]
                        and state.get("wb_session_digest", seed.get("wb_session_digest"))
                        == seed.get("wb_session_digest")
                        and state.get("code") in PENDING
                    ):
                        code = state["code"]
                except Exception:
                    pass
        if code:
            result.append(
                {key: j[key] for key in ("store", "scope", "context_id")} | {"code": code}
            )
    return result


def _optional_config(config_dir):
    root = Path(config_dir)
    path = root / "server-refresh.json"
    try:
        path.lstat()
    except FileNotFoundError:
        # Absence means disabled only inside an existing private ordinary directory.
        if ".." in path.parts or any(parent.is_symlink() for parent in path.parents):
            raise ValueError
        info = root.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_mode & 0o700 != 0o700):
            raise ValueError
        return _NO_CONFIG
    return read_private(path, 65536)


def pending_from_dir(config_dir):
    source = _optional_config(config_dir)
    if source is _NO_CONFIG:
        return {"enabled": False, "jobs": []}
    if source.get("enabled") is False:
        return {"enabled": False, "jobs": []}
    config = refresh.validate_config(source)
    return {"enabled": True, "jobs": pending_jobs(config)}


def _read_state(config, job):
    path = Path(config["state_dir"]) / (refresh.job_key(job) + ".status.json")
    if path.exists() or path.is_symlink():
        return read_private(path, 8192)
    return _NO_STATE


def _valid_digest(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def _same_seed(state, source_digest, wb_session_digest):
    if not isinstance(state, dict) or not _valid_digest(state.get("source_digest")):
        raise ValueError
    if state["source_digest"] != source_digest:
        return False
    wb_digest = state.get("wb_session_digest")
    if wb_digest is not None and not _valid_digest(wb_digest):
        raise ValueError
    return wb_digest == wb_session_digest


def _current_status(seed, state):
    unattempted = "NOT_ATTEMPTED" if seed["due"] else "NOT_DUE"
    if state is _NO_STATE:
        return unattempted
    if not _same_seed(state, seed["source_digest"], seed.get("wb_session_digest")):
        if (
            state.get("code") == "IMPORT_OUTCOME_UNKNOWN"
            and state["source_digest"] == seed["source_digest"]
            and state.get("wb_session_digest") is None
        ):
            raise ValueError  # Missing binding cannot disprove an unknown WB write.
        return unattempted
    code = state.get("code")
    if not isinstance(code, str) or code not in refresh.CODES:
        raise ValueError
    attempted, next_attempt = state.get("attempted_at"), state.get("next_attempt")
    if (
        any(
            type(value) not in (int, float) or not math.isfinite(value) or value < 0
            for value in (attempted, next_attempt)
        )
        or next_attempt < attempted
    ):
        raise ValueError
    if attempted > time.time():
        return "CLOCK_CHANGED"
    return code


def _failed_seed_status(config, job, state, code):
    if state is _NO_STATE:
        return code
    if (
        not isinstance(state, dict)
        or not isinstance(state.get("code"), str)
        or state["code"] not in refresh.CODES
    ):
        raise ValueError
    if state["code"] != "IMPORT_OUTCOME_UNKNOWN":
        return code
    # Expiry must not turn a possibly completed write into advice to import again.
    # Bind the raw files independently because load_seed may reject their age.
    if not _valid_digest(state.get("source_digest")):
        raise ValueError
    path = refresh.source_path(config["config_dir"], job)
    source_digest = refresh.digest(read_private(path))
    if state["source_digest"] != source_digest:
        return code  # A later import definitively superseded this unknown outcome.
    wb_digest = None
    if job["store"] == "wildberries" and job["scope"] == "catalog":
        if not _valid_digest(state.get("wb_session_digest")):
            raise ValueError
        wb_digest = refresh.digest(read_private(path.with_name("wildberries-session.json"), 32768))
    elif state.get("wb_session_digest") is not None:
        raise ValueError
    return "IMPORT_OUTCOME_UNKNOWN" if _same_seed(state, source_digest, wb_digest) else code


def status_jobs(config):
    """Version 2: every configured job, with no session values or filesystem details."""
    result = []
    for job in config["jobs"]:
        try:
            state = _read_state(config, job)
            try:
                seed = refresh.load_seed(config, job)
            except Exception as error:
                code = (
                    str(error)
                    if isinstance(error, refresh.ServerRefreshError) and str(error) in refresh.CODES
                    else "SEED_INVALID"
                )
                code = _failed_seed_status(config, job, state, code)
            else:
                code = _current_status(seed, state)
        except Exception:
            code = "STATUS_UNAVAILABLE"
        result.append({key: job[key] for key in ("store", "scope", "context_id")} | {"code": code})
    return result


def status_from_dir(config_dir):
    source = _optional_config(config_dir)
    if source is _NO_CONFIG:
        return {"enabled": False, "browser": None, "jobs": []}
    if not isinstance(source, dict):
        raise ValueError
    browser = source.get("browser", refresh.DEFAULTS["browser"])
    browser = browser if isinstance(browser, str) and browser in BROWSERS else None
    if source.get("enabled") is False:
        return {"enabled": False, "browser": browser, "jobs": []}
    config = refresh.validate_config(source)
    return {"enabled": True, "browser": config["browser"], "jobs": status_jobs(config)}


def _valid_jobs(jobs, codes=PENDING):
    if not isinstance(jobs, list) or len(jobs) > 13:
        return False
    seen = set()
    for j in jobs:
        if (
            not isinstance(j, dict)
            or set(j) != {"store", "scope", "context_id", "code"}
            or j["store"] not in refresh.HOSTS
            or j["scope"] not in ("catalog", "account")
            or not isinstance(j["context_id"], str)
            or not refresh.LABEL.fullmatch(j["context_id"])
            or j["code"] not in codes
            or (j["scope"] == "account" and j["store"] not in refresh.ACCOUNT_STORES)
        ):
            return False
        key = j["store"], j["scope"], j["context_id"]
        if key in seen:
            return False
        seen.add(key)
    return True


def _strict_json(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError
            result[key] = value
        return result

    return json.loads(
        raw, object_pairs_hook=unique, parse_constant=lambda _: (_ for _ in ()).throw(ValueError())
    )


def handle(message, *, target=None, config_path=None, runner=subprocess.run):
    """Native Messaging request through the paired host; target is never browser-controlled."""
    result = {"version": 1, "code": "STATUS_UNAVAILABLE", "jobs": []}
    try:
        if (
            not isinstance(message, dict)
            or set(message) != {"version", "operation", "request_id"}
            or type(message["version"]) is not int
            or message["version"] not in (1, 2)
            or message["operation"] != "refresh_status"
            or not isinstance(message["request_id"], str)
            or str(uuid.UUID(message["request_id"])) != message["request_id"]
        ):
            return result
        version = message["version"]
        result.update(version=version, request_id=message["request_id"])
        if target is None:
            path = (
                Path(config_path)
                if config_path
                else Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config")))
                / "ozon-mcp/session-target.json"
            )
            target = read_private(path, 32768)
        t = trusted_target(target)
        cmd = [t["python"], "-c", RECEIVER, t["source_dir"], t["config_dir"], str(version)]
        if t.get("run_as"):
            cmd = ["runuser", "-u", t["run_as"], "--", *cmd]
        if t["transport"] == "ssh":
            cmd = [
                "ssh",
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "ConnectTimeout=10",
                t["ssh_host"],
                shlex.join(cmd),
            ]
        env = {
            key: value
            for key, value in os.environ.items()
            if key
            in {
                "PATH",
                "HOME",
                "LANG",
                "LC_ALL",
                "LC_CTYPE",
                "XDG_CONFIG_HOME",
                "TZ",
                "SSH_AUTH_SOCK",
            }
        }
        process = runner(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=False, env=env
        )
        if process.returncode != 0 or len(process.stdout) > 8192:
            raise ValueError
        data = json.loads(process.stdout) if version == 1 else _strict_json(process.stdout)
        fields = {"enabled", "jobs"} if version == 1 else {"enabled", "browser", "jobs"}
        codes = PENDING if version == 1 else STATUS_CODES
        if (
            not isinstance(data, dict)
            or set(data) != fields
            or type(data["enabled"]) is not bool
            or not _valid_jobs(data["jobs"], codes)
            or not data["enabled"]
            and data["jobs"]
        ):
            raise ValueError
        if (
            version == 2
            and data["browser"] is not None
            and (not isinstance(data["browser"], str) or data["browser"] not in BROWSERS)
        ):
            raise ValueError
        result.update(code="OK", jobs=data["jobs"], enabled=data["enabled"])
        if version == 2:
            result["browser"] = data["browser"]
    except Exception:
        pass
    return result
