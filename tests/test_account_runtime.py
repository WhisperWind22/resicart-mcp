import copy
import importlib
import sys
import time
from pathlib import Path
import pytest

from ozon_mcp.store_sessions import import_snapshot, save_private
from ozon_mcp.accounts.core import AccountError


def runtime():
    try:return importlib.import_module('ozon_mcp.accounts.runtime')
    except ImportError:pytest.fail('Account runtime is not implemented')


def setup(tmp_path, store='lavka', mode='history', *, checkout=False):
    domain={'lavka':'.lavka.yandex.ru','ozon':'.ozon.ru','wildberries':'.wildberries.ru','lamoda':'.lamoda.ru'}[store]
    snap={'version':1,'store':store,'context_id':'primary','scope':'account','incognito':True,
          'captured_at':time.time(),'account_consent':True,'yandex_sso_consent':False,'user_agent':'Fixture',
          'cookies':[{'name':'test_cookie','value':'private-fixture','domain':domain,'path':'/',
                      'secure':True,'hostOnly':False,'httpOnly':True,'sameSite':'lax','session':True,'expires':None}]}
    root=tmp_path/'config';import_snapshot(snap, root)
    conf={'version':1,'store':store,'account':'primary','live_access':True,
          'permissions':{'cart_write':True,'checkout':checkout,'max_total_minor':100000},'adapter':{}}
    save_private(root/'accounts'/store/'primary'/'config.json',conf)
    return runtime().Runtime(root,tmp_path/'state',store=store,account='primary',mode=mode), root, conf


def history_row():
    return {'order_id':'ord-1','line_id':'line-1','product_id':'item-1','title':'Example coat',
            'quantity':'1','paid_minor':None,'currency':'RUB','status':'received',
            'occurred_at':None,'date_kind':'unknown'}


class Adapter:
    supports={'history','cart','cart_write','checkout'}
    def cart(self):return {'cart_revision':'rev1','items':[],'complete':True}
    def history(self,limit=5,cursor=None):return {'rows':[history_row()],'next_cursor':'next','complete':False}


class HTTP:
    created=[]
    def __init__(self,*args,**kwargs):self.closed=False;HTTP.created.append(self)
    def close(self):self.closed=True


def patch_network(monkeypatch):
    r=runtime();HTTP.created=[]
    monkeypatch.setattr(r,'HTTP',HTTP)
    monkeypatch.setattr(r,'make_adapter',lambda *a: Adapter())


def test_expired_snapshot_still_allows_offline_history_not_live(tmp_path,monkeypatch):
    rt,root,_=setup(tmp_path);patch_network(monkeypatch)
    rt.import_rows([history_row()])
    # Moving time beyond expiry must not rewrite the source or remove local history.
    now=time.time();monkeypatch.setattr(runtime().time,'time',lambda:now+4000)
    assert rt.search_history('coat')['items'][0]['product_id']=='item-1'
    with pytest.raises(AccountError,match='SESSION_EXPIRED'):rt.sync_history()
    assert not HTTP.created


def test_live_sync_and_transport_close(tmp_path,monkeypatch):
    rt,_,_=setup(tmp_path);patch_network(monkeypatch)
    assert rt.sync_history()['next_cursor']=='next'
    assert rt.search_history()['items'][0]['source']=='store_api'
    assert len(HTTP.created)==1 and HTTP.created[0].closed


def test_launch_mode_does_not_grant_write_scope(tmp_path,monkeypatch):
    rt,_,_=setup(tmp_path,mode='history');patch_network(monkeypatch)
    with pytest.raises(AccountError,match='WRITES_DISABLED'):rt.set_quantity('123',1,'rev1')
    with pytest.raises(AccountError,match='CHECKOUT_DISABLED'):rt.prepare()
    assert not HTTP.created


def test_unknown_schema_or_account_mismatch_is_not_ignored(tmp_path):
    rt,root,conf=setup(tmp_path)
    path=root/'accounts/lavka/primary/config.json'
    for broken in ({**conf,'unexpected':'value'},{**conf,'account':'other'},{**conf,'permissions':{'checkout':1}}):
        save_private(path,broken)
        with pytest.raises(AccountError):rt.search_history()


def test_unverified_stores_only_offer_offline_history(tmp_path):
    for store in ('wildberries',):
        rt,_,_=setup(tmp_path/store,store=store,mode='checkout',checkout=True)
        rt.import_rows([history_row()])
        assert rt.search_history()['items']
        with pytest.raises(AccountError,match='CAPABILITY_UNAVAILABLE'):rt.sync_history()
        with pytest.raises(AccountError,match='CAPABILITY_UNAVAILABLE'):rt.get_cart()
        assert rt.tool_capabilities()=={'history_local'}


