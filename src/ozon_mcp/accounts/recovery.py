"""Local-only reconciliation. No retry, no network, no implicit payment success."""
import json
import re
from .core import AccountError, canonical, identifier


def pending(s):
    result=[]
    with s.db() as db:
        for table,kind in (('quotes','checkout'),('cart_operations','cart')):
            rows=db.execute(f"SELECT id,state,generation FROM {table} WHERE store=? AND account=? AND state IN ('submitting','unknown') ORDER BY rowid DESC LIMIT 100",
                            (s.store,s.account)).fetchall()
            result.extend({'kind':kind,'operation_id':r['id'],'state':r['state'],
                           'current_session':r['generation']==s.session_generation} for r in rows)
    return result


def resolve(s,kind,operation_id,outcome,*,order_id=None):
    if kind not in ('cart','checkout') or not isinstance(operation_id,str) or not re.fullmatch('[0-9a-f]{32}',operation_id):
        raise AccountError('OPERATION_INVALID')
    if kind=='cart':
        if outcome!='observed' or order_id is not None:raise AccountError('RESOLUTION_INVALID')
        table,state,result='cart_operations','reconciled',None
    else:
        if outcome=='submitted':
            identifier(order_id)
            result=canonical({'order_id':order_id,'payment_status':'operator_reported_unknown'})
            state='submitted'
        elif outcome=='not_submitted' and order_id is None:
            state,result='resolved_not_submitted',None
        else:raise AccountError('RESOLUTION_INVALID')
        table='quotes'
    # A live writer holds this lock across its network request. Admin cannot
    # declare an in-flight request resolved and unblock a second purchase.
    with s.operation_lock(),s.db() as db:
        db.execute('BEGIN IMMEDIATE')
        row=db.execute(f'SELECT state FROM {table} WHERE id=? AND store=? AND account=?',
                       (operation_id,s.store,s.account)).fetchone()
        if row is None or row['state'] not in ('unknown','submitting'):
            raise AccountError('OPERATION_NOT_UNRESOLVED')
        db.execute(f'UPDATE {table} SET state=?,result=? WHERE id=?',(state,result,operation_id))
        db.execute("UPDATE quotes SET state='invalid' WHERE store=? AND account=? AND state IN ('prepared','approved')",(s.store,s.account))
        db.execute('INSERT INTO account_audit(store,account,generation,action,reference,occurred_at) VALUES (?,?,?,?,?,?)',
                   (s.store,s.account,s.session_generation,'operator_resolve_'+kind+'_'+outcome,operation_id,s.clock()))
    return {'resolved':True,'operation_id':operation_id,'state':state,'network_request_sent':False}


def order_state(s,quote_id):
    with s.db() as db:
        row=s._quote(db,quote_id)
        if row['generation']!=s.session_generation:raise AccountError('SESSION_CHANGED')
        return {'quote_id':quote_id,'state':row['state'],'expires_at':row['expires'],
                'result':json.loads(row['result']) if row['result'] else None,
                'source':'local_journal','payment_verified':False,'network_request_sent':False}
