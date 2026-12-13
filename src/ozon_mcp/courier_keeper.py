"""Explicit opt-in courier restoration after a new import; never part of search."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import secrets
import stat
import time
from types import SimpleNamespace

from . import address_state, courier, http_transport

POLICY = 'courier-policy.json'
ATTEMPT = 'courier-keeper.json'


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def _read(state, name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=state._directory_fd)
    except FileNotFoundError:
        return None
    try:
        return json.loads(address_state._read(fd), object_pairs_hook=_unique)
    except (ValueError, TypeError):
        raise http_transport.BrowserError('COURIER_KEEPER_STATE_INVALID') from None


def _save(state, name, data):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=state._directory_fd)
    except FileNotFoundError:
        pass
    else:
        with os.fdopen(fd):
            address_state._private_file(fd)
    temporary = '.keeper-'+secrets.token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=state._directory_fd)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream, ensure_ascii=False, allow_nan=False)
            stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, name, src_dir_fd=state._directory_fd, dst_dir_fd=state._directory_fd)
        os.fsync(state._directory_fd)
    finally:
        try:os.unlink(temporary, dir_fd=state._directory_fd)
        except FileNotFoundError:pass


def policy(state):
    value = _read(state, POLICY)
    if value is None:
        return None
    if (not isinstance(value, dict) or set(value) not in ({'version', 'enabled', 'address'}, {'version', 'enabled', 'address', 'entry_id'})
            or type(value['version']) is not int or value['version'] != 1
            or type(value['enabled']) is not bool or not isinstance(value['address'], str)
            or not 8 <= len(value['address']) <= 300 or not re.search(r'[0-9]', value['address'])
            or any(ord(c) < 32 or ord(c) == 127 for c in value['address'])):
        raise http_transport.BrowserError('COURIER_KEEPER_STATE_INVALID')
    identity = value.get('entry_id')
    if identity is not None and (not isinstance(identity, str) or not 1 <= len(identity) <= 128
                                 or any(ord(c) < 32 or ord(c) == 127 for c in identity)):
        raise http_transport.BrowserError('COURIER_KEEPER_STATE_INVALID')
    return value


def configure(state, address, enabled=None, *, entry_id=None):
    current = policy(state)
    if enabled is None and current is None:
        return False
    active = current['enabled'] if enabled is None else enabled
    if entry_id is None and current and courier.canonical_address(current['address']) == courier.canonical_address(address):
        entry_id = current.get('entry_id')
    _save(state, POLICY, {'version': 1, 'enabled': active, 'address': address, 'entry_id': entry_id})
    return active


def disable():
    """Local off switch; needs no cookie snapshot, network or pending-state replay."""
    root = Path(os.environ.get('SHOPPING_CONFIG_DIR') or
                str(Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home()/'.config')))/'ozon-mcp'))
    folder = Path(os.environ.get('OZON_ADDRESS_STATE_DIR') or str(root/'address-state'))
    if not folder.exists() and not folder.is_symlink():
        return {'changed': False, 'keep_after_refresh': False, 'scope': 'local_keeper_policy_only'}
    if not folder.is_absolute() or folder.resolve(strict=True) != folder:
        raise http_transport.BrowserError('COURIER_KEEPER_STATE_INVALID')
    directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise http_transport.BrowserError('COURIER_KEEPER_STATE_INVALID')
        lock = os.open('lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        try:
            import fcntl
            address_state._private_file(lock)
            deadline = time.monotonic()+min(90, http_transport._remaining_budget())
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise http_transport.BrowserError('COURIER_KEEPER_BUSY')
                    time.sleep(.05)
            state = SimpleNamespace(_directory_fd=directory)
            selected = policy(state)
            changed = bool(selected and selected['enabled'])
            if selected:
                configure(state, selected['address'], False)
            return {'changed': changed, 'keep_after_refresh': False, 'scope': 'local_keeper_policy_only'}
        finally:os.close(lock)
    finally:os.close(directory)


def restore(state, switch):
    """Caller holds the address operation lock; at most one attempt per binding."""
    selected = policy(state)
    if not selected or not selected['enabled']:
        return {'status': 'disabled'}
    address = selected['address']
    if state.document and state.document['status'] == 'pending':
        return {'status': 'requires_action', 'code': 'ADDRESS_OUTCOME_UNKNOWN'}
    if state.document and courier.canonical_address(state.document['address']) == courier.canonical_address(address):
        return {'status': 'ready'}
    previous = _read(state, ATTEMPT)
    if previous is not None:
        if (not isinstance(previous, dict) or set(previous) not in ({'version', 'base_sha256', 'address', 'status'}, {'version', 'base_sha256', 'address', 'status', 'code'})
                or type(previous['version']) is not int or previous['version'] != 1
                or not isinstance(previous['base_sha256'], str) or not re.fullmatch(r'[0-9a-f]{64}', previous['base_sha256'])
                or not isinstance(previous['address'], str) or previous['status'] not in ('running', 'failed', 'ready')):
            raise http_transport.BrowserError('COURIER_KEEPER_STATE_INVALID')
        if previous['base_sha256'] == state.base_cookie_sha256 and previous['address'] == address:
            return {'status': 'requires_action', 'code': 'COURIER_RESTORE_ALREADY_ATTEMPTED'}
    attempt = {'version': 1, 'base_sha256': state.base_cookie_sha256, 'address': address, 'status': 'running'}
    _save(state, ATTEMPT, attempt)  # A crash/lost reply is never retried automatically.
    try:
        result = switch(address, selected.get('entry_id'))
        if not result.get('address_verified') or not result.get('courier_mode_verified'):
            raise http_transport.BrowserError('COURIER_RESTORE_UNVERIFIED')
    except Exception as exc:
        from .client import Blocked
        code = 'HTTP_ONLY_BLOCKED' if isinstance(exc, Blocked) else str(exc).split(':', 1)[0]
        if code not in {'HTTP_ONLY_BLOCKED', 'ADDRESS_AMBIGUOUS', 'ADDRESS_SCHEMA_CHANGED', 'ADDRESS_ENTRY_UNAVAILABLE',
                        'ADDRESS_ENTRY_MISMATCH', 'ADDRESS_OUTCOME_UNKNOWN', 'HTTP_REQUEST_FAILED',
                        'SESSION_EXPIRED', 'REGION_MISMATCH', 'REGION_UNVERIFIED'}:
            code = 'COURIER_RESTORE_FAILED'
        _save(state, ATTEMPT, dict(attempt, status='failed', code=code))
        return {'status': 'requires_action', 'code': code}
    identity = result.get('_selected_address_book_id')
    if identity is not None:
        configure(state, result['address'], entry_id=identity)
    _save(state, ATTEMPT, dict(attempt, status='ready'))
    return {'status': 'restored'}


def main():
    from .session_probe import _ozon_environment
    from .address_switch import switch
    from .client import OzonClient
    root = Path(os.environ['SHOPPING_CONFIG_DIR'])
    _ozon_environment(root)
    os.environ['OZON_COOKIE_FILE'] = str(root/'ozon-cookies.json')
    client = None
    try:
        with http_transport.request_budget(90), address_state.operation(require_config=True) as state:
            def select(address, entry_id):
                nonlocal client
                client = OzonClient()
                return switch(client, address, state, address_book_id=entry_id)
            print(json.dumps(restore(state, select)))
    except Exception:
        print(json.dumps({'status': 'requires_action', 'code': 'COURIER_KEEPER_FAILED'}))
    finally:
        if client is not None:
            client._thread.stop()


if __name__ == '__main__':
    main()
