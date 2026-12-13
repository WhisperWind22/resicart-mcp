"""Browser handoff returns status only, never raw session credentials."""

import json
from pathlib import Path
import subprocess
import sys
import time
import uuid
import pytest
from ozon_mcp import server_refresh as s, server_refresh_status as status, store_sessions
from test_server_refresh import config, job, put_seed


def test_browser_handoff_when_captcha_latched(tmp_path):
    path, raw = put_seed(tmp_path, captured=time.time() - 3500)
    c = s.validate_config(config(tmp_path))
    j = c["jobs"][0]
    state = {
        "source_digest": s.digest(raw),
        "code": "INTERACTIVE_AUTH_REQUIRED",
        "attempted_at": time.time() - 1,
        "next_attempt": time.time() + 900,
    }
    store_sessions.save_private(tmp_path / "state" / (s.job_key(j) + ".status.json"), state)
    pending = status.pending_jobs(c)
    assert pending == [
        {
            "store": "ozon",
            "scope": "catalog",
            "context_id": "home",
            "code": "INTERACTIVE_AUTH_REQUIRED",
        }
    ]
    assert "fixture-session" not in json.dumps(pending)


def test_manual_import_clears_stale_captcha_flag(tmp_path):
    path, raw = put_seed(tmp_path, captured=time.time() - 3500)
    c = s.validate_config(config(tmp_path))
    j = c["jobs"][0]
    store_sessions.save_private(
        tmp_path / "state" / (s.job_key(j) + ".status.json"),
        {
            "source_digest": s.digest(raw),
            "code": "INTERACTIVE_AUTH_REQUIRED",
            "attempted_at": time.time() - 1,
            "next_attempt": time.time() + 900,
        },
    )
    assert status.pending_jobs(c)
    new = store_sessions.read_private(path)
    new["cookies"][0]["value"] = "new-session"
    store_sessions.save_private(path, new)
    assert status.pending_jobs(c) == []


def test_old_seed_needs_human_even_without_browser_attempt(tmp_path):
    put_seed(tmp_path, captured=time.time() - 90000)
    c = s.validate_config(config(tmp_path))
    assert status.pending_jobs(c) == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": "REAUTH_REQUIRED"}
    ]


def test_native_status_request_validated_and_remote_data_sanitized(tmp_path):
    msg = {"version": 1, "operation": "refresh_status", "request_id": str(uuid.uuid4())}
    target = {
        "version": 1,
        "transport": "local",
        "python": "/usr/bin/python3",
        "source_dir": "/opt/localcart/src",
        "config_dir": str(tmp_path / "private"),
        "state_dir": str(tmp_path / "state"),
    }

    def runner(args, **kw):
        assert args[3] == "/opt/localcart/src"
        assert "secret" not in str(args) and "input" not in kw
        return subprocess.CompletedProcess(
            args,
            0,
            b'{"enabled":true,"jobs":[{"store":"ozon","scope":"catalog","context_id":"home","code":"INTERACTIVE_AUTH_REQUIRED"}]}',
        )

    out = status.handle(msg, target=target, runner=runner)
    assert out["code"] == "OK" and len(out["jobs"]) == 1 and out["request_id"] == msg["request_id"]
    extra = {**msg, "path": "/etc/shadow"}
    assert (
        status.handle(extra, target=target, runner=lambda *a, **kw: 1)["code"]
        == "STATUS_UNAVAILABLE"
    )

    def hostile(args, **kw):
        return subprocess.CompletedProcess(
            args,
            0,
            b'{"enabled":true,"jobs":[{"store":"ozon","scope":"catalog","context_id":"home","code":"INTERACTIVE_AUTH_REQUIRED","cookie":"SECRET"}]}',
        )

    assert status.handle(msg, target=target, runner=hostile)["code"] == "STATUS_UNAVAILABLE"


