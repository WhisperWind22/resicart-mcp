import importlib
import json
import os
import time
from pathlib import Path
import pytest

@pytest.fixture
def mod():
    try:return importlib.import_module('ozon_mcp.store_sessions')
    except ImportError:pytest.fail('store_sessions is not implemented')

def sample(store='ozon', scope='account'):
    domains={'ozon':'ozon.ru','lavka':'lavka.yandex.ru','wildberries':'wildberries.ru','lamoda':'lamoda.ru'}
    return dict(version=1,store=store,context_id='home',scope=scope,incognito=True,captured_at=time.time(),
      account_consent=scope=='account',yandex_sso_consent=False,user_agent='Fixture Browser',cookies=[
       dict(name='fixture',value='test-value',domain='.'+domains[store],path='/',secure=True,
            httpOnly=True,hostOnly=False,sameSite='lax',session=True)])

@pytest.mark.parametrize('domain',['web.kuper.ru','.web.kuper.ru'])
def test_observed_kuper_web_domain_is_a_catalog_cookie(mod,domain):
    data=sample(scope='catalog');data['store']='kuper'
    data['cookies'][0]['domain']=domain
    data['cookies'][0]['hostOnly']=not domain.startswith('.')
    result=mod.normalize_snapshot(data)
    assert result['cookies'][0]['domain']==domain
    assert result['scope']=='catalog' and result['authenticated_verified'] is False
    assert result['valid_until']==data['captured_at']+3600

@pytest.mark.parametrize('domain',['.web.kuper.ru.evil.test','.api.kuper.ru','.other.web.kuper.ru','.web-kuper.ru'])
def test_kuper_web_fix_does_not_allow_other_domains(mod,domain):
    data=sample(scope='catalog');data['store']='kuper';data['cookies'][0]['domain']=domain
    with pytest.raises(ValueError,match='^COOKIE_DOMAIN_DENIED$'):mod.normalize_snapshot(data)

def test_kuper_web_fix_does_not_enable_private_account_scope(mod):
    data=sample(scope='account');data['store']='kuper';data['cookies'][0]['domain']='.web.kuper.ru'
    with pytest.raises(ValueError,match='^ACCOUNT_CONSENT_REQUIRED$'):mod.normalize_snapshot(data)

def test_account_is_separate_and_not_called_authenticated(mod,tmp_path):
    r=mod.import_snapshot(sample(),tmp_path/'private')
    assert r['imported'] and r['authenticated_verified'] is False and r['live_verified'] is False
    p=tmp_path/'private/accounts/ozon/home/session.json'
    assert p.exists() and not (tmp_path/'private/ozon-cookies.json').exists()
    d=mod.read_private(p)
    assert d['scope']=='account' and d['cookies'][0]['expires'] is None
    assert p.stat().st_mode & 0o777 == 0o600
    assert 'test-value' not in json.dumps(r)

def test_fresh_catalog_updates_root_not_legacy_file(mod,tmp_path):
    d=sample(scope='catalog');d['store']='ozon_fresh'
    r=mod.import_snapshot(d,tmp_path/'private')
    assert (tmp_path/'private/ozon-cookies.json').exists()
    stored=mod.read_private(tmp_path/'private/ozon-cookies.json')
    assert stored['user_agent']==d['user_agent']
    assert stored['cookies'][0]['value']==d['cookies'][0]['value']
    assert not (tmp_path/'private/contexts/home/ozon_fresh-cookies.json').exists()
    assert r['reload_strategy']=='restart_required'
    assert r['address_verification_required'] is True

def test_partition_namespace_preserved_and_never_merged(mod,tmp_path):
    d=sample();d['cookies'][0]['partitionKey']={'topLevelSite':'https://ozon.ru','hasCrossSiteAncestor':False}
    result=mod.normalize_snapshot(d)
    assert result['cookies'][0]['partitionKey']==d['cookies'][0]['partitionKey']
    d['cookies'].append({k:v for k,v in d['cookies'][0].items() if k!='partitionKey'})
    with pytest.raises(ValueError,match='COOKIE_NAMESPACE_COLLISION'):mod.normalize_snapshot(d)

