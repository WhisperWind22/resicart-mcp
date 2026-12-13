"""Refusal metadata stays bounded and contains no cookie or request identity."""
import asyncio
import json

import pytest

from ozon_mcp import diagnostics as d
from ozon_mcp import server_refresh_guard as g
from ozon_mcp import server_refresh as policy


@pytest.mark.parametrize('attrs,expected', [
    ('; Secure; HttpOnly; Partitioned; SameSite=None', (True, True, 'none', 'hostonly')),
    ('; Partitioned; Domain=.lavka.yandex.ru; SameSite=Lax', (False, False, 'lax', 'store')),
    ('; Partitioned; Domain=.yandex.ru; SameSite=Strict', (False, False, 'strict', 'parent')),
    ('; Partitioned; Domain=foreign.example', (False, False, 'missing', 'foreign')),
    ('; Partitioned; Domain=; SameSite=unknown', (False, False, 'invalid', 'invalid')),
    ('; Partitioned; Domain=yandex.ru; Domain=yandex.ru; SameSite=None; SameSite=Lax', (False, False, 'invalid', 'invalid')),
])
def test_only_fixed_cookie_attribute_metadata(tmp_path, attrs, expected):
    d.partitioned_cookie_refused([{'name': 'Set-Cookie', 'value': 'private_name=private_value' + attrs}],
                                'https://lavka.yandex.ru/private_path?token=private_token', 'lavka', True, root=tmp_path)
    rows = d.read_log(tmp_path)['events']
    assert len(rows) == 1
    row = rows[0]
    assert (row['secure'], row['httponly'], row['samesite'], row['domain_scope']) == expected
    assert row['request_permitted'] is True
    assert row['code'] == 'COOKIE_PARTITION_DENIED'
    assert set(row) == {'timestamp_ms', 'component', 'event', 'store', 'code', 'secure', 'httponly', 'request_permitted', 'samesite', 'domain_scope'}
    assert 'private' not in json.dumps(rows)


def test_cookie_pair_is_never_an_attribute_and_records_are_bounded(tmp_path):
    headers = [{'name': 'Set-Cookie', 'value': 'Partitioned=private; Secure'}]
    headers += [{'name': 'Set-Cookie', 'value': 'Secure=private; Partitioned'}] * 12
    d.partitioned_cookie_refused(headers, 'https://lavka.yandex.ru', 'lavka', False, root=tmp_path)
    rows = d.read_log(tmp_path)['events']
    assert len(rows) == 4
    assert all(row['secure'] is False and row['request_permitted'] is False for row in rows)


def test_oversized_and_malformed_headers_are_ignored(tmp_path):
    d.partitioned_cookie_refused([None, {'name': 'Set-Cookie', 'value': 'private=' + 'x' * 8192 + '; Partitioned'},
        {'name': 'Set-Cookie', 'value': 'private=x' + '; attr' * 65 + '; Partitioned'}], None, 'lavka', True, root=tmp_path)
    assert d.read_log(tmp_path)['events'] == []


def test_sanitizer_drops_every_non_metadata_field():
    row = d.sanitize_event(dict(timestamp_ms=1, component='server_refresh', event='partitioned_cookie_refused',
        store='lavka', code='COOKIE_PARTITION_DENIED', secure='secret', httponly=True, request_permitted=1,
        samesite='private', domain_scope='private', source='https://lavka.yandex.ru', method='GET',
        cookie='private', headers={'Cookie': 'private'}, request_id='39ee1166-c8dd-4557-92ab-58cf828f94e9'))
    assert row == dict(timestamp_ms=1, component='server_refresh', event='partitioned_cookie_refused', store='lavka',
        code='COOKIE_PARTITION_DENIED', secure=False, httponly=True, request_permitted=False, samesite='invalid', domain_scope='invalid')


def test_record_failure_is_best_effort(monkeypatch):
    def broken(*args, **kwargs):
        raise OSError('private')
    monkeypatch.setattr(d, 'record', broken)
    d.partitioned_cookie_refused([{'name': 'Set-Cookie', 'value': 'private=x; Partitioned'}], 'https://lavka.yandex.ru', 'lavka', True)


@pytest.mark.parametrize('with_jar', [False, True])
def test_guard_logs_refusal_at_explicit_private_root(tmp_path, with_jar):
    class Session:
        async def send(self, *args): return {}
    class Jar:
        def observe_response(self, *args): raise policy.ServerRefreshError('COOKIE_PARTITION_DENIED')
    async def scenario():
        guard = g.RequestGuard(None, None, {'store': 'lavka'}, 'lightpanda', lambda *_: True,
                               partition_jar=Jar() if with_jar else None, diagnostic_root=tmp_path)
        guard.session = Session()
        guard.frame_id = 'frame'
        # Avoid scheduling context cleanup; this test owns no live context.
        guard._stop = lambda: None
        await guard._handle_paused({'requestId': 'request', 'frameId': 'frame', 'resourceType': 'Document',
            'request': {'method': 'GET', 'url': 'https://lavka.yandex.ru'}, 'responseStatusCode': 200,
            'responseHeaders': [{'name': 'Set-Cookie', 'value': 'private=x; HttpOnly; Partitioned'}]})
        assert guard.failure == 'COOKIE_PARTITION_DENIED'
        row, = d.read_log(tmp_path)['events']
        assert row['request_permitted'] is True and row['httponly'] is True
    asyncio.run(scenario())
