import copy
import pytest
from ozon_mcp.accounts.core import AccountError, AccountService
from ozon_mcp.accounts.runtime import Runtime,register_tools
from ozon_mcp.accounts.mock_backend import MockShop,PRODUCTS
from ozon_mcp.accounts.cli import initialize_mock


def runtime(tmp_path,store='lavka',mode='cart'):
    initialize_mock(tmp_path/'cfg',store,'demo')
    return Runtime(tmp_path/'cfg',tmp_path/'state',store=store,account='demo',mode=mode,backend='mock')


class MCP:
    def __init__(self):self.tools={}
    def tool(self,**kw):
        def register(fn):self.tools[fn.__name__]=(fn,kw);return fn
        return register


@pytest.mark.parametrize('store',list(PRODUCTS))
def test_registered_cart_flow_works_with_no_network(tmp_path,store,monkeypatch):
    import socket
    monkeypatch.setattr(socket.socket,'connect',lambda *a,**k:pytest.fail('network'))
    rt=runtime(tmp_path,store);m=MCP();register_tools(m,rt)
    for name in ('search_account_products','get_account_product','plan_account_cart','apply_account_cart','get_account_cart_plan'):
        assert name in m.tools, 'missing MCP tool '+name
    def call(n,*a,**kw):return m.tools[n][0](*a,**kw)
    products=call('search_account_products','Синтетичес')['items'];assert products
    pid=PRODUCTS[store][1]
    assert call('get_account_product',pid)['exact_product'] is True
    result=call('plan_account_cart',[{'product_id':pid,'quantity':2}]);plan_id=result['plan_id']
    assert result['simulated'] is True
    r=call('apply_account_cart',plan_id);assert r['state']=='applied' and r['submitted'] is False
    assert call('apply_account_cart',plan_id)['replayed'] is True
    assert call('get_account_cart_plan',plan_id)['state']=='applied'
    assert not any('submit' in n or 'approve' in n for n in m.tools)
    assert m.tools['plan_account_cart'][1]['annotations']['readOnlyHint'] is False
    assert m.tools['apply_account_cart'][1]['annotations']['idempotentHint'] is True


def test_history_mode_does_not_register_plan_apply(tmp_path):
    rt=runtime(tmp_path,mode='history');m=MCP();register_tools(m,rt)
    assert 'apply_account_cart' not in m.tools
    assert hasattr(rt,'plan_cart'), 'runtime batch method missing'
    with pytest.raises(AccountError,match='WRITES_DISABLED'):rt.plan_cart([{'product_id':'fixture-snack','quantity':2}])


def test_reorder_suggestion_excludes_cancelled_unknown_and_has_no_write(tmp_path):
    rt=runtime(tmp_path);rt.sync_history();before=rt.get_cart()
    m=MCP();register_tools(m,rt)
    assert 'suggest_repeat_purchase' in m.tools
    r=m.tools['suggest_repeat_purchase'][0]('mock-history-0')
    assert r['items']==[{'product_id':'fixture-milk','quantity':1}]
    assert r['requires_fresh_prices'] is True and rt.get_cart()==before
    cancelled=m.tools['suggest_repeat_purchase'][0]('mock-history-1')
    assert cancelled['items']==[] and cancelled['excluded_lines']>=1


def test_runtime_config_change_invalidates_plan(tmp_path):
    from ozon_mcp.store_sessions import read_private,save_private
    rt=runtime(tmp_path)
    assert hasattr(rt,'plan_cart'), 'runtime batch method missing'
    p=rt.plan_cart([{'product_id':'fixture-milk','quantity':2}])
    cfg=read_private(rt.config_base/'config.json');cfg['adapter']['depot_type']='supermarket'
    save_private(rt.config_base/'config.json',cfg)
    with pytest.raises(AccountError,match='CONTEXT_CHANGED'):rt.apply_cart_plan(p['plan_id'])


def test_optimistic_single_write_reply_without_actual_change_is_not_verified(tmp_path,monkeypatch):
    s=AccountService(tmp_path/'state',MockShop(tmp_path/'shop','lavka'),store='lavka',account='home',
                      session_generation='a'*64,policy={'cart_write':True})
    before=s.adapter.cart()
    monkeypatch.setattr(s.adapter,'set_quantity',lambda *args:{'verified':True})
    with pytest.raises(AccountError,match='CART_OUTCOME_UNKNOWN'):
        s.set_cart_quantity('fixture-milk',3,before['cart_revision'])
