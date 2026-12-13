"""Clean only the verified shopping container; never replace foreign containers."""

import json
import os
import stat
import subprocess
import sys
from pathlib import Path

NAME = "ozon-http-shopping"
IMAGE = "localhost/ozon-http:local"


def private_directory(path):
    try:
        info = path.stat()
        return (path.resolve(strict=True) == path and stat.S_ISDIR(info.st_mode)
                and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700)
    except OSError:
        return False


def podman(*args, check=True):
    return subprocess.run(
        ["podman", "--remote=false", *args], check=check, capture_output=True, text=True
    )


def owned(container, image):
    config = container["Config"]
    root = Path.home() / ".config/ozon-mcp"
    state = root / "address-state"
    private_mounts = (
        ("/run/ozon-address-state", state, True),
        ("/run/localcart-control", root / "runtime-control", False),
        ("/run/localcart-diagnostics", root / "diagnostics", True),
    )
    allowed = {("/run/ozon-cookies.json", str(root / "ozon-cookies.json"))}
    for store in ("samokat", "lavka"):
        for kind in ("cookies", "profile"):
            name = f"{store}-{kind}.json"
            allowed.add((f"/run/shopping/{name}", str(root / name)))
    for store in (
        "samokat",
        "lavka",
        "kuper",
        "ozon_fresh",
        "lenta",
        "perekrestok",
        "pyaterochka",
        "magnit",
        "dixy",
    ):
        for suffix in (".json", "-cookies.json"):
            name = f"contexts/home/{store}{suffix}"
            allowed.add((f"/run/shopping/{name}", str(root / name)))
    for store in ("wildberries", "lamoda", "aliexpress"):
        for suffix in ("-fashion.json", "-cookies.json"):
            name = f"contexts/home/{store}{suffix}"
            allowed.add((f"/run/shopping/{name}", str(root / name)))
    return (
        container["Name"].lstrip("/") == NAME
        and container["Image"] == image
        and config.get("Labels", {}).get("io.ozon-mcp.backend") == "http-only"
        and config.get("Cmd") == ["python", "-m", "ozon_mcp.shopping"]
        and config.get("User") == f"{os.getuid()}:{os.getgid()}"
        and all(
            m.get("Type") == "bind"
            and (
                (m.get("RW") is False
                 and (m.get("Destination"), m.get("Source")) in allowed)
                or any(
                    m.get("RW") is writable
                    and (m.get("Destination"), m.get("Source"))
                    == (destination, str(directory))
                    and private_directory(directory)
                    for destination, directory, writable in private_mounts
                )
            )
            for m in container["Mounts"]
        )
    )


def main():
    if sys.argv[1:] not in (["prepare"], ["stop"]):
        raise RuntimeError("expected prepare or stop")
    marker = Path(os.environ["RUNTIME_DIRECTORY"]) / "prepared"
    if sys.argv[1] == "stop":
        if not marker.exists():
            return  # ExecStartPre failed; this service never acquired the container.
        marker.unlink()
    exists = podman("container", "exists", NAME, check=False)
    if exists.returncode == 1:
        if sys.argv[1] == "prepare":
            marker.touch(mode=0o600)
        return
    if exists.returncode:
        raise RuntimeError("cannot determine container existence")
    container = json.loads(podman("inspect", NAME).stdout)[0]
    image = json.loads(podman("image", "inspect", IMAGE).stdout)[0]["Id"]
    if not owned(container, image):
        raise RuntimeError("container identity mismatch; refusing cleanup")
    ident = container["Id"]
    state = container["State"]
    if state.get("Paused"):
        raise RuntimeError("paused container; refusing cleanup")
    if state["Running"] or state["Pid"]:
        if sys.argv[1] != "stop":
            raise RuntimeError("container still active; refusing startup")
        podman("stop", "--time", "10", ident)
        # --rm may already have removed it.
        remaining = podman("container", "exists", ident, check=False)
        if remaining.returncode == 1:
            return
        if remaining.returncode:
            raise RuntimeError("cannot verify stopped container")
        state = json.loads(podman("inspect", ident).stdout)[0]["State"]
    if state["Running"] or state["Pid"]:
        raise RuntimeError("container not stopped; refusing removal")
    podman("rm", ident)  # no --force; a concurrent start must make removal fail
    if sys.argv[1] == "prepare":
        marker.touch(mode=0o600)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, KeyError, ValueError, subprocess.CalledProcessError):
        print(
            "ozon-container-guard: validation or cleanup failed; inspect privately",
            file=sys.stderr,
        )
        sys.exit(1)
