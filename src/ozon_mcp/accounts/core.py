"""Private account history and durable checkout coordination; no network or browser."""
from __future__ import annotations

from contextlib import contextmanager
from decimal import Decimal, DecimalException, InvalidOperation
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import time
import uuid

STORES = frozenset({'ozon', 'wildberries', 'lavka', 'lamoda'})
HISTORY_SOURCES = frozenset({'operator_export', 'store_api', 'mock_fixture', 'browser_export'})
LABEL = re.compile(r'[a-z0-9][a-z0-9_-]{0,31}')
STATES = frozenset({'ordered', 'received', 'cancelled', 'returned', 'unknown'})
HISTORY_KEYS = {'order_id', 'line_id', 'product_id', 'title', 'quantity', 'paid_minor',
                'currency', 'status', 'occurred_at', 'date_kind'}
QUOTE_KEYS = {'currency', 'total_minor', 'cart_revision', 'destination', 'payment',
              'delivery', 'items', 'checkout_verified'}


class AccountError(ValueError):
    """Value-free error code safe to expose through MCP."""


def identifier(value, limit=128):
    if not isinstance(value, str) or not 1 <= len(value) <= limit or any(ord(c) < 32 for c in value):
        raise AccountError('INVALID_IDENTIFIER')
    return value


def minor(value, *, nullable=False):
    if value is None and nullable: return None
    if type(value) is not int or not 0 <= value <= 10**10:
        raise AccountError('INVALID_MONEY')
    return value


def money_from_rubles(value):
    if value is None: return None
    if isinstance(value, bool): raise AccountError('INVALID_MONEY')
    try:
        text = str(value)
        if len(text) > 256: raise InvalidOperation
        rubles = Decimal(text)
        # Bound before multiplying/converting: 1e1000000000 must not allocate
        # a huge integer just to discover that it exceeds the spending domain.
        if not rubles.is_finite() or not 0 <= rubles <= 10**8: raise InvalidOperation
        number = rubles * 100
        if number != number.to_integral_value(): raise InvalidOperation
        return minor(int(number))
    except (DecimalException, ValueError, OverflowError):
        raise AccountError('INVALID_MONEY') from None


def quantity(value):
    if not isinstance(value, str) or not re.fullmatch(r'(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,3})?', value):
        raise AccountError('INVALID_QUANTITY')
    if not 0 < Decimal(value) <= 1000: raise AccountError('INVALID_QUANTITY')
    return value


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def digest(value): return hashlib.sha256(canonical(value).encode()).hexdigest()


def private_directory(path):
    path = Path(path).absolute()
    if '..' in path.parts or any(p.is_symlink() for p in (path, *path.parents)):
        raise AccountError('PRIVATE_PATH_UNSAFE')
    if any((p / '.git').exists() for p in (path, *path.parents)):
        raise AccountError('PRIVATE_STATE_INSIDE_GIT')
    if not hasattr(os, 'getuid'): raise AccountError('USE_WSL_OR_POSIX')
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.stat()
    if info.st_uid != os.getuid() or not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077:
        raise AccountError('PRIVATE_DIRECTORY_PERMISSIONS')
    return path


def validate_quote(raw):
    if not isinstance(raw, dict) or set(raw) != QUOTE_KEYS:
        raise AccountError('CHECKOUT_SCHEMA_CHANGED')
    if raw['checkout_verified'] is not True: raise AccountError('CHECKOUT_UNVERIFIED')
    if raw['currency'] != 'RUB': raise AccountError('UNSUPPORTED_CURRENCY')
    minor(raw['total_minor']); identifier(raw['cart_revision'])
    for key in ('destination', 'payment', 'delivery'):
        if not isinstance(raw[key], dict) or set(raw[key]) != {'id', 'label'}:
            raise AccountError('CHECKOUT_CONTEXT_UNVERIFIED')
        identifier(raw[key]['id']); identifier(raw[key]['label'], 512)
    if not isinstance(raw['items'], list) or not 1 <= len(raw['items']) <= 100:
        raise AccountError('INVALID_CART')
    ids = set()
    for row in raw['items']:
        if not isinstance(row, dict) or set(row) != {'product_id', 'title', 'quantity', 'unit_minor'}:
            raise AccountError('INVALID_CART')
        pid=identifier(row['product_id']);identifier(row['title'],512)
        quantity(row['quantity']);minor(row['unit_minor'])
        if pid in ids: raise AccountError('DUPLICATE_CART_LINE')
        ids.add(pid)
    return json.loads(canonical(raw))


