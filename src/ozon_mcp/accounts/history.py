"""Bounded local purchase queries; partial source coverage never becomes complete."""
import json
import re
from .core import AccountError, digest


def page(s,query='',*,limit=50,include_uncertain=False,cursor=None):
    if (not isinstance(query,str) or len(query)>200 or type(limit) is not int or not 1<=limit<=100
            or type(include_uncertain) is not bool):raise AccountError('HISTORY_QUERY_INVALID')
    scope=digest([s.store,s.account,s.history_generation,query.casefold(),include_uncertain])[:32]
    with s.db() as db:
        base=(s.store,s.account,s.history_generation)
        if cursor is None:
            upper=db.execute('SELECT COALESCE(MAX(rowid),0) FROM history WHERE store=? AND account=? AND generation=?',base).fetchone()[0]
            before=upper+1
        else:
            match=re.fullmatch(r'([0-9]{1,16})\.([0-9]{1,16})\.([0-9a-f]{32})',cursor) if isinstance(cursor,str) else None
            if not match or match[3]!=scope:raise AccountError('HISTORY_CURSOR_INVALID')
            upper,before=int(match[1]),int(match[2])
            if not 0<before<=upper+1:raise AccountError('HISTORY_CURSOR_INVALID')
        sql='SELECT rowid,payload,source FROM history WHERE store=? AND account=? AND generation=? AND rowid<=? AND rowid<? AND instr(title_fold,?)>0'
        args=[*base,upper,before,query.casefold()]
        if not include_uncertain:sql+=" AND status='received'"
        sql+=' ORDER BY rowid DESC LIMIT ?';args.append(limit+1)
        found=db.execute(sql,args).fetchall();more=len(found)>limit;found=found[:limit]
    return {'items':[{**json.loads(r['payload']),'source':r['source']} for r in found],
            'next_cursor':f'{upper}.{found[-1]["rowid"]}.{scope}' if more else None,
            'complete':False,'basis':'all_statuses' if include_uncertain else 'received_only',
            'session_scoped':s.history_generation==s.session_generation,
            'history_scope':'session' if s.history_generation==s.session_generation else 'buyer',
            'concurrent_updates_snapshot_isolated':False}


def carry(s,previous):
    if not isinstance(previous,str) or not re.fullmatch('[0-9a-f]{64}',previous) or previous==s.history_generation:
        raise AccountError('HISTORY_GENERATION_INVALID')
    with s.db() as db:
        db.execute('BEGIN IMMEDIATE')
        source=db.execute('SELECT order_id,line_id,title_fold,status,payload,source FROM history WHERE store=? AND account=? AND generation=?',
                          (s.store,s.account,previous))
        rows=source.fetchall()
        if not rows:raise AccountError('HISTORY_PARTITION_NOT_FOUND')
        count=0
        for row in rows:
            count+=db.execute('INSERT OR IGNORE INTO history VALUES (?,?,?,?,?,?,?,?,?)',
                 (s.store,s.account,s.history_generation,*tuple(row))).rowcount
        db.execute('INSERT INTO account_audit(store,account,generation,action,reference,occurred_at) VALUES (?,?,?,?,?,?)',
                   (s.store,s.account,s.history_generation,'operator_link_history',previous,s.clock()))
    return {'carried':count,'identity_basis':'operator_assertion','remote_identity_verified':False,
            'approvals_carried':False,'complete':False}


def summary(s,limit=20):
    if type(limit) is not int or not 1<=limit<=100:raise AccountError('HISTORY_QUERY_INVALID')
    products={};orders={};count=known=unknown=unknown_orders=0
    with s.db() as db:
        for row in db.execute("SELECT payload FROM history WHERE store=? AND account=? AND generation=? AND status='received'",(s.store,s.account,s.history_generation)):
            p=json.loads(row['payload']);count+=1
            if count>100000:raise AccountError('HISTORY_SUMMARY_LIMIT')
            if p['paid_minor'] is None:unknown+=1
            else:known+=p['paid_minor']
            entry=products.setdefault(p['product_id'],{'product_id':p['product_id'],'title':p['title'],
                                                       'purchase_count':0,'unknown_order_lines':0})
            ids=orders.setdefault(p['product_id'],set())
            if p['order_id'] is None:
                unknown_orders+=1;entry['unknown_order_lines']+=1
            else:ids.add(p['order_id'])
            entry['purchase_count']=len(ids)
            if len(products)>10000:raise AccountError('HISTORY_SUMMARY_LIMIT')
    ranked=sorted(products.values(),key=lambda p:(-p['purchase_count'],p['product_id']))[:limit]
    return {'received_lines':count,'unknown_paid_lines':unknown,'unknown_order_lines':unknown_orders,
            'known_paid_minor':known,'currency':'RUB',
            'products':ranked,'basis':'received_only','complete':False,
            'note':'Purchase counts use known order IDs; unknown-order lines are separate. Counts describe saved received lines, not consumption or the complete account spend.'}
