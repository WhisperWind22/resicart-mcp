"""Synthetic WB auth context: exact snapshot binding, read-only endpoints, no leaks."""
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from http.cookiejar import CookieJar

import pytest
from ozon_mcp import fashion, wb_session, store_gate
from ozon_mcp.grocery import StoreError

HEADERS = {'authorization':'Bearer SYNTHETIC_NOT_A_REAL_TOKEN', 'deviceid':'SYNTHETIC-DEVICE',
           'x-userid':'123456', 'x-spa-version':'14.30.2', 'user-agent':'Synthetic Browser',
           'sec-fetch-site':'same-origin', 'sec-fetch-mode':'cors', 'sec-fetch-dest':'empty',
           'x-requested-with':'XMLHttpRequest'}


def private(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value)); path.chmod(0o600)


@pytest.fixture
def setup(tmp_path, monkeypatch):
    class Clock:
        now = 10000.0
        def time(self): return self.now
        def monotonic(self): return self.now
        def sleep(self, seconds): self.now += seconds
    clock=Clock()
    monkeypatch.setattr(fashion,'time',clock);monkeypatch.setattr(wb_session,'time',clock)
    store_gate._STATE.clear();fashion._LAST_REQUEST.clear()
    base=tmp_path/'contexts/home'
    private(base/'wildberries-fashion.json', {'dest':'-123456'})
    private(base/'wildberries-cookies.json', {'version':2,'store':'wildberries','context_id':'home',
      'valid_until':10900,'cookies':[{'domain':'.wildberries.ru','name':'synthetic',
                                    'value':'NOT_REAL','path':'/','expires':10900}]})
    digest=hashlib.sha256((base/'wildberries-cookies.json').read_bytes()).hexdigest()
    data={'version':1,'store':'wildberries','context_id':'home','captured_at':10000,
          'valid_until':10600,'cookie_sha256':digest,'headers':dict(HEADERS)}
    private(base/'wildberries-session.json',data)
    yield tmp_path,base,data,clock
    store_gate._STATE.clear();fashion._LAST_REQUEST.clear()


class Session:
    def __init__(self): self.cookies=SimpleNamespace(jar=CookieJar());self.calls=[];self.closed=False
    def request(self, method, url, **kwargs):
        self.calls.append((method,url,kwargs));kwargs['content_callback'](b'{"products":[]}')
        return SimpleNamespace(status_code=200,headers={'content-type':'application/json'})
    def close(self): self.closed=True


def test_exact_cookie_snapshot_and_source_headers_reach_only_internal_endpoints(setup):
    root,base,data,clock=setup;session=Session()
    with fashion.reader('wildberries','home',root=root,factory=lambda:session) as reader:
        reader.request('search',query='пальто')
        reader.request('card',sku='12345678')
    assert session.closed
    assert [call[1].split('?',1)[0] for call in session.calls] == [
        'https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search',
        'https://www.wildberries.ru/__internal/u-card/cards/v4/detail']
    for _,_,kwargs in session.calls:
        assert kwargs['headers']['authorization']==HEADERS['authorization']
        assert kwargs['headers']['deviceid']==HEADERS['deviceid']
        assert kwargs['headers']['origin']=='https://www.wildberries.ru'
        assert kwargs['allow_redirects'] is False


@pytest.mark.parametrize('url',[
 'https://card.wb.ru/cards/v4/detail?nm=12345678',
 'https://basket-01.wbbasket.ru/image.webp',
 'https://www.wildberries.ru.evil.test'+wb_session.SEARCH_PATH,
 'https://www.wildberries.ru'+wb_session.SEARCH_PATH+'/',
 'https://www.wildberries.ru:443'+wb_session.SEARCH_PATH,
 'https://www.wildberries.ru'+wb_session.SEARCH_PATH+'#x',
 'http://www.wildberries.ru'+wb_session.SEARCH_PATH,
 'https://www.wildberries.ru/lk/basket'])
def test_no_auth_on_old_card_cdn_or_other_path(setup,url):
    _,base,data,_=setup;ctx=wb_session.load(base,'home',data['cookie_sha256'])
    with pytest.raises(StoreError,match='WB_SESSION_ENDPOINT_DENIED'):ctx.headers_for(url)