@pytest.mark.parametrize('key,value',[('topLevelSite','https://evil.test'),('hasCrossSiteAncestor',True)])
def test_wrong_partition_denied(mod,key,value):
    d=sample();d['cookies'][0]['partitionKey']={'topLevelSite':'https://ozon.ru','hasCrossSiteAncestor':False}
    d['cookies'][0]['partitionKey'][key]=value
    with pytest.raises(ValueError,match='PARTITION'):mod.normalize_snapshot(d)

def test_lavka_sso_requires_separate_explicit_consent_and_only_named_cookies(mod):
    d=sample('lavka');d['cookies'].append(dict(d['cookies'][0],domain='.yandex.ru',name='Session_id'))
    with pytest.raises(ValueError,match='DOMAIN'):mod.normalize_snapshot(d)
    d['yandex_sso_consent']=True
    result=mod.normalize_snapshot(d)
    assert result['cookies'][1]['domain']=='.yandex.ru'
    d['cookies'][1]['name']='mail_secret'
    with pytest.raises(ValueError,match='DOMAIN'):mod.normalize_snapshot(d)
    d=sample('lavka','catalog');d['yandex_sso_consent']=True
    with pytest.raises(ValueError,match='CONSENT'):mod.normalize_snapshot(d)

@pytest.mark.parametrize('field,value',[('incognito',False),('account_consent',False),('context_id','../bad'),
 ('captured_at',1),('captured_at',float('nan')),('user_agent','x\r\ny'),('version',True)])
def test_invalid_snapshot(mod,field,value):
    d=sample();d[field]=value
    with pytest.raises(ValueError):mod.normalize_snapshot(d)

def test_wrong_store_and_cookie_attributes(mod):
    d=sample();d['cookies'][0]['domain']='.evil.test'
    with pytest.raises(ValueError):mod.normalize_snapshot(d)
    d=sample();d['cookies'][0]['secure']='true'
    with pytest.raises(ValueError):mod.normalize_snapshot(d)
    d=sample();d['cookies'][0]['value']='a\r\nb'
    with pytest.raises(ValueError):mod.normalize_snapshot(d)
    d=sample();d['cookies'][0]['partitionKey']={'topLevelSite':'https://ozon.ru'}
    with pytest.raises(ValueError):mod.normalize_snapshot(d)

def test_write_backup_and_generation_replaced(mod,tmp_path):
    root=tmp_path/'private';mod.import_snapshot(sample(),root)
    p=root/'accounts/ozon/home/session.json';before=p.read_bytes()
    d=sample();d['cookies'][0]['value']='changed'
    mod.import_snapshot(d,root)
    assert (p.parent/'session.json.previous').read_bytes()==before
    assert p.read_bytes()!=before

@pytest.mark.parametrize('store,scope,relative',[
    ('ozon','catalog','ozon-cookies.json'),
    ('ozon_fresh','catalog','ozon-cookies.json'),
    ('lavka','catalog','contexts/home/lavka-cookies.json'),
    ('lavka','account','accounts/lavka/home/session.json'),
])
def test_late_older_capture_never_replaces_newer(mod,tmp_path,store,scope,relative):
    root=tmp_path/'private'
    newer=sample('ozon' if store=='ozon_fresh' else store,scope);newer['store']=store
    older=sample('ozon' if store=='ozon_fresh' else store,scope);older['store']=store
    older['captured_at']=newer['captured_at']-10;older['cookies'][0]['value']='older-fixture'
    mod.import_snapshot(newer,root)
    path=root/relative;before=path.read_bytes()
    with pytest.raises(mod.SnapshotImportError,match='^SOURCE_CHANGED$') as error:
        mod.import_snapshot(older,root)
    assert error.value.imported is False
    assert path.read_bytes()==before and not path.with_name(path.name+'.previous').exists()

