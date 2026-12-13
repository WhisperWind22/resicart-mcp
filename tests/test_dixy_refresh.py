"""New-guest renewal fixtures; no live HTTP or real credentials/coordinates."""
import copy
from http.cookiejar import Cookie, CookieJar
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import time

import pytest

from ozon_mcp import dixy_refresh as renew, store_gate
from ozon_mcp.accounts.core import AccountError, digest
from ozon_mcp.grocery import StoreError, private_json
from test_dixy_native import ADDRESS, DEPOT, address_html, product, response, private


@pytest.fixture(autouse=True)
def environment(monkeypatch):
    monkeypatch.setenv('LOCALCART_PROXY','socks5h://127.0.0.1:19633')
    store_gate._STATE.clear()
    yield
    store_gate._STATE.clear()


@pytest.fixture
def ready(tmp_path):
    created=time.time()-2400
    old={'version':2,'store':'dixy','context_id':'home','captured_at':created,'valid_until':created+3600,
         'cookies':[{'name':'guest','value':'old-private-fixture','domain':'dixy.ru','path':'/',
                     'hostOnly':True,'secure':True,'httpOnly':True,'session':True,'expires':None}]}
    profile={'version':1,'store':'dixy','context_id':'home','address':ADDRESS,'mode':'delivery',
             'depot_address':DEPOT,'depot_id':'12345','session_revision':digest(old),'source':'guest_catalog_selection'}
    policy={'version':1,'context_id':'home','address':ADDRESS,'lon':30.0,'lat':60.0,
            'coordinate_witness':{'source':'lavka_exact_house','address':ADDRESS,'observed_at':created,'sha256':'a'*64},
            'proxy':'socks5h://127.0.0.1:19633'}
    folder=tmp_path/'contexts/home'
    for name,value in [('dixy-cookies.json',old),('dixy-native.json',profile),('dixy-refresh.json',policy)]:private(folder/name,value)
    folder.chmod(0o700)
    return tmp_path,folder,old,profile,policy


class Fake:
    def __init__(self,pages=None,hook=None):
        self.pages=list(pages if pages is not None else ['<html><title>Dixy</title></html>',
            json.dumps({'ID':'12345','ADDRESS':DEPOT}),'\r\n    \n',address_html(),json.dumps(response()),address_html()])
        self.cookies=SimpleNamespace(jar=CookieJar());self.calls=[];self.closed=False;self.hook=hook
    def request(self,method,url,**kw):
        self.calls.append((method,url,kw))
        assert kw['allow_redirects'] is False and kw['verify'] is True and kw['timeout']<=20
        # New guest receives its own cookie; no original snapshot enters this session.
        if len(self.calls)==1 and method=='GET':
            self.cookies.jar.set_cookie(Cookie(0,'guest','new-private-fixture',None,False,'dixy.ru',False,False,'/',True,True,None,True,None,None,{'HttpOnly':None},False))
        if self.hook:self.hook(len(self.calls),method,url,kw)
        item=self.pages.pop(0)
        if isinstance(item,Exception):raise item
        status,text=item if isinstance(item,tuple) else (200,item)
        kw['content_callback'](text.encode())
        return SimpleNamespace(status_code=status,headers={})
    def close(self):self.closed=True


def state(folder,name):return private_json(folder/'dixy-refresh'/name,512*1024)


def test_new_guest_stage_preserves_active_files_and_creation_ttl(ready):
    root,folder,old,profile,_=ready
    def anchor(n,*args):
        if n==1:
            attempt=state(folder,'attempt.json')
            assert attempt['created_at']<=time.time() and attempt['status']=='preparing'
        if n==3:assert state(folder,'attempt.json')['status']=='pending'
    fake=Fake(hook=anchor);start=time.time()
    result=renew.refresh(root=root,session_factory=lambda:fake)
    candidate=state(folder,'candidate.json')
    assert result['status']=='verified' and result['published'] is False
    assert private_json(folder/'dixy-cookies.json',512*1024)==old
    assert private_json(folder/'dixy-native.json',32768)==profile
    assert candidate['snapshot']['captured_at']>=start
    assert candidate['snapshot']['valid_until']==candidate['snapshot']['captured_at']+3600
    assert candidate['snapshot']['cookies'][0]['value']=='new-private-fixture'
    assert all('old-private-fixture' not in str(call) for call in fake.calls)
    assert len(fake.calls)==6 and fake.closed
    selection=[kw['data'] for method,_,kw in fake.calls if method=='POST' and kw['data']['action']=='saveStore']
    assert selection==[{'action':'saveStore','isDelivery':'true','store_id':'12345','coords':'30.0,60.0','address':ADDRESS}]
    assert 'private-fixture' not in json.dumps(result)


