#!/usr/bin/env python3
"""Exercise registered cart tools for four synthetic stores; network is forbidden."""
from pathlib import Path
import json
import socket
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from ozon_mcp.accounts.cli import initialize_mock
from ozon_mcp.accounts.runtime import Runtime,register_tools
from ozon_mcp.accounts.mock_backend import PRODUCTS


def forbidden(*args,**kwargs):raise RuntimeError('OFFLINE_NETWORK_FORBIDDEN')


class RegisteredTools:
    """Registration/call harness, not a substitute for a real MCP SDK wire test."""
    def __init__(self):self.tools={}
    def tool(self,**annotations):
        def add(fn):self.tools[fn.__name__]=fn;return fn
        return add


def main():
    for owner,name in ((socket,'create_connection'),(socket,'getaddrinfo'),
                       (socket.socket,'connect'),(socket.socket,'connect_ex')):
        setattr(owner,name,forbidden)
    report={}
    with tempfile.TemporaryDirectory(prefix='localcart-cart-demo-') as directory:
        root=Path(directory)
        for store,pids in PRODUCTS.items():
            initialize_mock(root/'config',store,'demo')
            rt=Runtime(root/'config',root/'state',store=store,account='demo',mode='cart',backend='mock')
            m=RegisteredTools();register_tools(m,rt)
            call=lambda name,*args:m.tools[name](*args)
            assert call('search_account_products','Синтетичес')['items']
            assert call('get_account_product',pids[1])['product_id']==pids[1]
            before=call('view_account_cart')
            plan=call('plan_account_cart',[{'product_id':pids[1],'quantity':2}])
            assert call('view_account_cart')['cart_revision']==before['cart_revision']
            result=call('apply_account_cart',plan['plan_id'])
            assert result['state']=='applied' and not result['submitted']
            again=call('apply_account_cart',plan['plan_id']);assert again['replayed'] is True
            assert len(result['cart']['items'])==2
            assert not any('submit' in name or 'approve' in name for name in m.tools)
            report[store]={'ok':True,'other_items_preserved':True,'replay_did_not_write':True,
                           'backend':'mock','simulated':True,'live_verified':False}
    print(json.dumps({'network_requests':0,'real_cart_writes':0,'real_orders':0,'stores':report},indent=2))


if __name__=='__main__':main()
