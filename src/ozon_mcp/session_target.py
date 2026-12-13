"""Private deployment configuration; browser messages cannot select execution targets."""
from __future__ import annotations
import os
from pathlib import Path, PurePosixPath
import re
from .grocery import StoreError, private_json

FIELDS = {'version', 'transport', 'ssh_host', 'python', 'source_dir', 'config_dir', 'state_dir', 'run_as'}
REQUIRED = {'version', 'transport', 'python', 'source_dir', 'config_dir', 'state_dir'}


def validate(data: dict) -> dict:
    if (not isinstance(data, dict) or set(data) - FIELDS or not REQUIRED <= set(data)
            or type(data['version']) is not int or data['version'] != 1
            or data['transport'] not in ('ssh', 'local')):
        raise StoreError('SESSION_TARGET_INVALID')
    for key in ('python', 'source_dir', 'config_dir', 'state_dir'):
        value = data[key]
        if (not isinstance(value, str) or not value.startswith('/') or '\x00' in value
                or any(ord(c) < 32 for c in value) or '..' in PurePosixPath(value).parts):
            raise StoreError('SESSION_TARGET_PATH_INVALID')
    if data['transport'] == 'ssh':
        if not isinstance(data.get('ssh_host'), str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', data['ssh_host']):
            raise StoreError('INVALID_SSH_ALIAS')
    elif 'ssh_host' in data:
        raise StoreError('SESSION_TARGET_INVALID')
    if 'run_as' in data and (not isinstance(data['run_as'], str) or not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', data['run_as'])):
        raise StoreError('SESSION_TARGET_USER_INVALID')
    return dict(data)


def load(path: Path | None = None) -> dict:
    path = path or Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home() / '.config'))) / 'ozon-mcp/session-target.json'
    path = path.absolute()
    if any((p / '.git').exists() for p in (path.parent, *path.parent.parents)):
        raise StoreError('SESSION_TARGET_INSIDE_GIT')
    return validate(private_json(path, 32768))
