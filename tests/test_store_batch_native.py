"""Exercise all generic store imports via actual local receiver subprocesses, not shops."""
from pathlib import Path
import json
import sys
import time
import uuid
import pytest
from ozon_mcp.store_sessions import HOSTS
from ozon_mcp.store_native import handle

CATALOGUE=sorted(set(HOSTS)-{'wildberries'})

def message(store, scope='catalog', context='home'):
    return {'version':1,'operation':'import_store','request_id':str(uuid.uuid4()),'context_id':context,
      'snapshot':{'version':1,'store':store,'context_id':context,'scope':scope,'incognito':True,
      'captured_at':time.time(),'account_consent':scope=='account','yandex_sso_consent':False,
      'user_agent':'Synthetic Fixture Browser','cookies':[{'name':'fixture','value':f'fixture-{store}',
      'domain':HOSTS[store][0],'path':'/','secure':True,'httpOnly':True,'hostOnly':True,
      'sameSite':'lax','session':True}]}}

def target(root):
    return {'version':1,'transport':'local','python':sys.executable,
      'source_dir':str(Path(__file__).resolve().parents[1]/'src'),
      'config_dir':str(root/'config'),'state_dir':str(root/'state')}

@pytest.mark.parametrize('store',CATALOGUE)
@pytest.mark.parametrize('source',[None,'profile','incognito'])
def test_catalogue_receiver_accepts_every_supported_store_without_cross_shop_cookie_leak(tmp_path,store,source):
    request=message(store)
    if source is not None:request['snapshot'].update(browser_source=source,incognito=source=='incognito')
    result=handle(request,target=target(tmp_path))
    assert result['imported'] is True
    assert result['store']==store and result['live_verified'] is False
    assert result['reload_strategy']=='restart_required'
    path=(tmp_path/'config/ozon-cookies.json' if store in ('ozon','ozon_fresh') else tmp_path/f'config/contexts/home/{store}-cookies.json')
    data=json.loads(path.read_text())
    assert data['cookies'][0]['value']==f'fixture-{store}'
    assert path.stat().st_mode & 0o777==0o600
    assert f'fixture-{store}' not in json.dumps(result)

@pytest.mark.parametrize('store',['ozon','wildberries','lavka','lamoda'])
@pytest.mark.parametrize('source',[None,'profile','incognito'])
def test_account_scope_does_not_replace_catalogue_files(tmp_path,store,source):
    from ozon_mcp.accounts.runtime import load_session
    request=message(store,'account','primary')
    if source is not None:request['snapshot'].update(browser_source=source,incognito=source=='incognito')
    result=handle(request,target=target(tmp_path))
    assert result['imported'] is True and result['authenticated_verified'] is False
    assert result['reload_strategy']=='new_account_reader_per_call'
    assert (tmp_path/f'config/accounts/{store}/primary/session.json').is_file()
    session=load_session(tmp_path/f'config/accounts/{store}/primary/session.json',store,'primary',live=True)
    assert session.get('browser_source')==source
    assert not (tmp_path/'config/ozon-cookies.json').exists()
    assert not (tmp_path/'config/contexts').exists()

def test_bad_store_snapshot_does_not_overwrite_previous_success_or_block_other_store(tmp_path):
    t=target(tmp_path);first=handle(message('ozon'),target=t)
    before=(tmp_path/'config/ozon-cookies.json').read_bytes()
    bad=message('lamoda');bad['snapshot']['cookies'][0]['domain']='ozon.ru'
    rejected=handle(bad,target=t)
    last=handle(message('lavka'),target=t)
    assert first['imported'] and last['imported'] and not rejected['imported']
    assert (tmp_path/'config/ozon-cookies.json').read_bytes()==before
