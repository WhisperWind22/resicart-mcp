"""Account HTTP metadata logs never contain response or credential material."""

import json

import pytest

from ozon_mcp import diagnostics
from ozon_mcp.accounts import http
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.store_sessions import normalize_snapshot
from test_store_sessions import sample

SECRET='fixture-private-cookie-body-token-order'


class Response:
    def __init__(self,status):
        self.status_code=status
        self.headers={'content-type':'application/json','X-Private':SECRET}
        self.closed=False
        self.reads=0

    def iter_content(self):
        self.reads+=1
        yield json.dumps({'private':SECRET}).encode()

    def close(self):
        self.closed=True


class Session:
    def __init__(self,responses):
        self.responses=iter(responses)
        self.calls=[]

    def request(self,*args,**kwargs):
        self.calls.append((args,kwargs))
        return next(self.responses)


@pytest.fixture(autouse=True)
def isolate(tmp_path,monkeypatch):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))
    http.BLOCKED.clear()
    yield
    http.BLOCKED.clear()


def client(responses,store='lavka'):
    snapshot=sample(store)
    snapshot['cookies'][0]['value']=SECRET
    snapshot['user_agent']=SECRET
    session=Session(responses)
    value=http.HTTP(store,normalize_snapshot(snapshot),{'web_city':'1','locale':'ru-RU'},
                    session_factory=lambda **_:session)
    value.csrf=SECRET
    return value,session


@pytest.mark.parametrize('status,code',[(400,'ACCOUNT_HTTP_ERROR'),(500,'ACCOUNT_HTTP_ERROR'),
    (401,'SESSION_REAUTH_REQUIRED'),(403,'ACCOUNT_ACCESS_BLOCKED'),(429,'ACCOUNT_ACCESS_BLOCKED')])
def test_numeric_status_method_and_safe_route_are_logged_without_secrets(tmp_path,status,code):
    response=Response(status)
    value,session=client([response])
    with pytest.raises(AccountError,match='^'+code+'$'):
        value.request('history',params={'count':1,'lastOrderId':SECRET})
    events=diagnostics.read_log(tmp_path)['events']
    assert len(events)==1
    event=events[0]
    assert event['event']=='http_response' and event['component']=='account_http'
    assert event['store']=='lavka' and event['status']==status and event['code']=='HTTP_'+str(status)
    assert event['method']=='GET'
    assert event['source']=={'scheme':'https','host':'lavka.yandex.ru',
        'path':'/api/v1/orders/v1/history/list','query_present':True,'fragment_present':False}
    assert SECRET not in json.dumps(events)
    assert len(session.calls)==1 and response.closed
    assert session.calls[0][1]['allow_redirects'] is False


def test_success_log_does_not_copy_response_body_or_dynamic_order_id(tmp_path):
    response=Response(200)
    value,session=client([response])
    assert value.request('order',identifier=SECRET)=={'private':SECRET}
    event=diagnostics.read_log(tmp_path)['events'][0]
    assert event['status']==200 and event['source']['path']=='/api/v1/orders/v1/history/:redacted'
    assert SECRET not in json.dumps(event)
    assert len(session.calls)==1 and response.closed


@pytest.mark.parametrize('status',[200,500])
def test_logger_failure_cannot_change_response_error_or_send_another_request(monkeypatch,status):
    response=Response(status)
    value,session=client([response])
    def broken(*args,**kwargs):
        raise OSError(SECRET)
    monkeypatch.setattr(diagnostics,'record',broken)
    if status==200:
        assert value.request('history',params={'count':1})=={'private':SECRET}
    else:
        with pytest.raises(AccountError,match='^ACCOUNT_HTTP_ERROR$'):
            value.request('history',params={'count':1})
    assert len(session.calls)==1 and response.closed


