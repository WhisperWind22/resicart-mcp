"""Read-only diagnostics via the paired native target. Never run merchant requests."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import uuid

from .diagnostics import EXPORT_EVENTS, read_log, sanitize_event

MAX_REPLY = 256 * 1024
ENVIRONMENT = frozenset({'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SSH_AUTH_SOCK',
                         'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'})
STATUSES = frozenset({'ok', 'partial', 'missing', 'busy', 'unavailable', 'timeout', 'invalid'})
REASONS = frozenset({'LOG_MISSING', 'LOG_UNAVAILABLE', 'LOG_BUSY', 'TARGET_NOT_CONFIGURED_OR_INVALID',
                     'REMOTE_TIMEOUT', 'REMOTE_COMMAND_FAILED', 'REMOTE_REPLY_INVALID'})
RECEIVER = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from ozon_mcp.diagnostic_bundle import receive_raw
print(json.dumps(receive_raw(sys.stdin.buffer.read(4097),Path(sys.argv[2])),separators=(',',':')))
'''


def _validate(message):
    if (not isinstance(message, dict) or set(message) != {'version', 'operation', 'request_id'}
            or type(message.get('version')) is not int or message['version'] != 1
            or message.get('operation') != 'collect_diagnostics'
            or not isinstance(message.get('request_id'), str)
            or str(uuid.UUID(message['request_id'])) != message['request_id']):
        raise ValueError('DIAGNOSTICS_REQUEST_INVALID')
    return message


def _json(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate key')
            result[key] = value
        return result
    return json.loads(raw, object_pairs_hook=unique,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))


def _missing(status, reason):
    return {'status': status, 'reason': reason, 'events': [], 'truncated': False, 'invalid_records': 0}


def _metadata():
    result = {'diagnostics_schema': 1, 'python': '.'.join(map(str, sys.version_info[:3])),
              'platform': sys.platform if sys.platform in ('linux', 'darwin', 'win32') else 'other'}
    hashes = {}
    for name in ('diagnostics.py', 'diagnostic_bundle.py', 'lavka_redirects.py', 'store_gate.py'):
        try:
            with (Path(__file__).parent/name).open('rb') as stream:
                raw = stream.read(256*1024+1)
            if len(raw) <= 256*1024:
                hashes[name] = hashlib.sha256(raw).hexdigest()
        except OSError:
            pass
    result['source_hashes'] = hashes
    return result


def safe_source(value):
    """Revalidate disk/remote data; don't forward unknown fields or arbitrary error text."""
    if (not isinstance(value, dict) or not isinstance(value.get('status'), str)
            or value['status'] not in STATUSES or not isinstance(value.get('events'), list)):
        raise ValueError('DIAGNOSTICS_SOURCE_INVALID')
    events = []
    invalid = value.get('invalid_records', 0)
    invalid = invalid if type(invalid) is int and 0 <= invalid <= 100000 else 0
    for row in value['events'][-EXPORT_EVENTS:]:
        event = sanitize_event(row)
        if event is None:
            invalid += 1
        else:
            events.append(event)
    status = value['status']
    result = {'status': 'partial' if invalid and status == 'ok' else status, 'events': events,
              'truncated': value.get('truncated') is True or len(value['events']) > EXPORT_EVENTS,
              'invalid_records': invalid}
    reason = value.get('reason')
    if isinstance(reason, str) and reason in REASONS:
        result['reason'] = reason
    meta = value.get('metadata')
    if isinstance(meta, dict) and meta.get('diagnostics_schema') == 1:
        metadata = {'diagnostics_schema': 1}
        if isinstance(meta.get('python'), str) and re.fullmatch(r'\d{1,3}\.\d{1,3}\.\d{1,3}', meta['python']):
            metadata['python'] = meta['python']
        if meta.get('platform') in ('linux', 'darwin', 'win32', 'other'):
            metadata['platform'] = meta['platform']
        hashes = meta.get('source_hashes')
        if isinstance(hashes, dict):
            metadata['source_hashes'] = {k: v for k, v in hashes.items()
                if k in ('diagnostics.py', 'diagnostic_bundle.py', 'lavka_redirects.py', 'store_gate.py')
                and isinstance(v, str) and re.fullmatch('[0-9a-f]{64}', v)}
        result['metadata'] = metadata
    return result


def _local(root=None):
    data = read_log(root)
    data['metadata'] = _metadata()
    return safe_source(data)


def receive_raw(raw, config_dir):
    """Receiver executed on the MCP host as the configured user, with a fixed root."""
    if not isinstance(raw, bytes) or len(raw) > 4096:
        raise ValueError('DIAGNOSTICS_REQUEST_INVALID')
    message = _validate(_json(raw))
    return {**message, 'source': _local(config_dir)}


def _target(path):
    from .session_target import load
    return load(Path(path) if path is not None else None)


def handle(message, *, config_path=None, runner=subprocess.run):
    try:
        _validate(message)
    except Exception:
        return {'version': 1, 'operation': 'collect_diagnostics', 'request_id': '',
                'ok': False, 'code': 'DIAGNOSTICS_REQUEST_INVALID', 'sources': {}}
    helper = _local()
    try:
        value = _target(config_path)
    except Exception:
        server = _missing('unavailable', 'TARGET_NOT_CONFIGURED_OR_INVALID')
    else:
        command = [value['python'], '-c', RECEIVER, value['source_dir'], value['config_dir']]
        if value.get('run_as'):
            command = ['runuser', '-u', value['run_as'], '--', *command]
        if value['transport'] == 'ssh':
            command = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                       '-o', 'ConnectTimeout=8', value['ssh_host'], shlex.join(command)]
        env = {key: v for key, v in os.environ.items() if key in ENVIRONMENT}
        try:
            result = runner(command, input=json.dumps(message).encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=20, env=env, check=False)
            if result.returncode != 0:
                server = _missing('unavailable', 'REMOTE_COMMAND_FAILED')
            else:
                if not isinstance(result.stdout, bytes) or len(result.stdout) > MAX_REPLY:
                    raise ValueError
                remote = _json(result.stdout)
                if (not isinstance(remote, dict) or set(remote) != {*message, 'source'}
                        or any(remote[k] != v for k, v in message.items()) or type(remote['version']) is not int):
                    raise ValueError
                server = safe_source(remote['source'])
        except subprocess.TimeoutExpired:
            server = _missing('timeout', 'REMOTE_TIMEOUT')
        except Exception:
            server = _missing('invalid', 'REMOTE_REPLY_INVALID')
    complete = all(x['status'] == 'ok' and not x['truncated'] for x in (helper, server))
    return {**message, 'ok': True, 'code': 'DIAGNOSTICS_COLLECTED' if complete else 'DIAGNOSTICS_PARTIAL',
            'sources': {'helper': helper, 'server': server}}
