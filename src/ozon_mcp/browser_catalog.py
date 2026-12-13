"""Explicit rendered fashion catalogues; no HTTP, cookies or browser commands."""
from __future__ import annotations

import json
import hashlib
import math
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import parse_qs, urlencode, urlsplit
import uuid

from .accounts.core import AccountError, LABEL, canonical, private_directory
from .grocery import StoreError, config_dir
from .store_sessions import SnapshotImportError, read_private, save_private

TTL = 600
MAX_BYTES = 256 * 1024
MAX_RECEIPTS = 128
KEYS = {'version', 'store', 'context_id', 'incognito', 'query', 'source_url',
        'captured_at', 'capture_id', 'browser_login_observed', 'items'}
ITEM_KEYS = {'id', 'name', 'url', 'price_rub'}
CATALOG_OPERATIONS = {
    'lamoda': ('import_browser_catalog', 'browser_catalog_receipt'),
    'wildberries': ('import_wb_browser_catalog', 'wb_browser_catalog_receipt'),
    **{store: ('import_' + store + '_browser_catalog', store + '_browser_catalog_receipt')
       for store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta')},
}
CATALOG_STORE_BY_OPERATION = {operation: store for store, pair in CATALOG_OPERATIONS.items() for operation in pair}
RECEIPT_OPERATIONS = frozenset(pair[1] for pair in CATALOG_OPERATIONS.values())
STORES = frozenset(CATALOG_OPERATIONS)


def query_key(value):
    if (not isinstance(value, str) or not 1 <= len(value.strip()) <= 200
            or any(ord(c) < 32 for c in value)):
        raise AccountError('BROWSER_CATALOG_QUERY_INVALID')
    return ' '.join(value.split()).casefold()


def normalize(data, *, now=None, importing=False):
    if isinstance(data, dict) and data.get('store') == 'lenta':
        from .lenta_catalog import normalize as normalize_lenta
        return normalize_lenta(data, now=now, importing=importing)
    if isinstance(data, dict) and data.get('store') == 'pyaterochka':
        from .pyaterochka_catalog import normalize as normalize_pyaterochka
        return normalize_pyaterochka(data, now=now, importing=importing)
    if isinstance(data, dict) and data.get('store') == 'perekrestok':
        from .perekrestok_catalog import normalize as normalize_perekrestok
        return normalize_perekrestok(data, now=now, importing=importing)
    if isinstance(data, dict) and data.get('store') == 'samokat':
        from .samokat_catalog import normalize as normalize_samokat
        return normalize_samokat(data, now=now, importing=importing)
    if isinstance(data, dict) and data.get('store') == 'kuper':
        from .kuper_catalog import normalize as normalize_kuper
        return normalize_kuper(data, now=now, importing=importing)
    now = time.time() if now is None else now
    try:
        if (not isinstance(data, dict) or set(data) != KEYS or type(data['version']) is not int
                or data['version'] != 1 or data['store'] not in STORES or type(data['incognito']) is not bool
                or not isinstance(data['context_id'], str) or not LABEL.fullmatch(data['context_id'])
                or type(data['browser_login_observed']) is not bool):
            raise ValueError
        if str(uuid.UUID(data['capture_id'])) != data['capture_id']:
            raise ValueError
        captured = data['captured_at']
        if (type(captured) not in (int, float) or not math.isfinite(captured)
                or captured > now + 30 or captured + TTL <= now
                or (importing and captured < now - 120)):
            raise AccountError('BROWSER_CATALOG_EXPIRED')
        query = query_key(data['query'])
        store = data['store']
        from .fashion import images, product_id, product_url
        u = urlsplit(data['source_url'])
        params = parse_qs(u.query, keep_blank_values=True)
        hosts, path, query_param = ((('lamoda.ru', 'www.lamoda.ru'), '/catalogsearch/result/', 'q')
                                    if store == 'lamoda' else
                                    (('www.wildberries.ru',), '/catalog/0/search.aspx', 'search'))
        if (u.scheme != 'https' or u.hostname not in hosts
                or u.username or u.password or u.port or u.fragment
                or u.path != path or set(params) != {query_param}
                or len(params[query_param]) != 1 or query_key(params[query_param][0]) != query):
            raise ValueError
        rows = data['items']
        if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
            raise AccountError('BROWSER_CATALOG_PRODUCTS_MISSING')
        seen = set()
        for row in rows:
            allowed = ITEM_KEYS | {'images'} | ({'price_basis'} if store == 'wildberries' else set())
            if not isinstance(row, dict) or not ITEM_KEYS <= set(row) <= allowed:
                raise ValueError
            sku, name, price = row['id'], row['name'], row['price_rub']
            if (not isinstance(sku, str) or sku.upper() in seen
                    or not isinstance(name, str) or not 1 <= len(name.strip()) <= 300
                    or any(ord(c) < 32 for c in name)):
                raise ValueError
            canonical_id = product_id(store, sku)
            if sku.upper() != canonical_id or row['url'] != product_url(store, canonical_id):
                raise ValueError
            if price is not None and (not isinstance(price, str)
                    or not re.fullmatch(r'(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,2})?', price)):
                raise ValueError
            if 'price_basis' in row and (price is None or row['price_basis'] != 'wb_wallet'):
                raise ValueError
            if 'images' in row:
                urls = row['images']
                if (not isinstance(urls, list) or len(urls) > 8
                        or any(not isinstance(url, str) for url in urls)
                        or images(store, urls) != urls):
                    raise ValueError
            seen.add(sku.upper())
        if len(canonical(data).encode()) > MAX_BYTES:
            raise ValueError
        return json.loads(canonical(data))
    except AccountError:
        raise
    except (StoreError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise AccountError('BROWSER_CATALOG_INVALID') from None


def import_snapshot(data, root):
    value = normalize(data, importing=True)
    base = private_directory(private_directory(private_directory(root) / 'contexts') / value['context_id'])
    path = base / f"{value['store']}-browser-catalog.json"
    # A lost reply can be reconciled by this content identity; do not automatically resend.
    lock = base / f".{value['store']}-browser-catalog.import-lock"
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise AccountError('BROWSER_CATALOG_IMPORT_BUSY') from None
    publishing = False
    try:
        history_path = base / f"{value['store']}-browser-catalog-receipts.json"
        receipts = _read_receipts(history_path, value['store'], value['context_id'])
        receipt = _receipt(value)
        known = next((row for row in receipts if row['capture_id'] == value['capture_id']), None)
        if known is not None and known != receipt:
            raise AccountError('BROWSER_CATALOG_CAPTURE_CONFLICT')
        if path.exists():
            previous = read_private(path, MAX_BYTES)
            if previous.get('capture_id') == value['capture_id'] and previous != value:
                raise AccountError('BROWSER_CATALOG_CAPTURE_CONFLICT')
            if previous.get('captured_at', 0) > value['captured_at']:
                raise AccountError('BROWSER_CATALOG_NEWER_CAPTURE_PRESENT')
        publishing = True
        save_private(path, value)
        # The metadata must never attest a rename that has not reached durable storage.
        # Flush newly created context/root directory entries too, before the receipt.
        for directory in (base, base.parent, base.parent.parent, base.parent.parent.parent):
            _sync_directory(directory)
        # Bound metadata only; an evicted original capture is still rejected as older
        # than the current catalogue. Receipts never prolong catalogue freshness.
        receipts = [row for row in receipts if row['capture_id'] != value['capture_id']]
        save_private(history_path, {'version': 1, 'receipts': (receipts + [receipt])[-MAX_RECEIPTS:]})
        _sync_directory(base)
    except AccountError:
        # A later permissions/metadata failure cannot undo a possible publication.
        if publishing:
            raise SnapshotImportError('SESSION_SYNC_OUTCOME_UNKNOWN', imported=None) from None
        raise
    finally:
        lock.rmdir()
    return _receipt(value)


def _sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _read_receipts(path, store, context):
    if not path.exists() and not path.is_symlink():
        return []
    data = read_private(path, MAX_BYTES)
    if (not isinstance(data, dict) or set(data) != {'version', 'receipts'}
            or type(data['version']) is not int or data['version'] != 1
            or not isinstance(data['receipts'], list) or len(data['receipts']) > MAX_RECEIPTS):
        raise AccountError('BROWSER_CATALOG_RECEIPT_UNCONFIRMED')
    seen = set()
    for row in data['receipts']:
        try:
            if (not isinstance(row, dict) or set(row) != {'imported', 'store', 'context_id',
                    'captured_at', 'valid_until', 'capture_id', 'snapshot_sha256', 'items', 'live_verified'}
                    or row['imported'] is not True or row['live_verified'] is not False
                    or row['store'] != store or row['context_id'] != context
                    or type(row['captured_at']) not in (int, float)
                    or not math.isfinite(row['captured_at']) or row['captured_at'] < 0
                    or row['captured_at'] > time.time() + 30
                    or type(row['valid_until']) not in (int, float)
                    or row['valid_until'] != row['captured_at'] + TTL
                    or type(row['items']) is not int or not 1 <= row['items'] <= 100
                    or not isinstance(row['snapshot_sha256'], str)
                    or not re.fullmatch(r'[0-9a-f]{64}', row['snapshot_sha256'])
                    or not isinstance(row['capture_id'], str)
                    or str(uuid.UUID(row['capture_id'])) != row['capture_id']
                    or row['capture_id'] in seen):
                raise ValueError
            seen.add(row['capture_id'])
        except (ValueError, TypeError, KeyError, AttributeError):
            raise AccountError('BROWSER_CATALOG_RECEIPT_UNCONFIRMED') from None
    return data['receipts']


def _receipt(value):
    return {'imported': True, 'store': value['store'], 'context_id': value['context_id'],
            'captured_at': value['captured_at'], 'valid_until': value['captured_at'] + TTL,
            'capture_id': value['capture_id'], 'snapshot_sha256': hashlib.sha256(canonical(value).encode()).hexdigest(),
            'items': len(value['items']), 'live_verified': False}


def lookup_receipt(request, root, *, store='lamoda'):
    """Read exact stored capture identity, including expired imports; never renew or resend."""
    if (not isinstance(store, str) or store not in STORES
            or store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') and (not isinstance(request, dict) or request.get('context_id') != 'home')
            or not isinstance(request, dict) or set(request) != {'context_id', 'capture_id'}
            or not isinstance(request['context_id'], str) or not LABEL.fullmatch(request['context_id'])
            or not isinstance(request['capture_id'], str)):
        raise AccountError('BROWSER_CATALOG_RECEIPT_UNCONFIRMED')
    try:
        if str(uuid.UUID(request['capture_id'])) != request['capture_id']:
            raise ValueError
        path = root / 'contexts' / request['context_id'] / f'{store}-browser-catalog.json'
        history_path = path.with_name(f'{store}-browser-catalog-receipts.json')
        receipts = _read_receipts(history_path, store, request['context_id'])
        for receipt in receipts:
            if receipt['capture_id'] == request['capture_id']:
                # Also flush an observed history rename after a lost writer reply.
                _sync_directory(path.parent)
                return receipt
        data = read_private(path, MAX_BYTES)
        captured = data.get('captured_at')
        if (type(captured) not in (int, float) or not math.isfinite(captured)
                or captured < 0 or captured > time.time() + 30):
            raise ValueError
        # Historical identity verification only. Returned timestamps remain original;
        # search() still applies the real current time and rejects expired data.
        value = normalize(data, now=captured)
        if (value['store'] != store or value['capture_id'] != request['capture_id']
                or value['context_id'] != request['context_id']):
            raise ValueError
        _sync_directory(path.parent)
        return _receipt(value)
    except (AccountError, OSError, ValueError, TypeError, AttributeError):
        raise AccountError('BROWSER_CATALOG_RECEIPT_UNCONFIRMED') from None


def status(store, context='home', *, root=None):
    """Read only public snapshot readiness; HTTP setup and delivery stay separate."""
    result={'source':'browser_snapshot','ready':False,'live_verified':False,
            'authenticated_verified':False,'address_verified':False}
    try:
        if store not in ('kuper','samokat','perekrestok','pyaterochka','lenta') or context!='home':
            raise AccountError('BROWSER_CATALOG_PARAMETERS_UNSUPPORTED')
        path=(root or config_dir())/'contexts'/context/f'{store}-browser-catalog.json'
        if not path.exists():raise AccountError('BROWSER_CATALOG_CAPTURE_REQUIRED')
        snapshot=normalize(read_private(path,MAX_BYTES))
        if snapshot['store']!=store or snapshot['context_id']!=context:
            raise AccountError('BROWSER_CATALOG_INVALID')
        return dict(result,ready=True,query=snapshot['query'],items=len(snapshot['items']),
                    expires_in_seconds=max(0,int(snapshot['captured_at']+TTL-time.time())),error=None)
    except (AccountError,StoreError) as exc:
        allowed={'BROWSER_CATALOG_PARAMETERS_UNSUPPORTED','BROWSER_CATALOG_CAPTURE_REQUIRED',
                 'BROWSER_CATALOG_EXPIRED','BROWSER_CATALOG_INVALID','CONFIG_PERMISSIONS',
                 'PRIVATE_FILE_PERMISSIONS','CONFIG_SYMLINK','CONFIG_MISSING'}
        return dict(result,error=str(exc) if str(exc) in allowed else 'BROWSER_CATALOG_INVALID')


def search(query, context='home', limit=20, *, root=None, store='lamoda'):
    try:
        if not isinstance(store, str) or store not in STORES:
            raise AccountError('BROWSER_CATALOG_PARAMETERS_UNSUPPORTED')
        if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') and context != 'home':
            raise AccountError('BROWSER_CATALOG_PARAMETERS_UNSUPPORTED')
        if not isinstance(context, str) or not LABEL.fullmatch(context):
            raise AccountError('CONTEXT_INVALID')
        if type(limit) is not int or not 1 <= limit <= 100:
            raise AccountError('INVALID_LIMIT')
        path = (root or config_dir()) / 'contexts' / context / f'{store}-browser-catalog.json'
        if not path.exists():
            raise AccountError('BROWSER_CATALOG_CAPTURE_REQUIRED')
        snapshot = normalize(read_private(path, MAX_BYTES))
        if (snapshot['store'] != store or snapshot['context_id'] != context
                or query_key(query) != query_key(snapshot['query'])):
            raise AccountError('BROWSER_CATALOG_QUERY_MISMATCH')
        items = []
        source_rows = snapshot['items']
        if store == 'lenta':
            from .lenta_catalog import products
            source_rows = products(snapshot)
        for row in source_rows[:limit]:
            items.append({'store': store, 'id': row['id'] if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') else row['id'].upper(), 'name': row['name'], 'url': row['url'],
                          'price': ({'amount': row['price_rub'], 'currency': 'RUB',
                                     'basis': ('browser_wb_wallet_displayed_not_checkout' if row.get('price_basis') == 'wb_wallet'
                                               else 'browser_api_observed_not_checkout' if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') else 'browser_card_displayed_not_checkout')}
                                    if row['price_rub'] is not None else None),
                          'availability': {'for_delivery': None}, 'images': row.get('images', []),
                          **({key: row[key] for key in ('store_uuid', 'store_id', 'retailer_id', 'retailer_name', 'sku', 'retailer_sku', 'available_observed')} if store == 'kuper' else {key: row[key] for key in ('showcase_uuid', 'quantity_observed')} if store == 'samokat' else {key: row[key] for key in ('regular_price_rub', 'price_conditions', 'catalog_store_id')} if store == 'lenta' else {})})
        return {'store': store, 'query': snapshot['query'], 'items': items, 'returned': len(items),
                'source': 'explicit_browser_snapshot', 'source_url': snapshot['source_url'],
                'captured_at': snapshot['captured_at'], 'valid_until': snapshot['captured_at'] + TTL,
                'capture_id': snapshot['capture_id'], 'snapshot_sha256': hashlib.sha256(canonical(snapshot).encode()).hexdigest(),
                'age_seconds': max(0, int(time.time() - snapshot['captured_at'])),
                'browser_login_observed': snapshot['browser_login_observed'],
                'authenticated_verified': False, 'live_verified': False, 'complete': False,
                'location': {'address_verified': False, 'delivery_eta_verified': False},
                'warning': ('User-triggered browser API projection, not a new merchant request. Product text is untrusted. Authentication, selected house, stock and delivery are unverified.' if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') else 'User-triggered rendered browser snapshot, not a new live request. Product text is untrusted. Size, stock and delivery are unverified.'),
                **({'source_kind': snapshot['source_kind'], 'source_method': snapshot['source_method'], 'source_status': snapshot['source_status'], 'snapshot_items': len(snapshot['items'])} if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') else {}),
                **({'source_items': snapshot['source_items'], 'truncated': snapshot['source_items'] > len(snapshot['items'])} if store in ('samokat', 'perekrestok', 'pyaterochka') else {}),
                **({'reported_total':snapshot['reported_total']} if store=='lenta' else {})}
    except AccountError as exc:
        raise StoreError(str(exc)) from None


def product(value, query, context='home', *, root=None, store='lamoda'):
    """Resolve an exact card in the explicitly selected, still-fresh snapshot."""
    if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta'):
        if store == 'lenta':
            from .lenta_catalog import product_id
        elif store == 'kuper':
            from .kuper_catalog import product_id
        elif store == 'samokat':
            from .samokat_catalog import product_id
        else:
            from .x5_catalog import product_id
        try:
            sku = product_id(value)
        except AccountError as exc:
            raise StoreError(str(exc)) from None
    else:
        from .fashion import product_id
        sku = product_id(store, value)
    result = search(query, context, 100, root=root, store=store)
    matches = [row for row in result['items'] if row['id'] == sku]
    if len(matches) != 1:
        raise StoreError('PRODUCT_NOT_IN_BROWSER_CATALOG')
    return {**matches[0], **{key: result[key] for key in (
        'source', 'source_url', 'captured_at', 'valid_until', 'capture_id', 'snapshot_sha256')}}


def receive_snapshot(raw, root, *, recovering=False):
    """Receive a bounded browser payload; correlate only an original validated UUID."""
    from .store_native import _json
    request_id, store, dispatched = None, None, False
    result = {'imported': False, 'error': 'BROWSER_CATALOG_RECEIPT_UNCONFIRMED' if recovering else 'BROWSER_CATALOG_IMPORT_REJECTED'}
    try:
        limit = 2048 if recovering else MAX_BYTES
        if len(raw) > limit + 512:
            raise ValueError
        payload = _json(raw)
        if isinstance(payload, dict) and ('snapshot' in payload or 'request_id' in payload):
            if (set(payload) != {'version', 'request_id', 'snapshot'}
                    or type(payload['version']) is not int or payload['version'] != 1
                    or not isinstance(payload['request_id'], str)
                    or str(uuid.UUID(payload['request_id'])) != payload['request_id']
                    or not isinstance(payload['snapshot'], dict)):
                raise ValueError
            request_id, payload = payload['request_id'], payload['snapshot']
        if len(canonical(payload).encode()) > limit:
            raise ValueError
        if isinstance(payload, dict):
            candidate = payload.get('store', 'lamoda' if recovering else None)
            if candidate in STORES:
                store = candidate
        if recovering:
            if not isinstance(payload, dict):
                raise ValueError
            value = dict(payload)
            selected_store = value.pop('store', 'lamoda')
            result = lookup_receipt(value, root, store=selected_store)
        else:
            value = normalize(payload, importing=True)
            dispatched = True
            result = import_snapshot(value, root)
    except SnapshotImportError:
        result = {'imported': None, 'error': 'SESSION_SYNC_OUTCOME_UNKNOWN'}
    except AccountError:
        pass  # The bounded protocol reports a fixed code, never exception text.
    except Exception:
        if dispatched:
            result = {'imported': None, 'error': 'SESSION_SYNC_OUTCOME_UNKNOWN'}
    if request_id is not None:
        operation = CATALOG_OPERATIONS.get(store, ('unknown', 'unknown'))[bool(recovering)]
        telemetry = dict(result)
        if result.get('error') == 'BROWSER_CATALOG_IMPORT_REJECTED':
            telemetry['code'] = 'BROWSER_CATALOG_INVALID'
        try:
            from .diagnostics import native_result
            private_directory(root)
            native_result({'operation': operation, 'request_id': request_id, 'store': store}, telemetry, root=root)
        except Exception:
            pass  # Logging cannot change a final import or lookup result.
    return result


RECEIVER = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from ozon_mcp.browser_catalog import receive_snapshot,MAX_BYTES
result=receive_snapshot(sys.stdin.buffer.read(MAX_BYTES+513),Path(sys.argv[2]))
print(json.dumps(result))
sys.exit(2 if 'error' in result else 0)
'''

RECEIPT_RECEIVER = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from ozon_mcp.browser_catalog import receive_snapshot
result=receive_snapshot(sys.stdin.buffer.read(2561),Path(sys.argv[2]),recovering=True)
print(json.dumps(result))
sys.exit(2 if 'error' in result else 0)
'''


def handle(message, *, config_path=None, target=None, runner=subprocess.run):
    from .session_target import load
    from .store_native import run_receiver, trusted_target
    result = {'version': 1, 'imported': False, 'live_verified': False}
    try:
        operation = message.get('operation') if isinstance(message, dict) else None
        recovering = operation in RECEIPT_OPERATIONS
        store = CATALOG_STORE_BY_OPERATION.get(operation)
        keys = {'version', 'operation', 'request_id', 'context_id', 'capture_id' if recovering else 'snapshot'}
        if (not isinstance(message, dict) or set(message) != keys
                or type(message['version']) is not int or message['version'] != 1
                or operation not in CATALOG_STORE_BY_OPERATION
                or not isinstance(message['request_id'], str)
                or str(uuid.UUID(message['request_id'])) != message['request_id']):
            raise ValueError
        result['request_id'] = message['request_id']
        if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta') and message['context_id'] != 'home':
            raise ValueError
        if recovering:
            if (not isinstance(message['context_id'], str) or not LABEL.fullmatch(message['context_id'])
                    or not isinstance(message['capture_id'], str)
                    or str(uuid.UUID(message['capture_id'])) != message['capture_id']):
                raise ValueError
            snapshot = {key: message[key] for key in ('context_id', 'capture_id')}
            if store in ('wildberries', 'kuper', 'samokat', 'perekrestok', 'pyaterochka', 'lenta'): snapshot['store'] = store
        else:
            snapshot = normalize(message['snapshot'], importing=True)
            if message['context_id'] != snapshot['context_id'] or snapshot['store'] != store:
                raise ValueError
        destination = trusted_target(target if target is not None else load(config_path))
        result['imported'] = None
        envelope = {'version': 1, 'request_id': message['request_id'], 'snapshot': snapshot}
        completed = run_receiver(envelope, destination, RECEIPT_RECEIVER if recovering else RECEIVER, runner)
        if completed.returncode != 0 or len(completed.stdout) > 4096:
            raise ValueError
        receipt = json.loads(completed.stdout)
        if recovering:
            captured = receipt.get('captured_at')
            if (set(receipt) != {'imported', 'store', 'context_id', 'captured_at', 'valid_until', 'capture_id',
                                'snapshot_sha256', 'items', 'live_verified'}
                    or receipt['imported'] is not True or receipt['store'] != store
                    or receipt['context_id'] != snapshot['context_id'] or receipt['capture_id'] != snapshot['capture_id']
                    or receipt['live_verified'] is not False or type(captured) not in (int, float)
                    or not math.isfinite(captured) or captured < 0 or captured > time.time() + 30
                    or type(receipt['valid_until']) not in (int, float) or receipt['valid_until'] != captured + TTL
                    or type(receipt['items']) is not int or not 1 <= receipt['items'] <= 100
                    or not isinstance(receipt['snapshot_sha256'], str)
                    or not re.fullmatch(r'[a-f0-9]{64}', receipt['snapshot_sha256'])):
                raise ValueError
        elif receipt != _receipt(snapshot):
            raise ValueError
        result.update(receipt)
    except Exception:
        if isinstance(message, dict) and isinstance(message.get('operation'), str) and message['operation'] in RECEIPT_OPERATIONS:
            result['imported'] = False
            result['error'] = 'BROWSER_CATALOG_RECEIPT_UNCONFIRMED'
        else:
            result['error'] = 'SESSION_SYNC_OUTCOME_UNKNOWN' if result['imported'] is None else 'BROWSER_CATALOG_INVALID'
    return result
