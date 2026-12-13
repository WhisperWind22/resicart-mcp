import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import types

import pytest
from ozon_mcp import wb_capture as c, wb_session as s, fashion_health as health
from ozon_mcp.grocery import StoreError


def sample(now=None):
    return dict(version=1, store='wildberries', captured_at=now or time.time(), source_path=s.SEARCH_PATH,
                status=200, content_type='application/json', dest='-1', headers={
                    'authorization': 'Bearer fixture-not-real-credentials-123', 'deviceid': 'fixture-device',
                    'x-userid': '123456', 'x-spa-version': '1.2.3', 'user-agent': 'Fixture Browser',
                    'cookie': 'fixture_cookie=fixture-value; another=second'})


def private(p, data):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data if isinstance(data, bytes) else c.encode(data))
    p.chmod(0o600)
    return p


def token(exp):
    def b64(d): return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip('=')
    return 'Bearer ' + b64({'alg':'HS256'}) + '.' + b64({'exp': exp}) + '.fixtureSignature'


def install(tmp_path, data=None):
    cap = private(tmp_path/'capture.json', data or sample())
    root = tmp_path/'private'
    result = c.import_capture(cap, root)
    return root/'contexts'/'home', result


def test_bound_snapshot_exact_bytes_and_private_files(tmp_path):
    base, result = install(tmp_path)
    raw = (base/'wildberries-cookies.json').read_bytes()
    ctx = s.load(base,'home',hashlib.sha256(raw).hexdigest())
    assert ctx and result['restart_required'] and not result['live_verified']
    cookies = json.loads(raw)
    assert cookies['version'] == 2
    for cookie in cookies['cookies']:
        assert cookie['session'] is True and cookie['expires'] is None
        assert cookie['domain'] == 'www.wildberries.ru' and cookie['hostOnly']
    for name in ('wildberries-cookies.json','wildberries-session.json','wildberries-fashion.json'):
        assert (base/name).stat().st_mode & 0o777 == 0o600
    with pytest.raises(StoreError, match='COOKIE_MISMATCH'): s.load(base,'home','0'*64)
    with pytest.raises(StoreError, match='ENDPOINT_DENIED'): ctx.headers_for('https://basket-01.wbbasket.ru/file')


@pytest.mark.parametrize('key,value', [('source_path','/account/orders'),('store','ozon'),('version',True),
                                      ('status',403),('content_type','text/html'),('dest','-1&dest=123'),
                                      ('captured_at',1),('captured_at',1e300),('captured_at',True),
                                      ('captured_at',float('nan'))])
def test_reject_bad_capture(key,value):
    data=sample(); data[key]=value
    with pytest.raises(StoreError): c.normalize_capture(data,'home')


@pytest.mark.parametrize('mutation', ['missing','duplicate','injection','extra','wrong-type','cookie-duplicate'])
def test_headers_never_guessed(mutation):
    data=sample(); h=data['headers']
    if mutation=='missing': h.pop('authorization')
    if mutation=='duplicate': h['Authorization']=h['authorization']
    if mutation=='injection': h['user-agent']='test\r\nx-exfil: secret'
    if mutation=='extra': h['x-unexpected']='forbidden'
    if mutation=='wrong-type': h['deviceid']=123
    if mutation=='cookie-duplicate': h['cookie']='a=one; a=two'
    with pytest.raises(StoreError): c.normalize_capture(data,'home')


def test_preserve_capture_time_no_rejuvenation():
    now=time.time(); data=sample(now-1000)
    cookie, session, _ = c.normalize_capture(data,'home',now)
    assert json.loads(session)['valid_until']==data['captured_at']+3600
    assert json.loads(cookie)['captured_at']==data['captured_at']
    with pytest.raises(StoreError,match='EXPIRED'): c.normalize_capture(data,'home',now+4000)


def test_exp_only_shortens_policy_and_no_claims_grant_access(tmp_path):
    now=time.time(); data=sample(now)
    data['headers']['authorization']=token(now+100)
    cookie,session,_=c.normalize_capture(data,'home',now)
    assert json.loads(session)['valid_until']==pytest.approx(now+70)
    data['headers']['authorization']=token(now+100000)
    assert json.loads(c.normalize_capture(data,'home',now)[1])['valid_until']==now+3600
    data['headers']['authorization']=token(now-1)
    with pytest.raises(StoreError,match='EXPIRED'): c.normalize_capture(data,'home',now)
    for v in (None,True,-1,10**1000,'a'):
        assert s.token_expiry(token(v)) is None
    assert s.token_expiry('Bearer opaque-token-without-jwt') is None