def test_equal_capture_conflict_is_rejected_but_identical_is_allowed(mod,tmp_path):
    root=tmp_path/'private';snapshot=sample('lavka','catalog')
    mod.import_snapshot(snapshot,root)
    assert mod.import_snapshot(snapshot,root)['imported'] is True
    path=root/'contexts/home/lavka-cookies.json';before=path.read_bytes()
    snapshot['cookies'][0]['value']='different-fixture'
    with pytest.raises(mod.SnapshotImportError,match='^SOURCE_CHANGED$') as error:
        mod.import_snapshot(snapshot,root)
    assert error.value.imported is False and path.read_bytes()==before

@pytest.mark.parametrize('store,scope,relative,timestamp',[
    ('ozon','catalog','ozon-cookies.json','imported_at'),
    ('lavka','catalog','contexts/home/lavka-cookies.json','captured_at'),
    ('lavka','account','accounts/lavka/home/session.json','captured_at'),
])
def test_legacy_file_without_capture_timestamp_can_be_replaced(mod,tmp_path,store,scope,relative,timestamp):
    root=tmp_path/'private';snapshot=sample(store,scope)
    mod.import_snapshot(snapshot,root)
    path=root/relative;legacy=mod.read_private(path);del legacy[timestamp]
    mod.save_private(path,legacy)
    assert mod.import_snapshot(snapshot,root)['imported'] is True
    assert mod.read_private(path)[timestamp]==snapshot['captured_at']

@pytest.mark.parametrize('bad',[None,True,'123',0])
def test_invalid_existing_capture_timestamp_cannot_bypass_ordering(mod,tmp_path,bad):
    root=tmp_path/'private';snapshot=sample('lavka','catalog')
    mod.import_snapshot(snapshot,root)
    path=root/'contexts/home/lavka-cookies.json';existing=mod.read_private(path)
    existing['captured_at']=bad;mod.save_private(path,existing);before=path.read_bytes()
    with pytest.raises(mod.SnapshotImportError,match='^PRIVATE_FILE_INVALID$') as error:
        mod.import_snapshot(snapshot,root)
    assert error.value.imported is False and path.read_bytes()==before

def test_ozon_aliases_share_ordering_and_legacy_captured_at(mod,tmp_path):
    root=tmp_path/'private';newer=sample('ozon','catalog')
    mod.import_snapshot(newer,root)
    path=root/'ozon-cookies.json';existing=mod.read_private(path)
    existing['captured_at']=existing.pop('imported_at');mod.save_private(path,existing)
    before=path.read_bytes();older=sample('ozon','catalog');older['store']='ozon_fresh'
    older['captured_at']=newer['captured_at']-1
    with pytest.raises(mod.SnapshotImportError,match='^SOURCE_CHANGED$') as error:
        mod.import_snapshot(older,root)
    assert error.value.imported is False and path.read_bytes()==before

def test_ozon_legacy_cookie_list_can_be_replaced(mod,tmp_path):
    root=tmp_path/'private';snapshot=sample('ozon','catalog')
    mod.import_snapshot(snapshot,root)
    path=root/'ozon-cookies.json';legacy=mod.read_private(path)['cookies']
    mod.save_private(path,legacy)
    assert mod.import_snapshot(snapshot,root)['imported'] is True
    assert isinstance(mod.read_private(path),dict)
    assert mod.read_private(path.with_name(path.name+'.previous'))==legacy

def test_path_and_bad_old_file_denied(mod,tmp_path):
    root=tmp_path/'private';root.symlink_to(tmp_path/'target')
    with pytest.raises(ValueError):mod.import_snapshot(sample(),root)
    with pytest.raises(ValueError):mod.import_snapshot(sample(),tmp_path/'..'/'x')

def test_catalog_account_scope_does_not_enable_checkout(mod,tmp_path):
    d=sample();d['checkout']=True
    with pytest.raises(ValueError):mod.import_snapshot(d,tmp_path/'private')
    d=sample('wildberries','catalog')
    with pytest.raises(ValueError,match='WB_REQUEST_CAPTURE_REQUIRED'):mod.normalize_snapshot(d)

