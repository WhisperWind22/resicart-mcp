"""Publisher contract tests. Existing WB protocol validators are injected, not live-called."""
import hashlib
import json
import sys
from types import SimpleNamespace

import pytest
from ozon_mcp import server_refresh as policy, server_refresh_runtime as runtime
from ozon_mcp.store_sessions import read_private, save_private


def wb_setup(tmp_path, monkeypatch):
    base = tmp_path / 'contexts/home'
    cookies = {'store': 'wildberries', 'cookies': [{'name': 'fixture', 'value': 'old'}]}
    profile = {'dest': '-1', 'user_agent': 'Fixture'}
    auth = {'headers': {'authorization': 'Bearer fixture-old', 'x-userid': '42'}}
    for name, value in [('wildberries-cookies.json', cookies), ('wildberries-fashion.json', profile), ('wildberries-session.json', auth)]:
        save_private(base / name, value)
    seed = {'path': str(base / 'wildberries-cookies.json'), 'source_digest': policy.digest(cookies),
            'wb_dest': '-1', 'wb_profile_digest': policy.digest(profile), 'wb_session_digest': policy.digest(auth),
            'wb_user': '42', 'wb_bearer_required': True}
    fresh = json.dumps({'store': 'wildberries', 'cookies': [{'name': 'fixture', 'value': 'new'}]}).encode()
    normalized_auth = json.dumps({'cookie_sha256': hashlib.sha256(fresh).hexdigest()}).encode()
    def normalize(capture, context):
        assert context == 'home'
        return fresh, normalized_auth, dict(profile, dest=capture['dest'])
    def load(folder, context, sha):
        assert (folder / 'wildberries-cookies.json').read_bytes() == fresh
        assert sha == hashlib.sha256(fresh).hexdigest()
        return object()
    import ozon_mcp
    for name, module in [('wb_capture', SimpleNamespace(normalize_capture=normalize)), ('wb_session', SimpleNamespace(load=load))]:
        monkeypatch.setitem(sys.modules, 'ozon_mcp.' + name, module)
        monkeypatch.setattr(ozon_mcp, name, module, raising=False)
    capture = {'headers': {'authorization': 'Bearer fixture-new', 'x-userid': '42'}, 'dest': '-1'}
    return base, seed, capture


def test_wb_publisher_keeps_exact_serialized_binding_and_backup(tmp_path, monkeypatch):
    base, seed, capture = wb_setup(tmp_path, monkeypatch)
    runtime.publish_wb({}, {'context_id': 'home'}, seed, capture)
    cookie_bytes = (base / 'wildberries-cookies.json').read_bytes()
    assert read_private(base / 'wildberries-session.json')['cookie_sha256'] == hashlib.sha256(cookie_bytes).hexdigest()
    assert read_private(base / 'wildberries-cookies.json.previous')['cookies'][0]['value'] == 'old'
    assert not (base / '.wb-import.lock').exists()


@pytest.mark.parametrize('change,code', [('bearer', 'REAUTH_REQUIRED'), ('actor', 'IDENTITY_CHANGED'), ('dest', 'WB_DESTINATION_CHANGED'), ('source', 'SOURCE_CHANGED'), ('profile', 'SOURCE_CHANGED')])
def test_wb_rejects_downgrade_account_destination_and_concurrent_import(tmp_path, monkeypatch, change, code):
    base, seed, capture = wb_setup(tmp_path, monkeypatch)
    if change == 'bearer': capture['headers'].pop('authorization')
    if change == 'actor': capture['headers']['x-userid'] = '43'
    if change == 'dest': capture['dest'] = '-2'
    if change == 'source': save_private(base / 'wildberries-cookies.json', {'store': 'wildberries', 'fixture': 'imported-newer'})
    if change == 'profile': save_private(base / 'wildberries-fashion.json', {'dest': '-1', 'user_agent': 'Different'})
    before = (base / 'wildberries-cookies.json').read_bytes()
    with pytest.raises(policy.ServerRefreshError, match=code):
        runtime.publish_wb({}, {'context_id': 'home'}, seed, capture)
    assert (base / 'wildberries-cookies.json').read_bytes() == before
    assert not (base / '.wb-import.lock').exists()
