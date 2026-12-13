"""Unsupported partition scope cannot recover by retrying the same seed."""
from ozon_mcp import server_refresh as policy
from test_server_refresh import config, put_seed, NOW


def test_unsupported_partition_latches_until_a_new_seed(tmp_path):
    path, saved = put_seed(tmp_path)
    calls = []

    def refuse(_config, job):
        calls.append(job)
        return policy.receipt(job, 'COOKIE_PARTITION_DENIED')

    settings = config(tmp_path)
    first = policy.run(settings, worker=refuse, memory=lambda: 4096, now=NOW)
    second = policy.run(settings, worker=refuse, memory=lambda: 4096, now=NOW+1800)
    assert first['results'][0]['code'] == second['results'][0]['code'] == 'COOKIE_PARTITION_DENIED'
    assert len(calls) == 1
    # A genuinely new import can change compatibility; never alter the old snapshot.
    from ozon_mcp.store_sessions import save_private
    save_private(path, dict(saved, imported_at=NOW+1700, valid_until=NOW+1800))
    policy.run(settings, worker=refuse, memory=lambda: 4096, now=NOW+1800)
    assert len(calls) == 2