def test_private_json_duplicate_and_permissions(mod,tmp_path):
    p=tmp_path/'bad';p.write_text('{"x":1,"x":2}');p.chmod(0o600)
    with pytest.raises(ValueError):mod.read_private(p)
    p.write_text('{}');p.chmod(0o644)
    with pytest.raises(ValueError):mod.read_private(p)

@pytest.mark.skipif(not hasattr(os,'mkfifo'),reason='requires POSIX named pipes')
def test_private_reader_rejects_fifo_without_waiting_for_a_writer(mod,tmp_path):
    import subprocess
    import sys
    path=tmp_path/'session.json';os.mkfifo(path,0o600)
    code='''import sys
sys.path.insert(0,sys.argv[1])
from ozon_mcp.store_sessions import AccountError,read_private
try:
    read_private(sys.argv[2])
except AccountError as error:
    print(str(error))
else:
    raise AssertionError('non-regular session file was accepted')
'''
    try:
        result=subprocess.run([sys.executable,'-c',code,str(Path(mod.__file__).resolve().parents[1]),str(path)],
                              capture_output=True,text=True,timeout=5)
    except subprocess.TimeoutExpired:
        pytest.fail('private-file reader blocked on a FIFO instead of rejecting it')
    assert result.returncode==0
    assert result.stdout.strip()=='PRIVATE_FILE_PERMISSIONS'
    assert result.stderr==''

def test_lamoda_catalog_keeps_user_agent_in_same_atomic_envelope(mod,tmp_path):
    snapshot=sample('lamoda','catalog')
    mod.import_snapshot(snapshot,tmp_path/'private')
    path=tmp_path/'private/contexts/home/lamoda-cookies.json'
    stored=mod.read_private(path)
    assert stored['user_agent']==snapshot['user_agent']
    assert stored['captured_at']==snapshot['captured_at']
    assert stored['valid_until']==snapshot['captured_at']+3600
    assert not path.with_name('lamoda-fashion.json').exists()
    assert path.stat().st_mode & 0o777 == 0o600

@pytest.mark.parametrize('store',['ozon','ozon_fresh'])
def test_ozon_catalog_keeps_user_agent_with_original_one_hour_deadline(mod,tmp_path,store):
    snapshot=sample('ozon','catalog');snapshot['store']=store
    mod.import_snapshot(snapshot,tmp_path/'private')
    path=tmp_path/'private/ozon-cookies.json'
    stored=mod.read_private(path)
    assert stored['user_agent']==snapshot['user_agent']
    assert stored['imported_at']==snapshot['captured_at']
    assert stored['valid_until']==snapshot['captured_at']+3600
    assert path.stat().st_mode & 0o777 == 0o600

def test_lavka_catalog_envelope_keeps_browser_user_agent(mod,tmp_path):
    mod.import_snapshot(sample('lavka','catalog'),tmp_path/'private')
    stored=mod.read_private(tmp_path/'private/contexts/home/lavka-cookies.json')
    assert set(stored)=={'version','store','context_id','cookies','valid_until','captured_at','user_agent'}
    assert stored['user_agent']=='Fixture Browser'


def test_regular_ozon_catalogue_home_snapshot(mod, tmp_path):
    data = sample('ozon', 'catalog')
    data['incognito'] = False
    result = mod.import_snapshot(data, tmp_path / 'private')
    assert result['imported'] is True
    assert result['authenticated_verified'] is False
    saved = mod.read_private(tmp_path / 'private' / 'ozon-cookies.json')
    assert saved['valid_until'] == data['captured_at'] + 3600
    assert saved['user_agent'] == data['user_agent']


@pytest.mark.parametrize('store,scope,context,incognito', [
    ('ozon', 'account', 'home', False),
    ('ozon', 'catalog', 'other', False),
    ('ozon_fresh', 'catalog', 'home', False),
    ('lavka', 'catalog', 'home', False),
    ('lamoda', 'catalog', 'home', False),
    ('ozon', 'catalog', 'home', 0),
    ('ozon', 'catalog', 'home', None),
])
def test_regular_profile_exception_is_only_ozon_catalogue_home(mod, store, scope, context, incognito):
    data = sample('ozon' if store == 'ozon_fresh' else store, scope)
    data['store'] = store
    data.update(context_id=context, incognito=incognito)
    with pytest.raises(ValueError, match='INCOGNITO_REQUIRED'):
        mod.normalize_snapshot(data)


