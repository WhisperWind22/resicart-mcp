"""No live credentials or merchant calls: headless renewal policy contracts."""
import copy
import json
import os
from pathlib import Path
import time

import pytest
from ozon_mcp import server_refresh as s
from ozon_mcp import store_sessions as sessions

NOW = 1800000000.0


def job(store='ozon', scope='catalog'):
    return {'store': store, 'scope': scope, 'context_id': 'home' if scope == 'catalog' else 'primary',
            'renew_cookie_names': ['session'], 'identity_cookie_names': ['uid'] if scope == 'account' else [],
            'account_consent': scope == 'account', 'yandex_sso_consent': False}


def config(tmp_path, jobs=None):
    return {'version': 1, 'enabled': True, 'config_dir': str(tmp_path/'config'),
            'state_dir': str(tmp_path/'state'), 'jobs': jobs or [job()]}


def cookie(name='session', value='fixture-session', *, domain='.ozon.ru', expires=None):
    return dict(name=name, value=value, domain=domain, path='/', secure=True,
                httpOnly=True, hostOnly=not domain.startswith('.'), session=expires is None,
                expires=expires, sameSite='lax')


def put_seed(tmp_path, j=None, *, captured=NOW-3500, value='fixture-session'):
    j=j or job()
    raw=dict(store=j['store'], cookies=[cookie(value=value)], imported_at=captured, valid_until=captured+3600)
    if j['scope']=='account':
        raw=dict(version=1, store=j['store'], context_id=j['context_id'], scope='account', incognito=True,
                 account_consent=True, yandex_sso_consent=False, user_agent='fixture-agent', captured_at=captured,
                 cookies=[cookie(value=value),cookie('uid','fixture-user')])
        raw=sessions.normalize_snapshot(raw, now=captured)
    elif j['store'] not in ('ozon','ozon_fresh'):
        raw['context_id']=j['context_id'];raw['version']=2;raw['captured_at']=raw.pop('imported_at')
        for c in raw['cookies']:c['domain']='.'+sessions.HOSTS[j['store']][0].removeprefix('www.')
    path=s.source_path(tmp_path/'config', j)
    sessions.save_private(path,raw)
    return path,raw


def test_new_headless_default_and_no_desktop_or_unsafe_flags(tmp_path):
    c=s.validate_config(config(tmp_path))
    o=s.launch_options(c)
    assert o['headless'] is True and o['channel']=='chromium' and o['chromium_sandbox'] is True
    assert 'args' not in o and 'executable_path' not in o
    c['browser']='headless-shell'
    assert 'channel' not in s.launch_options(c)


@pytest.mark.parametrize('key,value', [('enabled',False),('version',True),('timeout',float('nan')),
    ('min_available_mb',True),('min_available_mb',-1),('browser','firefox'),('extra','value'),
    ('config_dir','relative'),('proxy','http://remote.test'),('timeout',10000)])
def test_strict_configuration(tmp_path,key,value):
    c=config(tmp_path);c[key]=value
    with pytest.raises(s.ServerRefreshError):s.validate_config(c)


def test_account_consent_and_identity_requirements(tmp_path):
    j=job(scope='account');j['identity_cookie_names']=[]
    with pytest.raises(s.ServerRefreshError,match='CONFIG_INVALID'):s.validate_config(config(tmp_path,[j]))
    j=job(scope='account');j['account_consent']=False
    with pytest.raises(s.ServerRefreshError):s.validate_config(config(tmp_path,[j]))
    j=job();j['renew_cookie_names']=[]
    with pytest.raises(s.ServerRefreshError):s.validate_config(config(tmp_path,[j]))


def test_duplicate_shared_fresh_target_and_no_arbitrary_start_url(tmp_path):
    with pytest.raises(s.ServerRefreshError):s.validate_config(config(tmp_path,[job(),job('ozon_fresh')]))
    j=job();j['entry_url']='https://evil.test'
    with pytest.raises(s.ServerRefreshError):s.validate_config(config(tmp_path,[j]))


