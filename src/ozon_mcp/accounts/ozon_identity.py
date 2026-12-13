"""Explicit local Ozon history identity; never authentication or a migration."""
from __future__ import annotations
import os
import re
import time
from .core import AccountError,LABEL,digest

FIELDS={'history_identity','buyer_fingerprint'}


def binding(adapter):
    if adapter=={}:return None
    if (not isinstance(adapter,dict) or set(adapter)!=FIELDS
            or adapter.get('history_identity')!='ozon_user_cookie'
            or not isinstance(adapter.get('buyer_fingerprint'),str)
            or not re.fullmatch('[0-9a-f]{64}',adapter['buyer_fingerprint'])):
        raise AccountError('ADAPTER_CONFIG_INVALID')
    return adapter['buyer_fingerprint']


def buyer_fingerprint(snapshot,account,*,live=False):
    """Hash one imported root cookie; never export its value or treat it as login proof."""
    if (not isinstance(account,str) or not LABEL.fullmatch(account)
            or not isinstance(snapshot,dict) or snapshot.get('store')!='ozon'
            or snapshot.get('scope')!='account' or snapshot.get('context_id')!=account):
        raise AccountError('OZON_HISTORY_BUYER_MISMATCH')
    # Refuse name collisions/shadowing rather than choosing a cookie by order.
    cookies=[c for c in snapshot.get('cookies',[]) if c.get('name')=='__Secure-user-id']
    if len(cookies)!=1:raise AccountError('OZON_HISTORY_BUYER_MISMATCH')
    c=cookies[0];domain=c.get('domain');value=c.get('value')
    applicable=(domain in ('.ozon.ru','ozon.ru') and c.get('hostOnly') is False
                or domain in ('.www.ozon.ru','www.ozon.ru'))
    if (not applicable or c.get('path')!='/' or c.get('secure') is not True
            or 'partitionKey' in c or not isinstance(value,str)
            or (live and c.get('expires') is not None and c['expires']<=time.time())
            or not re.fullmatch(r'[1-9][0-9]{0,19}',value)):
        raise AccountError('OZON_HISTORY_BUYER_MISMATCH')
    # Exact formula of the operator's pre-rotation private witness.
    return digest({'store':'ozon','account':account,'buyer':value,'basis':'bound_http_history_identity'})


def history_generation(config,snapshot,*,live=False):
    expected=binding(config['adapter'])
    if expected is None:return None
    if buyer_fingerprint(snapshot,config['account'],live=live)!=expected:
        raise AccountError('OZON_HISTORY_BUYER_MISMATCH')
    return digest({'store':'ozon','account':config['account'],'buyer':expected,
                   'basis':'bound_http_history_identity'})


def bind(config_root,state_root,*,account,expected_session_sha256,expected_buyer_fingerprint):
    """Local operator only: exact private witnesses, existing config, no history carry."""
    from .runtime import Runtime,load_session
    from ..browser_history import _session_fence
    from ..store_sessions import save_private
    if any(not isinstance(v,str) or not re.fullmatch('[0-9a-f]{64}',v)
           for v in (expected_session_sha256,expected_buyer_fingerprint)):
        raise AccountError('OZON_HISTORY_BUYER_MISMATCH')
    runtime=Runtime(config_root,state_root,store='ozon',account=account)
    with _session_fence(runtime):
        original=runtime.configuration()
        snapshot=load_session(runtime.config_base/'session.json','ozon',account,live=True)
        if digest(snapshot)!=expected_session_sha256:raise AccountError('SESSION_CHANGED')
        if buyer_fingerprint(snapshot,account,live=True)!=expected_buyer_fingerprint:
            raise AccountError('OZON_HISTORY_BUYER_MISMATCH')
        old=binding(original['adapter'])
        if old not in (None,expected_buyer_fingerprint):raise AccountError('BUYER_BINDING_CONFLICT')
        updated={**original,'adapter':{'history_identity':'ozon_user_cookie','buyer_fingerprint':expected_buyer_fingerprint}}
        def current(expected_config):
            latest=load_session(runtime.config_base/'session.json','ozon',account,live=True)
            if runtime.configuration()!=expected_config or digest(latest)!=expected_session_sha256:
                raise AccountError('SESSION_CHANGED')
            if buyer_fingerprint(latest,account,live=True)!=expected_buyer_fingerprint:
                raise AccountError('OZON_HISTORY_BUYER_MISMATCH')
        current(original)
        if updated!=original:
            save_private(runtime.config_base/'config.json',updated,backup=True)
            fd=os.open(runtime.config_base,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
            try:os.fsync(fd)
            finally:os.close(fd)
        current(updated)
    return {'version':1,'store':'ozon','account':account,'buyer_fingerprint':expected_buyer_fingerprint,
            'config_revision':digest(updated),'bound':True,'live_verified':False,'authenticated_verified':False}
