"""Offline vault contracts; the OS credential store is the mocked boundary."""

import importlib
import errno
import io
import json
import multiprocessing
import os
from pathlib import Path
import stat
import struct
import subprocess
import sys
from types import SimpleNamespace

import pytest


ORIGIN = "chrome-extension://" + "a" * 32 + "/"
SLOT = "11111111-2222-4333-8444-55555555555a"
OTHER_SLOT = "11111111-2222-4333-8444-666666666666"
SECRET = "synthetic-example-credential"


@pytest.fixture
def vault(monkeypatch, tmp_path):
    module = importlib.import_module("ozon_mcp.browser_vault")
    home = tmp_path / "native-vault-home"
    home.mkdir(mode=0o700)
    root = home / "Library/Application Support/LocalCart/BrowserVault"
    root.mkdir(parents=True, mode=0o700)
    monkeypatch.setattr(module, "_home", lambda: home)
    monkeypatch.setattr(module, "_platform", lambda: "darwin")
    return module


class MemoryCredentialStore:
    def __init__(self):
        self.values = {}

    def get_password(self, service, username):
        return self.values.get((service, username))

    def set_password(self, service, username, value):
        self.values[service, username] = value

    def delete_password(self, service, username):
        self.values.pop((service, username), None)


class SharedMemoryCredentialStore:
    """Two synthetic credentials in shared memory, without sockets or files."""

    def __init__(self, cells):
        self.cells = cells

    def _range(self, service):
        if service.endswith(SLOT):
            return 0, 512
        assert service.endswith(OTHER_SLOT)
        return 512, 1024

    def get_password(self, service, username):
        start, end = self._range(service)
        with self.cells.get_lock():
            value = bytes(self.cells[start:end]).rstrip(b"\0")
        return value.decode("ascii") if value else None

    def set_password(self, service, username, value):
        start, end = self._range(service)
        with self.cells.get_lock():
            self.cells[start:end] = value.encode("ascii").ljust(512, b"\0")

    def delete_password(self, service, username):
        start, end = self._range(service)
        with self.cells.get_lock():
            self.cells[start:end] = b"\0" * 512


def test_save_load_and_delete_use_the_credential_store(vault, monkeypatch):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    assert vault.handle_request(
        {"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN
    ) == {"ok": True}
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": True,
        "secret": SECRET,
    }
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {
        "ok": True,
    }
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False,
        "error": "VAULT_NOT_FOUND",
    }


def test_entries_are_separate_for_every_slot_and_extension(vault, monkeypatch):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    other_origin = "chrome-extension://" + "b" * 32 + "/"
    for origin, slot, value in (
        (ORIGIN, SLOT, SECRET),
        (ORIGIN, OTHER_SLOT, "another-synthetic-value"),
        (other_origin, SLOT, "third-synthetic-value"),
    ):
        assert vault.handle_request(
            {"action": "save", "slot": slot, "secret": value}, origin
        ) == {"ok": True}
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {
        "ok": True,
    }
    assert vault.handle_request({"action": "load", "slot": OTHER_SLOT}, ORIGIN) == {
        "ok": True, "secret": "another-synthetic-value",
    }
    assert vault.handle_request({"action": "load", "slot": SLOT}, other_origin) == {
        "ok": True, "secret": "third-synthetic-value",
    }


@pytest.mark.parametrize("payload", [
    None, [], {}, {"action": "list", "slot": SLOT},
    {"action": "load", "slot": SLOT.upper()},
    {"action": "load", "slot": "../other"},
    {"action": "load", "slot": "{11111111-2222-4333-8444-555555555555}"},
    {"action": "load", "slot": SLOT, "secret": SECRET},
    {"action": "delete", "slot": SLOT, "origin": ORIGIN},
    {"action": "save", "slot": SLOT},
    *({"action": "save", "slot": SLOT, "secret": value} for value in (
        "", "short", "x" * 513, "x" * 15 + " ", "x" * 15 + "\n",
        "x" * 15 + "\x00", "x" * 15 + "\x7f", "x" * 15 + "é", 42,
    )),
])
def test_invalid_payload_never_opens_a_credential_store(vault, monkeypatch, payload):
    def forbidden_backend():
        pytest.fail("Invalid input reached the credential store")
    monkeypatch.setattr(vault, "_get_backend", forbidden_backend)
    assert vault.handle_request(payload, ORIGIN) == {
        "ok": False, "error": "INVALID_ARGUMENTS",
    }