def test_seed_can_be_stale_only_for_browser_not_by_rewriting_original(tmp_path):
    path,raw=put_seed(tmp_path,captured=NOW-7200)
    before=path.read_bytes();c=s.validate_config(config(tmp_path))
    seed=s.load_seed(c,job(),now=NOW)
    assert seed['source_digest']==s.digest(raw) and seed['due']
    assert path.read_bytes()==before and raw['valid_until']<NOW
    with pytest.raises(s.ServerRefreshError,match='REAUTH_REQUIRED'):
        s.load_seed(c,job(),now=NOW+86400)


def test_seed_scope_and_identity_checked_before_browser(tmp_path):
    j=job(scope='account');path,raw=put_seed(tmp_path,j)
    raw['cookies']=[cookie()];sessions.save_private(path,raw)
    with pytest.raises(s.ServerRefreshError,match='IDENTITY_UNVERIFIED'):
        s.load_seed(s.validate_config(config(tmp_path,[j])),j,now=NOW)


def test_rotation_not_an_analytics_cookie_or_new_capture_time(tmp_path):
    _,raw=put_seed(tmp_path);seed=s.load_seed(s.validate_config(config(tmp_path)),job(),now=NOW)
    unchanged=copy.deepcopy(seed['snapshot']);unchanged['captured_at']=NOW
    unchanged['cookies'].append(cookie('analytics','new'))
    with pytest.raises(s.ServerRefreshError,match='NO_CREDENTIAL_ROTATION'):
        s.check_candidate(job(),seed,unchanged,now=NOW)
    changed=copy.deepcopy(unchanged);changed['cookies'][0]['value']='rotated-fixture'
    assert s.check_candidate(job(),seed,changed,now=NOW)['cookies'][0]['value']=='rotated-fixture'


def test_account_identity_change_or_loss_never_overwrites(tmp_path):
    j=job(scope='account');put_seed(tmp_path,j)
    seed=s.load_seed(s.validate_config(config(tmp_path,[j])),j,now=NOW)
    changed=copy.deepcopy(seed['snapshot']);changed['cookies'][0]['value']='new'
    changed['cookies'][1]['value']='other-user'
    with pytest.raises(s.ServerRefreshError,match='IDENTITY_CHANGED'):s.check_candidate(j,seed,changed,now=NOW)
    changed['cookies'].pop()
    with pytest.raises(s.ServerRefreshError,match='IDENTITY'):s.check_candidate(j,seed,changed,now=NOW)


def test_cookie_to_cdp_preserves_host_scope_and_partition():
    c=cookie(domain='www.ozon.ru'); c['partitionKey']={'topLevelSite':'https://ozon.ru','hasCrossSiteAncestor':False}
    p=s.cdp_seed_cookies([c])[0]
    assert p['url']=='https://www.ozon.ru/' and 'domain' not in p
    assert p['partitionKey']==c['partitionKey'] and 'expires' not in p
    assert s.cdp_seed_cookies([cookie()])[0]['domain']=='.ozon.ru'


def test_compare_and_swap_rejects_newer_import(tmp_path):
    now=time.time();path,raw=put_seed(tmp_path,captured=now-3500)
    seed=s.load_seed(s.validate_config(config(tmp_path)),job(),now=now)
    candidate=copy.deepcopy(seed['snapshot']);candidate['cookies'][0]['value']='rotated'
    candidate['captured_at']=now
    newer=copy.deepcopy(raw);newer['cookies'][0]['value']='newer-explicit-import';sessions.save_private(path,newer)
    with pytest.raises(Exception,match='SOURCE_CHANGED'):
        sessions.import_snapshot(candidate,tmp_path/'config',expected_digest=seed['source_digest'])
    assert json.loads(path.read_bytes())['cookies'][0]['value']=='newer-explicit-import'


def test_successful_cas_and_backup(tmp_path):
    now=time.time();path,raw=put_seed(tmp_path,captured=now-3500)
    seed=s.load_seed(s.validate_config(config(tmp_path)),job(),now=now)
    candidate=copy.deepcopy(seed['snapshot']);candidate['cookies'][0]['value']='rotated';candidate['captured_at']=now
    result=sessions.import_snapshot(candidate,tmp_path/'config',expected_digest=seed['source_digest'])
    assert result['imported'] and not result['live_verified']
    assert sessions.read_private(path.with_name(path.name+'.previous'))==raw


