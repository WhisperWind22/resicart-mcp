import http.client
import importlib
import json
from pathlib import Path
import threading
import pytest
from ozon_mcp.accounts.core import AccountError
from test_account_mock_backend import setup


def review_module():
    assert (Path(__file__).parents[1]/'src/ozon_mcp/accounts/review.py').exists(),'local review UI missing'
    return importlib.import_module('ozon_mcp.accounts.review')


@pytest.fixture
def running(tmp_path):
    m=review_module();runtime=setup(tmp_path);q=runtime.prepare()
    server=m.ReviewServer(runtime,q['quote_id']);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    yield server,runtime,q
    server.shutdown();server.server_close();thread.join(2)


def request(server,method,path,body=None,headers=None):
    c=http.client.HTTPConnection('127.0.0.1',server.server_port,timeout=2)
    h={'Host':server.authority,**(headers or {})}
    data=None if body is None else json.dumps(body)
    c.request(method,path,body=data,headers=h);res=c.getresponse();status=res.status;heads=dict(res.getheaders());raw=res.read();c.close()
    return status,heads,raw


def test_index_has_no_quote_or_token_and_security_headers(running):
    s,r,q=running;status,h,raw=request(s,'GET','/')
    assert status==200 and s.token.encode() not in raw and q['quote_id'].encode() not in raw
    assert h['Cache-Control']=='no-store' and h['X-Frame-Options']=='DENY'
    assert "frame-ancestors 'none'" in h['Content-Security-Policy']


def test_preview_requires_out_of_band_token(running):
    s,r,q=running
    assert request(s,'GET','/preview')[0]==403
    status,_,raw=request(s,'GET','/preview',headers={'X-LocalCart-Review':s.token})
    assert status==200 and json.loads(raw)['preview']==q['preview']
    assert json.loads(raw)['simulated'] is True
    assert b'cookies' not in raw


def test_approval_requires_origin_token_and_exact_phrase(running):
    s,r,q=running;headers={'Origin':s.origin,'X-LocalCart-Review':s.token,'Content-Type':'application/json'}
    assert request(s,'POST','/approve',{'confirmation':'wrong'},headers)[0]==400
    assert request(s,'POST','/approve',{'confirmation':q['quote_id'][-8:]},{**headers,'Origin':'https://evil.test'})[0]==403
    assert request(s,'POST','/approve',{'confirmation':q['quote_id'][-8:]},{**headers,'X-LocalCart-Review':'bad'})[0]==403
    status,_,raw=request(s,'POST','/approve',{'confirmation':q['quote_id'][-8:]},headers)
    assert status==200 and json.loads(raw)['submitted'] is False and json.loads(raw)['approved'] is True
    assert r.order_state(q['quote_id'])['state']=='approved'
    assert request(s,'POST','/approve',{'confirmation':q['quote_id'][-8:]},headers)[0]==409


def test_host_rebinding_and_methods_are_rejected(running):
    s,_,_=running
    assert request(s,'GET','/preview',headers={'X-LocalCart-Review':s.token,'Host':'evil.test'})[0]==403
    assert request(s,'POST','/submit',{},headers={'X-LocalCart-Review':s.token})[0] in (403,404)


def test_cookie_session_change_blocks_old_review(running):
    s,r,q=running
    r.local_preview=lambda _:(_ for _ in ()).throw(AccountError('SESSION_CHANGED'))
    headers={'Origin':s.origin,'X-LocalCart-Review':s.token,'Content-Type':'application/json'}
    status,_,raw=request(s,'POST','/approve',{'confirmation':q['quote_id'][-8:]},headers)
    assert status==409 and json.loads(raw)['error']=='SESSION_CHANGED'


def test_preview_change_invalidates_browser_review(running):
    s,r,q=running;original=r.local_preview
    def changed(_):
        d=original(_);d['total_minor']+=1;return d
    r.local_preview=changed
    headers={'Origin':s.origin,'X-LocalCart-Review':s.token,'Content-Type':'application/json'}
    assert request(s,'POST','/approve',{'confirmation':q['quote_id'][-8:]},headers)[0]==409
    assert r.order_state(q['quote_id'])['state']=='prepared'


def test_private_exceptions_not_echoed(running):
    s,r,q=running
    r.local_preview=lambda _:(_ for _ in ()).throw(RuntimeError('PRIVATE_ACCOUNT_SESSION'))
    status,_,raw=request(s,'GET','/preview',headers={'X-LocalCart-Review':s.token})
    assert status==409 and b'PRIVATE_ACCOUNT_SESSION' not in raw


def test_query_token_is_not_accepted(running):
    s,_,_=running
    assert request(s,'GET','/preview?token='+s.token)[0]!=200


def test_unexpected_fields_never_select_another_quote(running):
    s,r,q=running;headers={'Origin':s.origin,'X-LocalCart-Review':s.token,'Content-Type':'application/json'}
    assert request(s,'POST','/approve',{'confirmation':q['quote_id'][-8:],'quote_id':'f'*32},headers)[0]==400
    assert r.order_state(q['quote_id'])['state']=='prepared'