@pytest.mark.parametrize('change',[
 lambda d:d.update(store='lamoda'),lambda d:d.update(context_id='other'),
 lambda d:d.update(version=True),lambda d:d.update(captured_at=True),
 lambda d:d.update(valid_until=14000),lambda d:d.update(captured_at=10031),
 lambda d:d.update(extra='unrecognized'),lambda d:d['headers'].pop('authorization'),
 lambda d:d['headers'].update(Authorization='Bearer SYNTHETIC_NOT_A_REAL_TOKEN'),
 lambda d:d['headers'].update(host='localhost'),lambda d:d['headers'].update(origin='https://evil.test'),
 lambda d:d['headers'].update(authorization='Bearer BAD\r\nInjected: header'),
 lambda d:d['headers'].update(deviceid='bad device'),lambda d:d['headers'].update(**{'x-userid':'not-numeric'}),
 lambda d:d['headers'].update(**{'sec-fetch-site':'cross-site'}),
])
def test_invalid_auth_context_fails_before_session_creation(setup,change):
    root,base,data,_=setup;change(data);private(base/'wildberries-session.json',data)
    with pytest.raises(StoreError,match='WB_SESSION_INVALID'):
        fashion.Reader('wildberries','home',root=root,factory=lambda:pytest.fail('no session'))


def test_changed_cookie_snapshot_cannot_mix_with_saved_auth(setup):
    root,base,data,_=setup
    with (base/'wildberries-cookies.json').open('a') as stream:stream.write(' ')
    with pytest.raises(StoreError,match='WB_SESSION_COOKIE_MISMATCH'):
        fashion.Reader('wildberries','home',root=root,factory=lambda:pytest.fail('no session'))


def test_expired_context_fails_before_network(setup):
    root,base,data,clock=setup;clock.now=10601
    with pytest.raises(StoreError,match='WB_SESSION_EXPIRED'):
        fashion.Reader('wildberries','home',root=root,factory=lambda:pytest.fail('no session'))


def test_reader_deadline_is_clamped_and_rechecked_after_creation(setup):
    root,base,data,clock=setup;data['valid_until']=10001;private(base/'wildberries-session.json',data)
    session=Session();reader=fashion.Reader('wildberries','home',root=root,factory=lambda:session)
    assert reader.deadline==10001
    clock.now=10002
    with pytest.raises(StoreError,match='WB_SESSION_EXPIRED'):reader.request('search',query='пальто')
    assert session.calls==[];reader.close()


def test_headers_copy_and_context_repr_do_not_expose_secrets(setup):
    _,base,data,_=setup;ctx=wb_session.load(base,'home',data['cookie_sha256'])
    assert HEADERS['authorization'] not in repr(ctx)
    headers=ctx.headers_for('https://www.wildberries.ru'+wb_session.SEARCH_PATH)
    headers['authorization']='changed'
    assert ctx.headers_for('https://www.wildberries.ru'+wb_session.SEARCH_PATH)['authorization']==HEADERS['authorization']


def test_status_has_only_boolean_auth_readiness(setup):
    root,_,_,_=setup;result=fashion.status('wildberries',root=root)
    assert result['auth_context_present'] is True
    assert HEADERS['authorization'] not in json.dumps(result)
    assert 'headers' not in result and result['live_verified'] is False


def test_optional_absent_context_preserves_existing_guest_contract(setup):
    root,base,_,_=setup;(base/'wildberries-session.json').unlink();session=Session()
    with fashion.reader('wildberries','home',root=root,factory=lambda:session) as reader:
        reader.request('search',query='пальто')
    assert 'authorization' not in session.calls[0][2]['headers']


def test_symlink_context_and_cookie_snapshot_are_refused(setup,tmp_path):
    root,base,_,_=setup;session_path=base/'wildberries-session.json';session_path.rename(tmp_path/'session-real')
    session_path.symlink_to(tmp_path/'session-real')
    with pytest.raises(StoreError,match='CONFIG_SYMLINK'):
        fashion.Reader('wildberries','home',root=root,factory=lambda:pytest.fail('no session'))
    cookie=base/'wildberries-cookies.json';cookie.rename(tmp_path/'cookies-real');cookie.symlink_to(tmp_path/'cookies-real')
    with pytest.raises(StoreError,match='CONFIG_SYMLINK'):wb_session.cookie_snapshot(cookie)


