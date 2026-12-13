"""Persistent synthetic shop. No HTTP client, account cookies, retailer endpoints or payments.

Ozon/Lavka HTTP parsers have separate replay tests. This implements the normalized
business contract only, especially for unverified WB/Lamoda buyer operations.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import stat
from .core import AccountError, canonical, digest, private_directory, validate_quote

PRODUCTS={
 'ozon':('12345001','12345002'), 'wildberries':('23456001','23456002'),
 'lamoda':('MP000XDEMO01','MP000XDEMO02'), 'lavka':('fixture-milk','fixture-snack')}
CAPABILITIES=frozenset({'history','cart','cart_write','checkout','catalog'})


def initial(store):
    one,two=PRODUCTS[store]
    names=('Синтетическое молоко','Синтетический снек') if store=='lavka' else ('Синтетическая чёрная футболка, S','Синтетическое серое пальто, S')
    catalog={one:{'product_id':one,'title':names[0],'unit_minor':12500},
             two:{'product_id':two,'title':names[1],'unit_minor':25000}}
    history=[]
    for i,status in enumerate(('received','cancelled','unknown')):
        history.append({'order_id':f'mock-history-{i}','line_id':'line-1','product_id':one,
          'title':names[0],'quantity':'1','paid_minor':12500 if status=='received' else None,
          'currency':'RUB','status':status,'occurred_at':'2026-01-01','date_kind':'received_at' if status=='received' else 'unknown'})
    return {'fixture_version':1,'store':store,'catalog':catalog,'quantities':{one:1},'revision':1,
            'history':history,'submitted':{},'fault':None}


class MockShop:
    supports=CAPABILITIES
    def __init__(self,state_dir,store):
        self.store=store;self.path=private_directory(state_dir)/'mock-shop.sqlite3'
        try:
            fd=os.open(self.path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.close(fd)
        except FileExistsError:
            info=self.path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077:
                raise AccountError('PRIVATE_FILE_PERMISSIONS')
        with self.db() as db:
            db.execute('CREATE TABLE IF NOT EXISTS shop(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)')
            db.execute('INSERT OR IGNORE INTO shop VALUES (1,?)',(canonical(initial(store)),))

    @contextmanager
    def db(self):
        db=sqlite3.connect(self.path,timeout=3)
        try:
            with db:yield db
        finally:db.close()

    def _read(self,db):
        state=json.loads(db.execute('SELECT payload FROM shop WHERE id=1').fetchone()[0])
        if state.get('store')!=self.store or state.get('fixture_version')!=1:raise AccountError('MOCK_STATE_INVALID')
        return state

    def _write(self,db,state):db.execute('UPDATE shop SET payload=? WHERE id=1',(canonical(state),))

    def _cart(self,s):
        items=[{**s['catalog'][pid],'quantity':str(q)} for pid,q in sorted(s['quantities'].items()) if q]
        return {'cart_revision':str(s['revision']),'items':items,'complete':True,
                'total_minor':sum(i['unit_minor']*int(i['quantity']) for i in items)+ (3000 if items else 0),
                'available_for_checkout':bool(items)}

    def product(self,pid):
        with self.db() as db:p=self._read(db)['catalog'].get(pid)
        if p is None:raise AccountError('MOCK_PRODUCT_UNKNOWN')
        return {**p,'currency':'RUB','available':True,'available_for_delivery':None,
                'exact_product':True,'price_basis':'mock','conditional_prices':[]}

    def search(self,query,limit=20):
        from .catalog import search_arguments
        query,limit=search_arguments(query,limit)
        with self.db() as db:catalog=self._read(db)['catalog']
        values=[self.product(pid) for pid,p in catalog.items() if query.casefold() in p['title'].casefold()]
        return {'items':values[:limit],'complete':False,'address_verified':False,'query':query}

    def cart(self):
        with self.db() as db:return self._cart(self._read(db))

    def set_quantity(self,pid,count,revision):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE');s=self._read(db)
            if revision!=str(s['revision']):raise AccountError('CART_CHANGED')
            if pid not in s['catalog']:raise AccountError('MOCK_PRODUCT_UNKNOWN')
            if type(count) is not int or not 0<=count<=1000:raise AccountError('INVALID_QUANTITY')
            s['quantities'][pid]=count;s['revision']+=1
            lost=s['fault']=='cart_reply_lost';s['fault']=None
            self._write(db,s);result=self._cart(s)
        if lost:raise AccountError('MOCK_REPLY_LOST')
        return result

    def _preview(self,s):
        cart=self._cart(s)
        return validate_quote({'currency':'RUB','total_minor':cart['total_minor'],'cart_revision':cart['cart_revision'],
          'items':cart['items'],'checkout_verified':True,
          'destination':{'id':'mock-destination','label':'DEMO: synthetic destination, not a real address'},
          'payment':{'id':'mock-payment','label':'DEMO: no bank card, no charge'},
          'delivery':{'id':'mock-slot','label':'DEMO: simulated delivery'}})

    def preview(self):
        with self.db() as db:return self._preview(self._read(db))

    def submit(self,quote,operation_id):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE');s=self._read(db)
            if operation_id in s['submitted']:return s['submitted'][operation_id]
            if digest(quote)!=digest(self._preview(s)):raise AccountError('QUOTE_CHANGED')
            result={'order_id':'mock-'+operation_id,'payment_status':'simulated_no_charge'}
            s['submitted'][operation_id]=result
            for i,item in enumerate(quote['items']):
                s['history'].append({'order_id':result['order_id'],'line_id':str(i),
                  'product_id':item['product_id'],'title':item['title'],'quantity':item['quantity'],
                  'paid_minor':None,'currency':'RUB','status':'ordered',
                  'occurred_at':datetime.now(timezone.utc).isoformat(),'date_kind':'placed_at'})
            lost=s['fault']=='submit_reply_lost';s['fault']=None;s['quantities']={};s['revision']+=1
            self._write(db,s)
        if lost:raise AccountError('MOCK_REPLY_LOST')
        return result

    def history(self,limit=5,cursor=None):
        import re
        if type(limit) is not int or not 1<=limit<=5:raise AccountError('HISTORY_LIMIT_INVALID')
        if cursor is not None and (not isinstance(cursor,str) or not re.fullmatch(r'mock:[0-9]{1,6}',cursor)):
            raise AccountError('CURSOR_INVALID')
        offset=int(cursor.split(':')[1]) if cursor else 0
        with self.db() as db:rows=self._read(db)['history']
        if offset>len(rows):raise AccountError('CURSOR_STALE')
        return {'rows':rows[offset:offset+limit],'next_cursor':f'mock:{offset+limit}' if offset+limit<len(rows) else None,'complete':False}

    def inject_fault(self,fault):
        """Local test control only; never exposed as an MCP operation."""
        if fault not in ('submit_reply_lost','cart_reply_lost',None):raise AccountError('MOCK_FAULT_INVALID')
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE');s=self._read(db);s['fault']=fault;self._write(db,s)
