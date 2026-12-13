"""Two fixed maintenance actions through the already-paired native target."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import uuid

from .cooldown_reset import ControlError, STORES, locked_directory, schedule_locked
from .store_native import _json, trusted_target
from .store_sessions import read_private

SUCCESS = {'reset_cooldown': 'COOLDOWN_RESET_SCHEDULED', 'restart_mcp': 'MCP_RESTARTED'}
ERRORS = frozenset({'CONTROL_NOT_CONFIGURED', 'CONTROL_CONFIG_INVALID', 'CONTROL_BUSY',
                    'CONTROL_FAILED', 'NATIVE_REQUEST_INVALID', 'SESSION_TARGET_INVALID'})
UNIT = re.compile(r'(?:localcart-openai-tunnel|localcart-mcp|localcart-catalogue(?:-[a-z0-9-]{1,48})?|ozon-mcp)\.service')
PROPERTIES = ('LoadState', 'ActiveState', 'InvocationID', 'ExecMainStartTimestampMonotonic', 'MainPID')
ENVIRONMENT = frozenset({'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SSH_AUTH_SOCK',
                         'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'})
RECEIVER = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from ozon_mcp.runtime_control import receive_raw
result=receive_raw(sys.stdin.buffer.read(4097),Path(sys.argv[2]))
print(json.dumps(result,separators=(',',':')))
sys.exit(0 if result['ok'] is True else 2)
'''


def _validate(message):
    if (not isinstance(message, dict) or not isinstance(message.get('operation'), str)
            or message['operation'] not in SUCCESS):
        raise ControlError('NATIVE_REQUEST_INVALID')
    fields = {'version', 'operation', 'request_id'}
    if message['operation'] == 'reset_cooldown':
        fields.add('store')
        if not isinstance(message.get('store'), str) or message['store'] not in STORES | {'all'}:
            raise ControlError('NATIVE_REQUEST_INVALID')
    if (set(message) != fields or type(message['version']) is not int or message['version'] != 1
            or not isinstance(message['request_id'], str)):
        raise ControlError('NATIVE_REQUEST_INVALID')
    try:
        if str(uuid.UUID(message['request_id'])) != message['request_id']:
            raise ValueError
    except (ValueError, AttributeError):
        raise ControlError('NATIVE_REQUEST_INVALID') from None
    return message


def _receipt(message, ok=False, code='NATIVE_REQUEST_INVALID'):
    source = message if isinstance(message, dict) else {}
    operation = source.get('operation')
    if not isinstance(operation, str) or operation not in SUCCESS:
        operation = 'restart_mcp'
    rid = source.get('request_id')
    rid = rid if isinstance(rid, str) and re.fullmatch(r'[0-9a-f-]{36}', rid) else ''
    result = {'version': 1, 'operation': operation, 'request_id': rid,
              'ok': ok, 'code': code, 'live_verified': False}
    if operation == 'reset_cooldown':
        store = source.get('store')
        result['store'] = store if isinstance(store, str) and store in STORES | {'all'} else 'all'
    return result


def _restart_config(config_dir):
    path = Path(config_dir)/'mcp-control.json'
    if not path.exists() and not path.is_symlink():
        raise ControlError('CONTROL_NOT_CONFIGURED')
    try:
        data = read_private(path, 4096)
        if (not isinstance(data, dict) or set(data) != {'version', 'restart'}
                or type(data['version']) is not int or data['version'] != 1):
            raise ValueError
        restart = data['restart']
        if (not isinstance(restart, dict) or set(restart) != {'manager', 'scope', 'unit'}
                or restart['manager'] != 'systemd' or restart['scope'] not in ('system', 'user')
                or not isinstance(restart['unit'], str) or not UNIT.fullmatch(restart['unit'])):
            raise ValueError
        return restart
    except Exception:
        raise ControlError('CONTROL_CONFIG_INVALID') from None


def _service_state(raw):
    if not isinstance(raw, bytes) or len(raw) > 4096:
        raise ValueError
    values = {}
    for line in raw.decode('ascii').splitlines():
        key, value = line.split('=', 1)
        if key not in PROPERTIES or key in values:
            raise ValueError
        values[key] = value
    if (set(values) != set(PROPERTIES) or values['LoadState'] != 'loaded'
            or not re.fullmatch(r'(?:[0-9a-f]{32})?', values['InvocationID'])
            or not re.fullmatch(r'[0-9]{1,20}', values['ExecMainStartTimestampMonotonic'])
            or not re.fullmatch(r'[0-9]{1,12}', values['MainPID'])):
        raise ValueError
    return values


def restart(config, runner):
    """Confirm new service activation, not application/store health."""
    base = ['systemctl', '--'+config['scope'], '--no-ask-password']
    show = [*base, 'show', config['unit'], *('--property='+key for key in PROPERTIES)]
    env = {key: value for key, value in os.environ.items() if key in ENVIRONMENT}
    options = {'stdout': subprocess.PIPE, 'stderr': subprocess.DEVNULL, 'check': False, 'env': env}
    try:
        before = runner(show, timeout=5, **options)
        if before.returncode != 0:
            raise ValueError
        previous = _service_state(before.stdout)
    except Exception:
        raise ControlError('CONTROL_FAILED') from None
    try:
        done = runner([*base, 'restart', config['unit']], timeout=30, **options)
    except Exception:
        raise ControlError('CONTROL_OUTCOME_UNKNOWN', outcome=None) from None
    if done.returncode != 0:
        raise ControlError('CONTROL_FAILED')
    try:
        after = runner(show, timeout=5, **options)
        if after.returncode != 0:
            raise ValueError
        current = _service_state(after.stdout)
        if (current['ActiveState'] != 'active' or int(current['MainPID']) == 0
                or not current['InvocationID'] or current['InvocationID'] == '0'*32
                or current['InvocationID'] == previous['InvocationID']
                or int(current['ExecMainStartTimestampMonotonic']) <= int(previous['ExecMainStartTimestampMonotonic'])):
            raise ValueError
    except Exception:
        raise ControlError('CONTROL_OUTCOME_UNKNOWN', outcome=None) from None


def receive(message, config_dir, *, runner=subprocess.run):
    try:
        _validate(message)
        config = _restart_config(config_dir) if message['operation'] == 'restart_mcp' else None
        with locked_directory(config_dir) as root:
            if config is None:
                schedule_locked(root, message['store'], message['request_id'])
            else:
                restart(config, runner)
        return _receipt(message, True, SUCCESS[message['operation']])
    except ControlError as error:
        return _receipt(message, error.outcome, str(error))
    except Exception:
        return _receipt(message, False, 'CONTROL_FAILED')


def receive_raw(raw, config_dir):
    try:
        if len(raw) > 4096:
            raise ValueError
        message = _json(raw)
    except Exception:
        return _receipt({})
    return receive(message, config_dir)


def handle(message, *, target=None, config_path=None, runner=subprocess.run):
    dispatched = False
    try:
        _validate(message)
        if target is None:
            path = Path(config_path) if config_path else Path(os.environ.get('XDG_CONFIG_HOME',
                str(Path.home()/'.config')))/'ozon-mcp/session-target.json'
            if not path.exists() and not path.is_symlink():
                raise ControlError('CONTROL_NOT_CONFIGURED')
            try:
                if not path.is_absolute() or any((p/'.git').exists() for p in path.parents):
                    raise ValueError
                target = read_private(path, 32768)
            except Exception:
                raise ControlError('SESSION_TARGET_INVALID') from None
        try:
            value = trusted_target(target)
        except Exception:
            raise ControlError('SESSION_TARGET_INVALID') from None
        command = [value['python'], '-c', RECEIVER, value['source_dir'], value['config_dir']]
        if value.get('run_as'):
            command = ['runuser', '-u', value['run_as'], '--', *command]
        if value['transport'] == 'ssh':
            command = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                       '-o', 'ConnectTimeout=10', value['ssh_host'], shlex.join(command)]
        env = {key: value for key, value in os.environ.items() if key in ENVIRONMENT}
        dispatched = True
        completed = runner(command, input=json.dumps(message).encode(), stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=50, env=env, check=False)
        if len(completed.stdout) > 4096:
            raise ValueError
        receipt = _json(completed.stdout)
        expected = _receipt(message)
        if (not isinstance(receipt, dict) or set(receipt) != set(expected)
                or any(receipt[key] != expected[key] for key in expected if key not in ('ok', 'code'))
                or type(receipt['version']) is not int or receipt['live_verified'] is not False):
            raise ValueError
        ok, code = receipt['ok'], receipt['code']
        if not (ok is True and code == SUCCESS[message['operation']] and completed.returncode == 0
                or ok is False and code in ERRORS and completed.returncode == 2
                or ok is None and code == 'CONTROL_OUTCOME_UNKNOWN' and completed.returncode == 2):
            raise ValueError
        return receipt
    except ControlError as error:
        return _receipt(message, error.outcome, str(error))
    except Exception:
        return _receipt(message, None if dispatched else False,
                        'CONTROL_OUTCOME_UNKNOWN' if dispatched else 'NATIVE_REQUEST_INVALID')
