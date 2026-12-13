"""Credential renewal must preserve scope and report the actual import outcome."""

import asyncio
import copy
import time

import pytest

from ozon_mcp import server_refresh as policy
from ozon_mcp import server_refresh_runtime as runtime
from ozon_mcp import store_sessions as sessions
from test_server_refresh import NOW, config, cookie, job, put_seed
from test_server_refresh_runtime import FakeBrowser, FakeCDP, FakeContext


def candidate_pair(tmp_path, *, expires=None, partition=False):
    path, saved = put_seed(tmp_path)
    saved["cookies"] = [cookie(expires=expires)]
    if partition:
        saved["cookies"][0]["partitionKey"] = {
            "topLevelSite": "https://ozon.ru",
            "hasCrossSiteAncestor": False,
        }
    sessions.save_private(path, saved)
    settings = policy.validate_config(config(tmp_path))
    seed = policy.load_seed(settings, settings["jobs"][0], now=NOW)
    return seed, copy.deepcopy(seed["snapshot"])


def test_dropped_partition_cannot_be_mistaken_for_cookie_renewal(tmp_path):
    seed, candidate = candidate_pair(tmp_path, partition=True)
    candidate["cookies"][0].pop("partitionKey")
    with pytest.raises(policy.ServerRefreshError, match="COOKIE_PARTITION_DENIED"):
        policy.check_candidate(job(), seed, candidate, now=NOW)


@pytest.mark.parametrize(
    "change",
    [
        {"domain": ".www.ozon.ru"},
        {"path": "/different"},
        {"secure": False},
        {"httpOnly": False},
        {"domain": "ozon.ru", "hostOnly": True},
    ],
)
def test_changed_scope_is_rejected_even_when_token_rotates(tmp_path, change):
    seed, candidate = candidate_pair(tmp_path)
    candidate["cookies"][0].update(change, value="rotated-fixture")
    with pytest.raises(policy.ServerRefreshError, match="POLICY_DENIED"):
        policy.check_candidate(job(), seed, candidate, now=NOW)


@pytest.mark.parametrize("expiry", [NOW + 100, None])
def test_shortened_expiry_is_not_a_credential_refresh(tmp_path, expiry):
    seed, candidate = candidate_pair(tmp_path, expires=NOW + 1000)
    candidate["cookies"][0].update(expires=expiry, session=expiry is None)
    with pytest.raises(policy.ServerRefreshError, match="NO_CREDENTIAL_ROTATION"):
        policy.check_candidate(job(), seed, candidate, now=NOW)


def test_extended_expiry_is_accepted_with_stable_scope(tmp_path):
    seed, candidate = candidate_pair(tmp_path, expires=NOW + 1000)
    candidate["cookies"][0]["expires"] = NOW + 2000
    assert (
        policy.check_candidate(job(), seed, candidate, now=NOW)["cookies"][0]["expires"]
        == NOW + 2000
    )


def test_host_only_insecure_cookie_is_not_promoted_to_secure_by_cdp_url():
    source = cookie(domain="www.ozon.ru")
    source["secure"] = False
    encoded = policy.cdp_seed_cookies([source])[0]
    assert encoded["url"] == "http://www.ozon.ru/"
    assert encoded["secure"] is False and "domain" not in encoded


def test_lightpanda_refuses_partitioned_seed_before_launch(tmp_path):
    path, saved = put_seed(tmp_path, captured=time.time() - 3500)
    saved["cookies"][0]["partitionKey"] = {
        "topLevelSite": "https://ozon.ru",
        "hasCrossSiteAncestor": False,
    }
    sessions.save_private(path, saved)
    before = path.read_bytes()
    settings = policy.validate_config(
        dict(config(tmp_path), browser="lightpanda", lightpanda_binary="/opt/localcart/lightpanda")
    )
    started = []

    async def launch(_):
        started.append(True)
        return FakeBrowser()

    result = asyncio.run(runtime.refresh(settings, settings["jobs"][0], launch=launch))
    assert result["code"] == "COOKIE_PARTITION_DENIED"
    assert result["imported"] is False and not started
    assert path.read_bytes() == before


