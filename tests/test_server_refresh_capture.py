"""A fresh catalog capture needs a new response carrying the bound identity."""
import asyncio
import copy

import pytest

from ozon_mcp import server_refresh as policy
from ozon_mcp import server_refresh_runtime as runtime
from test_server_refresh import NOW, config, cookie, job, put_seed


def prepared(tmp_path):
    selected = dict(job(), refresh_mode='capture', renew_cookie_names=[], identity_cookie_names=['session'])
    settings = policy.validate_config(dict(config(tmp_path, [selected]), browser='lightpanda', lightpanda_binary='/not-launched'))
    _, saved = put_seed(tmp_path)
    seed = policy.load_seed(settings, selected, now=NOW)
    snapshot = copy.deepcopy(seed['snapshot']); snapshot['captured_at'] = NOW + 1
    witness = dict(url='https://www.ozon.ru/', method='GET', status=200,
                   observed_at=NOW + 1, cookie_header='session=fixture-session')
    return selected, settings, seed, snapshot, witness


def test_unchanged_credentials_need_a_real_fresh_capture_not_a_new_timestamp(tmp_path):
    selected, _, seed, snapshot, witness = prepared(tmp_path)
    out = policy.check_candidate(selected, seed, snapshot, capture_witness=witness, now=NOW + 1)
    assert out['cookies'] == seed['snapshot']['cookies']
    assert out['captured_at'] == witness['observed_at']
    with pytest.raises(policy.ServerRefreshError, match='^LIVE_CAPTURE_REQUIRED$'):
        policy.check_candidate(selected, seed, snapshot, now=NOW + 1)
    with pytest.raises(policy.ServerRefreshError, match='^NO_CREDENTIAL_ROTATION$'):
        policy.check_candidate(dict(selected, refresh_mode='rotation'), seed, snapshot, now=NOW + 1)


@pytest.mark.parametrize('change', [
    {'status': 302}, {'status': 403}, {'method': 'POST'}, {'observed_at': NOW - 1},
    {'observed_at': NOW + 2}, {'url': 'https://outside.test/'},
    {'url': 'https://www.ozon.ru/my/profile'}, {'cookie_header': 'session=other'},
    {'cookie_header': 'session=fixture-session; session=fixture-session'},
])
def test_bad_or_stale_capture_cannot_publish(tmp_path, change):
    selected, _, seed, snapshot, witness = prepared(tmp_path)
    witness.update(change)
    with pytest.raises(policy.ServerRefreshError):
        policy.check_candidate(selected, seed, snapshot, capture_witness=witness, now=NOW + 1)


def test_guest_response_cannot_extend_identity_cookie_that_was_not_sent(tmp_path):
    selected, _, seed, snapshot, witness = prepared(tmp_path)
    other = cookie('analytics', 'fixture-visit')
    seed['snapshot']['cookies'].append(other); snapshot['cookies'].append(copy.deepcopy(other))
    witness['cookie_header'] = 'analytics=fixture-visit'
    with pytest.raises(policy.ServerRefreshError, match='^IDENTITY_UNVERIFIED$'):
        policy.check_candidate(selected, seed, snapshot, capture_witness=witness, now=NOW + 1)


@pytest.mark.parametrize('scope,engine,store,identity', [
    ('account', 'lightpanda', 'ozon', ['uid']), ('catalog', 'chromium', 'ozon', ['session']),
    ('catalog', 'lightpanda', 'wildberries', ['session']), ('catalog', 'lightpanda', 'ozon', []),
])
def test_capture_mode_is_explicitly_catalog_only_and_bound(tmp_path, scope, engine, store, identity):
    selected = dict(job(store, scope), refresh_mode='capture', renew_cookie_names=[], identity_cookie_names=identity)
    raw = dict(config(tmp_path, [selected]), browser=engine)
    if engine == 'lightpanda': raw['lightpanda_binary'] = '/not-launched'
    with pytest.raises(policy.ServerRefreshError, match='^CONFIG_INVALID$'):
        policy.validate_config(raw)


def test_stock_engine_cannot_enable_capture_even_with_valid_opt_in(tmp_path):
    import time
    from ozon_mcp import store_sessions
    selected, settings, _, _, _ = prepared(tmp_path)
    path = policy.source_path(settings['config_dir'], selected)
    before = path.read_bytes()
    saved = store_sessions.read_private(path)
    saved['imported_at'] = time.time() - 3500; saved['valid_until'] = saved['imported_at'] + 3600
    store_sessions.save_private(path, saved); before = path.read_bytes()
    started = []
    async def launch(_): started.append(True); raise AssertionError('must not launch')
    result = asyncio.run(runtime.refresh(settings, selected, launch=launch))
    assert result['code'] == 'POLICY_DENIED' and result['imported'] is False
    assert not started and path.read_bytes() == before


@pytest.mark.parametrize('outcome,expected', [
    ('NO_CREDENTIAL_ROTATION', 'COOLDOWN'),
    ('INTERACTIVE_AUTH_REQUIRED', 'INTERACTIVE_AUTH_REQUIRED'),
    ('IMPORT_OUTCOME_UNKNOWN', 'IMPORT_OUTCOME_UNKNOWN'),
])
def test_manual_refresh_now_never_bypasses_cooldown_or_unknown_latches(tmp_path, outcome, expected):
    settings = policy.validate_config(config(tmp_path))
    path, _ = put_seed(tmp_path, captured=NOW - 10)
    original = path.read_bytes(); calls = []
    def worker(c, selected, **kwargs):
        calls.append(kwargs)
        return policy.receipt(selected, outcome, imported=None if outcome == 'IMPORT_OUTCOME_UNKNOWN' else False)
    assert policy.run(settings, worker=worker, now=NOW, memory=lambda: 4096)['results'][0]['code'] == 'NOT_DUE'
    assert not calls
    first = policy.run(settings, worker=worker, now=NOW, memory=lambda: 4096, refresh_now=True)
    assert first['results'][0]['code'] == outcome
    second = policy.run(settings, worker=worker, now=NOW + 1, memory=lambda: 4096, refresh_now=True)
    assert second['results'][0]['code'] == expected
    assert calls == [{'refresh_now': True}] and path.read_bytes() == original


def test_runtime_manual_capture_still_makes_a_real_browser_observation(tmp_path):
    import time
    from test_server_refresh_runtime import FakeBrowser
    settings = policy.validate_config(config(tmp_path))
    path, _ = put_seed(tmp_path, captured=time.time() - 10)
    browser = FakeBrowser()
    async def launch(_): return browser
    result = asyncio.run(runtime.refresh(settings, settings['jobs'][0], launch=launch, refresh_now=True))
    assert result['imported'] is True and 'goto' in browser.events
    assert 'rotated' in path.read_text()
