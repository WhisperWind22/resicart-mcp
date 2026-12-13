#!/usr/bin/env python3
"""Fixed SSH receivers; separate operator-selected catalogue/account pairings."""
from __future__ import annotations

import ast
import json
import os
from pathlib import Path
import shlex
import signal
import stat
import subprocess
import sys
import uuid

APP = Path('/opt/localcart/app')
PYTHON = '/opt/localcart/venv/bin/python'
SOURCE = str(APP / 'src')
CONFIG = '/srv/localcart/config/ozon-mcp'
STATE = '/srv/localcart/state'
MAX_INPUT = 600 * 1024
MAX_OUTPUT = 256 * 1024
STORES = frozenset('ozon ozon_fresh wildberries lavka lamoda aliexpress samokat kuper lenta perekrestok pyaterochka magnit dixy'.split())
PREFIX = ['runuser', '-u', 'localcart', '--', PYTHON, '-c']
RECEIVERS = {
    'store': ('src/ozon_mcp/store_native.py', 'RECEIVER'),
    'probe': ('src/ozon_mcp/session_probe.py', 'RECEIVER'),
    'diagnostics': ('src/ozon_mcp/diagnostic_bundle.py', 'RECEIVER'),
    'catalog': ('src/ozon_mcp/browser_catalog.py', 'RECEIVER'),
    'receipt': ('src/ozon_mcp/browser_catalog.py', 'RECEIPT_RECEIVER'),
    'wb': ('scripts/localcart-wb-sync.py', 'RECEIVER'),
    'refresh_status': ('src/ozon_mcp/server_refresh_status.py', 'RECEIVER'),
}
ACCOUNT_RECEIVERS = {
    'store': ('src/ozon_mcp/store_native.py', 'RECEIVER'),
    'history': ('src/ozon_mcp/browser_history.py', 'RECEIVER'),
}
ACCOUNT_STORES = frozenset({'ozon', 'lavka', 'wildberries', 'lamoda'})
HISTORY_OPERATIONS = frozenset({'history_browser_prepare', 'history_browser_import',
                                'history_browser_receipt', 'history_browser_bind'})
HISTORY_PROFILE_VERSIONS = {'lavka': (5, 6), 'wildberries': (7,), 'ozon': (8,), 'lamoda': (9,)}


def trusted_literal(relative, name, *, expected_uid=0):
    """Read constants without importing privileged application modules or caches."""
    path = APP / relative
    for entry in (path, *path.parents):
        info = entry.lstat()
        if (stat.S_ISLNK(info.st_mode) or info.st_uid != expected_uid
                or info.st_mode & 0o022
                or not (stat.S_ISREG(info.st_mode) if entry == path else stat.S_ISDIR(info.st_mode))):
            raise ValueError
    raw = path.read_bytes()
    if len(raw) > 256 * 1024:
        raise ValueError
    values = [node.value.value for node in ast.parse(raw).body
              if isinstance(node, ast.Assign) and len(node.targets) == 1
              and isinstance(node.targets[0], ast.Name) and node.targets[0].id == name
              and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)]
    if len(values) != 1:
        raise ValueError
    return values[0]


def authorize_command(command, *, literal=trusted_literal, account_history=False):
    if type(account_history) is not bool:
        raise ValueError
    if not isinstance(command, str) or len(command) > 64 * 1024 or '\x00' in command:
        raise ValueError
    args = shlex.split(command)
    if args[:len(PREFIX)] != PREFIX:
        raise ValueError
    for kind, (relative, name) in (ACCOUNT_RECEIVERS if account_history else RECEIVERS).items():
        code = literal(relative, name)
        suffixes = ([SOURCE, CONFIG, version] for version in ('1', '2')) if kind == 'refresh_status' else [
            ['home', SOURCE, CONFIG, STATE] if kind == 'wb' else
            [SOURCE, CONFIG, STATE] if kind == 'history' else [SOURCE, CONFIG]]
        for suffix in suffixes:
            if args == [*PREFIX, code, *suffix]:
                # Build fresh argv from trusted constants, never execute parsed caller argv.
                return kind, ['/usr/sbin/runuser', '-u', 'localcart', '--', PYTHON, '-I', '-B',
                              '-c', code, *suffix]
    raise ValueError


