#!/usr/bin/env python3
"""Register the WB Native Messaging host for one explicit Chrome extension ID."""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import stat
import sys

HOST = 'com.localcart.wb_session'


def safe_directory(path, home):
    # Only user-owned descendants are created; never follow a replaced browser path.
    relative = path.relative_to(home)
    current = home
    for part in relative.parts:
        current /= part
        if current.is_symlink():
            raise ValueError('NATIVE_INSTALL_SYMLINK')
        current.mkdir(mode=0o700, exist_ok=True)
        info = current.stat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError('NATIVE_INSTALL_DIRECTORY_PERMISSIONS')


def private_write(path, raw, mode):
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    except FileExistsError:
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != mode or path.read_bytes() != raw):
            raise ValueError('NATIVE_INSTALL_EXISTING_FILE') from None
        return
    with os.fdopen(fd, 'wb') as stream:
        stream.write(raw); stream.flush(); os.fsync(stream.fileno())


def install(extension_id, *, home=None, platform=None, python=None, target_config=None):
    if not re.fullmatch(r'[a-p]{32}', extension_id):
        raise ValueError('NATIVE_INSTALL_EXTENSION_ID')
    home = Path.home() if home is None else Path(home)
    if not home.is_absolute() or home.is_symlink() or '..' in home.parts:
        raise ValueError('NATIVE_INSTALL_HOME')
    platform = sys.platform if platform is None else platform
    if platform == 'darwin':
        manifests = home / 'Library/Application Support/Google/Chrome/NativeMessagingHosts'
    elif platform.startswith('linux'):
        manifests = home / '.config/google-chrome/NativeMessagingHosts'
    else:
        raise ValueError('NATIVE_INSTALL_PLATFORM')
    host_script = Path(__file__).resolve().with_name('localcart-wb-native.py')
    executable = Path(sys.executable if python is None else python).absolute()
    if not host_script.is_file() or not executable.is_file():
        raise ValueError('NATIVE_INSTALL_EXECUTABLE')
    launchers = home / '.local/share/localcart/native-host'
    safe_directory(launchers, home); safe_directory(manifests, home)
    launcher = launchers / HOST
    # Chrome appends its caller origin as one argument; never interpolate JSON here.
    arguments = [str(executable), str(host_script), '--extension-id', extension_id]
    if target_config is not None:
        target_config = Path(target_config)
        if not target_config.is_absolute() or '..' in target_config.parts:
            raise ValueError('NATIVE_INSTALL_TARGET_CONFIG')
        if any(p.is_symlink() for p in (target_config, *target_config.parents)):
            raise ValueError('NATIVE_INSTALL_TARGET_CONFIG')
        info = target_config.stat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600):
            raise ValueError('NATIVE_INSTALL_TARGET_CONFIG')
        if any((p / '.git').exists() for p in target_config.parents):
            raise ValueError('NATIVE_INSTALL_TARGET_CONFIG')
        arguments += ['--target-config', str(target_config)]
    command = shlex.join(arguments)
    content = ('#!/bin/sh\nexec ' + command + ' "$@"\n').encode()
    manifest = {'name': HOST, 'description': 'ResiCart explicit WB session import',
                'path': str(launcher), 'type': 'stdio',
                'allowed_origins': [f'chrome-extension://{extension_id}/']}
    private_write(launcher, content, 0o700)
    private_write(manifests / (HOST + '.json'), (json.dumps(manifest, indent=2) + '\n').encode(), 0o600)
    return {'installed': True, 'host': HOST, 'extension_id': extension_id}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--extension-id', required=True)
    parser.add_argument('--target-config', type=Path, help='Private local target configuration; default uses XDG configuration')
    args = parser.parse_args()
    try:
        result = install(args.extension_id, target_config=args.target_config)
    except (OSError, ValueError):
        print(json.dumps({'installed': False, 'error': 'NATIVE_INSTALL_FAILED'}))
        return 2
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