def test_import_lock_is_known_busy_and_preserves_session(tmp_path):
    path, _ = put_seed(tmp_path, captured=time.time() - 3500)
    before = path.read_bytes()
    (path.parent / ("." + path.name + ".import-lock")).mkdir(mode=0o700)
    settings = policy.validate_config(config(tmp_path))

    async def launch(_):
        return FakeBrowser()

    result = asyncio.run(runtime.refresh(settings, settings["jobs"][0], launch=launch))
    assert result["code"] == "BUSY" and result["imported"] is False
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    "imported,expected",
    [
        (False, "POLICY_DENIED"),
        (None, "IMPORT_OUTCOME_UNKNOWN"),
        (True, "UPDATED_UNVERIFIED"),
    ],
)
def test_importer_outcome_is_preserved(tmp_path, monkeypatch, imported, expected):
    put_seed(tmp_path, captured=time.time() - 3500)
    settings = policy.validate_config(config(tmp_path))

    async def launch(_):
        return FakeBrowser()

    def rejected(*args, **kwargs):
        raise sessions.SnapshotImportError("SESSION_IMPORT_FINALIZE_FAILED", imported=imported)

    monkeypatch.setattr(runtime, "import_snapshot", rejected)
    result = asyncio.run(runtime.refresh(settings, settings["jobs"][0], launch=launch))
    assert result["code"] == expected and result["imported"] is imported


def test_browser_cookie_loss_stops_before_navigation_and_import(tmp_path):
    path, _ = put_seed(tmp_path, captured=time.time() - 3500)
    before = path.read_bytes()
    settings = policy.validate_config(config(tmp_path))

    class LossyCDP(FakeCDP):
        async def send(self, method, params=None):
            if method == "Storage.getCookies":
                return {"cookies": []}
            return await super().send(method, params)

    class Context(FakeContext):
        async def new_cdp_session(self, page):
            return LossyCDP(self.owner)

    browser = FakeBrowser()

    async def new_context(**kwargs):
        return Context(browser)

    browser.new_context = new_context

    async def launch(_):
        return browser

    result = asyncio.run(
        runtime.refresh(settings, settings["jobs"][0], launch=launch, observation_seconds=0)
    )
    assert result["code"] == "SEED_INVALID" and result["imported"] is False
    assert "goto" not in browser.events
    assert path.read_bytes() == before


def test_lightpanda_context_identity_uses_its_only_owned_context():
    events = []

    class Session:
        async def send(self, method, params=None):
            events.append((method, params))
            if method == "Target.getTargetInfo":
                return {"targetInfo": {"type": "browser", "targetId": "TID-STARTUP"}}
            if method == "Target.getBrowserContexts":
                return {"browserContextIds": ["BID-1"]}
            if method == "Storage.setCookies":
                return {}
            raise AssertionError(method)

        async def detach(self):
            events.append(("detach", None))

    class Context:
        async def new_cdp_session(self, page):
            return Session()

    identity = asyncio.run(runtime.seed_context(Context(), None, [cookie()], browser="lightpanda"))
    assert identity == "BID-1"
    assert (
        next(params for method, params in events if method == "Storage.setCookies")[
            "browserContextId"
        ]
        == "BID-1"
    )
    assert events[-1] == ("detach", None)


def test_missing_context_identity_remains_forbidden_for_chromium():
    class Session:
        async def send(self, method, params=None):
            assert method == "Target.getTargetInfo"
            return {"targetInfo": {"type": "browser"}}

        async def detach(self):
            pass

    class Context:
        async def new_cdp_session(self, page):
            return Session()

    with pytest.raises(policy.ServerRefreshError, match="POLICY_DENIED"):
        asyncio.run(runtime.seed_context(Context(), None, [cookie()]))


@pytest.mark.parametrize("change", ["value", "new", "removed", "upgrade"])
def test_lightpanda_cannot_publish_javascript_cookie_mutations(change):
    before = [cookie("script", "fixture-script")]
    before[0]["httpOnly"] = False
    current = copy.deepcopy(before)
    if change == "value":
        current[0]["value"] = "fixture-rotated"
    elif change == "new":
        current.append(dict(before[0], name="new-script"))
    elif change == "removed":
        current = []
    else:
        current[0]["httpOnly"] = True
    with pytest.raises(policy.ServerRefreshError, match="POLICY_DENIED"):
        policy.check_lightpanda_cookies(before, current)


