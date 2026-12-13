#!/usr/bin/env python3
"""Low-overhead POSIX launcher; NOT a sandbox. Run with the project's venv Python."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import shutil
import stat
import sys

KEYS = frozenset({"OZON_EXPECT_CITY", "OZON_EXPECT_ADDRESS", "OZON_USER_AGENT",
                  "OZON_MIN_INTERVAL", "OZON_IMPERSONATE", "OZON_FRESH_ENABLED",
                  "OZON_ADDRESS_SWITCH_ENABLED", "OZON_CATALOG_ADDRESS_CHECK_ENABLED", "LAVKA_DEFAULT_ADDRESS"})
MODULES = {"mcp": "ozon_mcp", "shopping": "ozon_mcp.shopping", "addressed": "ozon_mcp.addressed"}
GATEWAY_KEYS = ("CONTROL_PLANE_API_KEY", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY",
                "CF_ACCESS_CLIENT_SECRET", "TUNNEL_TOKEN")
ACCOUNT_LOCK_ROOT = "/srv/localcart/state/account-session-locks"


class ConfigError(ValueError):
    pass


def private_file(path: Path, maximum: int = 65536) -> str:
    """Check ownership, permissions and symlinks, never include contents in errors."""
    try:
        if not path.is_absolute() or any(p.is_symlink() for p in (path, *path.parents)):
            raise ConfigError("Private configuration must use an absolute non-symlink path")
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ConfigError("Private file must belong to you and have mode 0600")
        with path.open("rb") as stream:
            data = stream.read(maximum + 1)
        if len(data) > maximum:
            raise ConfigError("Private file exceeds size limit")
        return data.decode("utf-8")
    except (OSError, UnicodeError):
        raise ConfigError("Private file missing or unreadable") from None


def parse_env(text: str) -> dict[str, str]:
    result: dict[str, str] = {}
    if "\r" in text or "\x00" in text:
        raise ConfigError("Use LF-separated KEY=value configuration")
    for line in text.split("\n"):
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep or key not in KEYS or key in result or value.startswith(('"', "'")):
            raise ConfigError("Unsupported or duplicate configuration entry; no shell syntax")
        if key.endswith("_ENABLED") and value not in ("0", "1"):
            raise ConfigError("Feature switches accept only 0 or 1")
        result[key] = value
    if not result.get("OZON_EXPECT_CITY", "").strip():
        raise ConfigError("OZON_EXPECT_CITY is required")
    return result


def command(mode: str, context: str = "home") -> tuple[list[str], dict[str, str]]:
    import re
    if os.name != "posix" or os.getuid() == 0:
        raise ConfigError("Run as a non-root user on Linux/macOS; on Windows use WSL2")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", context):
        raise ConfigError("Invalid context identifier")
    base = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config")))
    if not base.is_absolute():
        raise ConfigError("XDG_CONFIG_HOME must be absolute")
    env = dict(os.environ)
    for key in GATEWAY_KEYS:
        env.pop(key, None)
    if mode == "tunnel":
        key = private_file(base / "ozon-tunnel/runtime-key", 8192).strip()
        if not key or any(c.isspace() for c in key):
            raise ConfigError("Invalid runtime key format")
        executable = os.environ.get("TUNNEL_CLIENT") or shutil.which("tunnel-client")
        if not executable or not Path(executable).is_absolute() or not os.access(executable, os.X_OK):
            raise ConfigError("Install tunnel-client; TUNNEL_CLIENT must be its absolute executable path")
        env["CONTROL_PLANE_API_KEY"] = key
        return [executable, "run", "--profile", "ozon", "--health.listen-addr", "127.0.0.1:0"], env
    if mode not in MODULES:
        raise ConfigError("Unsupported mode")
    if "LOCALCART_ACCOUNT_LOCK_ROOT" in env:
        folder=Path(env["LOCALCART_ACCOUNT_LOCK_ROOT"])
        try:
            info=folder.stat()
            valid=(str(folder)==ACCOUNT_LOCK_ROOT and folder.is_absolute()
                   and not any(p.is_symlink() for p in (folder,*folder.parents))
                   and stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid()
                   and stat.S_IMODE(info.st_mode)==0o700)
        except OSError:
            valid=False
        if not valid:
            raise ConfigError("Account mutex root must be the fixed owner-private directory with mode 0700")
    for key in list(env):
        if key.startswith(("OZON_", "SHOPPING_", "LAVKA_")):
            env.pop(key)
    root = base / "ozon-mcp"
    if mode != "addressed":
        settings = parse_env(private_file(root / "ozon.env"))
        env.update(settings)
        cookie = root / "ozon-cookies.json"
        if cookie.exists() or cookie.is_symlink():
            private_file(cookie, 512 * 1024)
            env["OZON_COOKIE_FILE"] = str(cookie)
        if settings.get("OZON_ADDRESS_SWITCH_ENABLED") == "1":
            folder = root / "address-state"
            try:
                info = folder.stat()
                valid = (folder.resolve(strict=True) == folder and stat.S_ISDIR(info.st_mode)
                         and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700)
            except OSError:
                valid = False
            if not valid:
                raise ConfigError("Create your non-symlink address-state directory with mode 0700")
            env["OZON_ADDRESS_STATE_DIR"] = str(folder)
    env["SHOPPING_CONFIG_DIR"] = str(root)
    env["SHOPPING_CONTEXT_ID"] = context
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    return [sys.executable, "-m", MODULES[mode]], env


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=(*MODULES, "tunnel"))
    parser.add_argument("--context", default="home")
    parser.add_argument("--check", action="store_true", help="Validate configuration without starting MCP/network")
    args = parser.parse_args()
    try:
        argv, env = command(args.mode, args.context)
        if args.check:
            print("Configuration accepted; no network or live store validation performed")
            return 0
        os.execve(argv[0], argv, env)
    except (ConfigError, OSError) as exc:
        print(f"localcart-native: {exc if isinstance(exc, ConfigError) else 'could not start executable'}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