def test_only_explicit_local_publish_changes_pair_and_keeps_original_times(ready):
    root,folder,_,_,_=ready
    staged=renew.refresh(root=root,session_factory=Fake);candidate=state(folder,'candidate.json')
    result=renew.publish(staged['request_id'],root=root)
    snap=private_json(folder/'dixy-cookies.json',512*1024);profile=private_json(folder/'dixy-native.json',32768)
    assert result['status']=='published' and snap==candidate['snapshot']
    assert profile['session_revision']==digest(snap)
    assert snap['captured_at']==candidate['snapshot']['captured_at']


def test_unknown_selection_blocks_all_automatic_network_and_exact_get_reconcile(ready, monkeypatch):
    root,folder,_,_,_=ready
    first=Fake(['<html><title>Dixy</title></html>',json.dumps({'ID':'12345','ADDRESS':DEPOT}),RuntimeError('lost')])
    result=renew.refresh(root=root,session_factory=lambda:first)
    assert result['status']=='requires_action' and state(folder,'attempt.json')['status']=='unknown'
    assert renew.refresh(root=root,session_factory=lambda:pytest.fail('no fresh session or POST'))['status']=='requires_action'
    from ozon_mcp import dixy_control
    control = dixy_control.status(root)
    with pytest.raises(StoreError, match='RECOVERY_REQUIRED'):
        renew.reconcile(result['request_id'], root=root, session_factory=lambda:pytest.fail('latched'))
    with monkeypatch.context() as clock:
        clock.setattr(dixy_control.time, 'time', lambda:control['retry_after_until'] + 1)
        dixy_control.clear(control['op_id'], root=root)
    recovered=Fake([address_html(),json.dumps(response()),address_html()])
    result=renew.reconcile(result['request_id'],root=root,session_factory=lambda:recovered)
    assert result['status']=='verified'
    assert all(method=='GET' for method,_,_ in recovered.calls)
    assert len([1 for method,_,kw in first.calls if method=='POST' and kw['data']['action']=='saveStore'])==1


def test_reconcile_changed_policy_does_not_create_unknown_http_operation(ready):
    root,folder,_,_,policy=ready
    staged=renew.refresh(root=root,session_factory=Fake)
    # A different but valid local witness is not the policy pinned by this guest.
    policy['coordinate_witness']['sha256']='b'*64
    private(folder/'dixy-refresh.json',policy)
    paths=[root/'address-state/dixy-control.json',folder/'dixy-refresh/attempt.json',
           folder/'dixy-refresh/candidate.json',folder/'dixy-cookies.json',folder/'dixy-native.json']
    before={path:path.read_bytes() for path in paths}
    with pytest.raises(StoreError,match='^DIXY_REFRESH_POLICY_CHANGED$'):
        renew.reconcile(staged['request_id'],root=root,
                        session_factory=lambda:pytest.fail('local policy mismatch opened transport'))
    assert {path:path.read_bytes() for path in paths}==before


@pytest.mark.parametrize('operation,code',[
    ('refresh','DIXY_REFRESH_POLICY_INVALID'),
    ('reconcile','DIXY_REFRESH_POLICY_CHANGED'),
])
def test_local_policy_recheck_failure_does_not_latch_http_unknown(ready,monkeypatch,operation,code):
    from contextlib import contextmanager
    from ozon_mcp import dixy_control
    root,folder,_,_,policy=ready
    staged=renew.refresh(root=root,session_factory=Fake) if operation=='reconcile' else None
    paths=[folder/'dixy-cookies.json',folder/'dixy-native.json']
    if staged:paths.extend([folder/'dixy-refresh/attempt.json',folder/'dixy-refresh/candidate.json'])
    before={path:path.read_bytes() for path in paths}
    real_operation=dixy_control.operation
    @contextmanager
    def change_policy_after_preflight(*args,**kwargs):
        with real_operation(*args,**kwargs) as lease:
            if operation=='refresh':policy['lon']='invalid local coordinate'
            else:policy['coordinate_witness']['sha256']='b'*64
            private(folder/'dixy-refresh.json',policy)
            yield lease
    monkeypatch.setattr(dixy_control,'operation',change_policy_after_preflight)
    options={'root':root,'session_factory':lambda:pytest.fail('local policy failure opened transport')}
    with pytest.raises(StoreError,match='^'+code+'$'):
        if staged:renew.reconcile(staged['request_id'],**options)
        else:renew.refresh(**options)
    assert dixy_control.status(root)['status']=='idle'
    assert dixy_control.status(root)['retry_after_until']==0
    assert {path:path.read_bytes() for path in paths}==before
    if not staged:assert not (folder/'dixy-refresh/attempt.json').exists()