def test_lightpanda_accepts_http_only_rotation_and_unchanged_script_cookie():
    baseline = [cookie(), dict(cookie("script", "fixture-script"), httpOnly=False)]
    current = copy.deepcopy(baseline)
    current[0]["value"] = "server-rotated"
    policy.check_lightpanda_cookies(baseline, current)


def test_expired_script_cookie_can_disappear_naturally():
    baseline = [dict(cookie("script", expires=NOW - 1), httpOnly=False)]
    policy.check_lightpanda_cookies(baseline, [], now=NOW)


def test_wb_transient_script_cookie_is_rejected_even_after_javascript_deletes_it():
    observed = [cookie("session", "fixture-current")]
    capture = {"headers": {"cookie": "session=fixture-current; transient=fixture-broadened"}}
    with pytest.raises(policy.ServerRefreshError, match="POLICY_DENIED"):
        policy.check_capture_cookies(capture, observed)
    capture["headers"]["cookie"] = "session=fixture-current"
    policy.check_capture_cookies(capture, observed)


def test_origin_restore_is_installed_after_guard_without_loading_a_page(tmp_path):
    path, saved = put_seed(tmp_path, captured=time.time() - 3500)
    settings = policy.validate_config(config(tmp_path))
    selected = settings["jobs"][0]
    runtime.save_origins(
        settings,
        selected,
        {
            "origins": [
                {
                    "origin": "https://www.ozon.ru",
                    "localStorage": [{"name": "fixture", "value": "</script>fixture-value"}],
                }
            ]
        },
        policy.digest(saved),
    )
    browser = FakeBrowser()
    events = []

    class Context(FakeContext):
        async def route(self, pattern, handler):
            events.append("guard")
            await super().route(pattern, handler)

        async def set_storage_state(self, state):
            assert state["cookies"] == []
            assert state["origins"][0]["origin"] == "https://www.ozon.ru"
            events.append("storage")

    async def new_context(**kwargs):
        assert not kwargs.get("storage_state", {}).get("origins")
        return Context(browser)

    browser.new_context = new_context

    async def launch(_):
        return browser

    result = asyncio.run(runtime.refresh(settings, selected, launch=launch))
    assert result["imported"] is True
    assert events == ["guard", "storage"]


@pytest.mark.parametrize("browser_close_fails", [False, True])
def test_failed_context_close_keeps_guard_until_owned_browser_stops(
    tmp_path, monkeypatch, browser_close_fails
):
    path, _ = put_seed(tmp_path, captured=time.time() - 3500)
    before = path.read_bytes()
    settings = policy.validate_config(config(tmp_path))
    browser = FakeBrowser(failure=True)
    teardown = []

    class Context(FakeContext):
        async def close(self):
            teardown.append("context_close_failed")
            raise RuntimeError("fixture context did not close")

    async def new_context(**kwargs):
        return Context(browser)

    async def close_browser():
        teardown.append("browser_close_failed" if browser_close_fails else "browser_stopped")
        if browser_close_fails:
            raise RuntimeError("fixture browser did not close")

    browser.new_context = new_context
    browser.close = close_browser
    install_guard = runtime.install_request_guard

    async def tracked_guard(*args, **kwargs):
        guard = await install_guard(*args, **kwargs)
        close_guard = guard.close

        async def close():
            teardown.append("guard_detached")
            await close_guard()

        guard.close = close
        return guard

    monkeypatch.setattr(runtime, "install_request_guard", tracked_guard)

    async def launch(_):
        return browser

    result = asyncio.run(runtime.refresh(settings, settings["jobs"][0], launch=launch))
    assert result["code"] == "BROWSER_FAILED" and path.read_bytes() == before
    assert teardown == (
        ["context_close_failed", "browser_close_failed"]
        if browser_close_fails
        else ["context_close_failed", "browser_stopped", "guard_detached"]
    )
