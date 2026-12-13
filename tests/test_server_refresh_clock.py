"""Each queued job owns its actual wall time, not the batch start time."""
from pathlib import Path

import pytest

from ozon_mcp import server_refresh as policy, store_sessions
from test_server_refresh import NOW, config, job, put_seed


@pytest.mark.parametrize('explicit_now', [None, NOW])
def test_later_job_cooldown_starts_at_its_own_attempt(tmp_path, monkeypatch, explicit_now):
    jobs = [job('ozon'), job('lavka')]
    settings = policy.validate_config(dict(config(tmp_path, jobs), cooldown=300, timeout=180))
    for selected in jobs:
        put_seed(tmp_path, selected)
    wall = [NOW]
    monkeypatch.setattr(policy.time, 'time', lambda: wall[0])

    def worker(_, selected):
        if selected['store'] == 'ozon':
            wall[0] += 120
        return policy.receipt(selected, 'NO_CREDENTIAL_ROTATION')

    result = policy.run(settings, worker=worker, memory=lambda:4096, now=explicit_now)
    assert [row['code'] for row in result['results']] == ['NO_CREDENTIAL_ROTATION'] * 2
    state = store_sessions.read_private(Path(settings['state_dir']) / (policy.job_key(jobs[1]) + '.status.json'))
    expected = NOW + 120 if explicit_now is None else NOW
    assert state['attempted_at'] == expected
    assert state['next_attempt'] == expected + 300


def test_later_job_rechecks_due_time_after_prior_worker(tmp_path, monkeypatch):
    jobs = [job('ozon'), job('lavka')]
    settings = policy.validate_config(dict(config(tmp_path, jobs), timeout=180))
    put_seed(tmp_path, jobs[0])
    put_seed(tmp_path, jobs[1], captured=NOW - 3200)  # Due after another 100 seconds.
    wall = [NOW]
    monkeypatch.setattr(policy.time, 'time', lambda: wall[0])
    called = []

    def worker(_, selected):
        called.append(selected['store'])
        wall[0] += 120
        return policy.receipt(selected, 'NO_CREDENTIAL_ROTATION')

    result = policy.run(settings, worker=worker, memory=lambda:4096)
    assert called == ['ozon', 'lavka']
    assert all(row['code'] == 'NO_CREDENTIAL_ROTATION' for row in result['results'])