@pytest.mark.parametrize("origin", ["", "https://example.invalid/", ORIGIN[:-1],
                                      ORIGIN + "options.html", ORIGIN.replace("a", "q")])
def test_bad_origin_is_denied_before_backend_access(vault, monkeypatch, origin):
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Backend opened"))
    assert vault.handle_request({"action": "load", "slot": SLOT}, origin) == {
        "ok": False, "error": "VAULT_DENIED",
    }


def test_save_requires_matching_readback_and_delete_requires_absence(vault, monkeypatch):
    class NonPersistingStore(MemoryCredentialStore):
        def set_password(self, service, username, value):
            pass
    monkeypatch.setattr(vault, "_get_backend", NonPersistingStore)
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {
        "ok": False, "error": "VAULT_UNAVAILABLE",
    }

    class NonDeletingStore(MemoryCredentialStore):
        def get_password(self, service, username):
            return SECRET

        def delete_password(self, service, username):
            pass
    monkeypatch.setattr(vault, "_get_backend", NonDeletingStore)
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_UNAVAILABLE",
    }


def test_delete_missing_entry_is_idempotent(vault, monkeypatch):
    monkeypatch.setattr(vault, "_get_backend", MemoryCredentialStore)
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {"ok": True}


@pytest.mark.parametrize("exception,code", [
    (PermissionError(SECRET), "VAULT_DENIED"),
    (RuntimeError(SECRET), "VAULT_UNAVAILABLE"),
])
def test_backend_errors_never_return_or_print_sensitive_text(vault, monkeypatch, capsys, exception, code):
    class FailingStore(MemoryCredentialStore):
        def get_password(self, service, username):
            raise exception
    monkeypatch.setattr(vault, "_get_backend", FailingStore)
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": code,
    }
    captured = capsys.readouterr()
    assert captured.out == captured.err == ""


def test_corrupt_stored_secret_is_not_returned(vault, monkeypatch):
    class CorruptStore(MemoryCredentialStore):
        def get_password(self, service, username):
            return "not a valid stored key"
    monkeypatch.setattr(vault, "_get_backend", CorruptStore)
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_UNAVAILABLE",
    }


@pytest.mark.parametrize("platform_name,module_name,class_name", [
    ("darwin", "keyring.backends.macOS", "Keyring"),
    ("win32", "keyring.backends.Windows", "WinVaultKeyring"),
])
def test_factory_ignores_backend_and_property_environment(vault, monkeypatch,
                                                         platform_name, module_name, class_name):
    class AllowedBackend:
        priority = 5
        keychain = "/unsafe/custom/keychain"

        def __init__(self):
            pytest.fail("keyring's environment-property constructor was invoked")
    def only_allowed_import(name):
        assert name == module_name
        return SimpleNamespace(**{class_name: AllowedBackend})
    monkeypatch.setattr(vault, "_platform", lambda: platform_name)
    monkeypatch.setattr(vault.importlib, "import_module", only_allowed_import)
    monkeypatch.setattr(vault.metadata, "version", lambda name: "25.7.0")
    monkeypatch.setenv("PYTHON_KEYRING_BACKEND", "keyrings.alt.file.PlaintextKeyring")
    monkeypatch.setenv("KEYRING_PROPERTY_KEYCHAIN", "/unsafe/alternate")
    monkeypatch.setenv("KEYCHAIN_PATH", "/unsafe/alternate")
    monkeypatch.setenv("KEYRING_PROPERTY_PERSIST", "session")
    backend = vault._get_backend()
    assert isinstance(backend, AllowedBackend)
    if platform_name == "darwin":
        assert backend.keychain is None
    else:
        assert backend._persist == 2


def test_unsupported_platform_does_not_discover_other_backends(vault, monkeypatch):
    monkeypatch.setattr(vault, "_platform", lambda: "linux")
    monkeypatch.setattr(vault.importlib, "import_module", lambda name: pytest.fail("Import attempted"))
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_UNAVAILABLE",
    }