@pytest.mark.parametrize('source,incognito',[('profile',False),('incognito',True)])
@pytest.mark.parametrize('store',['ozon','wildberries','lavka','lamoda'])
def test_explicit_source_account_import_can_be_read_by_account_runtime(mod,tmp_path,store,source,incognito):
    from ozon_mcp.accounts.runtime import load_session
    data=sample(store);data.update(browser_source=source,incognito=incognito)
    receipt=mod.import_snapshot(data,tmp_path/'private')
    saved=load_session(tmp_path/f'private/accounts/{store}/home/session.json',store,'home',live=True)
    assert saved['browser_source']==source and saved['incognito'] is incognito
    assert saved['cookies'][0]['value']=='test-value'
    assert receipt['authenticated_verified'] is False and receipt['live_verified'] is False
    assert 'test-value' not in json.dumps(receipt)


@pytest.mark.parametrize('store',[
    'ozon','ozon_fresh','lavka','lamoda','samokat','kuper','lenta','perekrestok',
    'pyaterochka','magnit','dixy','aliexpress',
])
def test_explicit_profile_source_catalog_accepts_only_store_cookies(mod,tmp_path,store):
    data=sample('ozon','catalog');data.update(store=store,browser_source='profile',incognito=False)
    data['cookies'][0]['domain']='.'+mod.HOSTS[store][0]
    assert mod.import_snapshot(data,tmp_path/'private')['imported'] is True
    data['cookies'].append(dict(data['cookies'][0],domain='.other-shop.invalid'))
    with pytest.raises(ValueError,match='COOKIE_DOMAIN_DENIED'):
        mod.normalize_snapshot(data)


@pytest.mark.parametrize('source,incognito,code',[
    ('profile',True,'BROWSER_SOURCE_MISMATCH'),('incognito',False,'BROWSER_SOURCE_MISMATCH'),
    ('profile',0,'BROWSER_SOURCE_INVALID'),('incognito',1,'BROWSER_SOURCE_INVALID'),
    ('profile',None,'BROWSER_SOURCE_INVALID'),('profile','false','BROWSER_SOURCE_INVALID'),
    (None,False,'BROWSER_SOURCE_INVALID'),('normal',False,'BROWSER_SOURCE_INVALID'),
    (True,False,'BROWSER_SOURCE_INVALID'),([],False,'BROWSER_SOURCE_INVALID'),
])
def test_explicit_source_requires_valid_value_and_exact_boolean(mod,source,incognito,code):
    data=sample();data.update(browser_source=source,incognito=incognito)
    with pytest.raises(ValueError,match=code):mod.normalize_snapshot(data)


def test_profile_source_does_not_grant_account_or_yandex_sso_consent(mod):
    data=sample('lavka');data.update(browser_source='profile',incognito=False,account_consent=False)
    with pytest.raises(ValueError,match='ACCOUNT_CONSENT_REQUIRED'):mod.normalize_snapshot(data)
    data['account_consent']=True
    data['cookies'].append(dict(data['cookies'][0],domain='.yandex.ru',name='Session_id'))
    with pytest.raises(ValueError,match='COOKIE_DOMAIN_DENIED'):mod.normalize_snapshot(data)
    data['yandex_sso_consent']=True
    assert len(mod.normalize_snapshot(data)['cookies'])==2


def test_profile_source_does_not_allow_wb_catalog_cookie_import(mod):
    data=sample('wildberries','catalog');data.update(browser_source='profile',incognito=False)
    with pytest.raises(ValueError,match='WB_REQUEST_CAPTURE_REQUIRED'):mod.normalize_snapshot(data)