def test_native_host_routes_status_without_credential_access(monkeypatch):
    import importlib.util
    from pathlib import Path

    script = Path(__file__).resolve().parents[1] / "scripts/localcart-wb-native.py"
    spec = importlib.util.spec_from_file_location("localcart_native_status", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    observed = []
    monkeypatch.setattr(
        status,
        "handle",
        lambda message, config_path=None: observed.append(message)
        or {
            "version": 1,
            "request_id": message["request_id"],
            "code": "OK",
            "enabled": True,
            "jobs": [],
        },
    )
    request = {"version": 1, "operation": "refresh_status", "request_id": str(uuid.uuid4())}
    reply = module.handle(request)
    assert reply["code"] == "OK" and observed == [request]


def configured(tmp_path, *, captured=None, browser="lightpanda", selected_job=None):
    selected_job = selected_job or job()
    settings = config(tmp_path, [selected_job])
    settings["browser"] = browser
    if browser == "lightpanda":
        settings["lightpanda_binary"] = "/opt/localcart/lightpanda"
    store_sessions.save_private(tmp_path / "config/server-refresh.json", settings)
    path, raw = put_seed(tmp_path, selected_job, captured=captured or time.time() - 3500)
    return path, raw, s.validate_config(settings)


def save_state(settings, raw, code, **changes):
    state = {
        "source_digest": s.digest(raw),
        "wb_session_digest": None,
        "code": code,
        "attempted_at": time.time() - 1,
        "next_attempt": time.time() + 900,
    }
    state.update(changes)
    path = Path(settings["state_dir"]) / (s.job_key(settings["jobs"][0]) + ".status.json")
    store_sessions.save_private(path, state)
    return path


def native_status(tmp_path, *, version=2, runner=subprocess.run):
    request = {"version": version, "operation": "refresh_status", "request_id": str(uuid.uuid4())}
    target = {
        "version": 1,
        "transport": "local",
        "python": sys.executable,
        "source_dir": str(Path(status.__file__).resolve().parents[1]),
        "config_dir": str(tmp_path / "config"),
        "state_dir": str(tmp_path / "state"),
    }
    return request, status.handle(request, target=target, runner=runner)


@pytest.mark.parametrize(
    "code",
    [
        "COOKIE_PARTITION_DENIED",
        "POLICY_DENIED",
        "IMPORT_OUTCOME_UNKNOWN",
        "BROWSER_START_FAILED",
        "UPDATED_UNVERIFIED",
    ],
)
def test_v2_exposes_current_attempt_without_changing_v1_handoff(tmp_path, code):
    _, raw, settings = configured(tmp_path)
    save_state(settings, raw, code)
    before = {str(p): p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}

    request, reply = native_status(tmp_path)

    assert reply == {
        "version": 2,
        "request_id": request["request_id"],
        "code": "OK",
        "enabled": True,
        "browser": "lightpanda",
        "jobs": [{"store": "ozon", "scope": "catalog", "context_id": "home", "code": code}],
    }
    assert status.pending_jobs(settings) == []
    legacy_request, legacy = native_status(tmp_path, version=1)
    assert legacy == {
        "version": 1,
        "request_id": legacy_request["request_id"],
        "code": "OK",
        "enabled": True,
        "jobs": [],
    }
    assert {str(p): p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()} == before


@pytest.mark.parametrize("age,expected", [(60, "NOT_DUE"), (3500, "NOT_ATTEMPTED")])
def test_v2_no_attempt_uses_current_seed_due_state(tmp_path, age, expected):
    configured(tmp_path, captured=time.time() - age)
    _, reply = native_status(tmp_path)
    assert reply.get("jobs") == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": expected}
    ]


def test_v2_manual_import_invalidates_previous_failure(tmp_path):
    path, raw, settings = configured(tmp_path)
    save_state(settings, raw, "IMPORT_OUTCOME_UNKNOWN")
    raw["cookies"][0]["value"] = "new-fixture-session"
    raw["imported_at"] = time.time()
    raw["valid_until"] = time.time() + 3600
    store_sessions.save_private(path, raw)

    _, reply = native_status(tmp_path)

    assert reply.get("jobs") == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": "NOT_DUE"}
    ]


@pytest.mark.parametrize("binding", ["changed", "missing"])
def test_v2_wb_state_requires_current_session_binding(tmp_path, binding):
    path, raw, settings = configured(tmp_path, selected_job=job("wildberries"))
    auth = {"store": "wildberries", "context_id": "home", "headers": {"x-userid": "fixture-user"}}
    store_sessions.save_private(path.with_name("wildberries-fashion.json"), {"dest": "-1"})
    store_sessions.save_private(path.with_name("wildberries-session.json"), auth)
    save_state(settings, raw, "POLICY_DENIED", wb_session_digest=s.digest(auth))
    _, current = native_status(tmp_path)
    assert current.get("jobs") == [
        {"store": "wildberries", "scope": "catalog", "context_id": "home", "code": "POLICY_DENIED"}
    ]
    if binding == "changed":
        auth["headers"]["x-userid"] = "new-fixture-user"
        store_sessions.save_private(path.with_name("wildberries-session.json"), auth)
    else:
        state_path = Path(settings["state_dir"]) / (s.job_key(settings["jobs"][0]) + ".status.json")
        state = store_sessions.read_private(state_path)
        del state["wb_session_digest"]
        store_sessions.save_private(state_path, state)

    _, reply = native_status(tmp_path)

    assert reply.get("jobs") == [
        {"store": "wildberries", "scope": "catalog", "context_id": "home", "code": "NOT_ATTEMPTED"}
    ]


