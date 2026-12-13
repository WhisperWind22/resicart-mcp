"""Dixy-only durable refusal/unknown latch and cross-process HTTP serialization.

No credentials, automatic recovery, network, or address changes. A live flock
means busy; an abandoned running marker means unknown and requires exact-ID
local acknowledgement after the recorded refusal floor.
"""
from contextlib import contextmanager
import fcntl
import math
import os
from pathlib import Path
import re
import stat
import time
import uuid

from .accounts.core import private_directory
from .grocery import StoreError, config_dir, private_json
from .store_sessions import save_private

_LOCAL = frozenset({'BUSY', 'DIXY_REFRESH_BUSY', 'SESSION_EXPIRED',
                    'SESSION_CHANGED_RECONNECT_CONTEXT', 'CONTEXT_CHANGED_RETRY',
                    'INVALID_DELIVERY_ADDRESS', 'DIXY_ADDRESS_MISMATCH'})
_KEYS = {'version', 'op_id', 'status', 'reason', 'started_at', 'retry_after_until'}


def _paths(root):
    folder = Path(root if root is not None else config_dir()) / 'address-state'
    return folder, folder / 'dixy-control.lock', folder / 'dixy-control.json'


def _read(path):
    if not path.exists() and not path.is_symlink():
        return None
    value = private_json(path, 4096)
    if (set(value) != _KEYS or type(value['version']) is not int or value['version'] != 1
            or not isinstance(value['op_id'], str)
            or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', value['op_id'])
            or value['status'] not in {'idle', 'running', 'blocked'}
            or value['reason'] not in {None, 'OUTCOME_UNKNOWN', 'UPSTREAM_REFUSAL'}
            or any(type(value[k]) not in (int, float) or not math.isfinite(value[k]) or value[k] < 0
                   for k in ('started_at', 'retry_after_until'))):
        raise StoreError('DIXY_CONTROL_INVALID')
    return value


def _save(path, value):
    save_private(path, value)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _open(path, *, create):
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_CREAT if create else 0), 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
        os.close(fd)
        raise StoreError('DIXY_CONTROL_INVALID')
    return fd


def _view(value, busy=False):
    state = 'running' if busy else ('recovery_required' if value and value['status'] != 'idle' else 'idle')
    return {'status': state, 'op_id': value['op_id'] if value else None,
            'reason': value['reason'] if value else None,
            'retry_after_until': value['retry_after_until'] if value else 0,
            'retry_after_seconds': max(0, math.ceil(value['retry_after_until'] - time.time())) if value else 0,
            'busy': busy, 'blocked': state != 'idle', 'requires_recovery': state == 'recovery_required',
            'scope': 'shared_dixy'}


def status(root=None):
    """Read-only metadata; never creates state directories or clears a latch."""
    folder, lock, path = _paths(root)
    try:
        if any(p.is_symlink() for p in (folder, *folder.parents)):
            raise StoreError('DIXY_CONTROL_INVALID')
        if not folder.exists():
            return _view(None)
        if not lock.exists() and not lock.is_symlink():
            value = _read(path)
            if value:
                raise StoreError('DIXY_CONTROL_INVALID')
            return _view(None)
        fd = _open(lock, create=False)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return _view(_read(path), busy=True)
            return _view(_read(path))
        finally:
            os.close(fd)
    except (OSError, ValueError):
        return {'status': 'recovery_required', 'op_id': None, 'reason': 'CONTROL_INVALID',
                'retry_after_until': 0, 'retry_after_seconds': 0, 'busy': False,
                'blocked': True, 'requires_recovery': True, 'scope': 'shared_dixy'}


@contextmanager
def _locked(root):
    folder, lock, path = _paths(root)
    private_directory(folder)
    fd = _open(lock, create=True)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise StoreError('DIXY_CONTROL_BUSY') from None
        yield path
    finally:
        os.close(fd)


class _Lease:
    def __init__(self):
        self.completed = False
        self.reason = 'OUTCOME_UNKNOWN'

    def complete(self):
        self.completed = True

    def fail(self, reason='OUTCOME_UNKNOWN'):
        self.reason = 'UPSTREAM_REFUSAL' if reason == 'UPSTREAM_REFUSAL' else 'OUTCOME_UNKNOWN'


@contextmanager
def operation(root=None):
    """Hold across the complete HTTP operation; failed/abandoned operations latch."""
    from . import store_gate
    with _locked(root) as path:
        old = _read(path)
        if old and old['status'] != 'idle':
            raise StoreError('DIXY_CONTROL_RECOVERY_REQUIRED')
        local = store_gate.status('dixy')
        now = time.time()
        value = {'version': 1, 'op_id': str(uuid.uuid4()), 'status': 'running',
                 'reason': 'OUTCOME_UNKNOWN', 'started_at': now, 'retry_after_until': now + 900}
        if local['blocked']:
            value.update(status='blocked', reason='UPSTREAM_REFUSAL',
                         retry_after_until=now + max(900, local['retry_after_seconds']))
            _save(path, value)
            raise StoreError('DIXY_CONTROL_RECOVERY_REQUIRED')
        _save(path, value)  # Durable before any network activity.
        lease = _Lease()
        try:
            yield lease
        except Exception as exc:
            if isinstance(exc, StoreError) and str(exc).split(':', 1)[0] in _LOCAL:
                lease.complete()  # Proven local revision/expiry/busy refusal, not an upstream failure.
            raise
        finally:
            local = store_gate.status('dixy')
            if local['blocked']:
                value.update(status='blocked', reason='UPSTREAM_REFUSAL',
                             retry_after_until=time.time() + max(900, local['retry_after_seconds']))
            elif lease.completed:
                value.update(status='idle', reason=None, retry_after_until=0)
            else:
                value.update(status='blocked', reason=lease.reason, retry_after_until=time.time() + 900)
            _save(path, value)


def clear(op_id, *, root=None):
    """Explicit local acknowledgement, exact operation only, never before its floor."""
    with _locked(root) as path:
        value = _read(path)
        if not value or value['op_id'] != op_id or value['status'] == 'idle':
            raise StoreError('DIXY_CONTROL_IDENTITY_MISMATCH')
        if value['retry_after_until'] > time.time():
            raise StoreError('DIXY_CONTROL_COOLDOWN')
        value.update(status='idle', reason=None, retry_after_until=0)
        _save(path, value)
        return _view(value)
