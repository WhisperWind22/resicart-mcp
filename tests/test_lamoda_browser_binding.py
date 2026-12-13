"""A browser-bound Lamoda buyer cannot fall back to an unverified HTTP session."""
import time
import pytest
from ozon_mcp.accounts.core import AccountError,digest
from ozon_mcp.accounts import runtime
from ozon_mcp.store_sessions import import_snapshot,save_private
from test_account_history_tools import registered,configure,row,no_http


def bound(registered):
 mcp,root=registered;rt=configure(root,store='lamoda')
 snap=runtime.read_private(rt.config_base/'session.json')
 raw={k:snap[k]for k in runtime.FIELDS|runtime.OPTIONAL_FIELDS if k in snap}
 raw.update(browser_source='profile',incognito=False,captured_at=raw['captured_at']+0.01)
 import_snapshot(raw,root/'config')
 c=rt.configuration();c['adapter']={'history_transport':'browser_orders','buyer_fingerprint':'a'*64}
 save_private(rt.config_base/'config.json',c)
 return mcp,root,rt


def test_browser_bound_lamoda_keeps_buyer_history_after_credentials_rotation_without_http(registered,monkeypatch):
 _,root,rt=bound(registered)
 monkeypatch.setattr(runtime,'HTTP',no_http)
 rt.import_rows([row()]);before=rt.history_sessions()['current_generation']
 snap=runtime.read_private(rt.config_base/'session.json');raw={k:snap[k]for k in runtime.FIELDS|runtime.OPTIONAL_FIELDS if k in snap}
 raw['captured_at']+=1;raw['cookies'][0]['value']='new-fixture'
 import_snapshot(raw,root/'config')
 assert rt.history_sessions()['current_generation']==before
 assert len(rt.search_history()['items'])==1
 assert 'history' not in rt.capabilities()
 with pytest.raises(AccountError,match='^CAPABILITY_UNAVAILABLE$'):rt.sync_history(limit=1)


def test_status_reports_browser_mode_without_suggesting_http_sync(registered,monkeypatch):
 mcp,root,rt=bound(registered);monkeypatch.setattr(runtime,'HTTP',no_http)
 status=mcp.tools['account_history_status']('lamoda')
 assert status['configured'] and status['session_valid'] and status['browser_history_ready']
 assert status['live_history_supported'] is False and status['sync_ready'] is False
 assert status['authenticated_verified'] is False


def test_unbound_lamoda_retains_explicit_http_mode_and_session_partition(registered):
 _,root=registered;rt=configure(root,store='lamoda')
 assert 'history' in rt.capabilities()
 with rt.service()as(s,_):assert s.history_generation==s.session_generation


def test_browser_only_lamoda_is_not_ready_with_an_incognito_snapshot(registered):
 mcp,root,rt=bound(registered)
 snap=runtime.read_private(rt.config_base/'session.json')
 raw={k:snap[k]for k in runtime.FIELDS|runtime.OPTIONAL_FIELDS if k in snap}
 raw.update(browser_source='incognito',incognito=True,captured_at=raw['captured_at']+0.01)
 import_snapshot(raw,root/'config')
 assert mcp.tools['account_history_status']('lamoda')['browser_history_ready'] is False


@pytest.mark.parametrize('adapter',[{'history_transport':'browser_orders'}, {'buyer_fingerprint':'a'*64},
 {'history_transport':'other','buyer_fingerprint':'a'*64}, {'history_transport':'browser_orders','buyer_fingerprint':'invalid'}])
def test_partial_or_other_lamoda_identity_config_is_rejected(registered,adapter):
 _,root=registered;rt=configure(root,store='lamoda');c=rt.configuration();c['adapter']=adapter
 save_private(rt.config_base/'config.json',c)
 with pytest.raises(AccountError,match='^ADAPTER_CONFIG_INVALID$'):rt.configuration()
