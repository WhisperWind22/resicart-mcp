"""A real child exits during a mocked mutation; SQLite intent must survive it."""
import os
from pathlib import Path
import subprocess
import sys
import pytest
from test_account_offline_core import service


def test_actual_process_death_does_not_reenable_checkout(tmp_path):
    root=Path(__file__).parents[1]
    code='''import os,sys
from ozon_mcp.accounts.core import AccountService
class Dead:
 supports={'cart','cart_write'}
 def cart(self):return {'cart_revision':'r1'}
 def set_quantity(self,*a):os._exit(17)
s=AccountService(sys.argv[1],Dead(),store='lavka',account='primary',session_generation='a'*64,
 policy={'cart_write':True,'checkout':True,'max_total_minor':50000})
s.set_cart_quantity('fixture-sku',2,'r1')
'''
    env={**os.environ,'PYTHONPATH':str(root/'src')}
    run=subprocess.run([sys.executable,'-c',code,str(tmp_path/'private')],env=env,capture_output=True,timeout=5)
    assert run.returncode==17
    s,a=service(tmp_path)
    p=s.pending_operations();assert len(p)==1 and p[0]['state']=='submitting'
    from ozon_mcp.accounts.core import AccountError
    with pytest.raises(AccountError,match='UNRESOLVED_CART'):s.prepare_checkout()
    # The OS released the file lock when the child died. A local operator can
    # reconcile AFTER independently checking the retailer, not replay the call.
    s.resolve_local('cart',p[0]['operation_id'],'observed')
    assert s.prepare_checkout()['submitted'] is False and a.changed==0