def test_unreviewed_keyring_version_is_unavailable(vault, monkeypatch):
    monkeypatch.setattr(vault, "_platform", lambda: "darwin")
    monkeypatch.setattr(vault.metadata, "version", lambda name: "999.0")
    monkeypatch.setattr(vault.importlib, "import_module", lambda name: pytest.fail("Import attempted"))
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_UNAVAILABLE",
    }


def frame(message):
    body = json.dumps(message).encode("utf-8")
    return struct.pack("=I", len(body)) + body


def response(stream):
    data = stream.getvalue()
    assert len(data) >= 4
    length = struct.unpack("=I", data[:4])[0]
    assert len(data) == 4 + length
    return json.loads(data[4:])


def test_native_host_processes_only_one_frame(vault, monkeypatch):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    monkeypatch.setattr(vault, "_load_registration", lambda: ORIGIN)
    source = io.BytesIO(frame({"action": "save", "slot": SLOT, "secret": SECRET})
                        + frame({"action": "delete", "slot": SLOT}))
    output = io.BytesIO()
    vault.serve([ORIGIN, "--parent-window=0"], source, output)
    assert response(output) == {"ok": True}
    assert source.read(4)
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN)["secret"] == SECRET


@pytest.mark.parametrize("raw", [
    b"", b"\x00", struct.pack("=I", 0), struct.pack("=I", 16385),
    struct.pack("=I", 2) + b"{", struct.pack("=I", 1) + b"\xff",
    struct.pack("=I", 30) + b'{"action":"x","action":"load"}',
    struct.pack("=I", 3) + b"NaN",
])
def test_malformed_native_frame_has_bounded_generic_response(vault, monkeypatch, raw):
    monkeypatch.setattr(vault, "_load_registration", lambda: ORIGIN)
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Backend opened"))
    output = io.BytesIO()
    vault.serve([ORIGIN], io.BytesIO(raw), output)
    assert response(output) == {"ok": False, "error": "INVALID_ARGUMENTS"}


def test_duplicate_json_fields_are_rejected_even_when_last_values_would_be_valid(vault, monkeypatch):
    body = ('{"action":"save","action":"load","slot":"' + SLOT + '"}').encode()
    monkeypatch.setattr(vault, "_load_registration", lambda: ORIGIN)
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Duplicate fields reached backend"))
    output = io.BytesIO()
    vault.serve([ORIGIN], io.BytesIO(struct.pack("=I", len(body)) + body), output)
    assert response(output) == {"ok": False, "error": "INVALID_ARGUMENTS"}


def test_native_frame_limit_is_checked_before_reading_the_body(vault, monkeypatch):
    class HeaderOnly:
        def __init__(self):
            self.called = False

        def read(self, length):
            assert not self.called, "Oversized body was read"
            self.called = True
            assert length == 4
            return struct.pack("=I", 16385)
    monkeypatch.setattr(vault, "_load_registration", lambda: ORIGIN)
    output = io.BytesIO()
    vault.serve([ORIGIN], HeaderOnly(), output)
    assert response(output) == {"ok": False, "error": "INVALID_ARGUMENTS"}


def test_native_frame_can_arrive_in_partial_pipe_reads(vault, monkeypatch):
    class FragmentedPipe(io.BytesIO):
        def read(self, size=-1):
            return super().read(min(size, 2))
    monkeypatch.setattr(vault, "_load_registration", lambda: ORIGIN)
    monkeypatch.setattr(vault, "_get_backend", MemoryCredentialStore)
    output = io.BytesIO()
    vault.serve([ORIGIN], FragmentedPipe(frame({"action": "load", "slot": SLOT})), output)
    assert response(output) == {"ok": False, "error": "VAULT_NOT_FOUND"}


@pytest.mark.parametrize("args", [[], [ORIGIN[:-1]], [ORIGIN, "--parent-window=x"],
                                    [ORIGIN, "--anything=0"], [ORIGIN, "--parent-window=0", "extra"],
                                    ["chrome-extension://" + "b" * 32 + "/"]])
def test_launch_origin_must_match_private_registration(vault, monkeypatch, args):
    monkeypatch.setattr(vault, "_load_registration", lambda: ORIGIN)
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Backend opened"))
    source, output = io.BytesIO(frame({"action": "load", "slot": SLOT})), io.BytesIO()
    vault.serve(args, source, output)
    assert response(output) == {"ok": False, "error": "VAULT_DENIED"}
    assert source.tell() == 0


