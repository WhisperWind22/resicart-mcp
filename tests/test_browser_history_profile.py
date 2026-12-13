"""Explicit normal-profile Lavka SSR history; all values synthetic and offline."""
import sqlite3
from types import SimpleNamespace

import pytest

from test_browser_history import environment, session, row, uid, runtime, counts, target
from ozon_mcp import browser_history as history
from ozon_mcp.accounts.core import AccountError, digest, canonical
from ozon_mcp.store_sessions import import_snapshot


def profile_session(environment):
    config, _, _ = environment
    import_snapshot(dict(session(), browser_source='profile', incognito=False), config)


def prepare(environment, request_id=None, **fields):
    config, state, _ = environment
    return history.dispatch(dict(version=1, operation='history_browser_prepare', request_id=request_id or uid(),
        store='lavka', account='primary', snapshot_version=5, browser_source='profile', **fields), config, state)


def capture(environment):
    profile_session(environment)
    p = prepare(environment)
    s = dict(version=5, store='lavka', account='primary', capture_id=uid(), nonce=p['nonce'],
        session_sha256=p['session_sha256'], buyer_fingerprint=p['buyer_fingerprint'], captured_at=p['prepared_at'],
        source_url=history.SOURCE, source_path='/history', source_kind=history.SSR_KIND,
        source_updated_at_ms=p['prepared_at']*1000, document_time_origin_ms=p['prepared_at']*1000,
        incognito=False, browser_source='profile', orders=1, rows=[row()])
    return p, s


def test_profile_prepare_import_receipt_are_explicit_and_idempotent(environment):
    config, state, _ = environment
    p, s = capture(environment)
    assert set(p) == history.PREPARE_KEYS | {'snapshot_version', 'browser_source'}
    assert p['snapshot_version'] == 5 and p['browser_source'] == 'profile'
    assert prepare(environment, p['request_id']) == p
    result = history.import_snapshot(s, config, state)
    assert result['snapshot_version'] == 5 and result['browser_source'] == 'profile'
    assert result['snapshot_sha256'] == digest(s)
    assert result['rows'] == result['orders'] == 1
    assert result['live_verified'] is result['authenticated_verified'] is False
    assert history.import_snapshot(s, config, state, now=p['valid_until']+1) == result
    assert history.receipt(config, state, 'primary', s['capture_id']) == result
    assert counts(environment) == (1, 1)


@pytest.mark.parametrize('change', [
    {'incognito': True}, {'browser_source':'incognito'}, {'browser_source':None},
    {'version':2}, {'store':'wildberries'}, {'source_kind':'wb_purchases'}, {'orders':21},
])
def test_profile_schema_never_silently_downgrades_or_changes_source(environment, change):
    _, s = capture(environment)
    s.update(change)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_INVALID'):
        history.normalize(s)


@pytest.mark.parametrize('explicit_source', [False, True])
def test_profile_prepare_requires_actual_explicit_profile_session(environment, explicit_source):
    config, _, _ = environment
    if explicit_source:
        import_snapshot(dict(session(), browser_source='incognito'), config)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        prepare(environment)


@pytest.mark.parametrize('remove', ['snapshot_version','browser_source'])
def test_partial_profile_prepare_schema_is_rejected_before_receiver(environment, remove):
    config, state, _ = environment
    message=dict(version=1, operation='history_browser_prepare', request_id=uid(), store='lavka',
        account='primary', snapshot_version=5, browser_source='profile')
    message.pop(remove)
    with pytest.raises(AccountError, match='NATIVE_REQUEST_INVALID'):
        history.dispatch(message, config, state)


def test_profile_snapshot_cannot_use_legacy_nonce(environment):
    config, state, _ = environment
    _, s = capture(environment)
    legacy = history.prepare(config, state, 'primary', uid())
    s['nonce'] = legacy['nonce']
    with pytest.raises(AccountError, match='BROWSER_HISTORY_NONCE_INVALID'):
        history.import_snapshot(s, config, state)
    assert counts(environment) == (0, 0)


def test_prepare_request_id_cannot_switch_between_legacy_and_profile(environment):
    config, state, _ = environment
    profile_session(environment)
    legacy = history.prepare(config, state, 'primary', uid())
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        prepare(environment, legacy['request_id'])
    p = prepare(environment)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.prepare(config, state, 'primary', p['request_id'])


