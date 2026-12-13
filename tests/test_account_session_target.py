"""An explicit private account route never widens the catalogue pairing."""
import json
import subprocess
from pathlib import Path

import pytest

from ozon_mcp import store_native as native
from ozon_mcp.store_sessions import save_private
from test_store_native import message, target


def test_account_import_uses_separate_operator_target(tmp_path):
    config=tmp_path/'private'/'session-target.json'
    catalogue=target(tmp_path);catalogue.update(transport='ssh',ssh_host='catalogue-host')
    account=dict(catalogue,ssh_host='account-host')
    save_private(config,catalogue);save_private(config.with_name('account-session-target.json'),account)
    commands=[]
    def run(argv,**kwargs):
        commands.append(argv)
        return subprocess.CompletedProcess(argv,0,b'{"imported":true,"store":"ozon","scope":"account","context_id":"home","live_verified":false,"authenticated_verified":false,"reload_strategy":"new_account_reader_per_call","address_verification_required":false}')
    result=native.handle(message(),config_path=config,runner=run)
    assert result['imported'] is True
    assert 'account-host' in commands[0] and 'catalogue-host' not in commands[0]


@pytest.mark.parametrize('kind',['malformed','symlink','fifo','permissions'])
def test_unsafe_account_target_never_falls_back_to_catalogue(tmp_path,kind):
    config=tmp_path/'private'/'session-target.json';save_private(config,target(tmp_path))
    account=config.with_name('account-session-target.json')
    if kind=='malformed':account.write_text('{');account.chmod(0o600)
    elif kind=='symlink':account.symlink_to(config)
    elif kind=='fifo':
        import os
        os.mkfifo(account,0o600)
    else:save_private(account,target(tmp_path));account.chmod(0o644)
    result=native.handle(message(),config_path=config,runner=lambda *a,**k:pytest.fail('must not dispatch'))
    assert result['imported'] is False
    assert result['error']=='SESSION_TARGET_INVALID'

def test_catalogue_import_keeps_the_catalogue_target(tmp_path):
    config=tmp_path/'private'/'session-target.json'
    catalogue=target(tmp_path);catalogue.update(transport='ssh',ssh_host='catalogue-host')
    save_private(config,catalogue);save_private(config.with_name('account-session-target.json'),dict(catalogue,ssh_host='account-host'))
    request=message();request['snapshot'].update(scope='catalog',account_consent=False)
    commands=[]
    def run(argv,**kwargs):
        commands.append(argv)
        return subprocess.CompletedProcess(argv,0,b'{"imported":true,"store":"ozon","scope":"catalog","context_id":"home","live_verified":false,"authenticated_verified":false,"reload_strategy":"restart_required","address_verification_required":true}')
    assert native.handle(request,config_path=config,runner=run)['imported'] is True
    assert 'catalogue-host' in commands[0] and 'account-host' not in commands[0]


def test_history_prepare_uses_only_the_account_route(tmp_path):
    import uuid
    from ozon_mcp import browser_history
    config=tmp_path/'private'/'session-target.json'
    catalogue=target(tmp_path);catalogue.update(transport='ssh',ssh_host='catalogue-host')
    save_private(config,catalogue);save_private(config.with_name('account-session-target.json'),dict(catalogue,ssh_host='account-host'))
    request=dict(version=1,operation='history_browser_prepare',request_id=str(uuid.uuid4()),store='lavka',account='primary')
    commands=[]
    def run(argv,**kwargs):
        commands.append(argv)
        return subprocess.CompletedProcess(argv,2,b'{"error":"SESSION_EXPIRED"}')
    result=browser_history.handle(request,config_path=config,runner=run)
    assert result['imported'] is False and result['error']=='SESSION_EXPIRED'
    assert 'account-host' in commands[0] and 'catalogue-host' not in commands[0]
    assert catalogue['state_dir'] in commands[0][-1]