@pytest.fixture
def mac_installation(vault, monkeypatch, tmp_path):
    home = tmp_path / "home"
    home.mkdir(mode=0o700)
    scripts = home / "venv" / "bin"
    scripts.mkdir(parents=True)
    executable = scripts / "localcart-browser-vault"
    executable.write_text("#!/usr/bin/python3\n")
    executable.chmod(0o700)
    monkeypatch.setattr(vault, "_platform", lambda: "darwin")
    monkeypatch.setattr(vault, "_home", lambda: home)
    monkeypatch.setattr(vault, "_entrypoint", lambda: executable)
    monkeypatch.setattr(vault, "_get_backend", MemoryCredentialStore)
    return home, executable


def test_installer_writes_exact_origin_private_configuration(vault, mac_installation):
    home, executable = mac_installation
    result = vault.install_host("a" * 32)
    manifest_path = home / "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.localcart.browser_vault.json"
    assert result == manifest_path
    manifest = json.loads(manifest_path.read_text())
    assert manifest == {
        "name": "com.localcart.browser_vault",
        "description": "ResiCart Browser MCP credential vault",
        "path": str(executable), "type": "stdio", "allowed_origins": [ORIGIN],
    }
    config_path = home / "Library/Application Support/LocalCart/BrowserVault/registration.json"
    assert json.loads(config_path.read_text()) == {"schema": 1, "origin": ORIGIN}
    assert stat.S_IMODE(config_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(config_path.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(manifest_path.stat().st_mode) == 0o600
    assert vault._load_registration() == ORIGIN


@pytest.mark.parametrize("extension_id", ["", "*", "a" * 31, "q" * 32, "a" * 32 + "/../x"])
def test_invalid_install_id_creates_nothing(vault, mac_installation, extension_id):
    home, _ = mac_installation
    with pytest.raises(vault.VaultError, match="INVALID_ARGUMENTS"):
        vault.install_host(extension_id)
    assert not (home / "Library").exists()


@pytest.mark.parametrize("mutation", ["symlink", "public", "hardlink", "oversize"])
def test_registration_refuses_unsafe_files(vault, mac_installation, tmp_path, mutation):
    home, _ = mac_installation
    vault.install_host("a" * 32)
    config = home / "Library/Application Support/LocalCart/BrowserVault/registration.json"
    if mutation == "symlink":
        original = config.with_name("other.json")
        config.rename(original)
        config.symlink_to(original)
    elif mutation == "public":
        config.chmod(0o644)
    elif mutation == "hardlink":
        os.link(config, config.with_name("linked.json"))
    else:
        config.write_bytes(b"x" * 4097)
    with pytest.raises(vault.VaultError):
        vault._load_registration()


def test_installer_refuses_symlinked_parent_and_executable(vault, mac_installation, tmp_path):
    home, executable = mac_installation
    outside = tmp_path / "outside"
    outside.mkdir()
    (home / "Library").symlink_to(outside, target_is_directory=True)
    with pytest.raises(vault.VaultError, match="VAULT_DENIED"):
        vault.install_host("a" * 32)
    assert not list(outside.iterdir())
    (home / "Library").unlink()
    target = executable.with_name("actual-host")
    executable.rename(target)
    executable.symlink_to(target)
    with pytest.raises(vault.VaultError, match="VAULT_DENIED"):
        vault.install_host("a" * 32)


def test_installer_does_not_overwrite_registration_symlink(vault, mac_installation, tmp_path):
    home, _ = mac_installation
    vault.install_host("a" * 32)
    config = home / "Library/Application Support/LocalCart/BrowserVault/registration.json"
    original = tmp_path / "unrelated.json"
    original.write_text("unrelated")
    config.unlink()
    config.symlink_to(original)
    with pytest.raises(vault.VaultError, match="VAULT_DENIED"):
        vault.install_host("b" * 32)
    assert original.read_text() == "unrelated"


def test_installer_requires_actual_console_executable(vault, mac_installation):
    _, executable = mac_installation
    executable.unlink()
    with pytest.raises(vault.VaultError, match="VAULT_UNAVAILABLE"):
        vault.install_host("a" * 32)


@pytest.mark.parametrize("suffix", [
    "D:(A;;FA;;;S-1-5-21-42)(A;;FA;;;SY)",
    "D:P(A;;FA;;;WD)(A;;FA;;;S-1-5-21-42)",
    "D:P(A;;FA;;;BA)(A;;FA;;;S-1-5-21-42)",
    "D:P(A;;FA;;;SY)",
    "D:P(A;;FR;;;S-1-5-21-42)(A;;FA;;;SY)",
    "D:P(A;ID;FA;;;S-1-5-21-42)(A;;FA;;;SY)",
])
def test_windows_acl_policy_rejects_non_private_permissions(vault, suffix):
    assert not vault._private_windows_sddl("O:S-1-5-21-42" + suffix, "S-1-5-21-42", False)


def test_windows_acl_policy_accepts_only_current_user_and_system(vault):
    assert vault._private_windows_sddl(
        "O:S-1-5-21-42D:P(A;;FA;;;SY)(A;;FA;;;S-1-5-21-42)", "S-1-5-21-42", False
    )
    assert vault._private_windows_sddl(
        "O:S-1-5-21-42D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-42)", "S-1-5-21-42", True
    )
    assert not vault._private_windows_sddl(
        "O:S-1-5-21-99D:P(A;;FA;;;SY)(A;;FA;;;S-1-5-21-42)", "S-1-5-21-42", False
    )


def test_windows_install_registers_only_current_user(vault, monkeypatch, tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    appdata = home / "AppData" / "Local"
    appdata.mkdir(parents=True)
    executable = home / "localcart-browser-vault.exe"
    executable.write_bytes(b"synthetic executable fixture")
    monkeypatch.setattr(vault, "_platform", lambda: "win32")
    monkeypatch.setattr(vault, "_home", lambda: home)
    monkeypatch.setattr(vault, "_windows_local_app_data", lambda: appdata)
    monkeypatch.setattr(vault, "_entrypoint", lambda: executable)
    monkeypatch.setattr(vault, "_get_backend", MemoryCredentialStore)
    monkeypatch.setattr(vault, "_windows_security", lambda path, **kwargs: None)
    values = {}
    class RegistryKey:
        def __enter__(self):
            return self
        def __exit__(self, *args):
            return False
    def create_key(root, name, reserved, access):
        assert root == "HKCU"
        assert name == "Software\\Google\\Chrome\\NativeMessagingHosts\\com.localcart.browser_vault"
        return RegistryKey()
    registry = SimpleNamespace(
        HKEY_CURRENT_USER="HKCU", KEY_SET_VALUE=2, KEY_QUERY_VALUE=1, KEY_WOW64_32KEY=512,
        REG_SZ=1, CreateKeyEx=create_key,
        SetValueEx=lambda key, name, reserved, kind, value: values.update(value=(value, kind)),
        QueryValueEx=lambda key, name: values["value"],
    )
    monkeypatch.setitem(sys.modules, "winreg", registry)
    manifest_path = vault.install_host("a" * 32)
    manifest = json.loads(manifest_path.read_text())
    assert manifest["path"] == str(executable)
    assert manifest["allowed_origins"] == [ORIGIN]
    assert values["value"] == (str(manifest_path), 1)
    assert vault._load_registration() == ORIGIN


def test_native_entrypoint_on_linux_returns_only_a_protocol_error(vault):
    if sys.platform != "linux":
        pytest.skip("Linux explicitly has no credential backend")
    result = subprocess.run(
        [sys.executable, "-m", "ozon_mcp.browser_vault", ORIGIN],
        input=frame({"action": "load", "slot": SLOT}), capture_output=True, timeout=10,
    )
    assert result.returncode == 0
    assert result.stderr == b""
    assert response(io.BytesIO(result.stdout)) == {"ok": False, "error": "VAULT_UNAVAILABLE"}


def test_windows_entrypoint_switches_binary_mode_before_framing(vault, monkeypatch):
    class Pipe(io.BytesIO):
        def __init__(self, value=b"", number=0):
            super().__init__(value)
            self.number = number

        def fileno(self):
            return self.number
    source, output = Pipe(frame({"action": "load", "slot": SLOT})), Pipe(number=1)
    modes = []
    monkeypatch.setattr(vault, "_platform", lambda: "win32")
    monkeypatch.setattr(vault, "_windows_local_app_data", lambda: vault._home() / "Library/Application Support")
    monkeypatch.setattr(vault, "_windows_security", lambda path, **kwargs: None)
    monkeypatch.setattr(vault, "_load_registration", lambda: ORIGIN)
    monkeypatch.setattr(vault, "_get_backend", MemoryCredentialStore)
    monkeypatch.setattr(sys, "argv", ["localcart-browser-vault.exe", ORIGIN, "--parent-window=0"])
    monkeypatch.setattr(sys, "stdin", SimpleNamespace(buffer=source))
    monkeypatch.setattr(sys, "stdout", SimpleNamespace(buffer=output))
    monkeypatch.setattr(os, "O_BINARY", 0x8000, raising=False)
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(
        setmode=lambda fd, mode: modes.append((fd, mode)),
        LK_NBLCK=1, LK_UNLCK=0, locking=lambda fd, mode, size: None,
    ))
    assert vault.main() == 0
    assert modes == [(0, 0x8000), (1, 0x8000)]
    assert response(output) == {"ok": False, "error": "VAULT_NOT_FOUND"}


def test_private_registration_rejects_foreign_owner(vault, mac_installation, monkeypatch):
    vault.install_host("a" * 32)
    actual_uid = os.getuid()
    monkeypatch.setattr(os, "getuid", lambda: actual_uid + 1)
    with pytest.raises(vault.VaultError, match="VAULT_DENIED"):
        vault._load_registration()


@pytest.mark.parametrize("sddl", [
    "O:S-1-5-21-42D:(A;;FA;;;WD)",
    "O:S-1-5-21-42D:(A;;0x40000000;;;WD)",
    "O:S-1-5-21-42D:(A;;0x10000;;;WD)",
    "O:S-1-5-21-99D:(A;;FA;;;S-1-5-21-42)",
])
def test_windows_ancestors_cannot_be_modified_by_other_users(vault, sddl):
    assert not vault._safe_windows_parent_sddl(sddl, "S-1-5-21-42")


def test_windows_ancestor_can_keep_normal_read_and_admin_permissions(vault):
    assert vault._safe_windows_parent_sddl(
        "O:S-1-5-21-42D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)"
        "(A;OICIID;FA;;;S-1-5-21-42)(A;;0x1200a9;;;BU)", "S-1-5-21-42"
    )


def test_windows_reparse_point_is_refused_before_acl_lookup(vault, monkeypatch):
    monkeypatch.setattr(vault, "_platform", lambda: "win32")
    monkeypatch.setattr(vault, "_windows_security", lambda *args, **kwargs: pytest.fail("Reparse point reached ACL lookup"))
    fake_path = SimpleNamespace(lstat=lambda: SimpleNamespace(
        st_mode=stat.S_IFDIR | 0o700, st_file_attributes=0x400, st_nlink=1,
    ))
    with pytest.raises(vault.VaultError, match="VAULT_DENIED"):
        vault._check_path(fake_path, directory=True)


def test_uninstalled_installer_exits_without_traceback():
    script = Path(__file__).resolve().parents[1] / "scripts/install-browser-mcp-vault.py"
    result = subprocess.run([sys.executable, "-I", "-S", str(script), "--help"],
                            capture_output=True, timeout=10)
    assert result.returncode == 1
    assert result.stdout == b""
    assert result.stderr == b"VAULT_UNAVAILABLE\n"


@pytest.mark.skipif(os.name == "nt", reason="Uses actual POSIX locks with an isolated mocked macOS home")
@pytest.mark.parametrize("blocked_stage", ["write", "readback"])
def test_other_process_cannot_forget_or_overwrite_a_save_still_in_progress(vault, monkeypatch, blocked_stage):
    context = multiprocessing.get_context("fork")
    entered, release = context.Event(), context.Event()
    result = context.Queue()
    cells = context.Array("B", 1024)
    class SharedStore(SharedMemoryCredentialStore):
        def __init__(self):
            super().__init__(cells)

    class DelayedStore(SharedStore):
        def set_password(self, service, username, value):
            if blocked_stage == "write":
                entered.set()
                if not release.wait(10):
                    raise RuntimeError("test barrier expired")
            super().set_password(service, username, value)

        def get_password(self, service, username):
            if blocked_stage == "readback":
                entered.set()
                if not release.wait(10):
                    raise RuntimeError("test barrier expired")
            return super().get_password(service, username)

    def writer():
        vault._get_backend = DelayedStore
        result.put(vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN))

    monkeypatch.setattr(vault, "_get_backend", SharedStore)
    process = context.Process(target=writer)
    process.start()
    try:
        assert entered.wait(5), "Writer did not reach the credential-store boundary"
        for action in ("delete", "load", "save"):
            payload = {"action": action, "slot": SLOT}
            if action == "save":
                payload["secret"] = "new-synthetic-credential"
            assert vault.handle_request(payload, ORIGIN) == {"ok": False, "error": "VAULT_BUSY"}
        assert vault.handle_request(
            {"action": "save", "slot": OTHER_SLOT, "secret": "other-synthetic-credential"}, ORIGIN
        ) == {"ok": True}
    finally:
        release.set()
        process.join(5)
        if process.is_alive():
            process.terminate()
            process.join(5)
    assert process.exitcode == 0
    assert result.get(timeout=2) == {"ok": True}
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": True, "secret": SECRET,
    }
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {"ok": True}
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_NOT_FOUND",
    }