@pytest.mark.parametrize('operation',['refresh','reconcile'])
def test_refresh_lock_enter_failure_does_not_latch_http_unknown(ready,monkeypatch,operation):
    from contextlib import contextmanager
    from ozon_mcp import dixy_control
    root,folder,*_=ready
    staged=renew.refresh(root=root,session_factory=Fake) if operation=='reconcile' else None
    paths=[folder/'dixy-cookies.json',folder/'dixy-native.json']
    if staged:paths.extend([folder/'dixy-refresh/attempt.json',folder/'dixy-refresh/candidate.json'])
    before={path:path.read_bytes() for path in paths}
    real_operation=dixy_control.operation
    @contextmanager
    def change_permissions_after_preflight(*args,**kwargs):
        with real_operation(*args,**kwargs) as lease:
            (folder/'dixy-refresh').chmod(0o755)
            yield lease
    monkeypatch.setattr(dixy_control,'operation',change_permissions_after_preflight)
    options={'root':root,'session_factory':lambda:pytest.fail('lock failure opened transport')}
    with pytest.raises(AccountError,match='^PRIVATE_DIRECTORY_PERMISSIONS$'):
        if staged:renew.reconcile(staged['request_id'],**options)
        else:renew.refresh(**options)
    assert dixy_control.status(root)['status']=='idle'
    assert dixy_control.status(root)['retry_after_until']==0
    assert {path:path.read_bytes() for path in paths}==before
    if not staged:assert not (folder/'dixy-refresh/attempt.json').exists()


def test_refresh_cli_preserves_shared_recovery_code(ready,monkeypatch,capsys):
    from ozon_mcp import dixy_control
    root,folder,*_=ready
    with dixy_control.operation(root):
        pass  # Synthetic unresolved operation, without any retailer request.
    path=root/'address-state/dixy-control.json';before=path.read_bytes()
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(root))
    monkeypatch.setattr(sys,'argv',['dixy_refresh','refresh'])
    monkeypatch.setattr(renew,'_new_session',lambda factory:pytest.fail('recovery guard opened transport'))
    assert renew.main()==1
    assert json.loads(capsys.readouterr().out)=={
        'status':'requires_action','code':'DIXY_CONTROL_RECOVERY_REQUIRED'}
    assert path.read_bytes()==before
    assert not (folder/'dixy-refresh/attempt.json').exists()


def test_reconcile_cli_preserves_local_policy_change_code(ready,monkeypatch,capsys):
    root,folder,_,_,policy=ready
    staged=renew.refresh(root=root,session_factory=Fake)
    policy['coordinate_witness']['sha256']='b'*64
    private(folder/'dixy-refresh.json',policy)
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(root))
    monkeypatch.setattr(sys,'argv',['dixy_refresh','reconcile','--request-id',staged['request_id']])
    monkeypatch.setattr(renew,'_new_session',lambda factory:pytest.fail('local policy mismatch opened transport'))
    assert renew.main()==1
    assert json.loads(capsys.readouterr().out)=={
        'status':'requires_action','code':'DIXY_REFRESH_POLICY_CHANGED'}


def test_active_context_change_prevents_publication(ready):
    root,folder,old,_,_=ready
    result=renew.refresh(root=root,session_factory=Fake)
    changed=copy.deepcopy(old);changed['cookies'][0]['value']='foreign-newer'
    private(folder/'dixy-cookies.json',changed)
    with pytest.raises(StoreError,match='ACTIVE_CONTEXT_CHANGED'):renew.publish(result['request_id'],root=root)
    assert private_json(folder/'dixy-cookies.json',512*1024)==changed


