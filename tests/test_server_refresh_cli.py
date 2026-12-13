import pytest
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from ozon_mcp import server_refresh as s
from ozon_mcp.store_sessions import save_private
from test_server_refresh import config, put_seed

ROOT=Path(__file__).parents[1]
CLI=ROOT/'scripts/localcart-server-refresh.py'


@pytest.mark.skipif(sys.platform != 'linux', reason='Server refresh CLI is Linux-only')
def test_real_check_subprocess_never_launches_browser_or_emits_secrets(tmp_path):
    put_seed(tmp_path,captured=time.time()-3500)
    path=tmp_path/'settings.json';save_private(path,config(tmp_path))
    env=dict(os.environ,PYTHONPATH=str(ROOT/'src'))
    proc=subprocess.run([sys.executable,str(CLI),'--config',str(path),'--check'],capture_output=True,text=True,env=env,timeout=10)
    assert proc.returncode==0,proc.stderr
    report=json.loads(proc.stdout)
    assert report['check_only'] and report['results'][0]['seed_valid']
    assert 'fixture-session' not in proc.stdout and not (tmp_path/'state').exists()


@pytest.mark.skipif(sys.platform != 'linux', reason='Server refresh CLI is Linux-only')
def test_missing_config_is_value_free_not_a_traceback(tmp_path):
    proc=subprocess.run([sys.executable,str(CLI),'--config',str(tmp_path/'private-secret-settings')],capture_output=True,text=True,timeout=10)
    assert proc.returncode==2 and json.loads(proc.stdout)['error']=='CONFIG_INVALID'
    assert 'private-secret-settings' not in proc.stdout+proc.stderr


def test_systemd_process_tree_limits_and_no_restart_storm():
    unit=(ROOT/'config/systemd/localcart-server-refresh.service').read_text()
    for value in ('Type=oneshot','KillMode=control-group','MemoryMax=768M','CPUQuota=50%','TasksMax=256','NoNewPrivileges=yes'):
        assert value in unit
    assert 'Restart=always' not in unit and 'Xvfb' not in unit.split('ExecStart=',1)[1].splitlines()[0]
    timer=(ROOT/'config/systemd/localcart-server-refresh.timer').read_text()
    assert 'OnUnitInactiveSec=2min' in timer


def test_restart_option_cannot_target_account_or_refresh_units(tmp_path):
    for name in ('localcart-account.service','localcart-server-refresh.service'):
        proc=subprocess.run([sys.executable,str(CLI),'--reload-catalogue-unit',name],capture_output=True,text=True,timeout=10)
        assert proc.returncode==2
        assert 'catalogue' in proc.stderr