@pytest.mark.skipif(os.name == "nt", reason="Uses actual POSIX locks with an isolated mocked macOS home")
def test_delete_closes_slot_before_a_delayed_process_reaches_its_save(vault, monkeypatch):
    context = multiprocessing.get_context("fork")
    started, proceed = context.Event(), context.Event()
    result = context.Queue()
    cells = context.Array("B", 1024)
    class SharedStore(SharedMemoryCredentialStore):
        def __init__(self):
            super().__init__(cells)
    monkeypatch.setattr(vault, "_get_backend", SharedStore)
    def delayed_writer():
        started.set()
        if proceed.wait(10):
            result.put(vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN))
    process = context.Process(target=delayed_writer)
    process.start()
    try:
        assert started.wait(5)
        assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {"ok": True}
    finally:
        proceed.set()
        process.join(5)
        if process.is_alive():
            process.terminate()
            process.join(5)
    assert process.exitcode == 0
    assert result.get(timeout=2) == {"ok": False, "error": "VAULT_DENIED"}
    assert bytes(cells) == b"\0" * 1024


def test_deleted_slot_is_permanent_and_marker_is_synced_before_backend_access(vault, monkeypatch):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {"ok": True}
    fsync = os.fsync
    synced = []
    def observed_fsync(fd):
        fsync(fd)
        offset = os.lseek(fd, 0, os.SEEK_CUR)
        os.lseek(fd, 0, os.SEEK_SET)
        synced.append(os.read(fd, 32))
        os.lseek(fd, offset, os.SEEK_SET)
    monkeypatch.setattr(os, "fsync", observed_fsync)
    class ObservedDeleteStore(MemoryCredentialStore):
        def get_password(self, service, username):
            assert b"deleted\n" in synced
            return super().get_password(service, username)
    observed = ObservedDeleteStore()
    observed.values = store.values
    monkeypatch.setattr(vault, "_get_backend", lambda: observed)
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {"ok": True}
    root = vault._paths()[0].parent
    lock_files = list((root / "locks").iterdir())
    assert len(lock_files) == 1
    lock_file = lock_files[0]
    original_inode = lock_file.stat().st_ino
    assert lock_file.read_bytes() == b"deleted\n"
    assert stat.S_IMODE(lock_file.stat().st_mode) == 0o600
    assert stat.S_IMODE(lock_file.parent.stat().st_mode) == 0o700
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Closed slot opened backend"))
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {
        "ok": False, "error": "VAULT_DENIED",
    }
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_NOT_FOUND",
    }
    assert lock_file.stat().st_ino == original_inode


