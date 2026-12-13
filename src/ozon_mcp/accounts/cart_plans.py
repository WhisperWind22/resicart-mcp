"""Durable, account-bound cart plans. No checkout, automatic replay or rollback."""
from __future__ import annotations

from decimal import Decimal
import json
import re
import uuid
from .core import AccountError, canonical, digest, identifier, minor, quantity

MAX_CHANGES = 20
TTL = 300


def _table(service):
    with service.db() as db:
        db.execute('''CREATE TABLE IF NOT EXISTS cart_plans (
            id TEXT PRIMARY KEY, store TEXT, account TEXT, generation TEXT,
            context_hash TEXT, expires REAL, payload TEXT, state TEXT, result TEXT)''')


def _context(service):
    # Runtime pins the locally selected adapter config; credentials are separately
    # generation-bound. A standalone service has no implicit mutable configuration.
    return digest(getattr(service, 'context_fingerprint', {}))


def snapshot(raw):
    if not isinstance(raw, dict) or raw.get('complete') is not True:
        raise AccountError('CART_INCOMPLETE')
    rev = identifier(raw.get('cart_revision'))
    values = raw.get('items')
    if not isinstance(values, list) or len(values) > 1000:
        raise AccountError('CART_SCHEMA_INVALID')
    seen = {}
    for line in values:
        if not isinstance(line, dict): raise AccountError('CART_SCHEMA_INVALID')
        pid = identifier(line.get('product_id'))
        if pid in seen: raise AccountError('DUPLICATE_CART_LINE')
        q = quantity(line.get('quantity'))
        seen[pid] = {'product_id': pid, 'title': identifier(line.get('title'), 512),
                     'quantity': format(Decimal(q).normalize(), 'f'),
                     'unit_minor': minor(line.get('unit_minor'), nullable=True)}
        for name in ('selected', 'unavailable'):
            flag = line.get(name)
            if flag is not None and type(flag) is not bool: raise AccountError('CART_SCHEMA_INVALID')
            seen[pid][name] = flag
    return {'cart_revision': rev, 'items': [seen[k] for k in sorted(seen)], 'complete': True}


def _product(service, pid):
    service.require('catalog')
    p = service.adapter.product(pid)
    if not isinstance(p, dict) or p.get('product_id') != pid or p.get('exact_product') is not True:
        raise AccountError('PRODUCT_ID_MISMATCH')
    if p.get('available') is not True:
        raise AccountError('PRODUCT_UNAVAILABLE_OR_UNVERIFIED')
    if p.get('currency') != 'RUB': raise AccountError('UNSUPPORTED_CURRENCY')
    return {'product_id': pid, 'title': identifier(p.get('title'), 512),
            'unit_minor': minor(p.get('unit_minor'), nullable=True),
            'price_basis': identifier(p.get('price_basis', 'unknown'), 64), 'available': True}


def _changes(items):
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_CHANGES:
        raise AccountError('CART_PLAN_SIZE_LIMIT')
    seen, result = set(), []
    for item in items:
        if not isinstance(item, dict) or set(item) != {'product_id', 'quantity'}:
            raise AccountError('CART_PLAN_INPUT_INVALID')
        pid = identifier(item['product_id'])
        count = item['quantity']
        if pid in seen: raise AccountError('DUPLICATE_CART_LINE')
        if type(count) is not int or not 0 <= count <= 1000: raise AccountError('INVALID_QUANTITY')
        seen.add(pid); result.append({'product_id': pid, 'quantity': count})
    return result


def plan(service, items):
    if service.policy.get('cart_write') is not True: raise AccountError('WRITES_DISABLED')
    service.require('cart_write')
    wanted = _changes(items)
    _table(service)
    with service.operation_lock():
        with service.db() as db: service._no_unresolved(db)
        before = snapshot(service.adapter.cart())
        by_id = {i['product_id']: i for i in before['items']}
        changes = []
        for item in wanted:
            pid, count = item['product_id'], item['quantity']
            old = by_id.get(pid)
            previous = old['quantity'] if old else '0'
            if Decimal(previous) == count: continue
            product = _product(service, pid) if count else None
            changes.append({**item, 'previous_quantity': previous,
                            'title': product['title'] if product else old['title'],
                            'product_evidence': product})
        # Catch edits made in the merchant app while metadata was being read.
        if snapshot(service.adapter.cart()) != before: raise AccountError('CART_CHANGED')
        pid = uuid.uuid4().hex
        payload = {'before': before, 'changes': changes}
        encoded = canonical(payload)
        if len(encoded.encode()) > 768 * 1024: raise AccountError('CART_PLAN_SIZE_LIMIT')
        until = service.clock() + TTL
        with service.db() as db:
            db.execute('BEGIN IMMEDIATE'); service._no_unresolved(db)
            db.execute('INSERT INTO cart_plans VALUES (?,?,?,?,?,?,?,?,?)',
                       (pid, service.store, service.account, service.session_generation,
                        _context(service), until, encoded, 'prepared', canonical({'verified_changes': 0})))
        return {'plan_id': pid, 'expires_at': until, 'changes': changes,
                'preserves_other_items': True, 'mutates_merchant_cart': False, 'submitted': False,
                'note': 'Absolute quantities. Prices are observations, not a checkout total. Show this diff before applying.'}


