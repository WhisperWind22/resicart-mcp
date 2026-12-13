"""A shared account mutex must work with read-only credential mounts."""
import errno
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from ozon_mcp.accounts.core import AccountError
from ozon_mcp.accounts import runtime
from ozon_mcp.browser_history import _session_fence
from ozon_mcp.store_sessions import import_snapshot, SnapshotImportError
from test_ozon_history_identity import env, bind, row


def enabled(tmp_path, monkeypatch):
    root=tmp_path/'mutexes';root.mkdir(mode=0o700)
    monkeypatch.setenv('LOCALCART_ACCOUNT_LOCK_ROOT',str(root))
    return root


def test_shared_account_mutex_survives_readonly_config_and_blocks_import(env,tmp_path,monkeypatch):
    rt,snapshot,_=env;bind(env);enabled(tmp_path,monkeypatch)
    from ozon_mcp.account_session_lock import account_lock_path
    legacy=rt.config_base/'.session.json.import-lock';mkdir=Path.mkdir
    def readonly(path,*args,**kwargs):
        if path==legacy:raise OSError(errno.EROFS,'read-only fixture')
        return mkdir(path,*args,**kwargs)
    monkeypatch.setattr(Path,'mkdir',readonly)
    lock=account_lock_path(rt.config_base.parents[2],rt.store,rt.account)
    with _session_fence(rt):
        assert lock.is_dir() and not legacy.exists()
        snapshot['captured_at']+=1
        with pytest.raises(SnapshotImportError)as exc:import_snapshot(snapshot,rt.config_base.parents[2])
        assert str(exc.value)=='SESSION_IMPORT_BUSY' and exc.value.imported is False
    assert not lock.exists()
    calls=[]
    class Reader:
        def history(self,**kw):calls.append('read');return dict(rows=[row()],next_cursor=None,complete=False)
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:SimpleNamespace(close=lambda:None))
    monkeypatch.setattr(runtime,'make_adapter',lambda *a,**kw:Reader())
    assert rt.sync_history(limit=1)['imported']==1 and calls==['read']


@pytest.mark.parametrize('mode',['legacy_readonly','busy','unsafe_root'])
def test_live_history_mutex_preflight_precedes_http(env,tmp_path,monkeypatch,mode):
    rt,_,_=env;bind(env);calls=[]
    if mode=='legacy_readonly':
        monkeypatch.delenv('LOCALCART_ACCOUNT_LOCK_ROOT',raising=False)
        original=Path.mkdir
        def readonly(path,*args,**kwargs):
            if path==rt.config_base/'.session.json.import-lock':raise OSError(errno.EROFS,'read-only fixture')
            return original(path,*args,**kwargs)
        monkeypatch.setattr(Path,'mkdir',readonly)
    else:
        root=enabled(tmp_path,monkeypatch)
        if mode=='unsafe_root':root.chmod(0o755)
        else:
            from ozon_mcp.account_session_lock import account_lock_path
            account_lock_path(rt.config_base.parents[2],rt.store,rt.account).mkdir(mode=0o700)
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:calls.append('http'))
    with pytest.raises(AccountError):rt.sync_history(limit=1)
    assert calls==[]


def test_lock_key_isolates_store_account_and_configuration(tmp_path,monkeypatch):
    enabled(tmp_path,monkeypatch)
    from ozon_mcp.account_session_lock import account_lock_path
    paths={account_lock_path(tmp_path/c,s,a) for c in ('config-a','config-b')
           for s in ('ozon','lavka') for a in ('primary','secondary')}
    assert len(paths)==8
    for p in paths:assert p.parent.stat().st_uid==os.getuid() and p.parent.stat().st_mode&0o077==0


@pytest.mark.parametrize('kind',['relative','empty','symlink','permissions','missing'])
def test_invalid_optin_refuses_import_before_credentials(env,tmp_path,monkeypatch,kind):
    rt,snapshot,_=env;path=rt.config_base/'session.json';before=path.read_bytes()
    root=enabled(tmp_path,monkeypatch)
    if kind=='relative':monkeypatch.setenv('LOCALCART_ACCOUNT_LOCK_ROOT','relative')
    elif kind=='empty':monkeypatch.setenv('LOCALCART_ACCOUNT_LOCK_ROOT','')
    elif kind=='symlink':
        link=tmp_path/'link';link.symlink_to(root);monkeypatch.setenv('LOCALCART_ACCOUNT_LOCK_ROOT',str(link))
    elif kind=='missing':root.rmdir()
    else:root.chmod(0o755)
    snapshot['captured_at']+=1
    with pytest.raises(SnapshotImportError)as exc:import_snapshot(snapshot,rt.config_base.parents[2])
    assert exc.value.imported is False and path.read_bytes()==before


def test_catalog_ignores_even_invalid_account_lock_root(tmp_path,monkeypatch):
    from test_store_sessions import sample
    monkeypatch.setenv('LOCALCART_ACCOUNT_LOCK_ROOT','invalid')
    assert import_snapshot(sample(scope='catalog'),tmp_path/'config')['imported'] is True


def test_mutex_root_owner_is_checked_before_use(tmp_path,monkeypatch):
    root=enabled(tmp_path,monkeypatch)
    from ozon_mcp.account_session_lock import account_lock_path
    monkeypatch.setattr(os,'getuid',lambda:root.stat().st_uid+1)
    with pytest.raises(AccountError,match='^PRIVATE_DIRECTORY_PERMISSIONS$'):
        account_lock_path(tmp_path/'config','ozon','primary')
    assert list(root.iterdir())==[]


@pytest.mark.skipif(os.getuid()==0,reason='root bypasses ordinary filesystem DAC')
def test_real_readonly_credential_directory_uses_external_fence(env,tmp_path,monkeypatch):
    rt,_,_=env;bind(env);monkeypatch.delenv('LOCALCART_ACCOUNT_LOCK_ROOT',raising=False)
    before={name:(rt.config_base/name).read_bytes() for name in ('session.json','config.json')}
    calls=[]
    class Reader:
        def history(self,**kw):calls.append('read');return dict(rows=[row()],next_cursor=None,complete=False)
    monkeypatch.setattr(runtime,'HTTP',lambda *a,**kw:calls.append('http') or SimpleNamespace(close=lambda:None))
    monkeypatch.setattr(runtime,'make_adapter',lambda *a,**kw:Reader())
    rt.config_base.chmod(0o500)
    try:
        with pytest.raises(AccountError,match='^BROWSER_HISTORY_BINDING_CHANGED$'):rt.sync_history(limit=1)
        assert calls==[]
        enabled(tmp_path,monkeypatch)
        assert rt.sync_history(limit=1)['imported']==1 and calls==['http','read']
        assert all((rt.config_base/name).read_bytes()==raw for name,raw in before.items())
    finally:rt.config_base.chmod(0o700)
