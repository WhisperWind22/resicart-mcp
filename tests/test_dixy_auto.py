"""Local scheduler/real renewal fixture path; no retailer network requests."""
import json
import sys
import pytest

from ozon_mcp import dixy_auto as auto, dixy_refresh as renew, dixy_control, diagnostics
from ozon_mcp.grocery import private_json
from test_dixy_refresh import ready, Fake, state, private
from test_dixy_native import DEPOT


@pytest.fixture(autouse=True)
def isolate(monkeypatch,tmp_path):
    monkeypatch.setenv('LOCALCART_PROXY','socks5h://127.0.0.1:19633')
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))


def enable(folder, value=True):
    private(folder/'dixy-auto.json',{'version':1,'enabled':value,'context_id':'home'})


def test_disabled_policy_never_creates_worker_state_or_opens_transport(ready):
    root,folder,*_=ready
    for configured in (False,True):
        if configured:enable(folder,False)
        assert auto.tick(root=root,session_factory=lambda:pytest.fail('disabled'))=={'status':'disabled'}
    assert not (root/'address-state').exists()


def test_due_renewal_then_healthy_skip_then_new_original_creation_time(ready,monkeypatch):
    root,folder,*_=ready;enable(folder)
    calls=[]
    def factory():
        f=Fake();calls.append(f);return f
    first=auto.tick(root=root,session_factory=factory)
    assert first['status']=='published' and len(calls)==1
    a=private_json(folder/'dixy-cookies.json',512*1024)
    assert auto.tick(root=root,session_factory=lambda:pytest.fail('not due'))['status']=='not_due'
    monkeypatch.setattr(auto.time,'time',lambda:a['captured_at']+1801)
    second=auto.tick(root=root,session_factory=factory)
    b=private_json(folder/'dixy-cookies.json',512*1024)
    assert second['status']=='published' and second['request_id']!=first['request_id'] and len(calls)==2
    assert b['captured_at']==a['captured_at']+1801
    assert b['valid_until']==b['captured_at']+3600
    assert len(calls[0].calls)==len(calls[1].calls)==6


def test_import_busy_defers_exact_local_publish_without_repeating_selection(ready):
    root,folder,*_=ready;enable(folder)
    staged=renew.refresh(root=root,session_factory=Fake);candidate=state(folder,'candidate.json')
    lock=folder/'.dixy-cookies.json.import-lock';lock.mkdir(mode=0o700)
    try:
        outcome=auto.tick(root=root,session_factory=lambda:pytest.fail('no new selection'))
        assert outcome=={'status':'deferred','code':'SESSION_IMPORT_BUSY'}
        assert state(folder,'attempt.json')['status']=='verified'
    finally:lock.rmdir()
    outcome=auto.tick(root=root,session_factory=lambda:pytest.fail('publish only'))
    assert outcome['status']=='published' and outcome['request_id']==staged['request_id']
    assert private_json(folder/'dixy-cookies.json',512*1024)==candidate['snapshot']


def test_unknown_request_halts_future_ticks_and_preserves_active_pair(ready):
    root,folder,old,profile,_=ready;enable(folder)
    fake=Fake(['<title>Dixy</title>',json.dumps({'ID':'12345','ADDRESS':DEPOT}),RuntimeError('PRIVATE_ERROR')])
    first=auto.tick(root=root,session_factory=lambda:fake)
    assert first['status']=='requires_action'
    assert dixy_control.status(root=root)['status']=='recovery_required'
    assert auto.tick(root=root,session_factory=lambda:pytest.fail('no retry'))['status']=='requires_action'
    assert private_json(folder/'dixy-cookies.json',512*1024)==old
    assert private_json(folder/'dixy-native.json',32768)==profile
    assert len(fake.calls)==3


def test_overlapping_worker_defers_before_transport(ready):
    root,folder,*_=ready;enable(folder)
    with auto._locked(root):
        assert auto.tick(root=root,session_factory=lambda:pytest.fail('worker already running'))=={
            'status':'deferred','code':'DIXY_AUTO_BUSY'}


def test_invalid_opt_in_never_sends_request_or_prints_raw_errors(ready):
    root,folder,*_=ready
    private(folder/'dixy-auto.json',{'version':True,'enabled':True,'context_id':'home','secret':'PRIVATE_COOKIE'})
    result=auto.tick(root=root,session_factory=lambda:pytest.fail('invalid'))
    assert result=={'status':'requires_action','code':'DIXY_AUTO_POLICY_INVALID'}
    assert 'PRIVATE' not in json.dumps(result)


def test_unknown_ticks_report_recovery_without_replaying_or_changing_fence(ready,monkeypatch):
    root,folder,old,profile,_=ready;enable(folder)
    fake=Fake(['<title>Dixy</title>',json.dumps({'ID':'12345','ADDRESS':DEPOT}),RuntimeError('PRIVATE_ERROR')])
    first=auto.tick(root=root,session_factory=lambda:fake)
    assert first['code']=='DIXY_REFRESH_OUTCOME_UNKNOWN'
    control=(root/'address-state/dixy-control.json').read_bytes()
    attempt=(folder/'dixy-refresh/attempt.json').read_bytes()
    now=auto.time.time()
    for elapsed in (300,1801,3601):
        monkeypatch.setattr(auto.time,'time',lambda:now+elapsed)
        result=auto.tick(root=root,session_factory=lambda:pytest.fail('unknown request replayed'))
        assert result['status']=='requires_action' and result['code']=='DIXY_RECOVERY_REQUIRED'
    assert (root/'address-state/dixy-control.json').read_bytes()==control
    assert (folder/'dixy-refresh/attempt.json').read_bytes()==attempt
    assert private_json(folder/'dixy-cookies.json',512*1024)==old
    assert private_json(folder/'dixy-native.json',32768)==profile
    assert len(fake.calls)==3
    events=diagnostics.read_log(root)['events']
    assert [e['code'] for e in events]==['DIXY_REFRESH_OUTCOME_UNKNOWN',
                                        'DIXY_RECOVERY_REQUIRED','DIXY_RECOVERY_REQUIRED','DIXY_RECOVERY_REQUIRED']
    assert all(e['outcome']=='requires_action' and e['ok'] is False for e in events)
    assert 'PRIVATE' not in json.dumps(events)