@pytest.mark.parametrize(
    "kind",
    [
        "unknown-code",
        "wrong-code-type",
        "missing-digest",
        "not-object",
        "invalid-json",
        "unsafe-mode",
        "bad-time",
    ],
)
def test_v2_malformed_current_state_is_unavailable_not_healthy(tmp_path, kind):
    _, raw, settings = configured(tmp_path, captured=time.time() - 60)
    path = save_state(settings, raw, "UPDATED_UNVERIFIED")
    state = store_sessions.read_private(path)
    if kind == "unknown-code":
        state["code"] = "untrusted-private-error"
    elif kind == "wrong-code-type":
        state["code"] = []
    elif kind == "missing-digest":
        del state["source_digest"]
    elif kind == "not-object":
        state = []
    elif kind == "bad-time":
        state["attempted_at"] = "untrusted-private-time"
    store_sessions.save_private(path, state)
    if kind == "invalid-json":
        path.write_text("{broken", encoding="utf-8")
    elif kind == "unsafe-mode":
        path.chmod(0o644)

    _, reply = native_status(tmp_path)

    assert reply.get("jobs") == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": "STATUS_UNAVAILABLE"}
    ]
    assert "untrusted-private-error" not in json.dumps(reply)


def test_v2_future_attempt_does_not_look_healthy(tmp_path):
    _, raw, settings = configured(tmp_path, captured=time.time() - 60)
    save_state(settings, raw, "UPDATED_UNVERIFIED", attempted_at=time.time() + 600)
    _, reply = native_status(tmp_path)
    assert reply.get("jobs") == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": "CLOCK_CHANGED"}
    ]


@pytest.mark.parametrize(
    "age,missing,expected", [(90000, False, "REAUTH_REQUIRED"), (60, True, "SEED_INVALID")]
)
def test_v2_seed_failures_remain_visible(tmp_path, age, missing, expected):
    path, _, _ = configured(tmp_path, captured=time.time() - age)
    if missing:
        path.unlink()
    _, reply = native_status(tmp_path)
    assert reply.get("jobs") == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": expected}
    ]


@pytest.mark.parametrize(
    "change,expected",
    [
        ("none", "IMPORT_OUTCOME_UNKNOWN"),
        ("new-source", "REAUTH_REQUIRED"),
        ("missing-source", "STATUS_UNAVAILABLE"),
    ],
)
def test_v2_expired_seed_cannot_hide_unknown_import(tmp_path, change, expected):
    path, raw, settings = configured(tmp_path, captured=time.time() - 90000)
    save_state(settings, raw, "IMPORT_OUTCOME_UNKNOWN")
    if change == "new-source":
        raw["cookies"][0]["value"] = "superseding-fixture-session"
        store_sessions.save_private(path, raw)
    elif change == "missing-source":
        path.unlink()

    _, reply = native_status(tmp_path)

    assert reply.get("jobs") == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": expected}
    ]


@pytest.mark.parametrize(
    "change,expected",
    [
        ("none", []),
        ("missing-source", []),
        (
            "new-source",
            [
                {
                    "store": "ozon",
                    "scope": "catalog",
                    "context_id": "home",
                    "code": "REAUTH_REQUIRED",
                }
            ],
        ),
    ],
)
def test_v1_never_suggests_reimport_over_unknown_outcome(tmp_path, change, expected):
    path, raw, settings = configured(tmp_path, captured=time.time() - 90000)
    state_path = save_state(settings, raw, "IMPORT_OUTCOME_UNKNOWN")
    before = state_path.read_bytes()
    if change == "new-source":
        raw["cookies"][0]["value"] = "superseding-fixture-session"
        store_sessions.save_private(path, raw)
    elif change == "missing-source":
        path.unlink()
    request, reply = native_status(tmp_path, version=1)
    assert reply == {
        "version": 1,
        "request_id": request["request_id"],
        "code": "OK",
        "enabled": True,
        "jobs": expected,
    }
    assert state_path.read_bytes() == before


