"""Explicit public Lenta search projection; no HTTP, headers, cookies or account data."""
import json
import math
import re
import time

from .accounts.core import AccountError, canonical
from .lenta_native import FLAGS, URL, _items
from .grocery import StoreError

KEYS={'version','store','context_id','incognito','query','source_url','captured_at','capture_id',
      'browser_login_observed','source_kind','source_method','source_status','content_type',
      'items','reported_total'}
ROW_KEYS={'id','name','slug','storeId','prices','images'}
PRICE_KEYS={'price','priceRegular','cost','costRegular',*FLAGS}
IMAGE_KEYS={'id','position','medium'}


def normalize(data, *, now=None, importing=False):
    from .browser_catalog import TTL, MAX_BYTES, query_key
    now=time.time() if now is None else now
    try:
        if (not isinstance(data,dict) or set(data)!=KEYS or type(data['version']) is not int
                or data['version']!=2 or data['store']!='lenta' or data['context_id']!='home'
                or data['incognito'] is not False or data['browser_login_observed'] is not False
                or data['source_url']!=URL
                or data['source_kind']!='browser_network_projection' or data['source_method']!='POST'
                or type(data['source_status']) is not int or data['source_status']!=200
                or data['content_type']!='application/json' or not isinstance(data['capture_id'],str)
                or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',data['capture_id'])):
            raise ValueError
        query_key(data['query'])
        if len(data['query'])>200 or '\x7f' in data['query']:
            raise AccountError('BROWSER_CATALOG_QUERY_INVALID')
        captured=data['captured_at']
        if (type(captured) not in (int,float) or not math.isfinite(captured) or captured<0
                or captured>now+30 or captured+TTL<=now or importing and captured<now-120):
            raise AccountError('BROWSER_CATALOG_EXPIRED')
        rows=data['items']
        if not isinstance(rows,list) or not 1<=len(rows)<=40:
            raise ValueError
        for row in rows:
            if (not isinstance(row,dict) or set(row)!=ROW_KEYS or not isinstance(row['prices'],dict)
                    or set(row['prices'])!=PRICE_KEYS or not isinstance(row['images'],list)
                    or any(not isinstance(image,dict) or set(image)!=IMAGE_KEYS for image in row['images'])):
                raise ValueError
        _items({'items':rows,'total':data['reported_total']})
        if len(canonical(data).encode())>MAX_BYTES:raise ValueError
        return json.loads(canonical(data))
    except AccountError:
        raise
    except (ValueError,TypeError,KeyError,AttributeError,RecursionError,StoreError):
        raise AccountError('BROWSER_CATALOG_INVALID') from None


def products(snapshot):
    """Reuse the exact catalogue mapper after strict snapshot validation."""
    return _items({'items':snapshot['items'],'total':snapshot['reported_total']})[0]


def product_id(value):
    if not isinstance(value,str) or not re.fullmatch(r'[1-9][0-9]{0,11}',value):
        raise AccountError('INVALID_PRODUCT')
    return value
