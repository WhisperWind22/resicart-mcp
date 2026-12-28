"""Private, bounded workspace state for shopping lists and price alerts."""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import os
from pathlib import Path
import sqlite3
import stat
from uuid import uuid4

from .accounts.core import AccountError, private_directory

_SCHEMA = '''
CREATE TABLE IF NOT EXISTS list_items (
    name TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL,
    PRIMARY KEY (name, item));
CREATE TABLE IF NOT EXISTS watches (
    store TEXT NOT NULL, account TEXT NOT NULL, product_id TEXT NOT NULL,
    target_minor INTEGER, revision TEXT NOT NULL, context TEXT,
    last_minor INTEGER, checked_at TEXT,
    PRIMARY KEY (store, account, product_id));
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY NOT NULL, store TEXT NOT NULL, account TEXT NOT NULL,
    product_id TEXT NOT NULL, previous_minor INTEGER NOT NULL,
    current_minor INTEGER NOT NULL, target_minor INTEGER, observed_at TEXT NOT NULL,
    acknowledged INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (store, account, product_id) REFERENCES watches ON DELETE CASCADE);
'''
_WATCH_KEY = 'store=? AND account=? AND product_id=?'
_MAX_NOTIFICATIONS = 200


def default_root():
    return Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'localcart-personal'


def _private_file(info):
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
        raise AccountError('PRIVATE_FILE_PERMISSIONS')


