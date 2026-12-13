"""Preserve the imported browser identity without weakening cookie scope or TTL."""
import json
import time
from http.cookiejar import CookieJar
from types import SimpleNamespace

import pytest
from ozon_mcp import grocery, lavka_native as lavka
from ozon_mcp.store_sessions import import_snapshot

UA='Mozilla/5.0 Chrome/155.0.0.0 Safari/537.36'

def snapshot():
    return {'version':1,'store':'lavka','context_id':'home','scope':'catalog',
            'incognito':False,'browser_source':'profile','captured_at':time.time(),
            'account_consent':False,'yandex_sso_consent':False,'user_agent':UA,
            'cookies':[{'name':'lavka_fixture','value':'synthetic','domain':'lavka.yandex.ru',
                        'path':'/','secure':True,'hostOnly':True,'httpOnly':True,
                        'sameSite':'lax','session':True,'expires':None}]}

def write(root,data):
    path=root/'contexts/home/lavka-cookies.json'
    path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    path.write_text(json.dumps(data));path.chmod(0o600)
    return path

def installed():
    value=snapshot()
    return {k:value[k] for k in ('version','store','context_id','cookies','captured_at')}|{
        'version':2,'valid_until':value['captured_at']+3600,'user_agent':UA}

class HTTP:
    def __init__(self):self.cookies=SimpleNamespace(jar=CookieJar());self.calls=[]
    def request(self,method,url,**kw):
        self.calls.append((method,url,kw))
        mime='text/html' if method=='GET' else 'application/json'
        raw=b'<html><script>{"csrfToken":"a","authProxyCsrfToken":"b"}</script></html>' if method=='GET' else b'{}'
        kw['content_callback'](raw)
        return SimpleNamespace(status_code=200,headers={'content-type':mime},close=lambda:None)
    def close(self):pass

def test_import_retains_browser_user_agent(tmp_path):
    import_snapshot(snapshot(),tmp_path)
    value=json.loads((tmp_path/'contexts/home/lavka-cookies.json').read_text())
    assert value['user_agent']==UA
    assert value['valid_until']==value['captured_at']+3600

def test_loader_preserves_metadata_without_breaking_pair_return_contract(tmp_path):
    write(tmp_path,installed())
    jar,until=lavka.load_session_cookies('home',tmp_path)
    assert jar.user_agent==UA and until>time.time()
    assert [(c.domain,c.name) for c in jar]==[('lavka.yandex.ru','lavka_fixture')]

def test_legacy_snapshot_without_ua_still_loads(tmp_path):
    data=installed();data.pop('user_agent');write(tmp_path,data)
    jar,until=lavka.load_session_cookies('home',tmp_path)
    assert len(jar)==1 and getattr(jar,'user_agent',None) is None

@pytest.mark.parametrize('ua',['',None,42,'bad\r\nX-Injected: yes','юзер-агент','x'*513])
def test_loader_rejects_invalid_header_values(tmp_path,ua):
    data=installed();data['user_agent']=ua;write(tmp_path,data)
    with pytest.raises(grocery.StoreError):lavka.load_session_cookies('home',tmp_path)

def test_unknown_snapshot_field_is_not_accepted(tmp_path):
    data=installed();data['token']='not-a-permitted-field';write(tmp_path,data)
    with pytest.raises(grocery.StoreError):lavka.load_session_cookies('home',tmp_path)

def test_imported_ua_is_sent_on_bootstrap_and_api_calls(tmp_path):
    write(tmp_path,installed());http=HTTP()
    with lavka._Guest(session_factory=lambda:http,session_context='home',config_root=tmp_path) as guest:
        guest._request('GET',lavka.ORIGIN+'/',html=True)
        guest._headers={'x-csrf-token':'synthetic'}
        guest._request('POST',lavka.ORIGIN+'/api/v1/providers/v2/startup',{'latitude':59.9,'longitude':30.3})
    assert len(http.calls)==2
    assert all(call[2]['headers']['User-Agent']==UA for call in http.calls)

def test_no_ua_header_is_invented_for_legacy_snapshot(tmp_path):
    data=installed();data.pop('user_agent');write(tmp_path,data);http=HTTP()
    with lavka._Guest(session_factory=lambda:http,session_context='home',config_root=tmp_path) as guest:
        guest._request('GET',lavka.ORIGIN+'/',html=True)
    assert 'User-Agent' not in http.calls[0][2]['headers']