def test_invalid_account_source_is_rejected_again_on_read(mod,tmp_path):
    from ozon_mcp.accounts.runtime import load_session
    data=sample();data.update(browser_source='profile',incognito=False)
    mod.import_snapshot(data,tmp_path/'private')
    path=tmp_path/'private/accounts/ozon/home/session.json'
    saved=mod.read_private(path);saved['browser_source']='incognito';mod.save_private(path,saved)
    with pytest.raises(ValueError,match='BROWSER_SOURCE_MISMATCH'):
        load_session(path,'ozon','home')


def test_import_validation_failure_is_known_not_written(mod,tmp_path):
    data=sample();data['account_consent']=False
    with pytest.raises(mod.SnapshotImportError,match='ACCOUNT_CONSENT_REQUIRED') as error:
        mod.import_snapshot(data,tmp_path/'private')
    assert error.value.imported is False and not (tmp_path/'private').exists()


def test_unexpected_failure_after_save_is_uncertain_not_rejected(mod,tmp_path,monkeypatch):
    save=mod.save_private
    def save_then_fail(*args,**kwargs):
        save(*args,**kwargs)
        raise OSError('do not expose file paths or private fixture value')
    monkeypatch.setattr(mod,'save_private',save_then_fail)
    with pytest.raises(mod.SnapshotImportError,match='^SESSION_SYNC_OUTCOME_UNKNOWN$') as error:
        mod.import_snapshot(sample(),tmp_path/'private')
    assert error.value.imported is None
    assert (tmp_path/'private/accounts/ozon/home/session.json').is_file()


def test_failure_after_confirmed_save_is_not_ready_not_rejected(mod,tmp_path,monkeypatch):
    remove=Path.rmdir
    def fail_on_import_lock(path):
        if path.name.endswith('.import-lock'):raise OSError('private fixture path')
        return remove(path)
    monkeypatch.setattr(Path,'rmdir',fail_on_import_lock)
    with pytest.raises(mod.SnapshotImportError,match='^SESSION_IMPORT_FINALIZE_FAILED$') as error:
        mod.import_snapshot(sample(),tmp_path/'private')
    assert error.value.imported is True
    assert (tmp_path/'private/accounts/ozon/home/session.json').is_file()


def address_fixture(mod, root, *, status='verified', stale=False):
    import hashlib
    snapshot=sample('ozon','catalog')
    mod.import_snapshot(snapshot,root)
    folder=root/'address-state';folder.mkdir(mode=0o700)
    base=root/'ozon-cookies.json'
    doc={'address':'Fixture City, Fixture Street 12','cookies':mod.read_private(base)['cookies'],
         'base_cookie_sha256':'0'*64 if stale else hashlib.sha256(base.read_bytes()).hexdigest(),
         'status':status,'generation':3}
    mod.save_private(folder/'state.json',doc)
    return snapshot,base,folder


def test_ozon_refresh_archives_only_verified_overlay(mod,tmp_path):
    snapshot,base,folder=address_fixture(mod,tmp_path/'private')
    before=(folder/'state.json').read_bytes()
    snapshot['captured_at']+=1
    mod.import_snapshot(snapshot,base.parent)
    assert not (folder/'state.json').exists()
    archived=list(folder.glob('state.json.retired-*'))
    assert len(archived)==1 and archived[0].read_bytes()==before
    assert archived[0].stat().st_mode & 0o777 == 0o600
    assert mod.read_private(base)['imported_at']==snapshot['captured_at']


@pytest.mark.parametrize('status,stale',[('pending',False),('unknown',False),('verified',True)])
def test_ozon_refresh_refuses_uncertain_overlay_before_base_write(mod,tmp_path,status,stale):
    snapshot,base,folder=address_fixture(mod,tmp_path/'private',status=status,stale=stale)
    before=base.read_bytes();state=(folder/'state.json').read_bytes()
    snapshot['captured_at']+=1
    with pytest.raises(ValueError,match='ADDRESS_STATE'):
        mod.import_snapshot(snapshot,base.parent)
    assert base.read_bytes()==before and (folder/'state.json').read_bytes()==state
    assert not base.with_name(base.name+'.previous').exists()
    assert not list(folder.glob('state.json.retired-*'))