def test_failed_delete_keeps_tombstone_and_retry_can_finish_the_real_deletion(vault, monkeypatch):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {"ok": True}
    real_delete = store.delete_password
    def fail_delete(service, username):
        raise PermissionError("synthetic denied delete")
    monkeypatch.setattr(store, "delete_password", fail_delete)
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_DENIED",
    }
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {
        "ok": False, "error": "VAULT_DENIED",
    }
    monkeypatch.setattr(store, "delete_password", real_delete)
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {"ok": True}
    assert store.values == {}


def test_invalid_request_does_not_create_any_lock_or_tombstone(vault, monkeypatch):
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Backend opened"))
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": "short"}, ORIGIN) == {
        "ok": False, "error": "INVALID_ARGUMENTS",
    }
    assert not (vault._paths()[0].parent / "locks").exists()


def test_same_uuid_in_another_extension_has_an_independent_lock(vault, monkeypatch):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    other_origin = "chrome-extension://" + "b" * 32 + "/"
    with vault._slot_lock(ORIGIN, SLOT):
        assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, other_origin) == {"ok": True}
    assert vault.handle_request({"action": "load", "slot": SLOT}, other_origin) == {"ok": True, "secret": SECRET}


@pytest.mark.parametrize("mutation", ["symlink", "hardlink", "public", "public-directory", "corrupt"])
def test_lock_records_have_the_same_private_file_guards(vault, monkeypatch, mutation):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {"ok": True}
    lock_file = next((vault._paths()[0].parent / "locks").iterdir())
    if mutation == "symlink":
        target = lock_file.with_suffix(".other")
        lock_file.rename(target)
        lock_file.symlink_to(target)
    elif mutation == "hardlink":
        os.link(lock_file, lock_file.with_suffix(".other"))
    elif mutation == "public":
        lock_file.chmod(0o644)
    elif mutation == "public-directory":
        lock_file.parent.chmod(0o755)
    else:
        lock_file.write_bytes(b"broken marker")
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Unsafe lock file reached backend"))
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_DENIED",
    }