def test_runtime_checks_earlier_token_expiry(tmp_path):
    base,_=install(tmp_path)
    p=base/'wildberries-session.json'; d=json.loads(p.read_bytes())
    d['headers']['authorization']=token(time.time()-1);private(p,d)
    with pytest.raises(StoreError,match='WB_TOKEN_EXPIRED'):
        s.load(base,'home',d['cookie_sha256'])


def test_destination_change_requires_explicit_consent(tmp_path):
    base,_=install(tmp_path); data=sample();data['dest']='-2'
    cap=private(tmp_path/'new.json',data)
    with pytest.raises(StoreError,match='DESTINATION_CHANGED'):
        c.import_capture(cap,tmp_path/'private')
    assert json.loads((base/'wildberries-fashion.json').read_text())['dest']=='-1'
    assert not (base/'.wb-import.lock').exists()
    c.import_capture(cap,tmp_path/'private',replace_destination=True)
    assert json.loads((base/'wildberries-fashion.json').read_text())['dest']=='-2'


def test_locked_import_does_not_touch_existing(tmp_path):
    base,_=install(tmp_path); old=(base/'wildberries-session.json').read_bytes()
    (base/'.wb-import.lock').mkdir()
    with pytest.raises(StoreError,match='BUSY'):
        c.import_capture(tmp_path/'capture.json',tmp_path/'private')
    assert (base/'wildberries-session.json').read_bytes()==old


def test_late_older_capture_preserves_all_wb_files(tmp_path):
    newer=sample();base,_=install(tmp_path,newer)
    names=('wildberries-cookies.json','wildberries-session.json','wildberries-fashion.json')
    before={name:(base/name).read_bytes() for name in names}
    older=sample(newer['captured_at']-10);older['headers']['cookie']='fixture_cookie=older'
    cap=private(tmp_path/'older.json',older)
    with pytest.raises(StoreError,match='^SOURCE_CHANGED$'):
        c.import_capture(cap,tmp_path/'private')
    assert {name:(base/name).read_bytes() for name in names}==before
    assert not (base/'.wb-import.lock').exists()


def test_equal_wb_capture_conflict_rejected_and_same_capture_allowed(tmp_path):
    capture=sample();base,_=install(tmp_path,capture)
    assert c.import_capture(tmp_path/'capture.json',tmp_path/'private')['imported'] is True
    names=('wildberries-cookies.json','wildberries-session.json','wildberries-fashion.json')
    before={name:(base/name).read_bytes() for name in names}
    capture['headers']['cookie']='fixture_cookie=different'
    cap=private(tmp_path/'changed.json',capture)
    with pytest.raises(StoreError,match='^SOURCE_CHANGED$'):
        c.import_capture(cap,tmp_path/'private')
    assert {name:(base/name).read_bytes() for name in names}==before


@pytest.mark.parametrize('name',['wildberries-cookies.json','wildberries-session.json'])
def test_wb_either_partial_file_protects_newer_capture(tmp_path,name):
    newer=sample();base,_=install(tmp_path,newer)
    other='wildberries-session.json' if name=='wildberries-cookies.json' else 'wildberries-cookies.json'
    (base/other).unlink();before=(base/name).read_bytes()
    cap=private(tmp_path/'older.json',sample(newer['captured_at']-10))
    with pytest.raises(StoreError,match='^SOURCE_CHANGED$'):
        c.import_capture(cap,tmp_path/'private')
    assert (base/name).read_bytes()==before and not (base/other).exists()


def test_wb_legacy_without_capture_time_can_be_replaced(tmp_path):
    data=sample();base,_=install(tmp_path,data)
    for name in ('wildberries-cookies.json','wildberries-session.json'):
        path=base/name;legacy=json.loads(path.read_bytes());del legacy['captured_at'];private(path,legacy)
    assert c.import_capture(tmp_path/'capture.json',tmp_path/'private')['imported'] is True


@pytest.mark.parametrize('bad',[None,True,'123',0])
def test_invalid_wb_capture_timestamp_cannot_bypass_ordering(tmp_path,bad):
    data=sample();base,_=install(tmp_path,data)
    path=base/'wildberries-session.json';existing=json.loads(path.read_bytes())
    existing['captured_at']=bad;private(path,existing);before=path.read_bytes()
    with pytest.raises(StoreError,match='^CONFIG_INVALID$'):
        c.import_capture(tmp_path/'capture.json',tmp_path/'private')
    assert path.read_bytes()==before


def test_reject_unsafe_files_and_git_destination(tmp_path):
    p=private(tmp_path/'source.json',sample());p.chmod(0o644)
    with pytest.raises(StoreError,match='PERMISSIONS'): c.import_capture(p,tmp_path/'dest')
    p.chmod(0o600); q=tmp_path/'linked.json';q.symlink_to(p)
    with pytest.raises(StoreError,match='SYMLINK'): c.import_capture(q,tmp_path/'dest')
    (tmp_path/'.git').mkdir()
    with pytest.raises(StoreError,match='INSIDE_GIT'): c.import_capture(p,tmp_path/'dest')