def test_partial_pair_publication_can_finish_without_network_or_new_timestamp(ready,monkeypatch):
    root,folder,_,_,_=ready
    result=renew.refresh(root=root,session_factory=Fake);candidate=state(folder,'candidate.json')
    real=renew._save
    def fail_profile(path,value):
        if path==folder/'dixy-native.json':raise OSError('disk')
        return real(path,value)
    monkeypatch.setattr(renew,'_save',fail_profile)
    with pytest.raises(OSError):renew.publish(result['request_id'],root=root)
    assert state(folder,'attempt.json')['status']=='publishing'
    monkeypatch.setattr(renew,'_save',real)
    assert renew.publish(result['request_id'],root=root)['status']=='published'
    assert private_json(folder/'dixy-cookies.json',512*1024)==candidate['snapshot']


def test_concurrent_prepare_is_locked_before_any_network(ready):
    root,_,_,_,_=ready
    with renew._locked('home',root):
        with pytest.raises(StoreError,match='REFRESH_BUSY'):
            renew.refresh(root=root,session_factory=lambda:pytest.fail('concurrent request'))


@pytest.mark.parametrize('reply',[(403,'denied'),(302,'redirect'),(200,'<html><title>Пройдите проверку</title></html>')])
def test_refusal_before_selection_stops_and_retains_recovery_boundary(ready,reply):
    root,folder,_,_,_=ready;fake=Fake([reply])
    assert renew.refresh(root=root,session_factory=lambda:fake)['status']=='requires_action'
    assert len(fake.calls)==1 and store_gate.status('dixy')['blocked']
    assert renew.refresh(root=root,session_factory=lambda:pytest.fail('must not retry'))['status']=='requires_action'


def test_foreign_target_or_proxy_rejected_before_guest_creation(ready,monkeypatch):
    root,folder,_,_,policy=ready
    policy['address']='Санкт-Петербург, Другая улица, 77';policy['coordinate_witness']['address']=policy['address']
    private(folder/'dixy-refresh.json',policy)
    with pytest.raises(StoreError,match='ADDRESS_NOT_APPROVED'):
        renew.refresh(root=root,session_factory=lambda:pytest.fail('no guest'))


def test_expired_candidate_cannot_be_published_or_freshened(ready,monkeypatch):
    root,folder,_,_,_=ready
    result=renew.refresh(root=root,session_factory=Fake);candidate=state(folder,'candidate.json')
    monkeypatch.setattr(renew.time,'time',lambda:candidate['snapshot']['valid_until']+1)
    with pytest.raises(StoreError,match='SESSION_EXPIRED'):renew.publish(result['request_id'],root=root)
    assert state(folder,'candidate.json')['snapshot']['captured_at']==candidate['snapshot']['captured_at']


def test_expired_old_guest_is_not_reused_and_does_not_prevent_new_guest(ready):
    root,folder,old,profile,_=ready
    old['captured_at']-=7200;old['valid_until']-=7200;profile['session_revision']=digest(old)
    private(folder/'dixy-cookies.json',old);private(folder/'dixy-native.json',profile)
    fake=Fake();result=renew.refresh(root=root,session_factory=lambda:fake)
    assert result['status']=='verified'
    assert state(folder,'candidate.json')['snapshot']['captured_at']>old['valid_until']


def test_empty_products_are_not_sufficient_catalogue_store_evidence(ready):
    root,folder,_,_,_=ready
    fake=Fake(['<title>Dixy</title>',json.dumps({'ID':'12345','ADDRESS':DEPOT}),'  ',address_html(),json.dumps(response([]))])
    result=renew.refresh(root=root,session_factory=lambda:fake)
    attempt=state(folder,'attempt.json')
    assert result['status']=='requires_action' and attempt['code']=='DIXY_REFRESH_NO_PRODUCTS'
    assert attempt['stage']=='verify_products' and attempt['status']=='unknown'


@pytest.mark.parametrize('change',['revision','store','context','address'])
def test_corrupted_candidate_cannot_publish_under_verified_intent(ready,change):
    root,folder,_,_,_=ready
    result=renew.refresh(root=root,session_factory=Fake);candidate=state(folder,'candidate.json')
    if change=='revision':candidate['profile']['session_revision']='f'*64
    elif change=='store':candidate['profile']['store']='other'
    elif change=='context':candidate['snapshot']['context_id']='other'
    else:candidate['profile']['address']='Санкт-Петербург, Чужая улица, 77'
    renew._save(folder/'dixy-refresh/candidate.json',candidate)
    with pytest.raises(StoreError,match='IDENTITY_MISMATCH|ADDRESS_NOT_APPROVED'):
        renew.publish(result['request_id'],root=root)


