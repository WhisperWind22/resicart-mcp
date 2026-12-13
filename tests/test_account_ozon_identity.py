"""A bound Ozon HTTP reader must not import a response for a replaced identity."""
import copy
import time
from types import SimpleNamespace
import pytest
from ozon_mcp.accounts import http
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.store_sessions import normalize_snapshot
from test_store_sessions import sample
from test_account_http import Response


@pytest.fixture
def snapshot():
 raw=sample();raw.update(context_id='primary',captured_at=time.time()-5)
 raw['cookies'][0].update(name='__Secure-user-id',value='123456789',path='/')
 return normalize_snapshot(raw)


class Session:
 def __init__(self,*,cookies,**kw):self.cookies=SimpleNamespace(jar=cookies);self.calls=[];self.closed=False;self.change=None
 def request(self,*args,**kwargs):
  self.calls.append((args,kwargs))
  if self.change is not None:
   for c in self.cookies.jar:
    if c.name=='__Secure-user-id':c.value=self.change
  return Response()
 def close(self):self.closed=True


def client(snapshot):
 return http.HTTP('ozon',snapshot,{'history_identity':'ozon_user_cookie','buyer_fingerprint':'a'*64},session_factory=Session)


@pytest.mark.parametrize('replacement',['0','999999999'])
def test_bound_response_identity_change_stops_before_read_and_latches_across_readers(snapshot,replacement):
 c=client(snapshot);c.session.change=replacement
 with pytest.raises(AccountError,match='^SESSION_IDENTITY_CHANGED$'):c.request('history')
 with pytest.raises(AccountError,match='^SESSION_IDENTITY_CHANGED$'):c.request('history')
 assert len(c.session.calls)==1 and c.session.closed
 with pytest.raises(AccountError,match='^SESSION_IDENTITY_CHANGED$'):client(snapshot)


def test_live_cookie_change_before_request_does_not_send(snapshot):
 c=client(snapshot)
 for cookie in c.session.cookies.jar:cookie.value='0'
 with pytest.raises(AccountError,match='^SESSION_IDENTITY_CHANGED$'):c.request('history')
 assert c.session.calls==[]


def test_new_real_snapshot_generation_may_create_new_reader_without_clearing_old_failure(snapshot):
 c=client(snapshot);c.session.change='0'
 with pytest.raises(AccountError):c.request('history')
 new=copy.deepcopy(snapshot);new['captured_at']+=1;new['valid_until']+=1
 other=client(new);assert other.request('history')=={'ok':True}
 with pytest.raises(AccountError,match='^SESSION_IDENTITY_CHANGED$'):client(snapshot)


def test_unchanged_bound_reader_remains_supported_and_does_not_claim_auth(snapshot):
 c=client(snapshot);assert c.request('history')=={'ok':True}
 assert len(c.session.calls)==1


def test_stream_finishing_with_changed_identity_cannot_return_history(snapshot):
 c=client(snapshot)
 class LateResponse(Response):
  def iter_content(self):
   for cookie in c.session.cookies.jar:cookie.value='0'
   yield b'{"ok":true}'
 def request(*args,**kwargs):
  c.session.calls.append((args,kwargs));return LateResponse()
 c.session.request=request
 with pytest.raises(AccountError,match='^SESSION_IDENTITY_CHANGED$'):c.request('history')
 assert len(c.session.calls)==1


@pytest.mark.parametrize('component',['ozon_http','account_http'])
def test_identity_loss_diagnostic_keeps_fixed_code_and_strips_secrets(component):
 from ozon_mcp.diagnostics import sanitize_event
 clean=sanitize_event({'timestamp_ms':1794761000000,'event':'response_refused','component':component,
  'store':'ozon','code':'SESSION_IDENTITY_CHANGED','cookie':'private-fixture','uid':'private-fixture'})
 assert clean['code']=='SESSION_IDENTITY_CHANGED'
 assert 'private-fixture' not in str(clean)