def test_failed_tombstone_sync_cannot_start_backend_delete(vault, monkeypatch):
    store = MemoryCredentialStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {"ok": True}
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Deletion started before durable tombstone"))
    def fail_sync(fd):
        raise OSError("synthetic sync failure")
    monkeypatch.setattr(os, "fsync", fail_sync)
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {
        "ok": False, "error": "VAULT_UNAVAILABLE",
    }
    assert list(store.values.values()) == [SECRET]


def test_windows_lock_conflict_returns_busy_without_opening_store(vault, monkeypatch):
    monkeypatch.setattr(vault, "_platform", lambda: "win32")
    monkeypatch.setattr(vault, "_windows_local_app_data", lambda: vault._home() / "Library/Application Support")
    monkeypatch.setattr(vault, "_windows_security", lambda path, **kwargs: None)
    def conflict(fd, mode, size):
        assert os.lseek(fd, 0, os.SEEK_CUR) == 0
        assert mode == 1 and size == 1
        raise OSError(errno.EACCES, "synthetic lock violation")
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(LK_NBLCK=1, LK_UNLCK=0, locking=conflict))
    monkeypatch.setattr(vault, "_get_backend", lambda: pytest.fail("Busy slot reached backend"))
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {"ok": False, "error": "VAULT_BUSY"}
    lock_file = next((vault._paths()[0].parent / "locks").iterdir())
    assert lock_file.read_bytes() == b""