def test_invalid_context_and_schema(tmp_path):
    for context in ('../secret','HOME','x/y',''):
        with pytest.raises(StoreError,match='CONTEXT'): c.normalize_capture(sample(),context)
    d=sample(); d['extra']='secret'
    with pytest.raises(StoreError): c.normalize_capture(d,'home')


def test_status_really_validates_not_just_files(monkeypatch,tmp_path):
    base,_=install(tmp_path);cookie,digest=s.cookie_snapshot(base/'wildberries-cookies.json')
    f=types.ModuleType('ozon_mcp.fashion')
    f.status=lambda *_: {'configured':True,'cookies_present':True,'auth_context_present':True,'gate':{'blocked':False}}
    f.profile=lambda *_: ({},base)
    f.cookies=lambda *_: types.SimpleNamespace(source_sha256=digest,valid_until=cookie['valid_until'])
    import ozon_mcp
    monkeypatch.setitem(sys.modules,'ozon_mcp.fashion',f)
    monkeypatch.setattr(ozon_mcp,'fashion',f,raising=False)
    r=health.status('wildberries'); assert r['auth_context_valid'] and not r['live_verified']
    assert r['expires_in_seconds'] <= 3600
    p=base/'wildberries-session.json';d=json.loads(p.read_bytes());d['valid_until']=time.time()-1
    d['captured_at']=d['valid_until']-100;private(p,d)
    r=health.status('wildberries'); assert not r['auth_context_valid'] and r['refresh_required']
    assert r['session_error']=='WB_SESSION_EXPIRED'
    encoded=json.dumps(r)
    for secret in ('fixture-device','fixture-value','Bearer','cookie_sha256'):
        assert secret not in encoded


def test_cli_does_not_print_secret_on_error(tmp_path):
    p=private(tmp_path/'bad.json',b'{"secret":"do-not-log-this"}')
    script=Path(__file__).parents[1]/'scripts/localcart-wb-import.py'
    run=subprocess.run([sys.executable,str(script),str(p),'--config-dir',str(tmp_path/'out')],capture_output=True,text=True)
    assert run.returncode==2 and 'do-not-log-this' not in run.stdout+run.stderr
    assert json.loads(run.stdout)['error']=='WB_CAPTURE_INVALID'


@pytest.mark.parametrize('path', ['/__internal/u-search/exactmatch/ru/common/v18/search', '/__internal/u-card/cards/v4/detail', '/__internal/search/exactmatch/ru/common/v18/search', '/__internal/card/cards/v4/detail'])
def test_exact_current_and_legacy_capture_routes(path):
    data=sample(); data['source_path']=path
    cookies, session, _=c.normalize_capture(data,'home')
    assert json.loads(session)['cookie_sha256']==hashlib.sha256(cookies).hexdigest()


@pytest.mark.parametrize('path', ['/__internal/u-search/exactmatch/ru/common/v19/search', '/__internal/u-card/cards/v4/list', '/__internal/u-card/cards/v4/detail/'])
def test_current_capture_aliases_do_not_accept_other_routes(path):
    data=sample(); data['source_path']=path
    with pytest.raises(StoreError): c.normalize_capture(data,'home')


@pytest.mark.parametrize('path', ['/__internal/u-search/exactmatch/ru/common/v18/search','/__internal/u-card/cards/v4/detail'])
def test_guest_capture_is_explicit_bound_context_without_bearer(path,tmp_path):
    data=sample();data['source_path']=path;data['headers'].pop('authorization')
    base,_=install(tmp_path,data)
    raw=(base/'wildberries-cookies.json').read_bytes();session=json.loads((base/'wildberries-session.json').read_bytes())
    assert session['version']==2 and session['mode']=='guest'
    assert session['captured_at']==data['captured_at']
    assert session['valid_until']==data['captured_at']+3600
    ctx=s.load(base,'home',hashlib.sha256(raw).hexdigest())
    assert ctx.mode=='guest'
    for route in (s.CURRENT_SEARCH_PATH,s.CURRENT_CARD_PATH):
        assert 'authorization' not in ctx.headers_for('https://www.wildberries.ru'+route)
    for route in (s.SEARCH_PATH,s.CARD_PATH,'/account/orders'):
        with pytest.raises(StoreError,match='ENDPOINT_DENIED'):ctx.headers_for('https://www.wildberries.ru'+route)
    with pytest.raises(StoreError,match='COOKIE_MISMATCH'):s.load(base,'home','0'*64)


