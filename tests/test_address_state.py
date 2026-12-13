"""Private state uses synthetic addresses and cookies only."""
import hashlib
import json
import stat
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from ozon_mcp import address_state
from ozon_mcp.http_transport import BrowserError, load_cookies, request_budget

ADDRESS = "Тестовый город, Тестовая улица, 10"
COOKIES = [{"domain": ".ozon.ru", "name": "test", "value": "synthetic", "secure": True}]


@pytest.fixture
def private_state(tmp_path, monkeypatch):
    root = tmp_path.resolve()
    folder = root / "address-state"
    folder.mkdir(mode=0o700)
    source = root / "cookies.json"
    source.write_text(json.dumps(COOKIES))
    source.chmod(0o600)
    monkeypatch.setenv("OZON_ADDRESS_STATE_DIR", str(folder))
    monkeypatch.setenv("OZON_COOKIE_FILE", str(source))
    return folder, source


def test_unconfigured_is_read_only(monkeypatch):
    monkeypatch.delenv("OZON_ADDRESS_STATE_DIR", raising=False)
    with address_state.operation() as state:
        assert state is None
    with pytest.raises(BrowserError, match="ADDRESS_STATE_REQUIRED"):
        with address_state.operation(require_config=True):
            pytest.fail("mutation was allowed")


def test_roundtrip_and_cookie_loader_envelope(private_state):
    folder, source = private_state
    with address_state.operation(require_config=True) as state:
        assert state.document is None
        state.save(address=ADDRESS, cookies=COOKIES, status="pending")
        assert state.document["generation"] == 1
        state.save(address=ADDRESS, cookies=COOKIES, status="verified")
        assert state.document["generation"] == 2
        assert load_cookies(state.cookie_path)[0].value == "synthetic"
    with address_state.operation() as state:
        assert state.document["status"] == "verified"
        assert state.document["base_cookie_sha256"] == hashlib.sha256(source.read_bytes()).hexdigest()
    assert stat.S_IMODE((folder / "state.json").stat().st_mode) == 0o600
    assert stat.S_IMODE((folder / "lock").stat().st_mode) == 0o600
    assert sorted(p.name for p in folder.iterdir()) == ["lock", "state.json"]


def test_nested_operation_shares_state_and_releases_context(private_state, monkeypatch):
    monkeypatch.setenv("OZON_EXPECT_ADDRESS", "Тестовая улица, 20")
    assert address_state.current() is None
    with address_state.operation() as outer:
        assert address_state.current() is outer
        assert address_state.effective_address() == "Тестовая улица, 20"
        with address_state.operation(require_config=True) as inner:
            assert inner is outer
            inner.save(address=ADDRESS, cookies=COOKIES, status="verified")
        assert address_state.effective_address() == ADDRESS
    assert address_state.current() is None
    with pytest.raises(BrowserError, match="ADDRESS_STATE_OPERATION_REQUIRED"):
        address_state.effective_address()


def test_pending_blocks_effective_address_without_erasing_state(private_state):
    with address_state.operation() as state:
        state.save(address=ADDRESS, cookies=COOKIES, status="pending")
    with address_state.operation() as state:
        with pytest.raises(BrowserError, match="ADDRESS_STATE_PENDING"):
            address_state.effective_address()
        assert state.document["status"] == "pending"


def test_unconfigured_nested_mutation_and_default(monkeypatch):
    monkeypatch.delenv("OZON_ADDRESS_STATE_DIR", raising=False)
    monkeypatch.setenv("OZON_EXPECT_ADDRESS", ADDRESS)
    assert address_state.effective_address() == ADDRESS
    with address_state.operation():
        with address_state.operation() as state:
            assert state is None
        with pytest.raises(BrowserError, match="ADDRESS_STATE_REQUIRED"):
            with address_state.operation(require_config=True):
                pytest.fail("nested mutation was allowed")


def test_changed_import_fails_closed_without_erasing_pending(private_state):
    folder, source = private_state
    with address_state.operation() as state:
        state.save(address=ADDRESS, cookies=COOKIES, status="pending")
    original = (folder / "state.json").read_bytes()
    source.write_text(json.dumps(COOKIES) + "\n")
    with pytest.raises(BrowserError, match="ADDRESS_STATE_STALE"):
        with address_state.operation():
            pytest.fail("stale state was accepted")
    assert (folder / "state.json").read_bytes() == original


def test_oversized_state_and_save_are_rejected(private_state):
    folder, _ = private_state
    with address_state.operation() as state:
        with pytest.raises(BrowserError, match="ADDRESS_STATE_INVALID"):
            state.save(address=ADDRESS, cookies=COOKIES * 10000, status="pending")
        assert not (folder / "state.json").exists()
    path = folder / "state.json"
    path.write_bytes(b" " * (512 * 1024 + 1))
    path.chmod(0o600)
    with pytest.raises(BrowserError, match="ADDRESS_STATE_INVALID"):
        with address_state.operation():
            pytest.fail("oversized state accepted")