def test_windows_one_byte_lock_covers_all_operations_and_readback(vault, monkeypatch):
    monkeypatch.setattr(vault, "_platform", lambda: "win32")
    monkeypatch.setattr(vault, "_windows_local_app_data", lambda: vault._home() / "Library/Application Support")
    monkeypatch.setattr(vault, "_windows_security", lambda path, **kwargs: None)
    held = []
    def locking(fd, mode, size):
        assert os.lseek(fd, 0, os.SEEK_CUR) == 0 and size == 1
        if mode == 1:
            assert not held
            held.append(fd)
        else:
            assert mode == 0 and held == [fd]
            held.clear()
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(LK_NBLCK=1, LK_UNLCK=0, locking=locking))
    class ProtectedStore(MemoryCredentialStore):
        def get_password(self, service, username):
            assert held
            return super().get_password(service, username)

        def set_password(self, service, username, value):
            assert held
            super().set_password(service, username, value)

        def delete_password(self, service, username):
            assert held
            super().delete_password(service, username)
    store = ProtectedStore()
    monkeypatch.setattr(vault, "_get_backend", lambda: store)
    assert vault.handle_request({"action": "save", "slot": SLOT, "secret": SECRET}, ORIGIN) == {"ok": True}
    assert not held
    assert vault.handle_request({"action": "load", "slot": SLOT}, ORIGIN) == {"ok": True, "secret": SECRET}
    assert not held
    assert vault.handle_request({"action": "delete", "slot": SLOT}, ORIGIN) == {"ok": True}
    assert not held
    assert store.values == {}