def test_no_bearer_legacy_capture_is_not_guessed_guest():
    data=sample();data['headers'].pop('authorization')
    with pytest.raises(StoreError,match='HEADERS_MISSING'):c.normalize_capture(data,'home')


@pytest.mark.parametrize('mutation', ['authorization','mode','expired'])
def test_guest_context_still_rejects_auth_injection_invalid_mode_and_expiry(tmp_path,mutation):
    data=sample();data['source_path']=s.CURRENT_SEARCH_PATH;data['headers'].pop('authorization')
    base,_=install(tmp_path,data)
    raw=(base/'wildberries-cookies.json').read_bytes();p=base/'wildberries-session.json';d=json.loads(p.read_bytes())
    if mutation=='authorization':d['headers']['authorization']='Bearer fixture-not-real-credentials-123'
    elif mutation=='mode':d['mode']='authenticated'
    else:
        d['captured_at']=time.time()-200;d['valid_until']=time.time()-1
    private(p,d)
    with pytest.raises(StoreError):s.load(base,'home',hashlib.sha256(raw).hexdigest())


def test_current_card_guest_without_userid_has_source_bound_v3_context(tmp_path):
    data=sample();data['source_path']=s.CURRENT_CARD_PATH
    data['headers'].pop('authorization');data['headers'].pop('x-userid')
    base,_=install(tmp_path,data);raw=(base/'wildberries-cookies.json').read_bytes()
    d=json.loads((base/'wildberries-session.json').read_bytes())
    assert d['version']==3 and d['mode']=='guest' and d['source_path']==s.CURRENT_CARD_PATH
    assert d['captured_at']==data['captured_at'] and d['valid_until']==data['captured_at']+3600
    ctx=s.load(base,'home',hashlib.sha256(raw).hexdigest())
    for route in (s.CURRENT_CARD_PATH,s.CURRENT_SEARCH_PATH):
        h=ctx.headers_for('https://www.wildberries.ru'+route)
        assert 'authorization' not in h and 'x-userid' not in h
    with pytest.raises(StoreError,match='COOKIE_MISMATCH'):s.load(base,'home','0'*64)


@pytest.mark.parametrize('path,auth', [(s.CURRENT_SEARCH_PATH,False),(s.CARD_PATH,False),(s.CURRENT_CARD_PATH,True)])
def test_missing_userid_does_not_relax_search_legacy_or_bearer(path,auth):
    data=sample();data['source_path']=path;data['headers'].pop('x-userid')
    if not auth:data['headers'].pop('authorization')
    with pytest.raises(StoreError,match='HEADERS_MISSING'):c.normalize_capture(data,'home')


@pytest.mark.parametrize('mutation', ['auth','userid','source','expired'])
def test_guest_v3_schema_is_strict(tmp_path,mutation):
    data=sample();data['source_path']=s.CURRENT_CARD_PATH;data['headers'].pop('authorization');data['headers'].pop('x-userid')
    base,_=install(tmp_path,data);raw=(base/'wildberries-cookies.json').read_bytes();p=base/'wildberries-session.json';d=json.loads(p.read_bytes())
    if mutation=='auth':d['headers']['authorization']='Bearer fixture-not-real-credentials-123'
    elif mutation=='userid':d['headers']['x-userid']='123'
    elif mutation=='source':d['source_path']=s.CURRENT_SEARCH_PATH
    else:d['captured_at']=time.time()-200;d['valid_until']=time.time()-1
    private(p,d)
    with pytest.raises(StoreError):s.load(base,'home',hashlib.sha256(raw).hexdigest())


def test_reader_uses_guest_card_snapshot_without_inventing_identity_headers(tmp_path):
    from http.cookiejar import CookieJar
    from ozon_mcp import fashion, store_gate
    data=sample();data['source_path']=s.CURRENT_CARD_PATH;data['headers'].pop('authorization');data['headers'].pop('x-userid')
    base,_=install(tmp_path,data);calls=[]
    class GuestSession:
        cookies=types.SimpleNamespace(jar=CookieJar())
        def request(self, method,url,**kwargs):
            calls.append((url,kwargs['headers']));kwargs['content_callback'](b'{"products":[]}')
            return types.SimpleNamespace(status_code=200,headers={'content-type':'text/plain'})
        def close(self):pass
    store_gate._STATE.clear();fashion._LAST_REQUEST.clear()
    try:
        with fashion.reader('wildberries','home',root=base.parent.parent,factory=GuestSession) as reader:
            reader.request('card',sku='185850105')
        assert len(calls)==1 and calls[0][0].split('?',1)[0]=='https://www.wildberries.ru'+s.CURRENT_CARD_PATH
        assert not {'authorization','x-userid'} & set(calls[0][1])
    finally:
        store_gate._STATE.clear();fashion._LAST_REQUEST.clear()
