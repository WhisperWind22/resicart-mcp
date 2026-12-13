"""One-hour first-party Lenta catalogue headers, never account or CDN credentials."""
import math
import os
from pathlib import Path
import re
import time
import uuid

from .grocery import StoreError

NAMES = frozenset('sessiontoken deviceid client app-version x-delivery-mode x-organization-id x-domain x-platform x-retail-brand x-query-host x-device-brand x-device-id x-device-name x-device-os x-device-os-version x-device-web-platform'.split())
SOURCES = frozenset('https://lenta.com/api-gateway/v1/catalog/items'+suffix for suffix in ('','/selections'))
KEYS = {'version','captured_at','source_method','source_url','status','content_type','headers'}


def number(value):
    return type(value) in (int,float) and math.isfinite(value)


def validate(value, captured, *, now=None):
    """Validate original request metadata without extending either capture clock."""
    version=value.get('version') if isinstance(value,dict) else None
    expected=KEYS|{'header_source','wire_verified'} if version==2 else KEYS
    if (not isinstance(value,dict) or set(value)!=expected or type(version) is not int
            or version not in (1,2) or value['source_method']!='POST' or value['source_url'] not in SOURCES
            or type(value['status']) is not int or value['status']!=200 or value['content_type']!='application/json'
            or not number(captured) or not number(value['captured_at'])
            or not 0<=captured-value['captured_at']<=60):
        raise ValueError('LENTA_CATALOG_SESSION_INVALID')
    if version==2 and (value['header_source']!='request_event' or value['wire_verified'] is not False):
        raise ValueError('LENTA_CATALOG_SESSION_INVALID')
    if now is not None and not now-300<=value['captured_at']<=now+30:
        raise ValueError('LENTA_CATALOG_SESSION_INVALID')
    h=value['headers']
    if not isinstance(h,dict) or set(h)!=NAMES:
        raise ValueError('LENTA_CATALOG_SESSION_INVALID')
    for key,v in h.items():
        if (not isinstance(v,str) or len(v)>(8192 if key=='sessiontoken' else 256)
                or any(ord(c)<32 or ord(c)>126 for c in v)
                or not v and key not in ('x-organization-id','x-device-brand','x-device-name')):
            raise ValueError('LENTA_CATALOG_SESSION_INVALID')
    if sum(len(k)+len(v) for k,v in h.items())>16384:
        raise ValueError('LENTA_CATALOG_SESSION_INVALID')
    try:
        if str(uuid.UUID(h['deviceid']))!=h['deviceid'] or h['deviceid']!=h['x-device-id']:
            raise ValueError
    except ValueError:
        raise ValueError('LENTA_CATALOG_SESSION_INVALID') from None
    fixed={'x-delivery-mode':'delivery','x-query-host':'lenta.com','x-platform':'omniweb',
           'x-retail-brand':'lo','x-device-web-platform':'desktop_web','x-device-os':'Web'}
    if (any(h[k]!=v for k,v in fixed.items())
            or not re.fullmatch(r'[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}',h['app-version'])
            or h['client']!='angular_web_'+h['app-version']
            or not re.fullmatch(r'[a-z0-9-]{1,64}',h['x-domain'])
            or not re.fullmatch(r'[0-9]{1,4}(?:\.[0-9]{1,4}){0,3}',h['x-device-os-version'])):
        raise ValueError('LENTA_CATALOG_SESSION_INVALID')
    return min(captured,value['captured_at'])+3600


class Context:
    def __init__(self, headers, user_agent, valid_until):
        self._headers=dict(headers);self._user_agent=user_agent;self.valid_until=valid_until

    def headers_for(self,url,method='GET'):
        post=method=='POST' and url=='https://lenta.com/api-gateway/v1/catalog/items'
        if not post and (method!='GET' or not isinstance(url,str) or not re.fullmatch(
                r'https://lenta\.com/api-gateway/v1/(?:catalog/items/[1-9][0-9]{0,11}\?timestamp=[0-9]{1,16}|reviews/list/[1-9][0-9]{0,11}\?page=1&pageSize=40)',url)):
            raise StoreError('LENTA_CATALOG_SESSION_INVALID')
        if time.time()>=self.valid_until:
            raise StoreError('LENTA_CATALOG_SESSION_EXPIRED')
        return dict(self._headers,**{'Accept':'application/json','User-Agent':self._user_agent})


def load():
    from .store_sessions import read_private
    root=Path(os.environ.get('SHOPPING_CONFIG_DIR') or
              str(Path(os.environ.get('XDG_CONFIG_HOME',str(Path.home()/'.config')))/'ozon-mcp'))
    path=root/'contexts/home/lenta-cookies.json'
    if not path.exists():
        raise StoreError('LENTA_CATALOG_SESSION_REQUIRED')
    try:
        data=read_private(path)
        if (not isinstance(data,dict) or set(data)!={'version','store','context_id','cookies','captured_at','valid_until','user_agent','lenta_catalog'}
                or type(data['version']) is not int or data['version']!=3 or data['store']!='lenta'
                or data['context_id']!='home' or not isinstance(data['cookies'],list)
                or not isinstance(data['user_agent'],str) or not 1<=len(data['user_agent'])<=512
                or any(ord(c)<32 or ord(c)>126 for c in data['user_agent'])):
            raise ValueError
        until=validate(data['lenta_catalog'],data['captured_at'])
        if (not number(data['valid_until']) or data['valid_until']!=until
                or data['captured_at']>time.time()+30):
            raise ValueError
    except Exception:
        raise StoreError('LENTA_CATALOG_SESSION_INVALID') from None
    if time.time()>=until:
        raise StoreError('LENTA_CATALOG_SESSION_EXPIRED')
    return Context(data['lenta_catalog']['headers'],data['user_agent'],until)