def test_navigation_and_mutation_guard():
    j=job()
    assert s.request_allowed(j,'GET','https://www.ozon.ru/')
    assert s.request_allowed(j,'GET','https://ir.ozone.ru/image.jpg')
    for method,url in [('POST','https://www.ozon.ru/api/composer-api.bx/_action/v2/addToCart'),
        ('GET','http://127.0.0.1:8000'),('GET','https://localhost/test'),('DELETE','https://www.ozon.ru/'),
        ('GET','https://www.ozon.ru/cart?clear=true'),('GET','file:///etc/passwd'),
        ('GET','https://www.ozon.ru/?url=%2Fcheckout'),('GET','https://169.254.169.254/latest')]:
        assert not s.request_allowed(j,method,url)
    assert s.request_allowed(job('wildberries'),'POST','https://www.wildberries.ru/__internal/antibot/api/v1/create-token')


def test_effective_memory_respects_cgroup_ancestors(tmp_path):
    mem=tmp_path/'meminfo';mem.write_text('MemAvailable: 2000000 kB\n')
    cg=tmp_path/'cg';cg.mkdir();(cg/'memory.max').write_text(str(400*1024**2));(cg/'memory.current').write_text(str(200*1024**2))
    assert s.available_memory_mb(meminfo=mem,cgroup=cg)==200
    (cg/'memory.max').write_text('max')
    assert s.available_memory_mb(meminfo=mem,cgroup=cg)>1900
    (cg/'memory.max').write_text('invalid')
    with pytest.raises(s.ServerRefreshError,match='RESOURCE_UNKNOWN'):s.available_memory_mb(meminfo=mem,cgroup=cg)


def test_status_contains_no_cookie_values_and_no_change_cooldown(tmp_path):
    now=time.time();put_seed(tmp_path,captured=now-3500)
    c=s.validate_config(config(tmp_path));calls=[]
    def worker(c,j):calls.append(j);return s.receipt(j,'NO_CREDENTIAL_ROTATION')
    first=s.run(c,worker=worker,memory=lambda:4096,now=now)
    assert first['results'][0]['code']=='NO_CREDENTIAL_ROTATION'
    second=s.run(c,worker=worker,memory=lambda:4096,now=now+1)
    assert second['results'][0]['code']=='COOLDOWN' and len(calls)==1
    assert 'fixture-session' not in json.dumps(first)


def test_resources_not_due_and_interactive_failure_skip_browser(tmp_path):
    now=time.time();path,raw=put_seed(tmp_path,captured=now)
    c=s.validate_config(config(tmp_path));calls=[]
    def worker(c,j):calls.append(1);return s.receipt(j,'INTERACTIVE_AUTH_REQUIRED')
    assert s.run(c,worker=worker,memory=lambda:1,now=now)['results'][0]['code']=='NOT_DUE'
    assert not calls
    assert s.run(c,worker=worker,memory=lambda:1,now=now+3500)['results'][0]['code']=='INSUFFICIENT_MEMORY'
    assert not calls
    assert s.run(c,worker=worker,memory=lambda:4096,now=now+3500)['results'][0]['code']=='INTERACTIVE_AUTH_REQUIRED'
    assert s.run(c,worker=worker,memory=lambda:4096,now=now+5500)['results'][0]['code']=='INTERACTIVE_AUTH_REQUIRED'
    assert len(calls)==1


def test_no_implicit_cloud_keys_or_proxy_and_no_root_worker(monkeypatch,tmp_path):
    monkeypatch.setenv('CONTROL_PLANE_API_KEY','secret-fixture');monkeypatch.setenv('HTTPS_PROXY','http://wrong.test')
    monkeypatch.setenv('SSH_AUTH_SOCK','secret-agent')
    env=s.worker_environment()
    assert not any(x in env for x in ('CONTROL_PLANE_API_KEY','HTTPS_PROXY','SSH_AUTH_SOCK','DISPLAY','WAYLAND_DISPLAY'))


