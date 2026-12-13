"""Synthetic history revisions preserve evidence without changing the latest view."""
import json
import sqlite3

import pytest

from ozon_mcp.accounts.core import AccountError, AccountService, canonical
from test_account_core import Adapter, history


def service(tmp_path, *, store='lavka', account='primary', generation='a'*64, clock=lambda: 2000):
    return AccountService(tmp_path/'private', Adapter(), store=store, account=account,
                          session_generation=generation, clock=clock)


def observations(s):
    with s.db() as db:
        return [dict(r) for r in db.execute(
            'SELECT * FROM history_observations WHERE store=? AND account=? AND generation=? ORDER BY rowid',
            (s.store, s.account, s.history_generation))]


def put_legacy(s, row, source):
    with s.db() as db:
        db.execute('INSERT INTO history VALUES (?,?,?,?,?,?,?,?,?)',
                   (s.store,s.account,s.history_generation,row['order_id'],row['line_id'],
                    row['title'].casefold(),row['status'],canonical(row),source))


def test_changed_legacy_title_retains_exact_old_payload_and_source(tmp_path):
    s=service(tmp_path);old=history();new={**old,'title':'Synthetic renamed product'}
    put_legacy(s, old, 'operator_export')
    s.import_history([new],source='browser_export')
    found=observations(s)
    assert len(found)==2
    assert [(r['payload'],r['source'],r['from_existing']) for r in found]==[
        (canonical(old),'operator_export',1),(canonical(new),'browser_export',0)]
    assert all(r['recorded_at']==2000 for r in found)  # Discovery now; no invented old capture time.
    assert s.search_history(include_uncertain=True)['items']==[{**new,'source':'browser_export'}]


def test_status_updates_keep_latest_behavior_and_exact_reimports_do_not_duplicate(tmp_path):
    s=service(tmp_path);received=history();returned=history('returned')
    s.import_history([received],source='store_api')
    s.clock=lambda: 3000
    s.import_history([returned],source='store_api')
    s.clock=lambda: 4000
    s.import_history([returned],source='store_api')
    rows=observations(s)
    assert len(rows)==2 and [r['recorded_at'] for r in rows]==[2000,3000]
    assert [r['from_existing'] for r in rows]==[0,0]
    assert [json.loads(r['payload'])['status'] for r in rows]==['received','returned']
    assert not s.search_history()['items']
    assert s.search_history(include_uncertain=True)['items'][0]['status']=='returned'


def test_source_only_change_retains_provenance(tmp_path):
    s=service(tmp_path);row=history()
    s.import_history([row],source='store_api')
    s.import_history([row],source='browser_export')
    s.import_history([row],source='browser_export')
    assert {r['source'] for r in observations(s)}=={'store_api','browser_export'}
    assert len(observations(s))==2


def test_observations_are_store_account_and_generation_scoped(tmp_path):
    profiles=[service(tmp_path),service(tmp_path,store='ozon'),
              service(tmp_path,account='secondary'),service(tmp_path,generation='b'*64)]
    for index,s in enumerate(profiles):
        s.import_history([{**history(),'title':f'Synthetic profile {index}'}],source='store_api')
    for index,s in enumerate(profiles):
        rows=observations(s)
        assert len(rows)==1 and json.loads(rows[0]['payload'])['title']==f'Synthetic profile {index}'


def test_projection_and_observations_roll_back_with_parent_receipt_transaction(tmp_path):
    s=service(tmp_path);old=history();s.import_history([old],source='browser_export')
    before=observations(s)
    with pytest.raises(RuntimeError,match='synthetic receipt failure'):
        with s.db() as db:
            db.execute('BEGIN IMMEDIATE')
            s._import_history(db,[{**old,'title':'Synthetic newer title'}],source='browser_export')
            db.execute('INSERT INTO account_audit(store,account,generation,action,reference,occurred_at) VALUES (?,?,?,?,?,?)',
                       (s.store,s.account,s.history_generation,'synthetic_import','fixture',2000))
            raise RuntimeError('synthetic receipt failure')
    assert observations(s)==before
    with s.db() as db:assert db.execute('SELECT COUNT(*) FROM account_audit').fetchone()[0]==0
    assert s.search_history(include_uncertain=True)['items'][0]['title']==old['title']


def test_wb_partial_unique_replacement_preserves_both_rows_it_removes(tmp_path):
    s=service(tmp_path,store='wildberries')
    unknown={**history('unknown'),'order_id':None,'title':'Synthetic unknown order'}
    known={**history('unknown'),'title':'Synthetic older known order'}
    replacement={**known,'title':'Synthetic current order'}
    put_legacy(s,unknown,'browser_export');put_legacy(s,known,'operator_export')
    s.import_history([replacement],source='browser_export')
    rows=observations(s)
    assert len(rows)==3
    assert {(r['payload'],r['source'],r['from_existing']) for r in rows}=={
        (canonical(unknown),'browser_export',1),(canonical(known),'operator_export',1),
        (canonical(replacement),'browser_export',0)}
    assert len(s.search_history(include_uncertain=True)['items'])==1


def test_wb_unknown_order_exact_reimport_is_idempotent(tmp_path):
    s=service(tmp_path,store='wildberries');row={**history('unknown'),'order_id':None}
    s.import_history([row],source='browser_export');s.import_history([row],source='browser_export')
    assert len(observations(s))==1


@pytest.mark.parametrize('clock',[lambda:float('nan'),lambda:float('inf'),lambda:True,lambda:-1])
def test_invalid_observation_clock_does_not_write_a_projection(tmp_path,clock):
    s=service(tmp_path,clock=clock)
    with pytest.raises(AccountError,match='HISTORY_CLOCK_INVALID'):
        s.import_history([history()],source='store_api')
    assert not s.search_history(include_uncertain=True)['items']
    assert not observations(s)


def test_empty_batch_does_not_invent_an_observation_or_require_a_timestamp(tmp_path):
    s=service(tmp_path,clock=lambda:pytest.fail('no observations need a clock'))
    assert s.import_history([],source='store_api')=={'imported':0,'complete':False}
    assert not observations(s)


def test_unarchivable_legacy_row_cannot_be_silently_replaced(tmp_path):
    s=service(tmp_path);old=history();put_legacy(s,old,None)
    with pytest.raises(sqlite3.IntegrityError):
        with s.db() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT INTO account_audit(store,account,generation,action,reference,occurred_at) VALUES (?,?,?,?,?,?)',
                       (s.store,s.account,s.history_generation,'synthetic_import','fixture',2000))
            s._import_history(db,[{**old,'title':'Synthetic replacement'}],source='store_api')
    with s.db() as db:
        row=db.execute('SELECT payload,source FROM history').fetchone()
        assert row['payload']==canonical(old) and row['source'] is None
        assert db.execute('SELECT COUNT(*) FROM account_audit').fetchone()[0]==0
    assert not observations(s)
