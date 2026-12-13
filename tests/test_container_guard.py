import copy
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "guard", Path(__file__).resolve().parents[1] / "scripts/ozon-container-guard.py"
)
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class IdentityTest(unittest.TestCase):
    def test_exact_owner_and_readonly_mounts(self):
        c = {
            "Name": guard.NAME,
            "Image": "expected",
            "Config": {
                "Labels": {"io.ozon-mcp.backend": "http-only"},
                "Cmd": ["python", "-m", "ozon_mcp.shopping"],
                "User": f"{os.getuid()}:{os.getgid()}",
            },
            "Mounts": [
                {
                    "Type": "bind",
                    "RW": False,
                    "Source": str(Path.home() / ".config/ozon-mcp/ozon-cookies.json"),
                    "Destination": "/run/ozon-cookies.json",
                }
            ],
        }
        self.assertTrue(guard.owned(c, "expected"))
        for key, value in [("Name", "foreign"), ("Image", "old-image")]:
            bad = copy.deepcopy(c)
            bad[key] = value
            self.assertFalse(guard.owned(bad, "expected"))
        for key, value in [("RW", True), ("Source", "/etc/passwd"), ("Type", "volume")]:
            bad = copy.deepcopy(c)
            bad["Mounts"][0][key] = value
            self.assertFalse(guard.owned(bad, "expected"))
        # The foreign identity must differ even when the suite runs as root.
        for key, value in [("Cmd", ["sh"]),
                           ("User", f"{os.getuid() + 1}:{os.getgid()}"),
                           ("User", f"{os.getuid()}:{os.getgid() + 1}"),
                           ("Labels", {})]:
            bad = copy.deepcopy(c)
            bad["Config"][key] = value
            self.assertFalse(guard.owned(bad, "expected"))


# Failure-path tests protect the cleanup boundary as well as identity matching.
class LifecycleTest(unittest.TestCase):
    def test_failed_prepare_does_not_clean_active_container(self):
        import tempfile
        from unittest.mock import patch

        with (
            tempfile.TemporaryDirectory() as d,
            patch.dict(os.environ, {"RUNTIME_DIRECTORY": d}),
            patch.object(guard.sys, "argv", ["guard", "stop"]),
            patch.object(guard, "podman") as run,
        ):
            guard.main()
            run.assert_not_called()

    def test_empty_prepare_marks_service_ownership(self):
        import tempfile
        from subprocess import CompletedProcess
        from unittest.mock import patch

        with (
            tempfile.TemporaryDirectory() as d,
            patch.dict(os.environ, {"RUNTIME_DIRECTORY": d}),
            patch.object(guard.sys, "argv", ["guard", "prepare"]),
            patch.object(guard, "podman", return_value=CompletedProcess([], 1)),
        ):
            guard.main()
            self.assertTrue((Path(d) / "prepared").exists())


class AddressStateMountTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name).resolve()
        self.state = self.home / ".config/ozon-mcp/address-state"
        self.state.mkdir(parents=True, mode=0o700)
        self.home_patch = patch.object(guard.Path, "home", return_value=self.home)
        self.home_patch.start()
        self.addCleanup(self.home_patch.stop)
        self.container = {
            "Name": guard.NAME, "Image": "expected",
            "Config": {"Labels": {"io.ozon-mcp.backend": "http-only"},
                       "Cmd": ["python", "-m", "ozon_mcp.shopping"],
                       "User": f"{os.getuid()}:{os.getgid()}"},
            "Mounts": [{"Type": "bind", "RW": True, "Source": str(self.state),
                        "Destination": "/run/ozon-address-state"}],
        }

    def test_exact_private_state_rw_mount_is_accepted(self):
        self.assertTrue(guard.owned(self.container, "expected"))

    def test_different_source_destination_or_type_is_rejected(self):
        for key, value in [("Source", str(self.state.parent)),
                           ("Destination", "/run/shopping"), ("Type", "volume"),
                           ("RW", False)]:
            bad = copy.deepcopy(self.container)
            bad["Mounts"][0][key] = value
            self.assertFalse(guard.owned(bad, "expected"))

    def test_other_rw_mount_remains_rejected(self):
        self.container["Mounts"].append({"Type": "bind", "RW": True,
            "Source": str(self.state.parent / "ozon-cookies.json"),
            "Destination": "/run/ozon-cookies.json"})
        self.assertFalse(guard.owned(self.container, "expected"))

    def test_broad_state_permissions_are_rejected(self):
        self.state.chmod(0o750)
        self.assertFalse(guard.owned(self.container, "expected"))

    def test_foreign_state_owner_is_rejected(self):
        original = self.state.stat()
        from types import SimpleNamespace
        foreign = SimpleNamespace(st_mode=original.st_mode, st_uid=os.getuid()+1)
        with patch.object(guard.Path, "stat", return_value=foreign):
            self.assertFalse(guard.owned(self.container, "expected"))

    def test_symlink_component_is_rejected(self):
        moved = self.home / "real-state"
        self.state.rename(moved)
        self.state.symlink_to(moved, target_is_directory=True)
        self.assertFalse(guard.owned(self.container, "expected"))

    def test_missing_state_is_rejected(self):
        self.state.rmdir()
        self.assertFalse(guard.owned(self.container, "expected"))

    def test_launcher_runtime_mounts_are_accepted_only_with_exact_access(self):
        for name, destination, writable in (
            ("runtime-control", "/run/localcart-control", False),
            ("diagnostics", "/run/localcart-diagnostics", True),
        ):
            directory = self.state.parent / name
            directory.mkdir(mode=0o700)
            mount = {"Type": "bind", "RW": writable, "Source": str(directory),
                     "Destination": destination}
            self.container["Mounts"].append(mount)
            with self.subTest(directory=name):
                self.assertTrue(guard.owned(self.container, "expected"))
                mount["RW"] = not writable
                self.assertFalse(guard.owned(self.container, "expected"))
                mount["RW"] = writable
                mount["Source"] = str(directory.parent)
                self.assertFalse(guard.owned(self.container, "expected"))
                mount["Source"] = str(directory)
                directory.chmod(0o750)
                self.assertFalse(guard.owned(self.container, "expected"))
                directory.chmod(0o700)
                target = self.home / name
                directory.rename(target)
                directory.symlink_to(target, target_is_directory=True)
                self.assertFalse(guard.owned(self.container, "expected"))
                directory.unlink()
                target.rename(directory)


if __name__ == "__main__":
    unittest.main()
