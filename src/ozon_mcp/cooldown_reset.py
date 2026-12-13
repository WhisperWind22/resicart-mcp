"""Private reset generations shared by the native receiver and running readers."""
from __future__ import annotations

from contextlib import contextmanager
import os
from pathlib import Path
import stat
import uuid

from .accounts.core import private_directory
from .store_sessions import read_private, save_private

STORES = frozenset({'ozon', 'wildberries', 'lamoda', 'lavka', 'samokat', 'aliexpress'})
DIRECTORY = 'runtime-control'
MARKER = 'cooldown-reset.json'


class ControlError(ValueError):
    """Value-free result with the last known mutation outcome."""
    def __init__(self, code, *, outcome=False):
        super().__init__(code)
        self.outcome = outcome


def _validate(data):
    if (not isinstance(data, dict) or set(data) != {'version', 'generations'}
            or type(data['version']) is not int or data['version'] != 1
            or not isinstance(data['generations'], dict)
            or set(data['generations']) - STORES):
        raise ValueError
    for value in data['generations'].values():
        if not isinstance(value, str) or str(uuid.UUID(value)) != value:
            raise ValueError
    return data


def directory(config_dir=None):
    if config_dir is not None:
        return Path(config_dir)/DIRECTORY
    if os.environ.get('LOCALCART_CONTROL_DIR'):
        return Path(os.environ['LOCALCART_CONTROL_DIR'])
    root = os.environ.get('SHOPPING_CONFIG_DIR')
    if root is None:
        root = str(Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home()/'.config')))/'ozon-mcp')
    return Path(root)/DIRECTORY


def generation(store):
    """Read-only and fail-closed: missing/unsafe markers never release a gate."""
    if store not in STORES:
        return None
    try:
        root = directory()
        if not root.is_absolute():
            return None
        info = root.stat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return None
        path = root/MARKER
        value = _validate(read_private(path, 4096))['generations'].get(store)
        return (str(path), value) if value is not None else None
    except Exception:
        return None


@contextmanager
def locked_directory(config_dir):
    """One bounded native action at a time; no waiting or background retries."""
    import fcntl
    try:
        root = Path(config_dir)
        if not root.is_absolute():
            raise ValueError
        private_directory(root)
        path = private_directory(directory(root))
        fd = os.open(path/'control.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    except Exception:
        raise ControlError('CONTROL_CONFIG_INVALID') from None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ControlError('CONTROL_CONFIG_INVALID')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ControlError('CONTROL_BUSY') from None
        yield path
    finally:
        os.close(fd)


def schedule_locked(root, store, request_id):
    """Update only selected stores; atomically replacing the marker preserves readers."""
    path = root/MARKER
    try:
        data = _validate(read_private(path, 4096)) if path.exists() or path.is_symlink() else {
            'version': 1, 'generations': {}}
    except Exception:
        raise ControlError('CONTROL_CONFIG_INVALID') from None
    for name in STORES if store == 'all' else (store,):
        data['generations'][name] = request_id
    try:
        save_private(path, data)
        if read_private(path, 4096) != data:
            raise ValueError
    except Exception:
        # Atomic rename may already have happened; never promise no effect.
        raise ControlError('CONTROL_OUTCOME_UNKNOWN', outcome=None) from None