def test_each_permitted_redirect_hop_records_only_the_effective_safe_url(tmp_path):
    first,second=Response(307),Response(500)
    first.headers['location']='https://lavka.yandex.ru/api/v1/orders/v1/history/list/?count=1'
    value,session=client([first,second])
    with pytest.raises(AccountError,match='^ACCOUNT_HTTP_ERROR$'):
        value._fetch('GET','/api/v1/orders/v1/history/list',{'count':1},read_only=True)
    events=[e for e in diagnostics.read_log(tmp_path)['events'] if e['component']=='account_http' and e['event']=='http_response']
    assert [e['status'] for e in events]==[307,500]
    assert all(e['method']=='GET' and e['source']['query_present'] for e in events)
    assert SECRET not in json.dumps(events)
    assert len(session.calls)==2 and first.closed and second.closed


@pytest.mark.parametrize('operation',['history','order'])
def test_ozon_same_composer_route_logs_internal_operation_without_order_or_query(tmp_path,operation):
    response=Response(403)
    value,session=client([response],store='ozon')
    args={'identifier':'123456-123'} if operation=='order' else {}
    with pytest.raises(AccountError,match='^ACCOUNT_ACCESS_BLOCKED$'):value.request(operation,**args)
    event=diagnostics.read_log(tmp_path)['events'][0]
    assert event['operation']==operation
    assert event['source']['path']=='/api/composer-api.bx/page/json/v2'
    assert event['source']['query_present'] is True
    assert '123456-123' not in json.dumps(event) and SECRET not in json.dumps(event)
    assert response.reads==0 and response.closed and len(session.calls)==1


@pytest.mark.parametrize('location',[
    '/login/?token='+SECRET+'#'+SECRET,
    'https://www.lamoda.ru/login/?order='+SECRET,
    'https://foreign.example/'+SECRET+'?token='+SECRET,
    None,
])
def test_lamoda_redirect_records_safe_target_and_presence_before_unchanged_refusal(tmp_path,monkeypatch,location):
    monkeypatch.setattr(http.time,'monotonic',lambda:100.)
    response=Response(307)
    if location is not None:response.headers['Location']=location
    value,session=client([response],store='lamoda')
    with pytest.raises(AccountError,match='^ACCOUNT_REDIRECT_REQUIRED$'):
        value.request('history',params={'offset':0,'limit':10,'is_active_only':False})
    events=diagnostics.read_log(tmp_path)['events']
    assert [e['event'] for e in events]==['http_response','redirect']
    event=events[1]
    assert event['operation']=='history' and event['status']==307 and event['code']=='HTTP_307'
    assert event['source']['host']=='www.lamoda.ru'
    assert event['source']['path']=='/api/v1/orders/list'
    assert event['location_present'] is (location is not None)
    assert event['target']==diagnostics.safe_url(location,'https://www.lamoda.ru/api/v1/orders/list')
    if location and 'foreign.example' not in location:
        assert event['target']['host']=='www.lamoda.ru' and event['target']['path']=='/login/'
    assert SECRET not in json.dumps(events) and 'foreign.example' not in json.dumps(events)
    assert http.BLOCKED['lamoda']==1000.
    assert response.reads==0 and response.closed and len(session.calls)==1
    assert session.calls[0][1]['allow_redirects'] is False
    with pytest.raises(AccountError,match='^ACCOUNT_COOLDOWN$'):
        value.request('history',params={'offset':0,'limit':10,'is_active_only':False})
    assert len(session.calls)==1


@pytest.mark.parametrize('event_to_fail',['http_response','redirect'])
def test_redirect_diagnostic_failure_cannot_change_refusal_cooldown_or_read_body(monkeypatch,event_to_fail):
    monkeypatch.setattr(http.time,'monotonic',lambda:100.)
    response=Response(302);response.headers['location']='/login/?private='+SECRET
    value,session=client([response],store='lamoda')
    original=diagnostics.record
    def broken(event,**kwargs):
        if event==event_to_fail:raise OSError(SECRET)
        return original(event,**kwargs)
    monkeypatch.setattr(diagnostics,'record',broken)
    with pytest.raises(AccountError,match='^ACCOUNT_REDIRECT_REQUIRED$'):
        value.request('order',identifier=SECRET)
    assert http.BLOCKED['lamoda']==1000.
    assert response.reads==0 and response.closed and len(session.calls)==1