def test_busy_tick_reports_local_deferral(ready):
    root,folder,*_=ready;enable(folder)
    with auto._locked(root):
        result=auto.tick(root=root,session_factory=lambda:pytest.fail('busy worker opened transport'))
    assert result=={'status':'deferred','code':'DIXY_AUTO_BUSY'}
    event=diagnostics.read_log(root)['events'][-1]
    assert event['code']=='DIXY_AUTO_BUSY' and event['outcome']=='deferred'
    assert event['ok'] is False


def test_invalid_refresh_policy_retains_actionable_code_without_network(ready):
    root,folder,_,_,policy=ready;enable(folder)
    policy['coordinate_witness']['address']='PRIVATE invalid witness'
    private(folder/'dixy-refresh.json',policy)
    result=auto.tick(root=root,session_factory=lambda:pytest.fail('invalid policy opened transport'))
    assert result=={'status':'requires_action','code':'DIXY_REFRESH_POLICY_INVALID'}
    assert not (folder/'dixy-refresh/attempt.json').exists()
    event=diagnostics.read_log(root)['events'][-1]
    assert event['code']=='DIXY_REFRESH_POLICY_INVALID' and event['outcome']=='requires_action'
    assert 'PRIVATE' not in json.dumps(event)


def test_published_tick_reports_success_and_healthy_tick_stays_silent(ready):
    root,folder,*_=ready;enable(folder)
    assert auto.tick(root=root,session_factory=Fake)['status']=='published'
    before=diagnostics.read_log(root)['events']
    assert before[-1]['code']=='SUCCESS' and before[-1]['outcome']=='published' and before[-1]['ok'] is True
    assert auto.tick(root=root,session_factory=lambda:pytest.fail('healthy tick opened transport'))['status']=='not_due'
    assert diagnostics.read_log(root)['events']==before


def test_scheduled_cli_keeps_unknown_but_does_not_mark_each_local_poll_failed(ready,monkeypatch,capsys):
    root,folder,*_=ready;enable(folder)
    fake=Fake(['<title>Dixy</title>',json.dumps({'ID':'12345','ADDRESS':DEPOT}),RuntimeError('PRIVATE_ERROR')])
    real_tick=auto.tick
    monkeypatch.setattr(sys,'argv',['dixy_auto','--scheduled'])
    monkeypatch.setattr(auto,'tick',lambda context:real_tick(context,root=root,session_factory=lambda:fake))
    # The original transport uncertainty still fails the scheduled run.
    assert auto.main()==1
    assert json.loads(capsys.readouterr().out)['code']=='DIXY_REFRESH_OUTCOME_UNKNOWN'
    control=root/'address-state/dixy-control.json'
    paths=[control,folder/'dixy-refresh/attempt.json',folder/'dixy-cookies.json',folder/'dixy-native.json']
    before={path:path.read_bytes() for path in paths}
    monkeypatch.setattr(auto.time,'time',lambda:json.loads(before[control])['retry_after_until']+3600)
    monkeypatch.setattr(auto,'tick',lambda context:real_tick(context,root=root,
                        session_factory=lambda:pytest.fail('latched poll attempted transport')))
    for _ in range(3):
        assert auto.main()==0
        result=json.loads(capsys.readouterr().out)
        assert result['status']=='requires_action' and result['code']=='DIXY_RECOVERY_REQUIRED'
        assert result['control_reason']=='OUTCOME_UNKNOWN'
    # Manual CLI retains its actionable exit, even after the refusal floor.
    monkeypatch.setattr(sys,'argv',['dixy_auto'])
    assert auto.main()==1
    capsys.readouterr()
    assert {path:path.read_bytes() for path in paths}==before
    assert len(fake.calls)==3


@pytest.mark.parametrize('result',[
    {'status':'requires_action','code':'DIXY_AUTO_POLICY_INVALID'},
    {'status':'requires_action','code':'DIXY_CONTROL_INVALID'},
    {'status':'requires_action','code':'DIXY_REFRESH_OUTCOME_UNKNOWN'},
    {'status':'requires_action','code':'DIXY_RECOVERY_REQUIRED','control_status':'recovery_required','control_reason':'CONTROL_INVALID'},
    {'status':'requires_action','code':'DIXY_RECOVERY_REQUIRED','control_status':'recovery_required','control_reason':None},
    {'status':'requires_action','code':'DIXY_RECOVERY_REQUIRED','control_status':'running','control_reason':'OUTCOME_UNKNOWN'},
])
def test_scheduled_cli_never_hides_new_failure_or_invalid_control(monkeypatch,capsys,result):
    monkeypatch.setattr(sys,'argv',['dixy_auto','--scheduled'])
    monkeypatch.setattr(auto,'tick',lambda context:dict(result))
    assert auto.main()==1
    assert json.loads(capsys.readouterr().out)==result