def scoped_payload(kind, raw, *, account_history=False):
    if type(account_history) is not bool:
        raise ValueError
    if not isinstance(raw, bytes) or not 1 <= len(raw) <= MAX_INPUT:
        raise ValueError
    def unique(pairs):
        out = {}
        for key, value in pairs:
            if key in out:
                raise ValueError
            out[key] = value
        return out
    value = json.loads(raw, object_pairs_hook=unique,
                       parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    if not isinstance(value, dict):
        raise ValueError
    if kind in ('store', 'catalog', 'receipt') and ('snapshot' in value or 'request_id' in value):
        if (set(value)!={'version','request_id','snapshot'}
                or type(value['version']) is not int or value['version']!=1
                or not isinstance(value['request_id'],str)
                or str(uuid.UUID(value['request_id']))!=value['request_id']
                or not isinstance(value['snapshot'],dict)):
            raise ValueError
        value=value['snapshot']
    if account_history:
        if kind == 'store':
            if (value.get('scope') != 'account' or value.get('account_consent') is not True
                    or value.get('store') not in ACCOUNT_STORES or value.get('context_id') != 'primary'
                    or value.get('yandex_sso_consent') is not False):
                raise ValueError
        elif kind == 'history':
            operation = value.get('operation')
            keys = ({'version', 'operation', 'request_id', 'snapshot'} if operation == 'history_browser_import'
                    else {'version', 'operation', 'request_id', 'store', 'account'} | (
                        {'capture_id'} if operation == 'history_browser_receipt' else
                        {'buyer_fingerprint'} if operation == 'history_browser_bind' else set()))
            if set(value) & {'snapshot_version', 'browser_source'}:
                if (operation != 'history_browser_prepare' or not isinstance(value.get('store'), str)
                        or type(value.get('snapshot_version')) is not int
                        or value['snapshot_version'] not in HISTORY_PROFILE_VERSIONS.get(value.get('store'), ())
                        or value.get('browser_source') != 'profile'):
                    raise ValueError
                keys |= {'snapshot_version', 'browser_source'}
            if (operation not in HISTORY_OPERATIONS or set(value) != keys
                    or type(value.get('version')) is not int or value['version'] != 1
                    or not isinstance(value.get('request_id'), str)
                    or str(uuid.UUID(value['request_id'])) != value['request_id']):
                raise ValueError
            identity = value.get('snapshot') if operation == 'history_browser_import' else value
            if (not isinstance(identity, dict) or not isinstance(identity.get('store'),str)
                    or identity['store'] not in HISTORY_PROFILE_VERSIONS
                    or identity.get('account') != 'primary'
                    or operation == 'history_browser_import' and identity.get('version') in (5, 6, 7, 8, 9)
                    and identity.get('version') not in HISTORY_PROFILE_VERSIONS.get(identity['store'], ())
                    or operation == 'history_browser_bind' and identity['store'] not in ('wildberries','ozon','lamoda')):
                raise ValueError
            if identity['store'] in ('ozon','lamoda'):
                if operation == 'history_browser_prepare' and not {'snapshot_version','browser_source'} <= set(value):
                    raise ValueError
                if operation == 'history_browser_import' and (
                        type(identity.get('version')) is not int
                        or identity['version'] not in HISTORY_PROFILE_VERSIONS[identity['store']]
                        or identity.get('browser_source') != 'profile'):
                    raise ValueError
        else:
            raise ValueError
        # Full snapshot/nonce/session/buyer/receipt validation stays in the fixed receiver.
        return raw
    if kind == 'diagnostics':
        if (set(value) != {'version', 'operation', 'request_id'}
                or type(value['version']) is not int or value['version'] != 1
                or value['operation'] != 'collect_diagnostics'):
            raise ValueError
    elif kind == 'wb':
        if value.get('store') != 'wildberries':
            raise ValueError
    elif kind == 'receipt':
        if (set(value) not in ({'context_id', 'capture_id'}, {'context_id', 'capture_id', 'store'})
                or value.get('context_id') != 'home'
                or value.get('store', 'lamoda') not in ('lamoda', 'wildberries', 'kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta')):
            raise ValueError
    else:
        if value.get('context_id') != 'home':
            raise ValueError
        if kind == 'catalog':
            if value.get('store') in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta'):
                if (type(value.get('version')) is not int or value['version'] != 2
                        or value.get('incognito') is not False
                        or set(value) & {'scope', 'account_consent', 'yandex_sso_consent', 'cookies',
                                         'headers', 'authorization', 'tokens', 'source_dir', 'config_dir', 'run_as'}):
                    raise ValueError
            elif value.get('store') not in ('lamoda', 'wildberries'):
                raise ValueError
        elif (value.get('scope') != 'catalog' or value.get('store') not in STORES
              or kind == 'store' and value.get('yandex_sso_consent') is not False):
            raise ValueError
    # The already-installed receiver still performs its complete schema, identity,
    # original TTL, origin, receipt and destination checks before publication.
    return raw


def execute(argv, raw):
    env = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/srv/localcart', 'LANG': 'C.UTF-8',
           'XDG_CONFIG_HOME': '/srv/localcart/config', 'XDG_CACHE_HOME': STATE,
           'XDG_STATE_HOME': STATE, 'SHOPPING_CONFIG_DIR': CONFIG,
           'LOCALCART_ACCOUNT_LOCK_ROOT': '/srv/localcart/state/account-session-locks',
           'LOCALCART_PROXY': 'socks5h://127.0.0.1:19633'}
    child = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, env=env, start_new_session=True)
    try:
        out, _ = child.communicate(raw, timeout=55)
    except BaseException:
        os.killpg(child.pid, signal.SIGKILL)
        child.communicate()
        raise
    if len(out) > MAX_OUTPUT or child.returncode not in (0, 2):
        raise ValueError
    sys.stdout.buffer.write(out)
    sys.stdout.buffer.flush()
    return child.returncode


def main():
    try:
        if os.geteuid() != 0 or sys.argv[1:] not in ([], ['--account-history']):
            raise ValueError
        profile = {'account_history': True} if sys.argv[1:] else {}
        def interrupted(*_):
            raise TimeoutError
        for sig in (signal.SIGALRM, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, interrupted)
        signal.alarm(65)  # Includes a caller that never closes its bounded stdin.
        kind, argv = authorize_command(os.environ.get('SSH_ORIGINAL_COMMAND'), **profile)
        # Status is a fixed read-only argv operation, not a native payload receiver.
        raw = b'' if kind == 'refresh_status' else scoped_payload(kind, sys.stdin.buffer.read(MAX_INPUT + 1), **profile)
        return execute(argv, raw)
    except Exception:
        # No caller command, payload, cookie, challenge URL or arbitrary traceback.
        print('LOCALCART_SSH_DENIED', file=sys.stderr)
        return 126
    finally:
        signal.alarm(0)


if __name__ == '__main__':
    raise SystemExit(main())
