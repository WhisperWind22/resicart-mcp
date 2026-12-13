import json
from pathlib import Path
import pytest
from ozon_mcp import session_target
from ozon_mcp.grocery import StoreError


def example():
    return dict(version=1, transport='ssh', ssh_host='my-shop', python='/venv/bin/python',
                source_dir='/apps/catalog/src', config_dir='/private/catalog', state_dir='/private/state')


def test_private_configuration(tmp_path, monkeypatch):
    root = tmp_path / 'ozon-mcp'; root.mkdir()
    p=root/'session-target.json'; p.write_text(json.dumps(example()));p.chmod(0o600)
    monkeypatch.setenv('XDG_CONFIG_HOME',str(tmp_path))
    assert session_target.load()==example()
    p.chmod(0o644)
    with pytest.raises(StoreError,match='CONFIG_PERMISSIONS'):session_target.load()


@pytest.mark.parametrize('update', [dict(version=True),dict(transport='http'),dict(python='python'),
    dict(source_dir='/a/../b'),dict(ssh_host='-oProxyCommand=bad'),dict(run_as='root;bad'),dict(secret='bad')])
def test_reject_invalid_target(update):
    with pytest.raises(StoreError):session_target.validate({**example(),**update})


def test_local_target_cannot_contain_ssh_host():
    with pytest.raises(StoreError):session_target.validate({**example(),'transport':'local'})
    data=example();data.pop('ssh_host');data['transport']='local'
    assert session_target.validate(data)==data


def test_missing_config_and_repository_config_rejected(tmp_path):
    with pytest.raises(StoreError):session_target.load(tmp_path/'absent.json')
    (tmp_path/'.git').mkdir()
    p=tmp_path/'target.json';p.write_text(json.dumps(example()));p.chmod(0o600)
    with pytest.raises(StoreError,match='INSIDE_GIT'):session_target.load(p)