def validate_history(row, *, allow_unknown_order=False):
    if not isinstance(row, dict) or set(row) != HISTORY_KEYS:
        raise AccountError('HISTORY_SCHEMA_INVALID')
    if not (allow_unknown_order and row['order_id'] is None):identifier(row['order_id'])
    for key in ('line_id','product_id'):identifier(row[key])
    identifier(row['title'], 512)
    if row['quantity'] is not None:quantity(row['quantity'])
    minor(row['paid_minor'], nullable=True)
    if (row['currency'] != 'RUB' and not (row['currency'] is None and row['paid_minor'] is None)) or row['status'] not in STATES:
        raise AccountError('HISTORY_SCHEMA_INVALID')
    if row['date_kind'] not in {'placed_at','received_at','cancelled_at','returned_at','unknown'}:
        raise AccountError('HISTORY_SCHEMA_INVALID')
    if row['occurred_at'] is not None:
        from datetime import datetime
        if not isinstance(row['occurred_at'], str) or len(row['occurred_at']) > 40:
            raise AccountError('HISTORY_DATE_INVALID')
        try:datetime.fromisoformat(row['occurred_at'].replace('Z','+00:00'))
        except ValueError:raise AccountError('HISTORY_DATE_INVALID') from None
    return dict(row)


class AccountService:
    """One locally selected store/account/session. No privilege changes from MCP."""
    def __init__(self, state_dir, adapter, *, store, account, session_generation, history_generation=None, policy=None, clock=time.time):
        if store not in STORES or not isinstance(account, str) or not LABEL.fullmatch(account):
            raise AccountError('ACCOUNT_INVALID')
        if not isinstance(session_generation,str) or not re.fullmatch('[0-9a-f]{64}',session_generation):
            raise AccountError('SESSION_GENERATION_INVALID')
        if history_generation is not None and (not isinstance(history_generation,str) or not re.fullmatch('[0-9a-f]{64}',history_generation)):
            raise AccountError('HISTORY_GENERATION_INVALID')
        self.path=private_directory(state_dir)/'orders.sqlite3'
        self.adapter=adapter;self.store=store;self.account=account
        self.session_generation=session_generation;self._history_generation=history_generation
        self.policy=dict(policy or {});self.clock=clock
        if set(self.policy)-{'cart_write','checkout','max_total_minor'}:
            raise AccountError('POLICY_INVALID')
        for key in ('cart_write','checkout'):
            if key in self.policy and type(self.policy[key]) is not bool:raise AccountError('POLICY_INVALID')
        if 'max_total_minor' in self.policy:minor(self.policy['max_total_minor'])
        try:
            fd=os.open(self.path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.close(fd)
        except FileExistsError:
            info=self.path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode & 0o077:
                raise AccountError('PRIVATE_FILE_PERMISSIONS') from None
        with self.db() as conn:
            conn.executescript('''
            CREATE TABLE IF NOT EXISTS quotes (
              id TEXT PRIMARY KEY, store TEXT, account TEXT, generation TEXT, expires REAL,
              payload TEXT, fingerprint TEXT, state TEXT, result TEXT);
            CREATE TABLE IF NOT EXISTS history (
              store TEXT, account TEXT, generation TEXT, order_id TEXT, line_id TEXT,
              title_fold TEXT, status TEXT, payload TEXT, source TEXT,
              PRIMARY KEY(store,account,generation,order_id,line_id));
            CREATE UNIQUE INDEX IF NOT EXISTS wb_browser_history_line
              ON history(store,account,generation,line_id)
              WHERE store='wildberries' AND source='browser_export';
            CREATE TABLE IF NOT EXISTS history_observations (
              store TEXT NOT NULL, account TEXT NOT NULL, generation TEXT NOT NULL,
              observation_sha256 TEXT NOT NULL, order_id TEXT, line_id TEXT NOT NULL,
              payload TEXT NOT NULL, source TEXT NOT NULL, recorded_at REAL NOT NULL,
              from_existing INTEGER NOT NULL CHECK(from_existing IN (0,1)),
              PRIMARY KEY(store,account,generation,observation_sha256));
            CREATE TABLE IF NOT EXISTS cart_operations (
              id TEXT PRIMARY KEY, store TEXT, account TEXT, generation TEXT,
              state TEXT NOT NULL, result TEXT);
            CREATE TABLE IF NOT EXISTS account_audit (
              id INTEGER PRIMARY KEY, store TEXT, account TEXT, generation TEXT,
              action TEXT, reference TEXT, occurred_at REAL);
            ''')

    @property
    def history_generation(self):
        # Preserve legacy callers which update their session binding in place.
        return self.session_generation if self._history_generation is None else self._history_generation

    @contextmanager
    def db(self):
        conn=sqlite3.connect(self.path,timeout=3)
        conn.row_factory=sqlite3.Row
        try:
            with conn:yield conn
        finally:conn.close()

    def require(self, capability):
        if capability not in self.adapter.supports:raise AccountError('CAPABILITY_UNAVAILABLE')

    def get_cart(self):
        self.require('cart');return self.adapter.cart()

    @contextmanager
    def operation_lock(self):
        """Cross-process POSIX lock, released by the OS even after a crash."""
        import fcntl
        path=self.path.parent/'operation.lock'
        fd=os.open(path,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
        try:
            info=os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077:
                raise AccountError('PRIVATE_FILE_PERMISSIONS')
            try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError:raise AccountError('ACCOUNT_OPERATION_BUSY') from None
            yield
        finally:os.close(fd)

    def set_cart_quantity(self, product_id, count, expected_revision):
        if self.policy.get('cart_write') is not True:raise AccountError('WRITES_DISABLED')
        self.require('cart_write');identifier(product_id);identifier(expected_revision)
        if type(count) is not int or not 0 <= count <= 1000:raise AccountError('INVALID_QUANTITY')
        with self.operation_lock():
            with self.db() as conn:
                conn.execute('BEGIN IMMEDIATE');self._no_unresolved(conn)
                before=self.adapter.cart()
                if before.get('cart_revision')!=expected_revision:raise AccountError('CART_CHANGED')
                # Persist BOTH invalidation and intent before touching the store.
                conn.execute("UPDATE quotes SET state='invalid' WHERE store=? AND account=? AND state IN ('prepared','approved')",(self.store,self.account))
                oid=uuid.uuid4().hex
                conn.execute('INSERT INTO cart_operations VALUES (?,?,?,?,?,?)',
                    (oid,self.store,self.account,self.session_generation,'submitting',None))
            try:
                self.adapter.set_quantity(product_id,count,expected_revision)
                result=self.adapter.cart()
                if not isinstance(result,dict) or not isinstance(result.get('items'),list):raise AccountError('CART_WRITE_NOT_VERIFIED')
                matches=[i for i in result['items'] if isinstance(i,dict) and i.get('product_id')==product_id]
                if len(matches)>1:raise AccountError('CART_WRITE_NOT_VERIFIED')
                actual=Decimal(quantity(matches[0]['quantity'])) if matches else Decimal(0)
                if actual!=count or (not matches and result.get('complete') is not True):raise AccountError('CART_WRITE_NOT_VERIFIED')
                if before.get('complete') is True:
                    from .cart_plans import snapshot,verify_change
                    verify_change(snapshot(before),snapshot(result),product_id,count)
                result={**result,'verified':True}
                encoded=canonical(result)
                if len(encoded.encode())>512*1024:raise AccountError('CART_RESULT_TOO_LARGE')
            except Exception:
                with self.db() as conn:conn.execute("UPDATE cart_operations SET state='unknown' WHERE id=?",(oid,))
                raise AccountError('CART_OUTCOME_UNKNOWN') from None
            # BaseException/process death leaves the durable 'submitting' marker.
            with self.db() as conn:conn.execute("UPDATE cart_operations SET state='applied' WHERE id=?",(oid,))
            return {**result,'operation_id':oid}

    def _no_unresolved(self, conn):
        if conn.execute("SELECT 1 FROM cart_operations WHERE store=? AND account=? AND state IN ('submitting','unknown') LIMIT 1",(self.store,self.account)).fetchone():
            raise AccountError('UNRESOLVED_CART')
        if conn.execute("SELECT 1 FROM quotes WHERE store=? AND account=? AND state IN ('submitting','unknown') LIMIT 1",(self.store,self.account)).fetchone():
            raise AccountError('UNRESOLVED_ORDER')

    def prepare_checkout(self):
        if self.policy.get('checkout') is not True:raise AccountError('CHECKOUT_DISABLED')
        self.require('checkout')
        limit=self.policy.get('max_total_minor')
        if type(limit) is not int or limit<=0:raise AccountError('SPEND_LIMIT_NOT_CONFIGURED')
        with self.db() as conn:
            conn.execute('BEGIN IMMEDIATE');self._no_unresolved(conn)
            preview=validate_quote(self.adapter.preview())
            if preview['total_minor']>limit:raise AccountError('SPEND_LIMIT')
            qid=uuid.uuid4().hex;until=self.clock()+300
            conn.execute('INSERT INTO quotes VALUES (?,?,?,?,?,?,?,?,?)',
                (qid,self.store,self.account,self.session_generation,until,canonical(preview),digest(preview),'prepared',None))
        return {'quote_id':qid,'expires_at':until,'preview':preview,'approval_required':'local_operator',
                'submitted':False}

    def _quote(self, conn, qid):
        if not isinstance(qid,str) or not re.fullmatch('[0-9a-f]{32}',qid):raise AccountError('QUOTE_INVALID')
        row=conn.execute('SELECT * FROM quotes WHERE id=? AND store=? AND account=?',(qid,self.store,self.account)).fetchone()
        if row is None:raise AccountError('QUOTE_NOT_FOUND')
        return row

    def _fresh(self, row):
        if row['generation']!=self.session_generation:raise AccountError('SESSION_CHANGED')
        if self.clock()>=row['expires']:raise AccountError('QUOTE_EXPIRED')

    def approve_local(self, quote_id):
        """Only the local CLI may call this method; NEVER register it as an MCP tool."""
        with self.db() as conn:
            conn.execute('BEGIN IMMEDIATE');row=self._quote(conn,quote_id);self._fresh(row)
            if row['state']!='prepared':raise AccountError('QUOTE_NOT_APPROVABLE')
            conn.execute("UPDATE quotes SET state='approved' WHERE id=?",(quote_id,))

    def commit_checkout(self, quote_id):
        with self.operation_lock():
            return self._commit_checkout(quote_id)

    def _commit_checkout(self, quote_id):
        if self.policy.get('checkout') is not True:raise AccountError('CHECKOUT_DISABLED')
        self.require('checkout')
        with self.db() as conn:
            conn.execute('BEGIN IMMEDIATE');row=self._quote(conn,quote_id)
            if row['generation']!=self.session_generation:raise AccountError('SESSION_CHANGED')
            if row['state']=='submitted':return json.loads(row['result'])
            if row['state'] in ('submitting','unknown'):raise AccountError('ORDER_OUTCOME_UNKNOWN')
            self._no_unresolved(conn);self._fresh(row)
            if row['state']!='approved':raise AccountError('APPROVAL_REQUIRED')
            current=validate_quote(self.adapter.preview())
            if digest(current)!=row['fingerprint']:raise AccountError('QUOTE_CHANGED')
            if current['total_minor']>self.policy.get('max_total_minor',0):raise AccountError('SPEND_LIMIT')
            # Durable transition BEFORE network: crash/timeout must not enable retry.
            conn.execute("UPDATE quotes SET state='invalid' WHERE store=? AND account=? AND id<>? AND state IN ('prepared','approved')",(self.store,self.account,quote_id))
            conn.execute("UPDATE quotes SET state='submitting' WHERE id=?",(quote_id,))
        try:
            result=self.adapter.submit(current,quote_id)
            if not isinstance(result,dict) or set(result)-{'order_id','payment_status'}:
                raise AccountError('ORDER_RESPONSE_INVALID')
            identifier(result.get('order_id'));identifier(result.get('payment_status','unknown'),64)
            result={'order_id':result['order_id'],'payment_status':result.get('payment_status','unknown')}
        except Exception:
            with self.db() as conn:conn.execute("UPDATE quotes SET state='unknown' WHERE id=?",(quote_id,))
            raise AccountError('ORDER_OUTCOME_UNKNOWN') from None
        with self.db() as conn:
            conn.execute("UPDATE quotes SET state='submitted',result=? WHERE id=?",(canonical(result),quote_id))
        return result

    def _import_history(self, conn, rows, *, source, complete=False):
        """Insert a validated full batch inside the caller's existing transaction.

        The caller can atomically persist a browser-import receipt alongside these
        rows. This helper neither opens nor commits a transaction.
        """
        if not conn.in_transaction:raise AccountError('HISTORY_TRANSACTION_REQUIRED')
        if not isinstance(source,str) or source not in HISTORY_SOURCES or complete is not False:
            raise AccountError('HISTORY_SOURCE_INVALID')
        if not isinstance(rows,list) or len(rows)>10000:raise AccountError('HISTORY_SIZE_LIMIT')
        wb_browser=self.store=='wildberries' and source=='browser_export'
        clean=[validate_history(row,allow_unknown_order=wb_browser) for row in rows]
        identities=[row['line_id'] if wb_browser else (row['order_id'],row['line_id']) for row in clean]
        if len(set(identities))!=len(identities):raise AccountError('DUPLICATE_HISTORY_LINE')
        if not clean:return {'imported':0,'complete':False}
        recorded_at=self.clock()
        if type(recorded_at) not in (int,float) or not math.isfinite(recorded_at) or recorded_at<0:
            raise AccountError('HISTORY_CLOCK_INVALID')
        scope=(self.store,self.account,self.history_generation)
        def observe(order_id,line_id,payload,observation_source,from_existing):
            identity=digest([order_id,line_id,payload,observation_source])
            conn.execute('''INSERT INTO history_observations VALUES (?,?,?,?,?,?,?,?,?,?)
                         ON CONFLICT(store,account,generation,observation_sha256) DO NOTHING''',
                         (*scope,identity,order_id,line_id,payload,observation_source,recorded_at,int(from_existing)))
        for row in clean:
            payload=canonical(row)
            # Preserve both the primary-key and WB browser line-key victims of
            # REPLACE. Legacy discovery is recorded now, not as a past capture.
            previous=conn.execute('''SELECT order_id,line_id,payload,source FROM history
                WHERE store=? AND account=? AND generation=? AND
                ((order_id IS ? AND line_id=?) OR (? AND source='browser_export' AND line_id=?))''',
                (*scope,row['order_id'],row['line_id'],wb_browser,row['line_id'])).fetchall()
            for old in previous:
                if old['payload']!=payload or old['source']!=source:
                    observe(old['order_id'],old['line_id'],old['payload'],old['source'],True)
            observe(row['order_id'],row['line_id'],payload,source,False)
            conn.execute('INSERT OR REPLACE INTO history VALUES (?,?,?,?,?,?,?,?,?)',
                (*scope,row['order_id'],row['line_id'],row['title'].casefold(),row['status'],payload,source))
        return {'imported':len(clean),'complete':False}

    def import_history(self, rows, *, source, complete=False):
        with self.db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            return self._import_history(conn,rows,source=source,complete=complete)

    def search_history(self, query='', *, limit=50, include_uncertain=False):
        if not isinstance(query,str) or len(query)>200 or type(limit) is not int or not 1<=limit<=100:
            raise AccountError('HISTORY_QUERY_INVALID')
        if type(include_uncertain) is not bool:raise AccountError('HISTORY_QUERY_INVALID')
        sql='SELECT payload,source FROM history WHERE store=? AND account=? AND generation=? AND instr(title_fold,?)>0'
        args=[self.store,self.account,self.history_generation,query.casefold()]
        if not include_uncertain:sql+=" AND status='received'"
        sql+=' ORDER BY rowid DESC LIMIT ?';args.append(limit)
        with self.db() as conn:rows=conn.execute(sql,args).fetchall()
        return {'items':[{**json.loads(row['payload']),'source':row['source']} for row in rows],
                'complete':False,'basis':'all_statuses' if include_uncertain else 'received_only',
                'session_scoped':self.history_generation==self.session_generation,
                'history_scope':'session' if self.history_generation==self.session_generation else 'buyer'}

    def plan_cart(self, items):
        from .cart_plans import plan
        return plan(self, items)

    def apply_cart_plan(self, plan_id):
        from .cart_plans import apply
        return apply(self, plan_id)

    def cart_plan_state(self, plan_id):
        from .cart_plans import state
        return state(self, plan_id)

    def pending_operations(self):
        from .recovery import pending
        return pending(self)

    def resolve_local(self, kind, operation_id, outcome, *, order_id=None):
        from .recovery import resolve
        return resolve(self,kind,operation_id,outcome,order_id=order_id)

    def order_state(self, quote_id):
        from .recovery import order_state
        return order_state(self,quote_id)

    def history_page(self, query='', *, limit=50, include_uncertain=False, cursor=None):
        from .history import page
        return page(self,query,limit=limit,include_uncertain=include_uncertain,cursor=cursor)

    def carry_history(self, previous_generation):
        from .history import carry
        return carry(self,previous_generation)

    def purchase_summary(self, limit=20):
        from .history import summary
        return summary(self,limit)
