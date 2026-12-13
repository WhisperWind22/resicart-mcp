#!/usr/bin/env python3
"""Explicit private WB capture transfer over the configured local or SSH deployment.

This renews the server snapshot, not the retailer token. No retries: a lost SSH
reply may follow a completed import. Native readers load files on every request.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import os
import select
import shlex
import subprocess
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from ozon_mcp.grocery import StoreError, private_json
from ozon_mcp.wb_capture import MAX_CAPTURE, encode, normalize_capture
from ozon_mcp import session_target

# Fixed receiver implementation; deployment values come from trusted local configuration.
RECEIVER = r'''
import json, os, re, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[2])
from ozon_mcp.grocery import StoreError
from ozon_mcp.wb_capture import MAX_CAPTURE, import_capture, private_directory, DestinationChangedBeforeWrite
from ozon_mcp.fashion_health import status
result = {'imported': False, 'live_verified': False}
try:
    raw = sys.stdin.buffer.read(MAX_CAPTURE + 1)
    if len(raw) > MAX_CAPTURE:
        raise StoreError('WB_CAPTURE_TOO_LARGE')
    state = Path(sys.argv[4])
    private_directory(state)
    config = Path(sys.argv[3])
    os.environ['XDG_CONFIG_HOME'] = str(config.parent)
    os.environ['SHOPPING_CONFIG_DIR'] = str(config)
    os.environ['XDG_CACHE_HOME'] = str(state)
    with tempfile.TemporaryDirectory(prefix='.wb-sync-', dir=state) as temp:
        capture = Path(temp) / 'capture.json'
        fd = os.open(capture, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as f:
            f.write(raw)
        # The importer replaces several files; a failed call may have written a subset.
        result['imported'] = None
        try:
            import_capture(capture, config, sys.argv[1])
        except DestinationChangedBeforeWrite:
            # This exact exception is emitted only by the destination guard,
            # before staging or replacing any destination file.
            result['imported'] = False
            raise
    result.update(imported=True, reload_strategy='new_reader_per_request')
    health = status('wildberries', sys.argv[1])
    result['auth_context_valid'] = health.get('auth_context_valid') is True
    if not result['auth_context_valid']:
        raise StoreError('WB_IMPORTED_CONTEXT_NOT_READY')
except Exception as exc:
    code = str(exc) if isinstance(exc, StoreError) else ''
    result['error'] = code if re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', code) else 'WB_REMOTE_IMPORT_FAILED'
print(json.dumps(result))
sys.exit(2 if 'error' in result else 0)
'''


def _run_ssh(command, raw, timeout):
    """Drain private SSH stderr without retaining more than the fixed marker limit."""
    read_fd, write_fd = os.pipe()
    os.set_blocking(read_fd, False)
    stop = threading.Event()
    captured = bytearray()
    limit = 256
    overflow = [False]
    complete = [False]

    def drain():
        try:
            while True:
                if not select.select([read_fd], [], [], 0.1)[0]:
                    if stop.is_set():
                        return
                    continue
                try:
                    data = os.read(read_fd, 8192)
                except BlockingIOError:
                    continue
                if not data:
                    complete[0] = True
                    return
                if len(data) > limit - len(captured):
                    overflow[0] = True
                captured.extend(data[:max(0, limit - len(captured))])
        except OSError:
            overflow[0] = True

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    try:
        process = subprocess.run(command, input=raw, stdout=subprocess.PIPE,
                                 stderr=write_fd, timeout=timeout, check=False)
    finally:
        os.close(write_fd)
        stop.set()
        reader.join(timeout=1)
        if reader.is_alive():
            overflow[0] = True
        os.close(read_fd)
    return process, None if overflow[0] or not complete[0] else bytes(captured)


def sync_capture(path: Path, *, context: str = 'home', target: dict | None = None, config_path: Path | None = None, timeout: int = 45) -> dict:
    if type(timeout) is not int or not 1 <= timeout <= 120:
        raise StoreError('INVALID_TIMEOUT')
    # Validate the same in-memory value we transmit; never reopen an unchecked file.
    capture = private_json(path, MAX_CAPTURE)
    normalize_capture(capture, context)
    raw = encode(capture)
    if len(raw) > MAX_CAPTURE:
        raise StoreError('WB_CAPTURE_TOO_LARGE')
    destination = session_target.validate(target) if target is not None else session_target.load(config_path)
    receiver = [destination['python'], '-c', RECEIVER, context, destination['source_dir'],
                destination['config_dir'], destination['state_dir']]
    if 'run_as' in destination:
        receiver = ['runuser', '-u', destination['run_as'], '--', *receiver]
    command = receiver if destination['transport'] == 'local' else [
        'ssh', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
        '-o', 'StrictHostKeyChecking=yes', destination['ssh_host'], shlex.join(receiver)]
    try:
        if destination['transport'] == 'ssh':
            process, stderr = _run_ssh(command, raw, timeout)
        else:
            process = subprocess.run(command, input=raw, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, timeout=timeout, check=False)
            stderr = None
    except (subprocess.TimeoutExpired, OSError):
        return {'imported': None, 'live_verified': False, 'error': 'WB_SYNC_OUTCOME_UNKNOWN'}
    if (destination['transport'] == 'ssh' and process.returncode == 126 and process.stdout == b''
            and stderr == b'LOCALCART_SSH_DENIED\n'):
        return {'imported': False, 'live_verified': False, 'error': 'WB_SYNC_COMMAND_DENIED'}
    # Never echo SSH output, remote traceback, or arbitrary fields into a receipt.
    try:
        if len(process.stdout) > 4096:
            raise ValueError
        result = json.loads(process.stdout)
        allowed = {'imported', 'live_verified', 'reload_strategy', 'auth_context_valid', 'error'}
        if not isinstance(result, dict) or set(result) - allowed:
            raise ValueError
        if ('imported' not in result or (result['imported'] is not None and type(result['imported']) is not bool)
                or result.get('live_verified') is not False):
            raise ValueError
        if 'error' in result and not re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', result['error']):
            raise ValueError
        if 'auth_context_valid' in result and type(result['auth_context_valid']) is not bool:
            raise ValueError
        if 'reload_strategy' in result and result['reload_strategy'] != 'new_reader_per_request':
            raise ValueError
        if process.returncode == 0:
            if result != {'imported': True, 'live_verified': False,
                          'reload_strategy': 'new_reader_per_request', 'auth_context_valid': True}:
                raise ValueError
        elif process.returncode != 2 or 'error' not in result:
            raise ValueError
        return result
    except (ValueError, TypeError, UnicodeError):
        return {'imported': None, 'live_verified': False, 'error': 'WB_SYNC_OUTCOME_UNKNOWN'}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('capture', type=Path)
    parser.add_argument('--context', default='home')
    parser.add_argument('--target-config', type=Path, help='Private deployment configuration')
    parser.add_argument('--timeout', type=int, default=45)
    args = parser.parse_args()
    try:
        result = sync_capture(args.capture, context=args.context, config_path=args.target_config, timeout=args.timeout)
    except (StoreError, OSError, ValueError) as exc:
        code = str(exc) if isinstance(exc, StoreError) else ''
        result = {'imported': False, 'live_verified': False,
                  'error': code if re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', code) else 'WB_SYNC_INPUT_INVALID'}
    print(json.dumps(result))
    raise SystemExit(2 if 'error' in result else 0)


if __name__ == '__main__':
    main()