@pytest.mark.parametrize('store', sorted(s.HOSTS))
def test_each_store_has_fixed_source_and_entry_url(tmp_path,store):
    j=job(store)
    if store=='wildberries':j['renew_cookie_names']=[]
    c=s.validate_config(config(tmp_path,[j]));j=c['jobs'][0]
    assert s.entry_url(j).startswith('https://')
    if store in ('ozon','ozon_fresh'):assert s.source_path(c['config_dir'],j).name=='ozon-cookies.json'
    else:assert s.source_path(c['config_dir'],j).name==store+'-cookies.json'


@pytest.mark.parametrize('path',['/api/cart/update','//evil.test/refresh','/auth/../checkout','/refresh?next=/order'])
def test_refresh_post_allowlist_cannot_enable_shopping(tmp_path,path):
    j=job();j['refresh_post_paths']=[path]
    with pytest.raises(s.ServerRefreshError):s.validate_config(config(tmp_path,[j]))


def test_second_server_sweep_is_excluded(tmp_path):
    with s.singleton(tmp_path/'state'):
        with pytest.raises(s.ServerRefreshError,match='BUSY'):
            with s.singleton(tmp_path/'state'):pass


def test_expired_real_cookie_is_not_revived(tmp_path):
    path,raw=put_seed(tmp_path)
    raw['cookies']=[cookie(expires=NOW-10)];sessions.save_private(path,raw)
    with pytest.raises(s.ServerRefreshError,match='REAUTH_REQUIRED'):
        s.load_seed(s.validate_config(config(tmp_path)),job(),now=NOW)


def test_failed_capture_cannot_write_secret_to_status(tmp_path):
    now=time.time();put_seed(tmp_path,captured=now-3500)
    c=s.validate_config(config(tmp_path))
    def worker(c,j):raise RuntimeError('SECRET_COOKIE_VALUE')
    out=s.run(c,worker=worker,memory=lambda:4096,now=now)
    assert 'SECRET_COOKIE_VALUE' not in json.dumps(out)
    saved=sessions.read_private(Path(c['state_dir'])/(s.job_key(c['jobs'][0])+'.status.json'))
    assert saved['code']=='IMPORT_OUTCOME_UNKNOWN'
    out=s.run(c,worker=worker,memory=lambda:4096,now=now+5000)
    assert out['results'][0]['code']=='IMPORT_OUTCOME_UNKNOWN'


def test_private_seed_rejects_symlink(tmp_path):
    path,_=put_seed(tmp_path);other=path.with_name('other.json');path.rename(other);path.symlink_to(other)
    with pytest.raises(s.ServerRefreshError,match='SEED_INVALID'):
        s.load_seed(s.validate_config(config(tmp_path)),job(),now=NOW)


@pytest.mark.parametrize('store',['ozon','ozon_fresh'])
@pytest.mark.parametrize('target',[
    '/my/orderlist', '/my/orderdetails/?order=fixture', '/my/profile',
    '/api/composer-api.bx/page/json/v2?url=%2Fmy%2Forderlist',
    '/api/entrypoint-api.bx/page/json/v2?url=%252Fmy%252Forderdetails%252F%253Forder%253Dfixture',
    '/?next=https%3A%2F%2Fwww.ozon.ru%2Fmy%2Forderlist',
])
def test_ozon_catalog_refresh_blocks_account_reads(store,target):
    assert not s.request_allowed(job(store),'GET','https://www.ozon.ru'+target)
    assert not s.request_allowed(job(store),'HEAD','https://www.ozon.ru'+target)


@pytest.mark.parametrize('target',[
    'https://www.ozon.ru/',
    'https://www.ozon.ru/api/composer-api.bx/page/json/v2?url=%2F',
    'https://www.ozon.ru/api/entrypoint-api.bx/page/json/v2?url=%252F',
    'https://ir.ozone.ru/assets/my-profile.js',
    'https://ir.ozone.ru/assets/my.js',
])
def test_ozon_catalog_refresh_keeps_bootstrap_assets(target):
    assert s.request_allowed(job(),'GET',target)


def test_account_read_guard_is_specific_to_ozon_catalog():
    url='https://www.ozon.ru/my/orderlist'
    assert s.request_allowed(job('ozon','account'),'GET',url)
    assert s.request_allowed(job('lamoda'),'GET',url)
