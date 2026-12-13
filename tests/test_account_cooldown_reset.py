"""Maintenance resets must reach account readers as well as catalog readers."""
import sys
import time
import uuid
from pathlib import Path

import pytest

from ozon_mcp.accounts import http
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.runtime_control import handle, receive
from ozon_mcp.store_sessions import normalize_snapshot
from test_account_http import Session
from test_store_sessions import sample


@pytest.fixture
def config(tmp_path, monkeypatch):
    root = tmp_path / 'private'
    root.mkdir(mode=0o700)
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(root))
    monkeypatch.delenv('LOCALCART_CONTROL_DIR', raising=False)
    monkeypatch.setattr(http, 'BLOCKED', {})
    return root


def client(store):
    session = Session()
    reader = http.HTTP(store, normalize_snapshot(sample(store)),
                       {'web_city': '1', 'locale': 'ru-RU'},
                       session_factory=lambda **kwargs: session)
    return reader, session


def reset(root, store='all', request_id=None, *, subprocess=False):
    request = {'version': 1, 'operation': 'reset_cooldown', 'store': store,
               'request_id': request_id or str(uuid.uuid4())}
    if subprocess:
        result = handle(request, target={
            'version': 1, 'transport': 'local', 'python': sys.executable,
            'source_dir': str(Path(__file__).resolve().parents[1] / 'src'),
            'config_dir': str(root), 'state_dir': str(root.parent / 'state')})
    else:
        result = receive(request, root)
    assert result['ok'] is True and result['code'] == 'COOLDOWN_RESET_SCHEDULED'
    return request['request_id']


def refuse(reader, session):
    session.response.status_code = 403
    with pytest.raises(AccountError, match='ACCOUNT_ACCESS_BLOCKED'):
        reader._fetch('GET', '/')
    session.response.status_code = 200


@pytest.mark.parametrize('store', ['ozon', 'lavka', 'lamoda'])
def test_real_native_subprocess_reset_reaches_existing_account_reader(config, store):
    reader, session = client(store)
    refuse(reader, session)
    with pytest.raises(AccountError, match='ACCOUNT_COOLDOWN'):
        reader._fetch('GET', '/')
    reset(config, store, subprocess=True)
    assert reader._fetch('GET', '/') == {'ok': True}
    assert len(session.calls) == 2


def test_account_reset_does_not_clear_another_store(config):
    ozon, ozon_session = client('ozon')
    lavka, lavka_session = client('lavka')
    refuse(ozon, ozon_session)
    refuse(lavka, lavka_session)
    reset(config, 'ozon')
    assert ozon._fetch('GET', '/') == {'ok': True}
    with pytest.raises(AccountError, match='ACCOUNT_COOLDOWN'):
        lavka._fetch('GET', '/')
    assert len(lavka_session.calls) == 1


def test_all_stores_reset_releases_existing_account_readers(config):
    readers = [client(store) for store in ('ozon', 'lavka', 'lamoda')]
    for reader, session in readers:
        refuse(reader, session)
    reset(config)
    for reader, session in readers:
        assert reader._fetch('GET', '/') == {'ok': True}
        assert len(session.calls) == 2


def test_one_reset_generation_cannot_clear_a_later_account_refusal(config):
    reader, session = client('ozon')
    refuse(reader, session)
    request_id = reset(config, 'ozon')
    assert reader._fetch('GET', '/') == {'ok': True}
    refuse(reader, session)
    reset(config, 'ozon', request_id)
    with pytest.raises(AccountError, match='ACCOUNT_COOLDOWN'):
        reader._fetch('GET', '/')
    assert len(session.calls) == 3
    reset(config, 'ozon')
    assert reader._fetch('GET', '/') == {'ok': True}


def test_reset_during_account_request_does_not_erase_its_fresh_refusal(config):
    reader, session = client('ozon')
    request = session.request

    def reset_then_refuse(*args, **kwargs):
        reset(config, 'ozon')
        session.response.status_code = 429
        return request(*args, **kwargs)

    session.request = reset_then_refuse
    with pytest.raises(AccountError, match='ACCOUNT_ACCESS_BLOCKED'):
        reader._fetch('GET', '/')
    session.request = request
    session.response.status_code = 200
    with pytest.raises(AccountError, match='ACCOUNT_COOLDOWN'):
        reader._fetch('GET', '/')
    assert len(session.calls) == 1


def test_malformed_marker_never_releases_an_account_refusal(config):
    reader, session = client('ozon')
    refuse(reader, session)
    reset(config, 'lavka')
    (config / 'runtime-control' / 'cooldown-reset.json').write_text('{invalid')
    with pytest.raises(AccountError, match='ACCOUNT_COOLDOWN'):
        reader._fetch('GET', '/')
    assert len(session.calls) == 1


def test_account_reset_does_not_extend_snapshot_expiry(config):
    reader, session = client('ozon')
    refuse(reader, session)
    reader.snapshot['valid_until'] = time.time() - 1
    reset(config, 'ozon')
    with pytest.raises(AccountError, match='ACCOUNT_DEADLINE_OR_SESSION_EXPIRED'):
        reader._fetch('GET', '/')
    assert len(session.calls) == 1