def test_checkpoint_pruner_preserves_unknown_intent_and_original_deadline(ready,monkeypatch):
    root,folder,_,_,_=ready
    result=renew.refresh(root=root,session_factory=lambda:Fake([
        '<title>Dixy</title>',json.dumps({'ID':'12345','ADDRESS':DEPOT}),RuntimeError('lost')]))
    attempt=state(folder,'attempt.json');candidate=state(folder,'candidate.json')
    assert renew.prune(root=root)==0
    monkeypatch.setattr(renew.time,'time',lambda:attempt['valid_until']+1)
    assert renew.prune(root=root)==1 and renew.prune(root=root)==0
    assert state(folder,'attempt.json')==attempt and attempt['status']=='unknown'
    receipt=state(folder,'candidate.json')
    assert receipt['snapshot_sha256']==digest(candidate['snapshot'])
    assert receipt['credentials_expired_at']==attempt['valid_until']
    assert 'snapshot' not in receipt and 'private-fixture' not in json.dumps(receipt)
    with pytest.raises(StoreError,match='SESSION_EXPIRED'):
        renew.reconcile(result['request_id'],root=root,session_factory=lambda:pytest.fail('no network'))


def test_checkpoint_pruner_skips_foreign_identity_and_missing_state(ready,monkeypatch,tmp_path):
    root,folder,_,_,_=ready
    result=renew.refresh(root=root,session_factory=Fake);candidate=state(folder,'candidate.json')
    candidate['request_id']='foreign';renew._save(folder/'dixy-refresh/candidate.json',candidate)
    monkeypatch.setattr(renew.time,'time',lambda:candidate['snapshot']['valid_until']+1)
    assert renew.prune(root=root)==0
    assert state(folder,'candidate.json')==candidate
    other=tmp_path/'absent';assert renew.prune(root=other)==0
    assert not other.exists()


def test_checkpoint_pruner_redacts_previous_guest_after_new_bootstrap_failure(ready,monkeypatch):
    root,folder,_,_,_=ready
    first=renew.refresh(root=root,session_factory=Fake)
    renew.publish(first['request_id'],root=root)
    previous=state(folder,'candidate.json')
    failed=renew.refresh(root=root,session_factory=lambda:Fake([RuntimeError('lost bootstrap')]))
    attempt=state(folder,'attempt.json')
    assert failed['status']=='requires_action' and attempt['stage']=='bootstrap'
    assert previous['request_id']!=attempt['request_id']
    from ozon_mcp import dixy_control
    control=(root/'address-state/dixy-control.json').read_bytes()
    active=[(folder/name).read_bytes() for name in ('dixy-cookies.json','dixy-native.json')]
    assert renew.prune(root=root)==0
    monkeypatch.setattr(renew.time,'time',lambda:attempt['valid_until']+1)
    assert renew.prune(root=root)==1
    receipt=state(folder,'candidate.json')
    assert receipt['request_id']==first['request_id']
    assert receipt['snapshot_sha256']==digest(previous['snapshot'])
    assert receipt['profile_sha256']==digest(previous['profile'])
    assert receipt['credentials_expired_at']==previous['snapshot']['valid_until']
    assert receipt['verified'] is True and 'snapshot' not in receipt
    assert renew.prune(root=root)==0
    assert state(folder,'attempt.json')==attempt
    assert (root/'address-state/dixy-control.json').read_bytes()==control
    assert [(folder/name).read_bytes() for name in ('dixy-cookies.json','dixy-native.json')]==active
    assert dixy_control.status(root)['reason']=='OUTCOME_UNKNOWN'