@pytest.mark.parametrize(
    "change,expected",
    [
        ("none", "IMPORT_OUTCOME_UNKNOWN"),
        ("new-session", "REAUTH_REQUIRED"),
        ("missing-session", "STATUS_UNAVAILABLE"),
        ("missing-binding", "STATUS_UNAVAILABLE"),
    ],
)
def test_v2_aged_unknown_wb_import_uses_raw_session_binding(tmp_path, change, expected):
    path, raw, settings = configured(
        tmp_path, selected_job=job("wildberries"), captured=time.time() - 90000
    )
    auth_path = path.with_name("wildberries-session.json")
    auth = {"store": "wildberries", "context_id": "home", "headers": {"x-userid": "fixture-user"}}
    store_sessions.save_private(auth_path, auth)
    store_sessions.save_private(path.with_name("wildberries-fashion.json"), {"dest": "-1"})
    state_path = save_state(
        settings, raw, "IMPORT_OUTCOME_UNKNOWN", wb_session_digest=s.digest(auth)
    )
    if change == "new-session":
        auth["headers"]["x-userid"] = "superseding-fixture-user"
        store_sessions.save_private(auth_path, auth)
    elif change == "missing-session":
        auth_path.unlink()
    elif change == "missing-binding":
        state = store_sessions.read_private(state_path)
        del state["wb_session_digest"]
        store_sessions.save_private(state_path, state)
    _, reply = native_status(tmp_path)
    assert reply.get("jobs") == [
        {"store": "wildberries", "scope": "catalog", "context_id": "home", "code": expected}
    ]
    legacy_request, legacy = native_status(tmp_path, version=1)
    expected_legacy = (
        [
            {
                "store": "wildberries",
                "scope": "catalog",
                "context_id": "home",
                "code": "REAUTH_REQUIRED",
            }
        ]
        if change == "new-session"
        else []
    )
    assert legacy == {
        "version": 1,
        "request_id": legacy_request["request_id"],
        "code": "OK",
        "enabled": True,
        "jobs": expected_legacy,
    }


def test_unknown_import_survives_last_cookie_expiry_for_both_versions(tmp_path):
    path, raw, settings = configured(tmp_path, captured=time.time() - 60)
    raw["cookies"][0].update(session=False, expires=time.time() - 1)
    store_sessions.save_private(path, raw)
    save_state(settings, raw, "IMPORT_OUTCOME_UNKNOWN")
    _, reply = native_status(tmp_path)
    assert reply.get("jobs") == [
        {
            "store": "ozon",
            "scope": "catalog",
            "context_id": "home",
            "code": "IMPORT_OUTCOME_UNKNOWN",
        }
    ]
    _, legacy = native_status(tmp_path, version=1)
    assert legacy.get("code") == "OK" and legacy.get("jobs") == []


def test_v2_current_wb_unknown_without_binding_is_unavailable(tmp_path):
    path, raw, settings = configured(tmp_path, selected_job=job("wildberries"))
    store_sessions.save_private(path.with_name("wildberries-fashion.json"), {"dest": "-1"})
    store_sessions.save_private(
        path.with_name("wildberries-session.json"),
        {"store": "wildberries", "context_id": "home", "headers": {}},
    )
    save_state(settings, raw, "IMPORT_OUTCOME_UNKNOWN")
    _, reply = native_status(tmp_path)
    assert reply.get("jobs") == [
        {
            "store": "wildberries",
            "scope": "catalog",
            "context_id": "home",
            "code": "STATUS_UNAVAILABLE",
        }
    ]


def test_v2_reports_every_configured_scope_even_without_a_seed(tmp_path):
    _, raw, settings = configured(tmp_path)
    save_state(settings, raw, "POLICY_DENIED")
    account = job(scope="account")
    put_seed(tmp_path, account, captured=time.time() - 3500)
    settings["jobs"].extend([account, job("lamoda")])
    store_sessions.save_private(tmp_path / "config/server-refresh.json", settings)
    _, reply = native_status(tmp_path)
    assert reply.get("jobs") == [
        {"store": "ozon", "scope": "catalog", "context_id": "home", "code": "POLICY_DENIED"},
        {"store": "ozon", "scope": "account", "context_id": "primary", "code": "NOT_ATTEMPTED"},
        {"store": "lamoda", "scope": "catalog", "context_id": "home", "code": "SEED_INVALID"},
    ]


