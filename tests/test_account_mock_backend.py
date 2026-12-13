"""End-to-end business contract mocks; WB/Lamoda are NOT upstream API fixtures."""
import json
import subprocess
import sys
from pathlib import Path
import pytest
from ozon_mcp.accounts import runtime,cli
from ozon_mcp.accounts.core import AccountError

STORES=['ozon','wildberries','lavka','lamoda']


def setup(tmp_path,store='lavka',mode='checkout'):
    assert hasattr(cli,'initialize_mock'), 'mock initializer missing'
    cli.initialize_mock(tmp_path/'config',store,'primary')
    return runtime.Runtime(tmp_path/'config',tmp_path/'state',store=store,account='primary',mode=mode,backend='mock')


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    import socket
    def denied(*a,**k):pytest.fail('MOCK attempted network/real HTTP')
    monkeypatch.setattr(socket,'create_connection',denied)
    monkeypatch.setattr(runtime,'HTTP',denied)


@pytest.mark.parametrize('store',STORES)
def test_four_store_sessionless_flow_persists_and_never_uses_http(tmp_path,store):
    r=setup(tmp_path,store)
    assert r.tool_capabilities()=={'history_local','history','cart','cart_write','checkout','catalog'}
    cursor=None;imported=0
    for _ in range(20):
        p=r.sync_history(1,cursor);imported+=p['imported'];cursor=p['next_cursor']
        if cursor is None:break
    assert imported>=3
    found=r.search_history();assert found['items'] and all(i['source']=='mock_fixture' for i in found['items'])
    cart=r.get_cart();pid=cart['items'][0]['product_id']
    assert r.set_quantity(pid,2,cart['cart_revision'])['items'][0]['quantity']=='2'
    q=r.prepare()
    with pytest.raises(AccountError,match='APPROVAL_REQUIRED'):r.commit(q['quote_id'])
    r.local_approve(q['quote_id']);res=r.commit(q['quote_id'])
    assert res['order_id'].startswith('mock-') and res['payment_status']=='simulated_no_charge'
    assert r.commit(q['quote_id'])==res
    again=runtime.Runtime(tmp_path/'config',tmp_path/'state',store=store,account='primary',mode='checkout',backend='mock')
    assert again.commit(q['quote_id'])==res
    assert not list((tmp_path/'config').rglob('session.json'))
    assert not list((tmp_path/'config').rglob('*cookies*'))


def test_mock_config_and_state_cannot_silently_become_live(tmp_path):
    r=setup(tmp_path)
    live=runtime.Runtime(tmp_path/'config',tmp_path/'state',store='lavka',account='primary',mode='checkout')
    with pytest.raises(AccountError):live.configuration()
    config=r.configuration();assert config['live_access'] is False and config['backend']=='mock'
    from ozon_mcp.store_sessions import save_private
    config['live_access']=True;save_private(r.config_base/'config.json',config)
    with pytest.raises(AccountError,match='MOCK_LIVE_ACCESS_DENIED'):r.configuration()


def test_mock_mode_history_never_exposes_write_tools(tmp_path):
    r=setup(tmp_path,mode='history')
    assert 'checkout' not in r.tool_capabilities() and 'cart_write' not in r.tool_capabilities()
    with pytest.raises(AccountError,match='WRITES_DISABLED'):r.set_quantity('sku',1,'revision')


def test_tool_results_announce_simulation(tmp_path):
    r=setup(tmp_path)
    class Registry:
        def __init__(self):self.tools={}
        def tool(self,**kw):
            def add(fn):self.tools[fn.__name__]=fn;return fn
            return add
    m=Registry();runtime.register_tools(m,r)
    result=m.tools['view_account_cart']()
    assert result['backend']=='mock' and result['simulated'] is True and result['live_verified'] is False
    assert not any('approve' in n or 'resolve' in n or 'carry' in n for n in m.tools)


def test_cli_offline_demo_is_repeatable_without_sdk_or_credentials(tmp_path):
    script=Path(__file__).parents[1]/'scripts/localcart-offline-demo.py'
    assert script.exists(), 'offline demo missing'
    run=subprocess.run([sys.executable,str(script),'--workdir',str(tmp_path/'demo')],capture_output=True,text=True,timeout=15)
    assert run.returncode==0,run.stderr
    result=json.loads(run.stdout)
    assert result['backend']=='mock' and result['network_requests']==0
    assert set(result['stores'])==set(STORES) and all(s['ok'] for s in result['stores'].values())
    assert result['real_orders_created']==0
