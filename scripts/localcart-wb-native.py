#!/usr/bin/env python3
"""One bounded Native Messaging import; only the paired extension may import a store session."""
from __future__ import annotations

import importlib.util
import json
import math
import os
from pathlib import Path
import re
import struct
import sys
import tempfile
import uuid

MAX_MESSAGE = 600 * 1024
FIELDS = {'version', 'operation', 'request_id', 'context_id', 'snapshot'}


def read_exact(stream, size):
    parts = bytearray()
    while len(parts) < size:
        part = stream.read(size - len(parts))
        if not part:
            raise ValueError('WB_NATIVE_TRUNCATED')
        parts.extend(part)
    return bytes(parts)


def read_message(stream):
    length = struct.unpack('=I', read_exact(stream, 4))[0]
    if not 1 <= length <= MAX_MESSAGE:
        raise ValueError('WB_NATIVE_MESSAGE_SIZE')
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('WB_NATIVE_DUPLICATE_KEY')
            result[key] = value
        return result
    return json.loads(read_exact(stream, length), object_pairs_hook=unique,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError('WB_NATIVE_INVALID_JSON')))


def write_message(stream, message):
    raw = json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()
    stream.write(struct.pack('=I', len(raw)) + raw)
    stream.flush()


def load_sync():
    path = Path(__file__).resolve().with_name('localcart-wb-sync.py')
    spec = importlib.util.spec_from_file_location('localcart_wb_sync', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def handle(message, sync_module=None, *, config_path=None):
    result = {'version': 1, 'imported': False, 'live_verified': False}
    try:
        if isinstance(message, dict) and message.get('operation') == 'probe_store':
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.session_probe import handle as probe_store
            return probe_store(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') == 'collect_diagnostics':
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.diagnostic_bundle import handle as collect_diagnostics
            return collect_diagnostics(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') in ('reset_cooldown', 'restart_mcp'):
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.runtime_control import handle as handle_control
            return handle_control(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') in ('history_browser_bind', 'history_browser_prepare', 'history_browser_import', 'history_browser_receipt'):
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.browser_history import handle as handle_browser_history
            return handle_browser_history(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') in ('catalog_guard_reserve', 'catalog_guard_import', 'catalog_guard_reconcile'):
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.catalog_guard import handle as handle_catalog_guard
            return handle_catalog_guard(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') in ('import_browser_catalog', 'import_wb_browser_catalog'):
            # All writers for these destinations must participate in custody.
            request_id=message.get('request_id')
            if not isinstance(request_id,str) or not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',request_id): request_id=''
            return {'version':1, 'request_id':request_id, 'imported':False,
                    'live_verified':False, 'error':'BROWSER_CATALOG_GUARD_REQUIRED'}
        if isinstance(message, dict) and message.get('operation') in ('import_browser_catalog', 'browser_catalog_receipt',
                                                                  'import_wb_browser_catalog', 'wb_browser_catalog_receipt',
                                                                  'import_kuper_browser_catalog', 'kuper_browser_catalog_receipt',
                                                                  'import_samokat_browser_catalog', 'samokat_browser_catalog_receipt',
                                                                  'import_perekrestok_browser_catalog', 'perekrestok_browser_catalog_receipt',
                                                                  'import_pyaterochka_browser_catalog', 'pyaterochka_browser_catalog_receipt',
                                                                  'import_lenta_browser_catalog', 'lenta_browser_catalog_receipt'):
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.browser_catalog import handle as import_browser_catalog
            return import_browser_catalog(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') == 'refresh_status':
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.server_refresh_status import handle as refresh_status
            return refresh_status(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') == 'browser_refresh':
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.browser_refresh import handle as refresh_browser
            return refresh_browser(message, config_path=config_path)
        if isinstance(message, dict) and message.get('operation') == 'import_store':
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
            from ozon_mcp.store_native import handle as handle_store
            return handle_store(message, config_path=config_path)
        if (not isinstance(message, dict) or set(message) != FIELDS
                or type(message['version']) is not int or message['version'] != 1
                or message['operation'] != 'import_wb'
                or not isinstance(message['request_id'], str)
                or str(uuid.UUID(message['request_id'])) != message['request_id']
                or not isinstance(message['context_id'], str)
                or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,31}', message['context_id'])):
            raise ValueError('WB_NATIVE_INVALID_REQUEST')
        result.update(request_id=message['request_id'], context_id=message['context_id'])
        # Correlate a confirmed PRE-dispatch rejection too. Otherwise Chrome's
        # receipt validator calls it unknown and permanently blocks this job.
        captured = message['snapshot'].get('captured_at') if isinstance(message['snapshot'], dict) else None
        if type(captured) in (int, float) and math.isfinite(captured) and 0 < captured < 1e12:
            result['captured_at'] = captured
        sync = sync_module or load_sync()
        sync.normalize_capture(message['snapshot'], message['context_id'])
        result['captured_at'] = message['snapshot']['captured_at']
        raw = sync.encode(message['snapshot'])
        if len(raw) > sync.MAX_CAPTURE:
            raise ValueError('WB_NATIVE_MESSAGE_SIZE')
        # macOS exposes its default temp root through /var -> /private/var.
        # Resolve the trusted root before creating our own private directory.
        temp_root = Path(tempfile.gettempdir()).resolve(strict=True)
        with tempfile.TemporaryDirectory(prefix='localcart-wb-native-', dir=temp_root) as directory:
            path = Path(directory) / 'capture.json'
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as output:
                output.write(raw)
            result['imported'] = None  # A lost reply may follow a completed write.
            options = {'context': message['context_id']}
            if config_path is not None:
                options['config_path'] = Path(config_path)
            receipt = sync.sync_capture(path, **options)
            allowed = {'imported', 'live_verified', 'reload_strategy', 'auth_context_valid', 'error'}
            if (not isinstance(receipt, dict) or set(receipt) - allowed
                    or receipt.get('live_verified') is not False
                    or 'imported' not in receipt
                    or (receipt['imported'] is not None and type(receipt['imported']) is not bool)
                    or ('error' in receipt and (not isinstance(receipt['error'], str)
                        or not re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', receipt['error'])))
                    or ('auth_context_valid' in receipt and type(receipt['auth_context_valid']) is not bool)
                    or ('reload_strategy' in receipt and receipt['reload_strategy'] != 'new_reader_per_request')):
                raise ValueError('WB_NATIVE_INVALID_RECEIPT')
            if 'error' not in receipt and receipt != {
                    'imported': True, 'live_verified': False,
                    'reload_strategy': 'new_reader_per_request', 'auth_context_valid': True}:
                raise ValueError('WB_NATIVE_INVALID_RECEIPT')
            result.update(receipt)
    except Exception as exc:
        # Both parsing and imported code can contain credentials in exception text.
        known = {'WB_NATIVE_INVALID_REQUEST', 'WB_NATIVE_MESSAGE_SIZE', 'WB_NATIVE_INVALID_RECEIPT'}
        code = str(exc)
        if code not in known:
            code = 'WB_NATIVE_INPUT_INVALID' if result['imported'] is False else 'WB_SYNC_OUTCOME_UNKNOWN'
        result['error'] = code
    return result


def serve(extension_id, origin, source, target, sync_module=None, *, config_path=None):
    # Validate before reading/importing anything: origin comes from Chrome, not JSON.
    if (not re.fullmatch(r'[a-p]{32}', extension_id)
            or origin != f'chrome-extension://{extension_id}/'):
        write_message(target, {'version': 1, 'imported': False, 'live_verified': False,
                               'error': 'WB_NATIVE_ORIGIN_DENIED'})
        return 2
    message = None
    try:
        message = read_message(source)
        result = handle(message, sync_module, config_path=config_path)
    except Exception:
        result = {'version': 1, 'imported': False, 'live_verified': False,
                  'error': 'WB_NATIVE_MESSAGE_INVALID'}
    # Collection is read-only; never log its own request or any raw payload.
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
        from ozon_mcp.diagnostics import native_result
        native_result(message, result)
    except Exception:
        pass
    write_message(target, result)
    return 2 if 'error' in result else 0


def main():
    # Only the trusted installed launcher supplies configuration; Chrome supplies origin.
    if len(sys.argv) == 4 and sys.argv[1] == '--extension-id':
        return serve(sys.argv[2], sys.argv[3], sys.stdin.buffer, sys.stdout.buffer)
    if (len(sys.argv) == 6 and sys.argv[1] == '--extension-id'
            and sys.argv[3] == '--target-config'):
        path = Path(sys.argv[4])
        if not path.is_absolute() or '..' in path.parts:
            return 2
        return serve(sys.argv[2], sys.argv[5], sys.stdin.buffer, sys.stdout.buffer, config_path=path)
    return 2


if __name__ == '__main__':
    raise SystemExit(main())