@pytest.mark.parametrize('field', ['source_updated_at_ms','document_time_origin_ms'])
def test_profile_original_source_freshness_is_not_renewed(environment, field):
    config, state, _ = environment
    _, s = capture(environment)
    s[field] -= 121000
    with pytest.raises(AccountError, match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        history.import_snapshot(s, config, state)
    assert counts(environment) == (0, 0)


def test_profile_session_rotation_rejects_import_without_writes(environment):
    config, state, _ = environment
    _, s = capture(environment)
    import_snapshot(dict(session(value='different-synthetic'), browser_source='profile', incognito=False), config)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_BINDING_CHANGED'):
        history.import_snapshot(s, config, state)
    assert counts(environment) == (0, 0)


def test_native_profile_prepare_import_and_receipt_use_exact_wire_contract(environment):
    config, state, _ = environment
    profile_session(environment)
    p = history.handle(dict(version=1, operation='history_browser_prepare', request_id=uid(), store='lavka',
        account='primary', snapshot_version=5, browser_source='profile'), target=target(config, state))
    assert set(p) == history.PREPARE_KEYS | {'snapshot_version', 'browser_source'}
    _, s = capture(environment)
    result = history.handle(dict(version=1, operation='history_browser_import', request_id=uid(), snapshot=s),
        target=target(config, state))
    assert set(result) == history.RECEIPT_KEYS | history.SSR_RECEIPT_KEYS | {'browser_source'}
    assert result['snapshot_version'] == 5 and result['browser_source'] == 'profile'
    found = history.handle(dict(version=1, operation='history_browser_receipt', request_id=uid(),
        store='lavka', account='primary', capture_id=s['capture_id']), target=target(config, state))
    assert {k:v for k,v in found.items() if k!='request_id'} == {k:v for k,v in result.items() if k!='request_id'}


@pytest.mark.parametrize('change', [{'snapshot_version':2}, {'browser_source':'incognito'}, {'snapshot_version':5.0}])
def test_native_profile_prepare_wrong_reply_is_unknown_without_retry(environment, change):
    p, _ = capture(environment)
    request=dict(version=1, operation='history_browser_prepare', request_id=p['request_id'], store='lavka',
        account='primary', snapshot_version=5, browser_source='profile')
    reply={**p, **change};calls=[]
    def runner(*args, **kwargs):
        calls.append(1)
        return SimpleNamespace(returncode=0, stdout=canonical(reply).encode())
    result=history.handle(request, target=target(), runner=runner)
    assert result['error']=='BROWSER_HISTORY_OUTCOME_UNKNOWN' and result['imported'] is None
    assert len(calls)==1


@pytest.mark.parametrize('change', ['uid','expired','nonce','digest'])
def test_profile_binding_and_nonce_failures_never_create_history(environment, change):
    config, state, _ = environment
    p,s = capture(environment)
    expected='BROWSER_HISTORY_PREPARE_EXPIRED'
    kwargs={}
    if change=='uid':s['buyer_fingerprint']='f'*64;expected='BROWSER_HISTORY_BINDING_CHANGED'
    if change=='expired':kwargs['now']=p['valid_until']+1
    if change=='nonce':s['nonce']=uid();expected='BROWSER_HISTORY_NOT_PREPARED'
    if change=='digest':s['session_sha256']='f'*64;expected='BROWSER_HISTORY_BINDING_CHANGED'
    with pytest.raises(AccountError, match=expected):
        history.import_snapshot(s,config,state,**kwargs)
    assert counts(environment)==(0,0)


def test_profile_import_expiring_after_rows_rolls_back_everything(environment, monkeypatch):
    config,state,_=environment
    p,s=capture(environment)
    times=iter([p['prepared_at']+.1,p['valid_until']+1])
    monkeypatch.setattr(history,'time',SimpleNamespace(time=lambda:next(times)))
    with pytest.raises(AccountError,match='BROWSER_HISTORY_SOURCE_EXPIRED|BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.import_snapshot(s,config,state)
    assert counts(environment)==(0,0)
    rt=runtime(environment)
    with sqlite3.connect(rt.state_base/'orders.sqlite3') as db:
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations WHERE nonce=?',(p['nonce'],)).fetchone()[0] is None
        assert db.execute('SELECT count(*) FROM history_observations').fetchone()[0]==0
        assert db.execute("SELECT count(*) FROM account_audit").fetchone()[0]==0


def test_profile_source_checked_against_same_digest_during_prepare(environment, monkeypatch):
    profile_session(environment)
    binding=history._binding
    def rotate(runtime, **kwargs):
        result=binding(runtime,**kwargs)
        import_snapshot(dict(session(),browser_source='incognito'),environment[0])
        return result
    monkeypatch.setattr(history,'_binding',rotate)
    with pytest.raises(AccountError,match='BROWSER_HISTORY_BINDING_CHANGED'):
        prepare(environment)


def test_profile_nonce_cannot_downgrade_to_legacy_incognito_snapshot(environment):
    config,state,_=environment
    _,s=capture(environment)
    s.update(version=2,incognito=True);s.pop('browser_source')
    with pytest.raises(AccountError,match='BROWSER_HISTORY_NONCE_INVALID'):
        history.import_snapshot(s,config,state)
    assert counts(environment)==(0,0)


def test_profile_nonce_and_capture_are_single_use_even_if_payload_changes(environment):
    config,state,_=environment
    _,s=capture(environment)
    history.import_snapshot(s,config,state)
    changed={**s,'capture_id':uid()}
    with pytest.raises(AccountError,match='BROWSER_HISTORY_NONCE_INVALID'):
        history.import_snapshot(changed,config,state)
    changed={**s,'rows':[{**s['rows'][0],'quantity':'3'}]}
    with pytest.raises(AccountError,match='BROWSER_HISTORY_CAPTURE_CONFLICT'):
        history.import_snapshot(changed,config,state)
    assert counts(environment)==(1,1)


@pytest.mark.parametrize('change',[
    {'store':'wildberries'}, {'snapshot_version':2}, {'snapshot_version':True},
    {'snapshot_version':5.0}, {'browser_source':'incognito'}, {'browser_source':None},
])
def test_native_profile_prepare_rejects_bad_opt_in_before_transport(environment, change):
    request=dict(version=1,operation='history_browser_prepare',request_id=uid(),store='lavka',
        account='primary',snapshot_version=5,browser_source='profile')
    request.update(change)
    result=history.handle(request,target=target(),runner=lambda *a,**k:pytest.fail('must not dispatch'))
    assert result['error']=='NATIVE_REQUEST_INVALID' and result['imported'] is False


@pytest.mark.parametrize('offset', [1.2, 30])
def test_profile_bounded_server_ahead_clock_accepts_original_client_times(environment, offset):
    config, state, _ = environment
    p, s = capture(environment)
    s['captured_at'] -= offset
    s['source_updated_at_ms'] = s['document_time_origin_ms'] = s['captured_at'] * 1000
    original = dict(s)
    result = history.import_snapshot(s, config, state, now=p['prepared_at'] + 0.01)
    assert result['snapshot_sha256'] == digest(original)
    for field in ('captured_at', 'source_updated_at_ms', 'document_time_origin_ms'):
        assert result[field] == original[field]
    assert result['orders'] == result['rows'] == 1
    assert counts(environment) == (1, 1)


def test_profile_clock_allowance_exceeding_30_seconds_is_rejected(environment):
    config, state, _ = environment
    p, s = capture(environment)
    s['captured_at'] = p['prepared_at'] - 30.001
    s['source_updated_at_ms'] = s['document_time_origin_ms'] = s['captured_at'] * 1000
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.import_snapshot(s, config, state, now=p['prepared_at'] + 0.01)
    assert counts(environment) == (0, 0)


@pytest.mark.parametrize('version', [1, 2])
def test_legacy_capture_before_server_preparation_still_rejected(environment, version):
    from test_browser_history import captured
    config, state, _ = environment
    p, s = captured(environment)
    s['captured_at'] -= 1.2
    if version == 2:
        s.update(version=2, source_path='/history', source_kind=history.SSR_KIND,
                 source_updated_at_ms=s['captured_at']*1000, document_time_origin_ms=s['captured_at']*1000)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.import_snapshot(s, config, state, now=p['prepared_at'] + 0.01)
    assert counts(environment) == (0, 0)


def test_profile_nonce_expiring_at_real_server_final_check_rolls_back(environment, monkeypatch):
    from ozon_mcp.accounts.core import AccountService
    config, state, _ = environment
    p, s = capture(environment)
    s['captured_at'] = p['prepared_at'] + 1
    s['source_updated_at_ms'] = s['document_time_origin_ms'] = s['captured_at'] * 1000
    clock = [p['prepared_at'] + 1]
    monkeypatch.setattr(history.time, 'time', lambda: clock[0])
    original = AccountService._import_history
    def slow_import(self, *args, **kwargs):
        result = original(self, *args, **kwargs)
        clock[0] = p['valid_until']
        return result
    monkeypatch.setattr(AccountService, '_import_history', slow_import)
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.import_snapshot(s, config, state)
    assert counts(environment) == (0, 0)
    rt = runtime(environment)
    with sqlite3.connect(rt.state_base/'orders.sqlite3') as db:
        assert db.execute('SELECT consumed_capture_id FROM browser_history_preparations WHERE nonce=?', (s['nonce'],)).fetchone()[0] is None


@pytest.mark.parametrize('field', ['source_updated_at_ms', 'document_time_origin_ms'])
def test_profile_clock_allowance_still_rejects_121_second_old_source(environment, field):
    config, state, _ = environment
    p, s = capture(environment)
    s['captured_at'] -= 1.2
    s['source_updated_at_ms'] = s['document_time_origin_ms'] = s['captured_at'] * 1000
    s[field] = (p['prepared_at'] - 121) * 1000
    with pytest.raises(AccountError, match='BROWSER_HISTORY_SOURCE_EXPIRED'):
        history.import_snapshot(s, config, state, now=p['prepared_at'] + 0.01)
    assert counts(environment) == (0, 0)


def test_profile_raw_capture_age_121_seconds_rejected_before_nonce_expiry(environment):
    config, state, _ = environment
    p, s = capture(environment)
    s['captured_at'] -= 30
    s['source_updated_at_ms'] = s['document_time_origin_ms'] = s['captured_at'] * 1000
    with pytest.raises(AccountError, match='BROWSER_HISTORY_PREPARE_EXPIRED'):
        history.import_snapshot(s, config, state, now=p['prepared_at'] + 91)
    assert counts(environment) == (0, 0)
