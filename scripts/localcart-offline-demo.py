#!/usr/bin/env python3
"""Full simulated purchase flow for four stores, with an explicit outbound-network tripwire."""
import argparse
import json
from pathlib import Path
import socket
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from ozon_mcp.accounts.cli import initialize_mock
from ozon_mcp.accounts.runtime import Runtime
from ozon_mcp.accounts.core import AccountError, STORES


def deny_network(*args,**kwargs):raise RuntimeError('OFFLINE_NETWORK_FORBIDDEN')


def run(root):
    # This is a test-only process, not a setting on the production transport.
    socket.create_connection=deny_network
    socket.socket.connect=deny_network
    socket.socket.connect_ex=deny_network
    socket.getaddrinfo=deny_network
    root=Path(root).absolute();root.mkdir(mode=0o700,parents=True,exist_ok=True)
    results={}
    for store in sorted(STORES):
        # Independent per-run state; never alter user account profiles.
        with tempfile.TemporaryDirectory(prefix='scenario-',dir=root) as d:
            base=Path(d)
            initialize_mock(base/'config',store,'demo')
            r=Runtime(base/'config',base/'state',store=store,account='demo',mode='checkout',backend='mock')
            r.sync_history();cart=r.get_cart()
            r.set_quantity(cart['items'][0]['product_id'],2,cart['cart_revision'])
            quote=r.prepare()
            try:r.commit(quote['quote_id'])
            except AccountError as e:
                if str(e)!='APPROVAL_REQUIRED':raise
            else:raise AssertionError('Approval guard failed')
            # Only this isolated demo exercises approval programmatically; a real
            # MCP client never receives an approval tool.
            r.local_approve(quote['quote_id']);submitted=r.commit(quote['quote_id'])
            assert submitted==r.commit(quote['quote_id'])
            results[store]={'ok':True,'history_lines':len(r.search_history()['items']),
                            'payment_status':submitted['payment_status'],'double_submit_prevented':True}
    return {'backend':'mock','simulated':True,'network_requests':0,'real_orders_created':0,'stores':results}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--workdir',type=Path)
    a=p.parse_args()
    if a.workdir:result=run(a.workdir)
    else:
        with tempfile.TemporaryDirectory(prefix='localcart-offline-') as d:result=run(Path(d))
    print(json.dumps(result,ensure_ascii=False,indent=2))


if __name__=='__main__':main()