@pytest.mark.parametrize('change',['cookies','profile','unverified','context','ttl','deadline_type'])
def test_previous_checkpoint_redaction_requires_pinned_expired_pair(ready,monkeypatch,change):
    root,folder,_,_,_=ready
    first=renew.refresh(root=root,session_factory=Fake)
    renew.publish(first['request_id'],root=root)
    renew.refresh(root=root,session_factory=lambda:Fake([RuntimeError('lost bootstrap')]))
    attempt=state(folder,'attempt.json');candidate=state(folder,'candidate.json')
    if change=='cookies':attempt['baseline_cookies']='f'*64
    elif change=='profile':attempt['baseline_profile']='f'*64
    elif change=='unverified':candidate['verified']=False
    elif change=='context':candidate['snapshot']['context_id']='other'
    elif change=='ttl':candidate['snapshot']['valid_until']=candidate['snapshot']['captured_at']+3601
    else:candidate['snapshot']['valid_until']='expired'
    if change in ('context','ttl','deadline_type'):
        # A consistent digest alone cannot make an invalid checkpoint safe.
        candidate['profile']['session_revision']=digest(candidate['snapshot'])
        attempt['baseline_cookies']=digest(candidate['snapshot'])
        attempt['baseline_profile']=digest(candidate['profile'])
    renew._save(folder/'dixy-refresh/attempt.json',attempt)
    renew._save(folder/'dixy-refresh/candidate.json',candidate)
    monkeypatch.setattr(renew.time,'time',lambda:attempt['valid_until']+1)
    assert renew.prune(root=root)==0
    assert state(folder,'candidate.json')==candidate
    assert state(folder,'attempt.json')==attempt


def test_publish_respects_existing_browser_import_lock_before_any_active_write(ready):
    root,folder,old,profile,_=ready
    staged=renew.refresh(root=root,session_factory=Fake)
    lock=folder/'.dixy-cookies.json.import-lock';lock.mkdir(mode=0o700)
    try:
        with pytest.raises(StoreError,match='SESSION_IMPORT_BUSY'):
            renew.publish(staged['request_id'],root=root)
        assert private_json(folder/'dixy-cookies.json',512*1024)==old
        assert private_json(folder/'dixy-native.json',32768)==profile
    finally:lock.rmdir()


def test_native_refusal_prevents_fresh_guest_even_after_process_gate_reset(ready):
    from ozon_mcp import dixy_native, dixy_control
    from test_dixy_native import Fake as NativeFake
    root,folder,_,_,_=ready
    with pytest.raises(StoreError, match='HTTP_ONLY_BLOCKED'):
        dixy_native.search('молоко', root=root, session_factory=lambda:NativeFake([(403,'refused')]))
    store_gate._STATE.clear()  # Simulate another process with no in-memory gate.
    with pytest.raises(StoreError, match='DIXY_CONTROL_RECOVERY_REQUIRED'):
        renew.refresh(root=root, session_factory=lambda:pytest.fail('no fresh guest after shared refusal'))
    assert dixy_control.status(root)['reason'] == 'UPSTREAM_REFUSAL'
    assert not (folder/'dixy-refresh/attempt.json').exists()


def test_renewal_refusal_prevents_native_query_in_another_process_state(ready):
    from ozon_mcp import dixy_native, dixy_control
    root,_,_,_,_=ready
    result = renew.refresh(root=root, session_factory=lambda:Fake([(429,'refused')]))
    assert result['status'] == 'requires_action'
    store_gate._STATE.clear()
    with pytest.raises(StoreError, match='DIXY_CONTROL_RECOVERY_REQUIRED'):
        dixy_native.check(root=root, session_factory=lambda:pytest.fail('no native retry'))
    assert dixy_control.status(root)['reason'] == 'UPSTREAM_REFUSAL'


def test_racing_unfinished_local_attempt_does_not_latch_http_unknown(ready, monkeypatch):
    from contextlib import contextmanager
    from ozon_mcp import dixy_control
    root,folder,_,_,_=ready
    real_operation = dixy_control.operation
    @contextmanager
    def race_operation(*args, **kwargs):
        # Another local caller stages its intent after public preflight but before
        # _refresh rechecks under its existing refresh lock. No HTTP was sent.
        private(folder/'dixy-refresh/attempt.json', {'status':'pending'})
        with real_operation(*args, **kwargs) as lease:
            yield lease
    monkeypatch.setattr(dixy_control, 'operation', race_operation)
    result = renew.refresh(root=root, session_factory=lambda:pytest.fail('local preflight must stop HTTP'))
    assert result == {'status':'requires_action','code':'DIXY_REFRESH_UNFINISHED'}
    assert dixy_control.status(root)['status'] == 'idle'
    assert dixy_control.status(root)['retry_after_until'] == 0