def test_auth_ttl_shorter_than_pacing_prevents_request(setup):
    root,base,data,clock=setup;data['valid_until']=10001;private(base/'wildberries-session.json',data)
    session=Session();reader=fashion.Reader('wildberries','home',root=root,factory=lambda:session)
    fashion._LAST_REQUEST['wildberries']=clock.now
    with pytest.raises(StoreError,match='REQUEST_BUDGET_EXCEEDED'):
        reader.request('search',query='пальто')
    assert session.calls==[];reader.close()


def test_source_headers_replace_defaults_case_insensitively(setup):
    root,base,data,_=setup
    data['headers']['accept-language']='en-US,en;q=0.9'
    private(base/'wildberries-session.json', data)
    private(base/'wildberries-fashion.json', {'dest':'-123456','user_agent':'Different profile default'})
    session=Session()
    with fashion.reader('wildberries','home',root=root,factory=lambda:session) as reader:
        reader.request('search',query='пальто')
    headers=session.calls[0][2]['headers']
    assert len(headers)==len({k.casefold() for k in headers})
    assert headers['accept-language']=='en-US,en;q=0.9'
    assert headers['user-agent']==HEADERS['user-agent']


@pytest.mark.parametrize('path', ['/__internal/u-search/exactmatch/ru/common/v18/search','/__internal/u-card/cards/v4/detail','/__internal/search/exactmatch/ru/common/v18/search','/__internal/card/cards/v4/detail'])
def test_only_exact_observed_route_aliases_can_receive_auth(setup,path):
    _,base,data,_=setup;ctx=wb_session.load(base,'home',data['cookie_sha256'])
    assert ctx.headers_for('https://www.wildberries.ru'+path)['authorization']==HEADERS['authorization']


@pytest.mark.parametrize('path', ['/__internal/u-search/exactmatch/ru/common/v19/search','/__internal/u-card/cards/v4/list','/__internal/u-card/cards/v4/detail/'])
def test_current_route_alias_rejects_other_paths(setup,path):
    _,base,data,_=setup;ctx=wb_session.load(base,'home',data['cookie_sha256'])
    with pytest.raises(StoreError,match='ENDPOINT_DENIED'):ctx.headers_for('https://www.wildberries.ru'+path)


@pytest.mark.parametrize('code', [403, 498])
def test_current_route_refusal_never_retries_legacy_alias(setup,code):
    root,_,_,_=setup
    class Refused(Session):
        def request(self, method, url, **kwargs):
            response=super().request(method,url,**kwargs)
            response.status_code=code
            return response
    session=Refused()
    with pytest.raises(StoreError):
        with fashion.reader('wildberries','home',root=root,factory=lambda:session) as reader:
            reader.request('search',query='fixture')
    assert len(session.calls)==1
    assert session.calls[0][1].split('?',1)[0]=='https://www.wildberries.ru'+wb_session.CURRENT_SEARCH_PATH
    assert session.closed


def test_wb_498_enters_refusal_cooldown_before_another_http_request(setup):
    root,_,_,_=setup
    class Refused(Session):
        def request(self, method,url,**kwargs):
            response=super().request(method,url,**kwargs);response.status_code=498
            return response
    session=Refused()
    with fashion.reader('wildberries','home',root=root,factory=lambda:session) as reader:
        with pytest.raises(StoreError,match='HTTP_ONLY_BLOCKED'):
            reader.request('search',query='fixture')
        state=store_gate.status('wildberries')
        assert state['blocked'] is True and state['reason']=='HTTP_498'
        with pytest.raises(StoreError,match='STORE_COOLDOWN'):
            reader.request('card',sku='185850105')
    assert len(session.calls)==1 and session.closed


def test_lamoda_498_remains_generic_upstream_error(setup):
    root,_,_,_=setup
    class Refused(Session):
        def request(self, method,url,**kwargs):
            response=super().request(method,url,**kwargs);response.status_code=498
            return response
    session=Refused()
    with fashion.reader('lamoda','home',root=root,factory=lambda:session) as reader:
        with pytest.raises(StoreError,match='^UPSTREAM_ERROR$'):
            reader.request('search',query='fixture')
    assert len(session.calls)==1 and session.closed
    assert store_gate.status('lamoda')['blocked'] is False
