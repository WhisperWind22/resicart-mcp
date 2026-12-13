"""Synthetic UID continuity: a response must not silently demote a live session."""
from copy import copy
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
import time

import pytest
from ozon_mcp import address_state,http_transport as h
from test_http import FakeSession,ok,PRODUCT,REGION,CITY


def write_base(path,*,value='123456789',stamp=None):
    stamp=time.time()-1 if stamp is None else stamp
    path.write_text(json.dumps(dict(imported_at=stamp,valid_until=stamp+3600,cookies=[
        dict(name='__Secure-user-id',value=value,domain='.ozon.ru',path='/',secure=True,hostOnly=False)])))
    return hashlib.sha256(path.read_bytes()).hexdigest()


class MutatingSession(FakeSession):
    def __init__(self,value='0',**kwargs):
        super().__init__([ok(REGION),ok({'widgetStates':{}})]);self.value=value
    def request(self,*a,**kw):
        r=super().request(*a,**kw)
        c=copy(next(iter(self.cookies.jar)))
        if self.value is None:self.cookies.jar.clear()
        else:c.value=self.value;self.cookies.jar.set_cookie(c)
        r.headers['set-cookie']='__Secure-user-id='+str(self.value or '')+'; Domain=.ozon.ru; Path=/; Secure'
        return r


@pytest.fixture
def env(tmp_path,monkeypatch):
    base=tmp_path/'cookies.json';write_base(base)
    monkeypatch.setenv('OZON_EXPECT_CITY',CITY);monkeypatch.setenv('OZON_COOKIE_FILE',str(base))
    monkeypatch.setattr(address_state,'current',lambda:None)
    monkeypatch.setattr(h.time,'sleep',lambda *a:None)
    monkeypatch.setattr(h,'extract_location',lambda d:d.get('_test_location'))
    return base


@pytest.mark.parametrize('value',['0','987654321',None])
def test_response_identity_change_stops_before_addressbook_and_latches(env,value):
    session=MutatingSession(value);b=h.Browser(Path('/unused'));b._new_session=lambda:session
    with pytest.raises(h.BrowserError,match='^SESSION_IDENTITY_CHANGED'):b.fetch(h.ADDRESSBOOK_URL)
    assert len(session.calls)==1
    for action in (lambda:b.fetch(h.ADDRESSBOOK_URL),b.start):
        with pytest.raises(h.BrowserError,match='^SESSION_IDENTITY_CHANGED'):action()
    assert len(session.calls)==1


def test_same_identity_response_and_guest_base_keep_legacy_behavior(env):
    for base_value,response_value in [('123456789','123456789'),('0','0')]:
        write_base(env,value=base_value);s=MutatingSession(response_value);b=h.Browser(Path('/unused'));b._new_session=lambda:s
        assert b.fetch(PRODUCT).status==200 and len(s.calls)==2;b.close()


def test_only_new_valid_base_clears_latch_without_resetting_pacing_or_cooldown(env,monkeypatch):
    initial_hash=hashlib.sha256(env.read_bytes()).hexdigest();s=MutatingSession();b=h.Browser(Path('/unused'));b._new_session=lambda:s
    with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):b.fetch(PRODUCT)
    last=b._last_request;b._cooldown_until=time.monotonic()+300;cooldown=b._cooldown_until
    state=SimpleNamespace(base_cookie_sha256=initial_hash,document={'generation':3},cookie_path=str(env))
    monkeypatch.setattr(address_state,'current',lambda:state)
    with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):b.sync_address_state()
    assert b._last_request==last and b._cooldown_until==cooldown
    new_hash=write_base(env,stamp=time.time());state.base_cookie_sha256=new_hash
    fresh=FakeSession([ok(REGION),ok({'widgetStates':{}})]);b._new_session=lambda:fresh
    b.sync_address_state()
    assert b._last_request==last and b._cooldown_until==cooldown
    with pytest.raises(h.ChallengeFailed,match='COOLDOWN'):b.fetch(PRODUCT)
    assert fresh.calls==[]


def test_idle_recreation_cannot_erase_failed_base_identity(env):
    sessions=[]
    def factory():
        s=MutatingSession();sessions.append(s);b=h.Browser(Path('/unused'));b._new_session=lambda:s;return b
    thread=h.BrowserThread(factory)
    with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):thread.call(lambda b:b.fetch(PRODUCT))
    thread.stop()
    with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):thread.call(lambda b:b.fetch(PRODUCT))
    assert sum(len(s.calls)for s in sessions)==1


def test_expired_snapshot_still_refuses_without_identity_recovery(env):
    write_base(env,stamp=time.time()-4000);s=MutatingSession();b=h.Browser(Path('/unused'));b._new_session=lambda:s
    with pytest.raises(h.BrowserError,match='SESSION_EXPIRED'):b.fetch(PRODUCT)
    assert s.calls==[]


@pytest.mark.parametrize('change',[{'value':'987654321'},{'value':'0'},{'secure':False},
    {'path':'/api'},{'domain_specified':False},{'expires':1}])
def test_reusable_identity_guard_refuses_changed_root_namespace(env,change):
    cookies=h.load_cookies(env);expected=h.ozon_root_identity(cookies);c=copy(cookies[0])
    for k,v in change.items():setattr(c,k,v)
    with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):h.require_ozon_identity([c],expected)


def test_reusable_guard_refuses_ambiguous_domain_and_path_shadowing(env):
    cookies=h.load_cookies(env);expected=h.ozon_root_identity(cookies)
    for change in ({'domain':'www.ozon.ru'},{'path':'/api'}):
        c=copy(cookies[0])
        for k,v in change.items():setattr(c,k,v)
        with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):h.require_ozon_identity([*cookies,c],expected)


def test_malformed_new_base_cannot_release_an_identity_latch(env):
    s=MutatingSession();b=h.Browser(Path('/unused'));b._new_session=lambda:s
    with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):b.fetch(PRODUCT)
    failed=b._identity_failed_base_hash;env.write_text('{invalid')
    with pytest.raises(h.BrowserError,match='COOKIE_FILE_INVALID'):b.sync_address_state()
    assert b._identity_failed_base_hash==failed and len(s.calls)==1


def test_positive_expired_cookie_does_not_become_a_guest_base(env):
    d=json.loads(env.read_text());d['cookies'][0]['expires']=time.time()-1;env.write_text(json.dumps(d))
    s=MutatingSession();b=h.Browser(Path('/unused'));b._new_session=lambda:s
    with pytest.raises(h.BrowserError,match='SESSION_EXPIRED'):b.fetch(PRODUCT)
    assert s.calls==[]


def test_diagnostic_is_fixed_and_identity_loss_does_not_start_cooldown(env,monkeypatch):
    from ozon_mcp import diagnostics
    events=[];monkeypatch.setattr(diagnostics,'record',lambda *a,**kw:events.append((a,kw)))
    s=MutatingSession();b=h.Browser(Path('/unused'));b._new_session=lambda:s
    with pytest.raises(h.BrowserError,match='SESSION_IDENTITY_CHANGED'):b.fetch(PRODUCT)
    assert b._cooldown_until==0
    assert events==[(('response_refused',),dict(component='ozon_http',store='ozon',code='SESSION_IDENTITY_CHANGED'))]
