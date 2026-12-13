"""New normal-profile history versions remain bound to the paired store/account."""
import json
import pytest
from test_account_session_ssh_gateway import gateway,UUID


def request(store,version,operation='history_browser_prepare'):
 return {'version':1,'operation':operation,'request_id':UUID,'store':store,'account':'primary',
         'snapshot_version':version,'browser_source':'profile'}


@pytest.mark.parametrize('store,version',[('ozon',8),('lamoda',9)])
def test_exact_new_prepare_is_accepted_only_by_account_receiver(store,version):
 q=request(store,version);raw=json.dumps(q).encode()
 assert gateway.scoped_payload('history',raw,account_history=True)==raw
 with pytest.raises(ValueError):gateway.scoped_payload('history',raw)


@pytest.mark.parametrize('store,version',[('ozon',8),('lamoda',9)])
@pytest.mark.parametrize('change',[{'snapshot_version':7},{'snapshot_version':True},{'snapshot_version':99},
 {'browser_source':'incognito'},{'account':'home'},{'store':'wildberries'}])
def test_new_prepare_does_not_expand_other_modes_or_destinations(store,version,change):
 q=request(store,version);q.update(change)
 with pytest.raises(ValueError):gateway.scoped_payload('history',json.dumps(q).encode(),account_history=True)


@pytest.mark.parametrize('store,version',[('ozon',8),('lamoda',9)])
@pytest.mark.parametrize('change',[{}, {'version':7},{'version':8},{'version':9},{'version':99},
 {'browser_source':'incognito'},{'account':'home'}])
def test_new_import_version_cannot_cross_store_or_profile(store,version,change):
 snapshot={'store':store,'account':'primary','version':version,'browser_source':'profile'};snapshot.update(change)
 q={'version':1,'operation':'history_browser_import','request_id':UUID,'snapshot':snapshot};raw=json.dumps(q).encode()
 accepted=snapshot['version']==version and snapshot['browser_source']=='profile' and snapshot['account']=='primary'
 if accepted:assert gateway.scoped_payload('history',raw,account_history=True)==raw
 else:
  with pytest.raises(ValueError):gateway.scoped_payload('history',raw,account_history=True)


@pytest.mark.parametrize('store',['ozon','lamoda'])
def test_new_bind_accepts_only_existing_account_scope_and_fixed_receiver(store):
 q={'version':1,'operation':'history_browser_bind','request_id':UUID,'store':store,'account':'primary','buyer_fingerprint':'a'*64}
 raw=json.dumps(q).encode();assert gateway.scoped_payload('history',raw,account_history=True)==raw
 with pytest.raises(ValueError):gateway.scoped_payload('store',raw,account_history=True)