def test_config_revocation_checked_per_call(tmp_path,monkeypatch):
    rt,root,conf=setup(tmp_path,mode='cart');patch_network(monkeypatch)
    conf['live_access']=False;save_private(root/'accounts/lavka/primary/config.json',conf)
    with pytest.raises(AccountError,match='LIVE_ACCESS_DISABLED'):rt.get_cart()
    assert not HTTP.created


def test_loaded_cookie_scope_cannot_escalate_to_another_store(tmp_path):
    rt,root,_=setup(tmp_path)
    from ozon_mcp.store_sessions import read_private
    p=root/'accounts/lavka/primary/session.json';s=read_private(p);s['store']='ozon';save_private(p,s)
    with pytest.raises(AccountError,match='SESSION_PROFILE_MISMATCH'):rt.get_cart()


def test_no_arbitrary_proxy_config(tmp_path,monkeypatch):
    rt,root,conf=setup(tmp_path);patch_network(monkeypatch)
    conf['adapter']['api_url']='https://evil.test';save_private(root/'accounts/lavka/primary/config.json',conf)
    with pytest.raises(AccountError,match='ADAPTER_CONFIG_INVALID'):rt.get_cart()
    assert not HTTP.created


def test_new_session_does_not_merge_other_persons_history(tmp_path):
    rt,root,_=setup(tmp_path);rt.import_rows([history_row()])
    from ozon_mcp.store_sessions import read_private
    p=root/'accounts/lavka/primary/session.json';s=read_private(p);s['cookies'][0]['value']='other-fixture';save_private(p,s)
    assert rt.search_history()['items']==[]


def test_tools_are_separated_and_no_approve_or_arbitrary_request_tool(tmp_path):
    rt,_,_=setup(tmp_path,mode='cart')
    class Capture:
        def __init__(self):self.names={}
        def tool(self,**kwargs):
            def register(fn):self.names[fn.__name__]=(fn,kwargs);return fn
            return register
    m=Capture();runtime().register_tools(m,rt)
    assert set(m.names)=={'search_purchase_history','summarize_purchase_history','sync_purchase_history','view_account_cart','set_account_cart_quantity',
                          'suggest_repeat_purchase','search_account_products','get_account_product','plan_account_cart','apply_account_cart','get_account_cart_plan'}
    assert all('approve' not in name and 'request' not in name for name in m.names)


def test_failed_cart_mutation_invalidates_prepared_quotes(tmp_path):
    from ozon_mcp.accounts.core import AccountService
    # Reuse the tested fake quote contract.
    from test_account_core import Adapter as Fake, quote
    a=Fake();svc=AccountService(tmp_path/'private',a,store='lavka',account='home',session_generation='a'*64,
        policy={'cart_write':True,'checkout':True,'max_total_minor':100000})
    prepared=svc.prepare_checkout();svc.approve_local(prepared['quote_id'])
    def fail(*args):raise TimeoutError()
    a.set_quantity=fail
    with pytest.raises(AccountError,match='CART_OUTCOME_UNKNOWN'):
        svc.set_cart_quantity('1',1,a.cart()['cart_revision'])
    # Lost mutation now leaves a durable operation requiring reconciliation.
    with pytest.raises(AccountError,match='UNRESOLVED_CART'):
        svc.commit_checkout(prepared['quote_id'])


def test_tool_error_is_sanitized_not_a_success_payload(tmp_path,monkeypatch):
    rt,_,_=setup(tmp_path)
    class Capture:
        def __init__(self):self.names={}
        def tool(self,**kwargs):
            def register(fn):self.names[fn.__name__]=fn;return fn
            return register
    m=Capture();runtime().register_tools(m,rt)
    monkeypatch.setattr(rt,'history_page',lambda *a:(_ for _ in ()).throw(RuntimeError('PRIVATE_COOKIE')))
    with pytest.raises(AccountError,match='^ACCOUNT_OPERATION_FAILED$'):
        m.names['search_purchase_history']()


def test_explicit_invalid_proxy_does_not_fall_back_direct(tmp_path,monkeypatch):
    import types
    rt,_,_=setup(tmp_path);patch_network(monkeypatch)
    def bad_proxy():raise AccountError('PROXY_INVALID')
    fake=types.ModuleType('ozon_mcp.store_proxy');fake.session_options=bad_proxy
    monkeypatch.setitem(sys.modules,'ozon_mcp.store_proxy',fake)
    monkeypatch.setenv('LOCALCART_PROXY','')
    with pytest.raises(AccountError,match='PROXY_INVALID'):rt.get_cart()
    assert not HTTP.created


def test_operator_sees_same_saved_quote_as_model(tmp_path,monkeypatch):
    from test_account_core import Adapter as Fake
    rt,_,_=setup(tmp_path,mode='checkout',checkout=True);patch_network(monkeypatch)
    monkeypatch.setattr(runtime(),'make_adapter',lambda *a:Fake())
    prepared=rt.prepare()
    assert rt.local_preview(prepared['quote_id'])==prepared['preview']
    assert rt.local_approve(prepared['quote_id'])['submitted'] is False
