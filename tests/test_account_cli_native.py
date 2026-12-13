import importlib
import io
import json
from pathlib import Path
import struct
import subprocess
import sys
import time
import uuid
import pytest
from ozon_mcp.store_sessions import save_private, read_private


def cli():
    try:return importlib.import_module('ozon_mcp.accounts.cli')
    except ImportError:pytest.fail('Account CLI not implemented')


def test_init_creates_disabled_private_config_and_never_overwrites(tmp_path):
    c=cli();p=c.initialize(tmp_path/'config','lavka','primary')
    conf=read_private(p)
    assert conf['live_access'] is False and conf['permissions']['checkout'] is False
    assert p.stat().st_mode&0o777==0o600
    with pytest.raises(Exception):c.initialize(tmp_path/'config','lavka','primary')


def test_approval_without_terminal_is_rejected(monkeypatch,tmp_path):
    c=cli();monkeypatch.setattr(sys,'stdin',io.StringIO('APPROVE abc'))
    class Runtime:
        def local_preview(self,*args):pytest.fail('must reject before reading account')
    with pytest.raises(Exception,match='INTERACTIVE_APPROVAL_REQUIRED'):c.approve(Runtime(),'a'*32)


def test_generic_native_import_subprocess_and_origin_gate(tmp_path):
    root=Path(__file__).resolve().parents[1]
    target={'version':1,'transport':'local','python':sys.executable,'source_dir':str(root/'src'),
            'config_dir':str(tmp_path/'private'),'state_dir':str(tmp_path/'state')}
    cfg=tmp_path/'target.json';save_private(cfg,target)
    snap={'version':1,'store':'lamoda','context_id':'primary','scope':'account','incognito':True,
          'captured_at':time.time(),'account_consent':True,'yandex_sso_consent':False,'user_agent':'Fixture',
          'cookies':[{'name':'cookie','value':'private-fixture','domain':'.lamoda.ru','path':'/',
                      'secure':True,'hostOnly':False,'httpOnly':True,'sameSite':'lax','session':True,'expires':None}]}
    req={'version':1,'operation':'import_store','request_id':str(uuid.uuid4()),'context_id':'primary','snapshot':snap}
    raw=json.dumps(req).encode();framed=struct.pack('=I',len(raw))+raw
    ext='a'*32
    command=[sys.executable,str(root/'scripts/localcart-wb-native.py'),'--extension-id',ext,'--target-config',str(cfg)]
    denied=subprocess.run([*command,'chrome-extension://'+'b'*32+'/'],input=framed,capture_output=True,timeout=5)
    assert not (tmp_path/'private').exists()
    assert json.loads(denied.stdout[4:])['error']=='WB_NATIVE_ORIGIN_DENIED'
    result=subprocess.run([*command,'chrome-extension://'+ext+'/'],input=framed,capture_output=True,timeout=5)
    assert result.returncode==0
    receipt=json.loads(result.stdout[4:]);assert receipt['imported'] is True and receipt['authenticated_verified'] is False
    assert receipt['scope']=='account' and receipt['request_id']==req['request_id']
    assert b'private-fixture' not in result.stdout+result.stderr
    assert (tmp_path/'private/accounts/lamoda/primary/session.json').exists()


def test_native_legacy_wb_protocol_still_routes_to_wb(tmp_path):
    import importlib.util
    p=Path(__file__).parents[1]/'scripts/localcart-wb-native.py'
    spec=importlib.util.spec_from_file_location('native_compat',p);native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)
    class Sync:
        MAX_CAPTURE=512*1024
        def normalize_capture(self,*args):pass
        def encode(self,*args):return b'{}'
        def sync_capture(self,*args,**kwargs):return {'imported':True,'live_verified':False,'reload_strategy':'new_reader_per_request','auth_context_valid':True}
    msg={'version':1,'operation':'import_wb','request_id':str(uuid.uuid4()),'context_id':'home','snapshot':{'captured_at':time.time()}}
    assert native.handle(msg,Sync())['imported'] is True
