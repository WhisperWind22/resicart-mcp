import importlib
import json
import time
import pytest
from test_store_sessions import sample
from ozon_mcp.store_sessions import normalize_snapshot
from ozon_mcp.accounts.core import AccountError

@pytest.fixture
def mod():
 try:return importlib.import_module('ozon_mcp.accounts.http')
 except ImportError:pytest.fail('account HTTP transport missing')

class Response:
 status_code=200
 headers={'content-type':'application/json'}
 def iter_content(self):yield b'{"ok":true}'
 def close(self):pass
class Session:
 def __init__(self,**kw):self.kw=kw;self.calls=[];self.response=Response()
 def request(self,*args,**kw):self.calls.append((args,kw));return self.response
 def close(self):pass


def test_routes_fixed_no_bank_or_arbitrary_url(mod):
 for store in ('ozon','lavka'):
  with pytest.raises(AccountError):mod.route(store,'https://evil.test')
  with pytest.raises(AccountError):mod.route(store,'order',identifier='../../private')
 for store in ('wildberries','lamoda'):
  with pytest.raises(AccountError):mod.route(store,'submit')


def test_cookies_are_safely_scoped_and_no_redirects_or_automatic_retry(mod):
 session=Session();client=mod.HTTP('ozon',normalize_snapshot(sample()),{},session_factory=lambda **kw:(setattr(session,'kw',kw),session)[1])
 result=client.request('history')
 assert result=={'ok':True} and len(session.calls)==1
 url=session.calls[0][0][1]
 assert url.startswith('https://www.ozon.ru/api/')
 args=session.calls[0][1]
 assert args['allow_redirects'] is False and args['verify'] is True and args['stream'] is True
 assert all(c.domain.lstrip('.')=='ozon.ru' for c in session.kw['cookies'])

@pytest.mark.parametrize('status,code',[(401,'SESSION_REAUTH_REQUIRED'),(403,'ACCOUNT_ACCESS_BLOCKED'),(498,'ACCOUNT_ACCESS_BLOCKED'),(429,'ACCOUNT_ACCESS_BLOCKED')])
def test_no_repeat_after_upstream_refusal(mod,status,code):
 mod.BLOCKED.clear();session=Session();session.response.status_code=status
 client=mod.HTTP('ozon',normalize_snapshot(sample()),{},session_factory=lambda **kw:session)
 with pytest.raises(AccountError,match=code):client.request('cart')
 if status!=401:
  with pytest.raises(AccountError,match='COOLDOWN'):client.request('cart')
 assert len(session.calls)==1
 mod.BLOCKED.clear()


def test_history_cursor_cannot_escape_fixed_ozon_page(mod):
 method,path,params=mod.route('ozon','history',params={'archiveOrdersStart':'123'})
 assert params['url']=='/my/orderlist?selectedTab=archive&archiveOrdersStart=123'
 with pytest.raises(AccountError):mod.route('ozon','history',params={'url':'/bank'})


def test_expired_snapshot_no_network(mod):
 s=normalize_snapshot(sample());s['valid_until']=time.time()-1
 with pytest.raises(AccountError,match='EXPIRED'):mod.HTTP('ozon',s,{},session_factory=lambda **k:pytest.fail('network'))


def test_timeout_does_not_echo_credentials(mod):
 class S(Session):
  def request(self,*a,**kw):raise TimeoutError('raw-secret-cookie')
 mod.BLOCKED.clear();c=mod.HTTP('ozon',normalize_snapshot(sample()),{},session_factory=S)
 with pytest.raises(AccountError,match='ACCOUNT_REQUEST_FAILED') as e:c.request('cart')
 assert 'raw-secret' not in str(e.value)


def test_service_info_uses_observed_position_location_shape():
    from ozon_mcp.accounts.http import route
    method,path,params=route('lavka','service',params={'position[location][0]':30.0,
        'position[location][1]':60.0,'fallbackCurrencySign':'₽','depotType':'regular'})
    assert method=='GET' and params['position[location][0]']==30.0
    with pytest.raises(AccountError):route('lavka','service',params={'position[lat]':60,'position[lon]':30,'depotType':'regular'})
