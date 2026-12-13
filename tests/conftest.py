"""Keep offline tests isolated from process-global runtime state."""
import os
import tempfile

import pytest


def pytest_configure():
    # macOS exposes its temporary directory via /var -> /private/var. Tests of
    # protected files must use the real path without weakening symlink checks.
    root = os.path.realpath(tempfile.gettempdir())
    tempfile.tempdir = root
    os.environ["TMPDIR"] = root


@pytest.fixture(autouse=True)
def isolated_store_runtime_state():
    from ozon_mcp import store_gate, fashion
    store_gate._STATE.clear()
    fashion._LAST_REQUEST.clear()
    yield
    store_gate._STATE.clear()
    fashion._LAST_REQUEST.clear()