def test_hardlinked_state_is_rejected(private_state):
    folder, source = private_state
    (folder / "state.json").hardlink_to(source)
    with pytest.raises(BrowserError, match="ADDRESS_STATE_INVALID"):
        with address_state.operation():
            pytest.fail("hardlink accepted")


def test_failed_operation_releases_context_and_locks(private_state):
    with pytest.raises(RuntimeError, match="synthetic failure"):
        with address_state.operation():
            raise RuntimeError("synthetic failure")
    assert address_state.current() is None
    with address_state.operation() as state:
        assert state.document is None


@pytest.mark.parametrize("entry", ["state.json", "lock"])
def test_symlink_entries_are_rejected(private_state, entry):
    folder, source = private_state
    (folder / entry).symlink_to(source)
    with pytest.raises(BrowserError, match="ADDRESS_STATE_INVALID"):
        with address_state.operation():
            pytest.fail("symlink accepted")
    assert source.read_text() == json.dumps(COOKIES)


def test_symlink_directory_is_rejected(private_state, monkeypatch):
    folder, _ = private_state
    alias = folder.parent / "alias"
    alias.symlink_to(folder, target_is_directory=True)
    monkeypatch.setenv("OZON_ADDRESS_STATE_DIR", str(alias))
    with pytest.raises(BrowserError, match="ADDRESS_STATE_INVALID"):
        with address_state.operation():
            pytest.fail("symlink accepted")


@pytest.mark.parametrize("entry,mode", [("directory", 0o750), ("state.json", 0o644), ("lock", 0o640)])
def test_broad_permissions_are_rejected(private_state, entry, mode):
    folder, _ = private_state
    target = folder if entry == "directory" else folder / entry
    if target != folder:
        target.write_text("{}")
    target.chmod(mode)
    with pytest.raises(BrowserError, match="ADDRESS_STATE_INVALID"):
        with address_state.operation():
            pytest.fail("broad permissions accepted")


@pytest.mark.parametrize("changes", [
    {"status": "complete"}, {"address": "bad\naddress10"},
    {"cookies": [{"domain": "example.com", "name": "x", "value": "y"}]},
    {"cookies": [{"domain": ".ozon.ru", "name": "x", "value": "y", "partitionKey": {}}]},
])
def test_invalid_save_preserves_previous_state(private_state, changes):
    folder, _ = private_state
    with address_state.operation() as state:
        state.save(address=ADDRESS, cookies=COOKIES, status="pending")
        before = (folder / "state.json").read_bytes()
        values = {"address": ADDRESS, "cookies": COOKIES, "status": "verified", **changes}
        with pytest.raises(BrowserError):
            state.save(**values)
        assert (folder / "state.json").read_bytes() == before
        assert state.document["status"] == "pending"


def test_failed_replace_preserves_previous_state(private_state, monkeypatch):
    folder, _ = private_state
    with address_state.operation() as state:
        state.save(address=ADDRESS, cookies=COOKIES, status="pending")
        before = (folder / "state.json").read_bytes()
        def fail_replace(*args, **kwargs):
            raise OSError("synthetic failure")
        monkeypatch.setattr(address_state.os, "replace", fail_replace)
        with pytest.raises(OSError):
            state.save(address=ADDRESS, cookies=COOKIES, status="verified")
        assert (folder / "state.json").read_bytes() == before
        assert sorted(p.name for p in folder.iterdir()) == ["lock", "state.json"]


def test_process_lock_excludes_other_process_and_honors_budget(private_state):
    folder, _ = private_state
    child = subprocess.Popen([sys.executable, "-c",
        "import fcntl,sys; f=open(sys.argv[1],'w'); "
        "fcntl.flock(f,fcntl.LOCK_EX); print('locked',flush=True); sys.stdin.read()",
        str(folder / "lock")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        assert child.stdout.readline().strip() == "locked"
        (folder / "lock").chmod(0o600)
        with request_budget(0.05), pytest.raises(BrowserError, match="REQUEST_BUDGET_EXCEEDED|ADDRESS_STATE_LOCK_TIMEOUT"):
            with address_state.operation():
                pytest.fail("concurrent process lock was ignored")
    finally:
        child.communicate(input="", timeout=5)
    assert child.returncode == 0
    with address_state.operation() as state:
        assert state.document is None


def test_thread_operations_cannot_interleave(private_state):
    entered = threading.Event()
    proceed = threading.Event()
    order = []
    def first():
        with address_state.operation():
            order.append("first-start")
            entered.set()
            assert proceed.wait(3)
            order.append("first-end")
    def second():
        entered.wait(3)
        proceed.set()
        with address_state.operation():
            order.append("second")
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda fn: fn(), [first, second]))
    assert order == ["first-start", "first-end", "second"]
