"""Browser session-cookie semantics are explicit, short-lived and never invented."""
import time
import pytest
from ozon_mcp import fashion
from ozon_mcp.grocery import StoreError
from test_fashion import private

def envelope(cookie, until=None):
    return {'version':2,'store':'wildberries','context_id':'home',
            'valid_until':until or time.time()+300,'cookies':[cookie]}

def cookie(**changes):
    return {'domain':'.wildberries.ru','name':'synthetic','value':'NOT_REAL','path':'/',
            'session':True,'expires':None,**changes}

def load(tmp_path,d):
    private(tmp_path/'wildberries-cookies.json',d)
    return fashion.cookies('wildberries','home',tmp_path)

def test_source_session_cookie_retains_no_expiry_and_discard(tmp_path):
    c=load(tmp_path,envelope(cookie()))[0]
    assert c.expires is None and c.discard is True

def test_persistent_cookie_and_legacy_numeric_expiry_stay_persistent(tmp_path):
    for explicit in (True,False):
        c=cookie(session=False,expires=time.time()+600)
        if not explicit:del c['session']
        out=load(tmp_path,envelope(c))[0]
        assert out.expires is not None and out.discard is False

@pytest.mark.parametrize('change',[{'session':False},{'session':None},{'session':1},{'session':'true'},
                                  {'expires':time.time()+600},{'expires':0}])
def test_inconsistent_or_nonboolean_session_metadata_refused(tmp_path,change):
    with pytest.raises(StoreError,match='SESSION_INVALID'):
        load(tmp_path,envelope(cookie(**change)))

def test_missing_session_flag_is_not_inferred_from_null_expiry(tmp_path):
    c=cookie();del c['session']
    with pytest.raises(StoreError,match='SESSION_INVALID'):load(tmp_path,envelope(c))

def test_session_envelope_at_most_one_hour_and_not_expired(tmp_path):
    with pytest.raises(StoreError,match='SESSION_INVALID'):
        load(tmp_path,envelope(cookie(),time.time()+3601))
    with pytest.raises(StoreError,match='SESSION_EXPIRED'):
        load(tmp_path,envelope(cookie(),time.time()-1))

@pytest.mark.parametrize('expiry',[None,False,'123',float('inf')])
def test_persistent_expiry_must_be_real_finite_numeric(tmp_path,expiry):
    with pytest.raises(StoreError,match='SESSION_INVALID'):
        load(tmp_path,envelope(cookie(session=False,expires=expiry)))


def test_explicit_session_requires_explicit_null_expiry(tmp_path):
    c=cookie();del c['expires']
    with pytest.raises(StoreError,match='SESSION_INVALID'):load(tmp_path,envelope(c))


@pytest.mark.parametrize('store,operation',[('wildberries','search'),('aliexpress','search')])
def test_reader_operational_deadline_blocks_every_request_after_envelope_expiry(tmp_path,monkeypatch,store,operation):
    from test_fashion import Fake
    import json
    wall=1000000.0;mono=100.0
    clock={'wall':wall,'mono':mono}
    monkeypatch.setattr(fashion.time,'time',lambda:clock['wall'])
    monkeypatch.setattr(fashion.time,'monotonic',lambda:clock['mono'])
    base=tmp_path/'contexts/home'
    c=cookie(domain='.'+('wildberries.ru' if store=='wildberries' else 'aliexpress.ru'))
    d=envelope(c,wall+2);d['store']=store
    private(base/(store+'-cookies.json'),d)
    if store=='wildberries':private(base/'wildberries-fashion.json',{'dest':'-123456'})
    fake=Fake()
    r=fashion.Reader(store,'home',root=tmp_path,factory=lambda:fake)
    try:
        assert r.deadline==102.0
        assert fake.cookies.jar._cookies  # loaded cookie still retains its source session semantics
        clock.update(wall=wall+3,mono=mono+3)
        with pytest.raises(StoreError,match='REQUEST_BUDGET_EXCEEDED'):
            r.request(operation,query='test')
        assert fake.calls==[]
    finally:r.close()


@pytest.mark.parametrize('store',['wildberries','aliexpress'])
def test_expiry_during_pacing_does_not_dispatch(tmp_path,monkeypatch,store):
    from test_fashion import Fake
    clock={'wall':1000000.0,'mono':100.0}
    monkeypatch.setattr(fashion.time,'time',lambda:clock['wall'])
    monkeypatch.setattr(fashion.time,'monotonic',lambda:clock['mono'])
    monkeypatch.setattr(fashion.time,'sleep',lambda _:clock.update(wall=1000003.0,mono=103.0))
    monkeypatch.setitem(fashion._LAST_REQUEST,store,-1e9)
    base=tmp_path/'contexts/home'
    d=envelope(cookie(domain='.'+('wildberries.ru' if store=='wildberries' else 'aliexpress.ru')),1000002.0)
    d['store']=store;private(base/(store+'-cookies.json'),d)
    if store=='wildberries':private(base/'wildberries-fashion.json',{'dest':'-123456'})
    fake=Fake();r=fashion.Reader(store,'home',root=tmp_path,factory=lambda:fake)
    try:
        with pytest.raises(StoreError,match='REQUEST_BUDGET_EXCEEDED'):r.request('search',query='test')
        assert fake.calls==[]
    finally:r.close()