@pytest.mark.parametrize(
    "source,expected_browser",
    [
        ({"enabled": False}, "chromium"),
        ({"enabled": False, "browser": "lightpanda", "jobs": "unused"}, "lightpanda"),
        ({"enabled": False, "browser": "headless-shell"}, "headless-shell"),
        ({"enabled": False, "browser": "/private/unknown-browser"}, None),
        ({"enabled": False, "browser": []}, None),
    ],
)
def test_v2_disabled_never_reads_jobs_or_exposes_unknown_browser(
    tmp_path, source, expected_browser
):
    store_sessions.save_private(tmp_path / "config/server-refresh.json", source)
    request, reply = native_status(tmp_path)
    assert reply == {
        "version": 2,
        "request_id": request["request_id"],
        "code": "OK",
        "enabled": False,
        "browser": expected_browser,
        "jobs": [],
    }
    assert not (tmp_path / "state").exists()


@pytest.mark.parametrize(
    "payload",
    [
        {"enabled": True, "browser": "/private/browser", "jobs": []},
        {"enabled": True, "browser": [], "jobs": []},
        {"enabled": 1, "browser": "lightpanda", "jobs": []},
        {"enabled": True, "browser": "lightpanda", "jobs": None},
        {"enabled": True, "browser": "lightpanda", "jobs": [], "cookie": "fixture-private"},
        {"enabled": True, "jobs": []},
        {
            "enabled": True,
            "browser": "lightpanda",
            "jobs": [
                {"store": "ozon", "scope": "catalog", "context_id": "home", "code": "PRIVATE_ERROR"}
            ],
        },
        {
            "enabled": True,
            "browser": "lightpanda",
            "jobs": [
                {
                    "store": "ozon",
                    "scope": "catalog",
                    "context_id": "home",
                    "code": "NOT_DUE",
                    "path": "/private/session",
                }
            ],
        },
        {
            "enabled": False,
            "browser": "lightpanda",
            "jobs": [
                {"store": "ozon", "scope": "catalog", "context_id": "home", "code": "NOT_DUE"}
            ],
        },
        {
            "enabled": True,
            "browser": "lightpanda",
            "jobs": [{"store": "ozon", "scope": "catalog", "context_id": "home", "code": "NOT_DUE"}]
            * 2,
        },
        {
            "enabled": True,
            "browser": "lightpanda",
            "jobs": [
                {"store": "ozon", "scope": "catalog", "context_id": str(i), "code": "NOT_DUE"}
                for i in range(14)
            ],
        },
    ],
)
def test_v2_rejects_untrusted_remote_projection_with_matching_request_id(tmp_path, payload):
    def runner(args, **kwargs):
        return subprocess.CompletedProcess(args, 0, json.dumps(payload).encode())

    request, reply = native_status(tmp_path, runner=runner)
    assert reply == {
        "version": 2,
        "request_id": request["request_id"],
        "code": "STATUS_UNAVAILABLE",
        "jobs": [],
    }


@pytest.mark.parametrize(
    "raw",
    [
        b'{"enabled":true,"browser":"lightpanda","jobs":[],"jobs":[]}',
        b'{"enabled":true,"browser":"lightpanda","jobs":NaN}',
        b"not-json",
        b"\xff",
        b" " * 8193,
    ],
)
def test_v2_rejects_ambiguous_or_malformed_remote_json(tmp_path, raw):
    def runner(args, **kwargs):
        return subprocess.CompletedProcess(args, 0, raw)

    request, reply = native_status(tmp_path, runner=runner)
    assert reply == {
        "version": 2,
        "request_id": request["request_id"],
        "code": "STATUS_UNAVAILABLE",
        "jobs": [],
    }


def test_missing_optional_config_is_disabled_for_both_status_versions(tmp_path):
    assert status.pending_from_dir(tmp_path) == {"enabled": False, "jobs": []}
    assert status.status_from_dir(tmp_path) == {"enabled": False, "browser": None, "jobs": []}


@pytest.mark.parametrize("unsafe", ["dangling_symlink", "symlink_parent", "malformed", "null", "public_parent", "missing_parent"])
def test_missing_optional_config_does_not_hide_unsafe_or_malformed_paths(tmp_path, unsafe):
    root = tmp_path / "private"
    root.mkdir(mode=0o700)
    path = root / "server-refresh.json"
    if unsafe == "dangling_symlink":
        path.symlink_to(root / "absent")
    elif unsafe == "symlink_parent":
        link = tmp_path / "link"
        link.symlink_to(root, target_is_directory=True)
        root = link
    elif unsafe in ("malformed", "null"):
        path.write_text("{" if unsafe == "malformed" else "null")
        path.chmod(0o600)
    elif unsafe == "public_parent":
        root.chmod(0o755)
    elif unsafe == "missing_parent":
        root = tmp_path / "absent"
    for project in (status.pending_from_dir, status.status_from_dir):
        with pytest.raises(Exception):
            project(root)