def _load(service, db, pid):
    if not isinstance(pid, str) or not re.fullmatch('[0-9a-f]{32}', pid): raise AccountError('CART_PLAN_INVALID')
    row = db.execute('SELECT * FROM cart_plans WHERE id=? AND store=? AND account=?',
                     (pid, service.store, service.account)).fetchone()
    if row is None: raise AccountError('CART_PLAN_NOT_FOUND')
    if row['generation'] != service.session_generation: raise AccountError('SESSION_CHANGED')
    return row


def state(service, pid):
    _table(service)
    with service.db() as db: row = _load(service, db, pid)
    result = json.loads(row['result'])
    # The account journal is evidence of our calls, not the merchant's current cart.
    return {'plan_id': pid, 'state': row['state'], 'expires_at': row['expires'],
            'verified_changes': result.get('verified_changes', 0), 'result': result,
            'current_merchant_state_verified': False, 'submitted': False}


def verify_change(before, after, pid, count):
    a, b = ({i['product_id']: i for i in s['items']} for s in (before, after))
    actual = b.get(pid, {}).get('quantity', '0')
    if Decimal(actual) != count: raise AccountError('CART_WRITE_NOT_VERIFIED')
    # Never knowingly replace other positions or their checkout checkboxes. An
    # external writer can still race a server without CAS; do not claim atomicity.
    if set(a) - {pid} != set(b) - {pid}: raise AccountError('CART_CONCURRENT_CHANGE')
    for other in set(a) - {pid}:
        if any(a[other][k] != b[other][k] for k in ('quantity', 'selected')):
            raise AccountError('CART_CONCURRENT_CHANGE')
    if pid in a and pid in b and a[pid]['selected'] != b[pid]['selected']:
        raise AccountError('CART_SELECTION_CHANGED')


def apply(service, pid):
    if service.policy.get('cart_write') is not True: raise AccountError('WRITES_DISABLED')
    service.require('cart_write')
    _table(service)
    with service.operation_lock():
        with service.db() as db:
            row = _load(service, db, pid)
            if row['state'] == 'applied':
                return {**json.loads(row['result']), 'replayed': True}
            if row['state'] in ('applying', 'unknown'):
                raise AccountError('CART_PLAN_OUTCOME_UNKNOWN')
            if row['state'] != 'prepared': raise AccountError('CART_PLAN_NOT_APPLICABLE')
            service._no_unresolved(db)
            if row['context_hash'] != _context(service): raise AccountError('CART_PLAN_CONTEXT_CHANGED')
            if service.clock() >= row['expires']: raise AccountError('CART_PLAN_EXPIRED')
            payload = json.loads(row['payload'])
        current = snapshot(service.adapter.cart())
        if current != payload['before']: raise AccountError('CART_CHANGED')
        for change in payload['changes']:
            if change['quantity'] and _product(service, change['product_id']) != change['product_evidence']:
                raise AccountError('CART_PLAN_PRODUCT_CHANGED')
        if snapshot(service.adapter.cart()) != current: raise AccountError('CART_CHANGED')
        if service.clock() >= row['expires']: raise AccountError('CART_PLAN_EXPIRED')
        with service.db() as db:
            db.execute('BEGIN IMMEDIATE'); service._no_unresolved(db)
            # A single operation id is durable before the first merchant mutation.
            db.execute("INSERT INTO cart_operations VALUES (?,?,?,?,?,?)",
                       (pid, service.store, service.account, service.session_generation, 'submitting', None))
            db.execute("UPDATE cart_plans SET state='applying' WHERE id=?", (pid,))
            if payload['changes']:
                db.execute("UPDATE quotes SET state='invalid' WHERE store=? AND account=? AND state IN ('prepared','approved')",
                           (service.store, service.account))
        verified = 0
        try:
            for change in payload['changes']:
                if service.clock() >= row['expires']: raise AccountError('CART_PLAN_EXPIRED')
                # Read-back is independent of the write acknowledgement. HTTP 200
                # or an optimistic {'ok': true} cannot verify the mutation.
                service.adapter.set_quantity(change['product_id'], change['quantity'], current['cart_revision'])
                after = snapshot(service.adapter.cart())
                verify_change(current, after, change['product_id'], change['quantity'])
                current = after; verified += 1
                with service.db() as db:
                    db.execute('UPDATE cart_plans SET result=? WHERE id=?',
                               (canonical({'verified_changes': verified}), pid))
            result = {'plan_id': pid, 'state': 'applied', 'verified_changes': verified,
                      'cart': current, 'submitted': False, 'replayed': False,
                      'note': 'Cart observed after changes; no order, reservation or payment. Not an atomic merchant transaction.'}
            encoded = canonical(result)
            if len(encoded.encode()) > 768 * 1024: raise AccountError('CART_RESULT_TOO_LARGE')
        except Exception:
            with service.db() as db:
                db.execute("UPDATE cart_operations SET state='unknown' WHERE id=?", (pid,))
                db.execute("UPDATE cart_plans SET state='unknown' WHERE id=?", (pid,))
            raise AccountError('CART_PLAN_OUTCOME_UNKNOWN') from None
        # BaseException/process death leaves 'applying' + 'submitting'; no replay.
        with service.db() as db:
            db.execute('UPDATE cart_plans SET state=?,result=? WHERE id=?', ('applied', encoded, pid))
            db.execute("UPDATE cart_operations SET state='applied' WHERE id=?", (pid,))
        return result