class PersonalState:
    def __init__(self, root=None):
        self.root = root

    @contextmanager
    def _db(self, *, write=False):
        root = private_directory(self.root if self.root is not None else default_root())
        path = root / 'shopping.sqlite3'
        if stat.S_IMODE(root.stat().st_mode) != 0o700:
            raise AccountError('PRIVATE_DIRECTORY_PERMISSIONS')
        try:
            fd = os.open(path, os.O_RDONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        except OSError:
            raise AccountError('PRIVATE_FILE_INVALID') from None
        try:
            _private_file(os.fstat(fd))
        finally:
            os.close(fd)
        for suffix in ('-journal', '-wal', '-shm'):
            try:
                info = path.with_name(path.name + suffix).lstat()
            except FileNotFoundError:
                continue
            _private_file(info)
        with closing(sqlite3.connect(path, timeout=3)) as db:
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version == 0:
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    for statement in _SCHEMA.strip().rstrip(';').split(';'):
                        db.execute(statement)
                    db.execute('PRAGMA user_version=1')
            elif version != 1:
                raise AccountError('PERSONAL_STATE_VERSION_UNSUPPORTED')
            with db:
                if write:
                    db.execute('BEGIN IMMEDIATE')
                yield db

    @staticmethod
    def _items(db, name):
        return [dict(row) for row in db.execute('SELECT item, quantity FROM list_items WHERE name=? ORDER BY item', (name,))]

    def edit_list(self, name, item, quantity):
        with self._db(write=True) as db:
            if quantity == 0:
                db.execute('DELETE FROM list_items WHERE name=? AND item=?', (name, item))
            else:
                if db.execute('SELECT 1 FROM list_items WHERE name=? AND item=?', (name, item)).fetchone() is None:
                    size = db.execute('SELECT COUNT(*) FROM list_items WHERE name=?', (name,)).fetchone()[0]
                    if size >= 40 or (size == 0 and db.execute('SELECT COUNT(DISTINCT name) FROM list_items').fetchone()[0] >= 20):
                        raise AccountError('SHOPPING_LIST_LIMIT')
                db.execute('INSERT INTO list_items VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET quantity=excluded.quantity',
                           (name, item, quantity))
            return {'name': name, 'items': self._items(db, name)}

    def view_lists(self, name):
        with self._db() as db:
            if name is not None:
                return {'name': name, 'items': self._items(db, name)}
            return {'lists': [dict(row) for row in db.execute('SELECT name, COUNT(*) AS item_count FROM list_items GROUP BY name ORDER BY name')]}

    def delete_list(self, name):
        with self._db(write=True) as db:
            return {'name': name, 'deleted_items': db.execute('DELETE FROM list_items WHERE name=?', (name,)).rowcount}

    def set_watch(self, key, enabled, target_minor):
        with self._db(write=True) as db:
            if not enabled:
                db.execute(f'DELETE FROM watches WHERE {_WATCH_KEY}', key)
            else:
                watch = self._watch(db, key)
                if watch is None and db.execute('SELECT COUNT(*) FROM watches').fetchone()[0] >= 50:
                    raise AccountError('PRICE_WATCH_LIMIT')
                if watch is None or watch['target_minor'] != target_minor:
                    db.execute('''INSERT INTO watches (store, account, product_id, target_minor, revision)
                               VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET
                               target_minor=excluded.target_minor, revision=excluded.revision''',
                               (*key, target_minor, uuid4().hex))
        return {**dict(zip(('store', 'account', 'product_id'), key)), 'enabled': enabled,
                'target_minor': target_minor, 'currency': 'RUB'}

    def view_watches(self):
        with self._db() as db:
            return {'currency': 'RUB', 'watches': [dict(row) for row in db.execute('''
                SELECT store, account, product_id, target_minor, last_minor, checked_at
                FROM watches ORDER BY store, account, product_id''')]}

    @staticmethod
    def _watch(db, key):
        return db.execute(f'SELECT * FROM watches WHERE {_WATCH_KEY}', key).fetchone()

    def watch_revision(self, key):
        with self._db() as db:
            row = self._watch(db, key)
            if row is None:
                raise AccountError('PRICE_WATCH_NOT_FOUND')
            return row['revision']

    def record_price(self, key, revision, context, current_minor):
        with self._db(write=True) as db:
            watch = self._watch(db, key)
            if watch is None or watch['revision'] != revision:
                raise AccountError('PRICE_WATCH_CHANGED')
            previous = watch['last_minor'] if context == watch['context'] else None
            target = watch['target_minor']
            now = datetime.now(timezone.utc).isoformat(timespec='seconds')
            notification_id = None
            if previous is not None and current_minor < previous and (target is None or current_minor <= target < previous):
                if db.execute('SELECT COUNT(*) FROM notifications').fetchone()[0] >= _MAX_NOTIFICATIONS:
                    deleted = db.execute('''DELETE FROM notifications WHERE id=(SELECT id FROM notifications
                                         WHERE acknowledged=1 ORDER BY rowid LIMIT 1)''').rowcount
                    if not deleted:
                        raise AccountError('PRICE_NOTIFICATIONS_FULL')
                notification_id = uuid4().hex
                db.execute('''INSERT INTO notifications VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)''',
                           (notification_id, *key, previous, current_minor, target, now))
            db.execute(f'''UPDATE watches SET last_minor=?, checked_at=?, revision=?, context=?
                        WHERE {_WATCH_KEY}''', (current_minor, now, uuid4().hex, context, *key))
        return {'status': 'observed', 'currency': 'RUB', 'previous_minor': previous,
                'current_minor': current_minor, 'checked_at': now, 'notification_id': notification_id}

    def notifications(self, include_acknowledged, limit):
        with self._db() as db:
            rows = db.execute('''SELECT * FROM notifications WHERE ? OR acknowledged=0
                              ORDER BY rowid DESC LIMIT ?''', (include_acknowledged, limit + 1)).fetchall()
            return {'currency': 'RUB', 'notifications': [dict(row) for row in rows[:limit]], 'has_more': len(rows) > limit}

    def acknowledge(self, notification_id):
        with self._db(write=True) as db:
            if not db.execute('UPDATE notifications SET acknowledged=1 WHERE id=?', (notification_id,)).rowcount:
                raise AccountError('PRICE_NOTIFICATION_NOT_FOUND')
        return {'notification_id': notification_id, 'acknowledged': True}
