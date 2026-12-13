"""Optional Chrome native host backed only by the current OS credential store.

No credential is written to a file, command line, environment variable, or log.
The registration files contain only the explicitly allowed extension origin.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import hmac
import importlib
from importlib import metadata
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys
import sysconfig
import tempfile
from typing import BinaryIO


HOST_NAME = "com.localcart.browser_vault"
MAX_FRAME = 16_384
MAX_CONFIG = 4_096
KEYRING_VERSION = "25.7.0"
_ORIGIN = re.compile(r"chrome-extension://[a-p]{32}/\Z")
_SLOT = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
_SECRET = re.compile(r"[!-~]{16,512}\Z")
_ERRORS = frozenset({"VAULT_UNAVAILABLE", "VAULT_NOT_FOUND", "VAULT_DENIED", "VAULT_BUSY", "INVALID_ARGUMENTS"})
_DELETED_SLOT = b"deleted\n"


class VaultError(Exception):
    """A fixed, safe error code, never a backend exception message."""

    def __init__(self, code: str):
        self.code = code if code in _ERRORS else "VAULT_UNAVAILABLE"
        super().__init__(self.code)


def _platform() -> str:
    return sys.platform


def _get_backend():
    platform_name = _platform()
    allowed = {
        "darwin": ("keyring.backends.macOS", "Keyring"),
        "win32": ("keyring.backends.Windows", "WinVaultKeyring"),
    }
    if platform_name not in allowed or metadata.version("keyring") != KEYRING_VERSION:
        raise VaultError("VAULT_UNAVAILABLE")
    module_name, class_name = allowed[platform_name]
    backend_type = getattr(importlib.import_module(module_name), class_name)
    if backend_type.priority <= 0:
        raise VaultError("VAULT_UNAVAILABLE")
    # In the pinned version the inherited constructor ONLY loads KEYRING_PROPERTY_*.
    # Bypass that constructor, not the OS API. Never call keyring.get_keyring(),
    # init_backend(), get_all_keyring(), or a configurable third-party backend.
    backend = object.__new__(backend_type)
    if platform_name == "darwin":
        backend.keychain = None  # Also ignore the class's KEYCHAIN_PATH default.
    else:
        backend._persist = 2  # CRED_PERSIST_LOCAL_MACHINE: same user, this computer.
    return backend


def _error_response(error: BaseException) -> dict:
    if isinstance(error, VaultError):
        code = error.code
    elif isinstance(error, PermissionError) or getattr(error, "winerror", None) in (5, 1223):
        code = "VAULT_DENIED"
    elif type(error).__module__.startswith("keyring.") and type(error).__name__ == "KeyringLocked":
        code = "VAULT_DENIED"
    else:
        code = "VAULT_UNAVAILABLE"
    return {"ok": False, "error": code}


def _valid_secret(value) -> bool:
    return isinstance(value, str) and _SECRET.fullmatch(value) is not None


def handle_request(message, origin: str) -> dict:
    """Validate one operation before opening the allowlisted OS credential store."""
    try:
        if not isinstance(origin, str) or not _ORIGIN.fullmatch(origin):
            raise VaultError("VAULT_DENIED")
        if not isinstance(message, dict):
            raise VaultError("INVALID_ARGUMENTS")
        action, slot = message.get("action"), message.get("slot")
        expected = {"action", "slot", "secret"} if action == "save" else {"action", "slot"}
        if (action not in ("save", "load", "delete") or set(message) != expected
                or not isinstance(slot, str) or not _SLOT.fullmatch(slot)):
            raise VaultError("INVALID_ARGUMENTS")
        if action == "save" and not _valid_secret(message["secret"]):
            raise VaultError("INVALID_ARGUMENTS")
        # The browser's timeout does not cancel a native Keychain dialog. Hold this
        # cross-process lock until the actual backend operation AND readback end.
        with _slot_lock(origin, slot) as lock_fd:
            closed = _slot_closed(lock_fd)
            if closed and action != "delete":
                raise VaultError("VAULT_NOT_FOUND" if action == "load" else "VAULT_DENIED")
            if action == "delete":
                # A process delayed before lock acquisition must not resurrect the
                # slot after Forget. A new pairing must use a fresh UUID.
                _mark_slot_deleted(lock_fd)
            backend = _get_backend()
            # Profiles share an extension origin; each owns a random UUID slot.
            service, username = f"{HOST_NAME}:{origin}:{slot}", "runtime-key"
            if action == "save":
                backend.set_password(service, username, message["secret"])
                actual = backend.get_password(service, username)
                if not _valid_secret(actual) or not hmac.compare_digest(actual, message["secret"]):
                    raise VaultError("VAULT_UNAVAILABLE")
                return {"ok": True}
            if action == "delete":
                # Retry the OS deletion even for an already closed slot: a prior
                # delete may have been denied after the tombstone was committed.
                if backend.get_password(service, username) is not None:
                    backend.delete_password(service, username)
                if backend.get_password(service, username) is not None:
                    raise VaultError("VAULT_UNAVAILABLE")
                return {"ok": True}
            secret = backend.get_password(service, username)
            if secret is None:
                raise VaultError("VAULT_NOT_FOUND")
            if not _valid_secret(secret):
                raise VaultError("VAULT_UNAVAILABLE")
            return {"ok": True, "secret": secret}
    except Exception as error:
        return _error_response(error)


def _lock_slot_fd(fd: int, *, unlock: bool = False) -> None:
    os.lseek(fd, 0, os.SEEK_SET)
    try:
        if _platform() == "win32":
            import msvcrt
            # Windows supports locking a byte beyond EOF, including a new empty file.
            msvcrt.locking(fd, msvcrt.LK_UNLCK if unlock else msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_UN if unlock else fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        if not unlock and (error.errno in (errno.EACCES, errno.EAGAIN)
                           or getattr(error, "winerror", None) == 33):
            raise VaultError("VAULT_BUSY") from None
        raise


@contextlib.contextmanager
def _slot_lock(origin: str, slot: str):
    config, _ = _paths()
    _check_chain(config.parent)
    _check_path(config.parent, private=True, directory=True)
    lock_dir = config.parent / "locks"
    _make_dirs(lock_dir, private=True)
    name = hashlib.sha256(f"{origin}\0{slot}".encode("ascii")).hexdigest() + ".lock"
    lock_file = lock_dir / name
    flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    created = False
    try:
        fd = os.open(lock_file, flags | os.O_CREAT | os.O_EXCL, 0o600)
        created = True
    except FileExistsError:
        _check_path(lock_file, private=True)
        fd = os.open(lock_file, flags)
    locked = False
    try:
        if created:
            if _platform() == "win32":
                _windows_security(lock_file, private=True, protect=True)
            else:
                os.fchmod(fd, 0o600)
        info = _check_path(lock_file, private=True)
        opened = os.fstat(fd)
        if ((info.st_dev, info.st_ino) != (opened.st_dev, opened.st_ino)
                or opened.st_nlink != 1):
            raise VaultError("VAULT_DENIED")
        _lock_slot_fd(fd)
        locked = True
        yield fd
    finally:
        try:
            if locked:
                _lock_slot_fd(fd, unlock=True)
        finally:
            os.close(fd)
        # Never unlink, truncate, or replace this inode. A late process may hold
        # an open descriptor, and the closed-slot tombstone must remain permanent.


def _slot_closed(fd: int) -> bool:
    os.lseek(fd, 0, os.SEEK_SET)
    record = os.read(fd, len(_DELETED_SLOT) + 1)
    if record == b"":
        return False
    if record == _DELETED_SLOT:
        return True
    raise VaultError("VAULT_DENIED")


def _mark_slot_deleted(fd: int) -> None:
    os.lseek(fd, 0, os.SEEK_SET)
    if os.write(fd, _DELETED_SLOT) != len(_DELETED_SLOT):
        raise VaultError("VAULT_UNAVAILABLE")
    os.fsync(fd)
    if not _slot_closed(fd):
        raise VaultError("VAULT_UNAVAILABLE")


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def _reject_constant(_value):
    raise ValueError("invalid JSON constant")


def _decode_json(raw: bytes):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object,
                      parse_constant=_reject_constant)


def _read_exact(stream: BinaryIO, size: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < size:
        part = stream.read(size - len(chunks))
        if not part:
            raise VaultError("INVALID_ARGUMENTS")
        chunks.extend(part)
    return bytes(chunks)


def _read_message(stream: BinaryIO):
    length = struct.unpack("=I", _read_exact(stream, 4))[0]
    if not 0 < length <= MAX_FRAME:
        raise VaultError("INVALID_ARGUMENTS")
    try:
        return _decode_json(_read_exact(stream, length))
    except (ValueError, UnicodeError, RecursionError) as error:
        raise VaultError("INVALID_ARGUMENTS") from error


def serve(argv: list[str], source: BinaryIO, output: BinaryIO) -> None:
    """One Chrome request, one response, then exit; stdout is protocol only."""
    try:
        origin = _load_registration()
        if (len(argv) not in (1, 2) or argv[0] != origin
                or (len(argv) == 2 and not re.fullmatch(r"--parent-window=[0-9]{1,20}", argv[1]))):
            raise VaultError("VAULT_DENIED")
        result = handle_request(_read_message(source), origin)
    except Exception as error:
        result = _error_response(error)
    data = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    output.write(struct.pack("=I", len(data)) + data)
    output.flush()


def _windows_folder(folder_id: int) -> Path:
    import ctypes
    from ctypes import wintypes
    shell = ctypes.WinDLL("shell32", use_last_error=True)
    shell.SHGetFolderPathW.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.HANDLE,
                                     wintypes.DWORD, wintypes.LPWSTR]
    shell.SHGetFolderPathW.restype = ctypes.c_long
    path = ctypes.create_unicode_buffer(32_768)
    if shell.SHGetFolderPathW(None, folder_id, None, 0, path) != 0:
        raise VaultError("VAULT_UNAVAILABLE")
    return Path(path.value)


def _home() -> Path:
    if _platform() == "win32":
        return _windows_folder(0x28)  # CSIDL_PROFILE; do not trust USERPROFILE.
    import pwd
    if os.getuid() == 0:
        raise VaultError("VAULT_DENIED")
    return Path(pwd.getpwuid(os.getuid()).pw_dir)


def _windows_local_app_data() -> Path:
    return _windows_folder(0x1C)  # CSIDL_LOCAL_APPDATA; do not trust LOCALAPPDATA.


def _paths() -> tuple[Path, Path]:
    if _platform() == "darwin":
        support = _home() / "Library" / "Application Support"
        root = support / "LocalCart" / "BrowserVault"
        manifest = support / "Google" / "Chrome" / "NativeMessagingHosts" / f"{HOST_NAME}.json"
    elif _platform() == "win32":
        root = _windows_local_app_data() / "LocalCart" / "BrowserVault"
        manifest = root / f"{HOST_NAME}.json"
    else:
        raise VaultError("VAULT_UNAVAILABLE")
    return root / "registration.json", manifest


def _private_windows_sddl(sddl: str, sid: str, directory: bool) -> bool:
    """Accept only a protected DACL with full access for this user and SYSTEM."""
    prefix = f"O:{sid}D:"
    if not sddl.startswith(prefix):
        return False
    flags, marker, body = sddl[len(prefix):].partition("(")
    if not marker or not re.fullmatch(r"P(?:AI|AR)*", flags):
        return False
    body = marker + body
    entries = re.findall(r"\(([^()]*)\)", body)
    if "".join(f"({entry})" for entry in entries) != body or len(entries) != 2:
        return False
    expected_flags = "OICI" if directory else ""
    principals = set()
    for entry in entries:
        fields = entry.split(";")
        if (len(fields) != 6 or fields[0] != "A" or fields[1] != expected_flags
                or fields[2].lower() not in ("fa", "0x1f01ff") or fields[3:5] != ["", ""]):
            return False
        principals.add(fields[5])
    return principals == {sid, "SY"}


def _safe_windows_parent_sddl(sddl: str, sid: str) -> bool:
    prefix = f"O:{sid}D:"
    if not sddl.startswith(prefix) or "(" not in sddl:
        return False
    for entry in re.findall(r"\(([^()]*)\)", sddl):
        fields = entry.split(";")
        if len(fields) != 6 or fields[0] not in ("A", "D"):
            return False
        if fields[0] == "D" or fields[5] in {sid, "SY", "BA", "OW"}:
            continue
        rights = fields[2]
        if rights in {"FR", "FX", "FRFX", "FXFR", "RC"}:
            continue
        try:
            mask = int(rights, 16) if rights.startswith("0x") else -1
        except ValueError:
            return False
        # Write data/attributes/EA, delete, change owner/DACL, generic write/all.
        if mask < 0 or mask & 0x500D0156:
            return False
    return True


def _windows_security(path: Path, *, private: bool = False, protect: bool = False) -> None:
    """Check Windows ownership and ACLs; protect only newly created private files."""
    import ctypes
    from ctypes import wintypes

    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    pointer = ctypes.c_void_p
    p_pointer = ctypes.POINTER(pointer)
    pdword = ctypes.POINTER(wintypes.DWORD)
    signatures = {
        "OpenProcessToken": ([wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)], wintypes.BOOL),
        "GetTokenInformation": ([wintypes.HANDLE, ctypes.c_int, pointer, wintypes.DWORD, pdword], wintypes.BOOL),
        "ConvertSidToStringSidW": ([pointer, p_pointer], wintypes.BOOL),
        "GetNamedSecurityInfoW": ([wintypes.LPWSTR, ctypes.c_int, wintypes.DWORD,
                                   p_pointer, p_pointer, p_pointer, p_pointer, p_pointer], wintypes.DWORD),
        "ConvertSecurityDescriptorToStringSecurityDescriptorW": (
            [pointer, wintypes.DWORD, wintypes.DWORD, p_pointer, pdword], wintypes.BOOL),
        "ConvertStringSecurityDescriptorToSecurityDescriptorW": (
            [wintypes.LPCWSTR, wintypes.DWORD, p_pointer, pdword], wintypes.BOOL),
        "GetSecurityDescriptorDacl": ([pointer, ctypes.POINTER(wintypes.BOOL), p_pointer,
                                        ctypes.POINTER(wintypes.BOOL)], wintypes.BOOL),
        "SetNamedSecurityInfoW": ([wintypes.LPWSTR, ctypes.c_int, wintypes.DWORD,
                                   pointer, pointer, pointer, pointer], wintypes.DWORD),
    }
    for name, (args, result) in signatures.items():
        function = getattr(advapi, name)
        function.argtypes, function.restype = args, result
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.LocalFree.argtypes, kernel.LocalFree.restype = [pointer], pointer
    kernel.CloseHandle.argtypes, kernel.CloseHandle.restype = [wintypes.HANDLE], wintypes.BOOL

    def require(success):
        if not success:
            raise VaultError("VAULT_DENIED")

    token = wintypes.HANDLE()
    require(advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x0008, ctypes.byref(token)))
    try:
        length = wintypes.DWORD()
        advapi.GetTokenInformation(token, 1, None, 0, ctypes.byref(length))
        require(0 < length.value < 65_536)
        token_info = ctypes.create_string_buffer(length.value)
        require(advapi.GetTokenInformation(token, 1, token_info, length, ctypes.byref(length)))
        user_sid = ctypes.cast(token_info, p_pointer).contents
        sid_string = pointer()
        require(advapi.ConvertSidToStringSidW(user_sid, ctypes.byref(sid_string)))
        try:
            sid = ctypes.wstring_at(sid_string)
        finally:
            kernel.LocalFree(sid_string)
    finally:
        kernel.CloseHandle(token)

    def read_sddl():
        descriptor, text_pointer = pointer(), pointer()
        require(advapi.GetNamedSecurityInfoW(str(path), 1, 5, None, None, None,
                                            None, ctypes.byref(descriptor)) == 0)
        try:
            require(advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor, 1, 5, ctypes.byref(text_pointer), None))
            try:
                return ctypes.wstring_at(text_pointer)
            finally:
                kernel.LocalFree(text_pointer)
        finally:
            kernel.LocalFree(descriptor)

    current = read_sddl()
    if not current.startswith(f"O:{sid}D:"):
        raise VaultError("VAULT_DENIED")
    if protect:
        flags = "OICI" if path.is_dir() else ""
        desired = f"D:P(A;{flags};FA;;;SY)(A;{flags};FA;;;{sid})"
        descriptor, acl = pointer(), pointer()
        present, defaulted = wintypes.BOOL(), wintypes.BOOL()
        require(advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            desired, 1, ctypes.byref(descriptor), None))
        try:
            require(advapi.GetSecurityDescriptorDacl(descriptor, ctypes.byref(present),
                                                     ctypes.byref(acl), ctypes.byref(defaulted)))
            require(present.value and acl.value)
            require(advapi.SetNamedSecurityInfoW(str(path), 1, 0x80000004,
                                                None, None, acl, None) == 0)
        finally:
            kernel.LocalFree(descriptor)
        current = read_sddl()
    check = _private_windows_sddl(current, sid, path.is_dir()) if private else _safe_windows_parent_sddl(current, sid)
    if not check:
        raise VaultError("VAULT_DENIED")


def _check_path(path: Path, *, private: bool = False, directory: bool = False) -> os.stat_result:
    try:
        info = path.lstat()
    except FileNotFoundError as error:
        raise VaultError("VAULT_UNAVAILABLE") from error
    if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400
            or not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
            or (not directory and info.st_nlink != 1)):
        raise VaultError("VAULT_DENIED")
    if _platform() == "win32":
        _windows_security(path, private=private)
    elif (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o022
          or (private and stat.S_IMODE(info.st_mode) != (0o700 if directory else 0o600))):
        raise VaultError("VAULT_DENIED")
    return info


def _check_chain(path: Path) -> None:
    home = _home()
    if not path.is_absolute() or ".." in path.parts:
        raise VaultError("VAULT_DENIED")
    try:
        relative = path.relative_to(home)
    except ValueError as error:
        raise VaultError("VAULT_DENIED") from error
    current = home
    _check_path(current, directory=True)
    for part in relative.parts:
        current /= part
        _check_path(current, directory=True)


def _make_dirs(path: Path, *, private: bool) -> None:
    home = _home()
    try:
        relative = path.relative_to(home)
    except ValueError as error:
        raise VaultError("VAULT_DENIED") from error
    _check_path(home, directory=True)
    current = home
    for part in relative.parts:
        current /= part
        created = False
        try:
            current.mkdir(mode=0o700)
            created = True
        except FileExistsError:
            pass
        if created and _platform() == "win32":
            _windows_security(current, private=True, protect=True)
        _check_path(current, directory=True, private=private and current == path)


def _read_private_json(path: Path):
    _check_chain(path.parent)
    _check_path(path.parent, private=True, directory=True)
    info = _check_path(path, private=True)
    if info.st_size > MAX_CONFIG:
        raise VaultError("VAULT_DENIED")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    fd = os.open(path, flags)
    with os.fdopen(fd, "rb") as source:
        opened = os.fstat(source.fileno())
        if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
            raise VaultError("VAULT_DENIED")
        raw = source.read(MAX_CONFIG + 1)
    if len(raw) > MAX_CONFIG:
        raise VaultError("VAULT_DENIED")
    try:
        return _decode_json(raw)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise VaultError("VAULT_DENIED") from error


def _load_registration() -> str:
    config, _ = _paths()
    value = _read_private_json(config)
    if (not isinstance(value, dict) or set(value) != {"schema", "origin"}
            or type(value["schema"]) is not int or value["schema"] != 1
            or not isinstance(value["origin"], str) or not _ORIGIN.fullmatch(value["origin"])):
        raise VaultError("VAULT_DENIED")
    return value["origin"]


def _write_private_json(path: Path, value: dict) -> None:
    _check_chain(path.parent)
    if path.exists() or path.is_symlink():
        _check_path(path, private=True)
    fd, temporary = tempfile.mkstemp(prefix=".browser-vault-", dir=path.parent)
    temporary_path = Path(temporary)
    try:
        if _platform() == "win32":
            _windows_security(temporary_path, private=True, protect=True)
        else:
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as target:
            fd = -1
            target.write((json.dumps(value, ensure_ascii=True, indent=2) + "\n").encode("utf-8"))
            target.flush()
            os.fsync(target.fileno())
        if path.exists() or path.is_symlink():
            _check_path(path, private=True)
        os.replace(temporary_path, path)
        _check_path(path, private=True)
    finally:
        if fd >= 0:
            os.close(fd)
        if temporary_path.exists():
            temporary_path.unlink()


def _entrypoint() -> Path:
    name = "localcart-browser-vault.exe" if _platform() == "win32" else "localcart-browser-vault"
    return Path(sysconfig.get_path("scripts")) / name


def _register_windows(manifest: Path) -> None:
    import winreg
    location = rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_NAME}"
    access = winreg.KEY_SET_VALUE | winreg.KEY_QUERY_VALUE | winreg.KEY_WOW64_32KEY
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, location, 0, access) as key:
        winreg.SetValueEx(key, None, 0, winreg.REG_SZ, str(manifest))
        if winreg.QueryValueEx(key, None) != (str(manifest), winreg.REG_SZ):
            raise VaultError("VAULT_UNAVAILABLE")


def install_host(extension_id: str) -> Path:
    """Register Google Chrome for the current user; never install a .bat launcher."""
    if not isinstance(extension_id, str) or not re.fullmatch(r"[a-p]{32}", extension_id):
        raise VaultError("INVALID_ARGUMENTS")
    config, manifest = _paths()
    _get_backend()  # Fail before registration when the optional dependency is absent.
    executable = _entrypoint()
    _check_chain(executable.parent)
    _check_path(executable)
    if (_platform() == "win32" and executable.suffix.lower() != ".exe"
            or _platform() == "darwin" and not os.access(executable, os.X_OK)):
        raise VaultError("VAULT_DENIED")
    _make_dirs(config.parent, private=True)
    _make_dirs(manifest.parent, private=_platform() == "win32")
    origin = f"chrome-extension://{extension_id}/"
    _write_private_json(config, {"schema": 1, "origin": origin})
    _write_private_json(manifest, {
        "name": HOST_NAME,
        "description": "ResiCart Browser MCP credential vault",
        "path": str(executable),
        "type": "stdio",
        "allowed_origins": [origin],
    })
    if _platform() == "win32":
        _register_windows(manifest)
    return manifest


def installer_main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args == ["--help"]:
        print("Установка: python scripts/install-browser-mcp-vault.py --extension-id <Chrome extension ID>")
        return 0
    try:
        if len(args) != 2 or args[0] != "--extension-id":
            raise VaultError("INVALID_ARGUMENTS")
        install_host(args[1])
        print("Хранилище Browser MCP зарегистрировано для выбранного расширения текущего пользователя.")
        return 0
    except Exception as error:
        print(_error_response(error)["error"], file=sys.stderr)
        return 1


def main() -> int:
    """The console entry point used directly by Chrome, including Windows .exe."""
    try:
        source, output = sys.stdin.buffer, sys.stdout.buffer
        if _platform() == "win32":
            import msvcrt
            msvcrt.setmode(source.fileno(), os.O_BINARY)
            msvcrt.setmode(output.fileno(), os.O_BINARY)
        # Native stdout must never contain an incidental library print/traceback.
        with open(os.devnull, "w") as quiet, contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
            serve(sys.argv[1:], source, output)
        return 0
    except BaseException:
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