def test_ozon_refresh_identical_snapshot_preserves_verified_overlay(mod,tmp_path):
    snapshot,base,folder=address_fixture(mod,tmp_path/'private')
    before=(folder/'state.json').read_bytes()
    mod.import_snapshot(snapshot,base.parent)
    assert (folder/'state.json').read_bytes()==before
    assert not list(folder.glob('state.json.retired-*'))


def test_ozon_refresh_does_not_require_old_base_ttl_to_be_live(mod,tmp_path):
    import hashlib
    snapshot,base,folder=address_fixture(mod,tmp_path/'private')
    old=mod.read_private(base);old['imported_at']=time.time()-7200;old['valid_until']=old['imported_at']+3600
    mod.save_private(base,old)
    doc=mod.read_private(folder/'state.json');doc['base_cookie_sha256']=hashlib.sha256(base.read_bytes()).hexdigest()
    doc['cookies'][0]['expires']=time.time()-3600;doc['cookies'][0]['session']=False
    mod.save_private(folder/'state.json',doc)
    mod.import_snapshot(snapshot,base.parent)
    assert not (folder/'state.json').exists()
    assert mod.read_private(base)['valid_until']>time.time()


def test_ozon_refresh_holds_same_lock_through_commit_even_without_overlay(mod,tmp_path,monkeypatch):
    import fcntl
    snapshot,base,folder=address_fixture(mod,tmp_path/'private')
    (folder/'state.json').unlink()
    save=mod.save_private
    observed=[]
    def checked(path,value,**kwargs):
        if path==base:
            fd=os.open(folder/'lock',os.O_RDWR)
            try:
                with pytest.raises(BlockingIOError):fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
                observed.append(True)
            finally:os.close(fd)
        return save(path,value,**kwargs)
    monkeypatch.setattr(mod,'save_private',checked)
    mod.import_snapshot(snapshot,base.parent)
    assert observed==[True]


def test_ozon_refresh_busy_lock_refuses_before_write(mod,tmp_path,monkeypatch):
    import fcntl
    snapshot,base,folder=address_fixture(mod,tmp_path/'private')
    before=base.read_bytes();fd=os.open(folder/'lock',os.O_RDWR|os.O_CREAT,0o600)
    ticks=iter([0,21]);monkeypatch.setattr(mod.time,'monotonic',lambda:next(ticks))
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        with pytest.raises(ValueError,match='ADDRESS_STATE_LOCK_TIMEOUT'):mod.import_snapshot(snapshot,base.parent)
    finally:os.close(fd)
    assert base.read_bytes()==before and (folder/'state.json').exists()
    assert not base.with_name(base.name+'.previous').exists()


def test_ozon_refresh_archive_failure_is_unknown_and_retains_stale_proof(mod,tmp_path,monkeypatch):
    snapshot,base,folder=address_fixture(mod,tmp_path/'private')
    before=(folder/'state.json').read_bytes();snapshot['captured_at']+=1
    def fail(*args,**kwargs):raise OSError('fixture')
    monkeypatch.setattr(mod.os,'rename',fail)
    with pytest.raises(ValueError,match='SESSION_SYNC_OUTCOME_UNKNOWN'):mod.import_snapshot(snapshot,base.parent)
    assert mod.read_private(base)['imported_at']==snapshot['captured_at']
    assert (folder/'state.json').read_bytes()==before


@pytest.mark.parametrize('kind',['symlink','permissions'])
def test_ozon_refresh_unsafe_address_directory_refuses(mod,tmp_path,kind):
    snapshot,base,folder=address_fixture(mod,tmp_path/'private')
    if kind=='symlink':
        moved=folder.with_name('original');folder.rename(moved);folder.symlink_to(moved)
    else:folder.chmod(0o755)
    before=base.read_bytes()
    with pytest.raises(ValueError,match='ADDRESS_STATE_INVALID'):mod.import_snapshot(snapshot,base.parent)
    assert base.read_bytes()==before
