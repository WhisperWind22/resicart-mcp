"""AliExpress RU's public guest search feed; no challenge or browser fallback."""
import json
import re
import time
from urllib.parse import parse_qs, urlencode, urlsplit
from .grocery import StoreError, amount
from . import store_gate


def _invalid_identity(stage, value, index):
    """Log only bounded structural categories, never the value or URL parameters."""
    from . import diagnostics
    kind = ('null' if value is None else 'bool' if type(value) is bool else
            type(value).__name__ if type(value) in (str, int, float, list, dict) else 'other')
    shape = 'not_applicable'
    if stage == 'url':
        shape = 'not_string' if not isinstance(value, str) else 'invalid'
        if isinstance(value, str) and len(value) <= 2000:
            try:
                u = urlsplit(value)
                relative = not u.scheme and not u.netloc
                if not relative and (u.scheme != 'https' or u.netloc not in ('aliexpress.ru', 'www.aliexpress.ru')):
                    shape = 'foreign_origin'
                else:
                    prefix = 'relative' if relative else 'ali'
                    suffix = ('prefixed' if re.fullmatch(r'/item/[01]_[0-9]+\.html', u.path) else
                              'numeric' if re.fullmatch(r'/item/[0-9]+\.html', u.path) else 'other' if relative else 'other_path')
                    shape = prefix + '_' + suffix
            except ValueError:
                pass
    diagnostics.record('response_refused', component='fashion_http', store='aliexpress', operation='search',
                       code='INVALID_PRODUCT', hop=index, ali_stage=stage, ali_value_type=kind, ali_route_shape=shape)


def _one_price_widget(value):
    if not isinstance(value, str) or len(value) > 2000:
        return False
    try:
        url = urlsplit(value)
        return (url.scheme == 'https' and url.netloc in ('aliexpress.ru', 'www.aliexpress.ru')
                and url.path == '/one-price' and not url.fragment)
    except ValueError:
        return False


def search(reader, query):
    from .fashion import MAX_BODY, _LAST_REQUEST
    original = 'https://aliexpress.ru/wholesale?' + urlencode({'SearchText': query})
    def send(url, payload=None):
        store_gate.check('aliexpress')
        delay = max(0, 2 - (time.monotonic() - _LAST_REQUEST.get('aliexpress', -1e9)))
        if reader.deadline - time.monotonic() <= delay: raise StoreError('REQUEST_BUDGET_EXCEEDED')
        time.sleep(delay)
        if reader.deadline <= time.monotonic(): raise StoreError('REQUEST_BUDGET_EXCEEDED')
        _LAST_REQUEST['aliexpress'] = time.monotonic()
        body, overflow = bytearray(), False
        def receive(chunk):
            nonlocal overflow
            if len(body) + len(chunk) > MAX_BODY:
                overflow = True
                return 0xFFFFFFFF
            body.extend(chunk); return len(chunk)
        kwargs = dict(timeout=min(20, reader.deadline-time.monotonic()), verify=True,
                      allow_redirects=False, content_callback=receive,
                      headers={'Accept-Language':'ru-RU,ru;q=0.9', 'Origin':'https://aliexpress.ru', 'Referer':original})
        if reader.settings.get('user_agent'): kwargs['headers']['User-Agent'] = reader.settings['user_agent']
        if payload is not None: kwargs['json'] = payload
        try: response = reader.session.request('POST' if payload is not None else 'GET', url, **kwargs)
        except Exception: raise StoreError('RESPONSE_TOO_LARGE' if overflow else 'HTTP_REQUEST_FAILED') from None
        if overflow: raise StoreError('RESPONSE_TOO_LARGE')
        if response.status_code in (401,403,429) or store_gate.is_challenge(body.decode('utf-8',errors='replace')):
            store_gate.refuse('aliexpress', 'CHALLENGE_OR_HTTP_REFUSAL', response.headers.get('retry-after'))
            raise StoreError('HTTP_ONLY_BLOCKED')
        return response, bytes(body)
    response, _ = send(original)
    if response.status_code == 302:
        redirect = response.headers.get('location', '')
        try: u = urlsplit(redirect)
        except (ValueError, TypeError): raise StoreError('ALI_REDIRECT_DENIED') from None
        if (u.scheme != 'https' or u.netloc != 'login.aliexpress.ru' or u.fragment
                or u.path != '/aer-api/v2/bx/session/v1/web/aer-cookie/set-directly'
                or set(parse_qs(u.query)) != {'cookie_sync_parameters'} or len(redirect) > 8192):
            raise StoreError('ALI_REDIRECT_DENIED')
        response, _ = send(redirect)
        try: back = urlsplit(response.headers.get('location', ''))
        except (ValueError, TypeError): raise StoreError('ALI_REDIRECT_DENIED') from None
        back_query = parse_qs(back.query)
        back_query.pop('utm_referrer', None)  # Tracking is discarded; we never follow the return URL.
        if (response.status_code != 302 or back.scheme != 'https' or back.netloc != 'aliexpress.ru'
                or back.path != '/wholesale' or back.fragment
                or back_query != parse_qs(urlsplit(original).query)):
            raise StoreError('ALI_REDIRECT_DENIED')
    elif response.status_code != 200: raise StoreError('UPSTREAM_ERROR')
    response, raw = send('https://aliexpress.ru/aer-webapi/v1/search',
                         {'searchText':query, 'page':1, 'g':'y', 'searchInfo':'', 'source':'direct'})
    if response.status_code != 200: raise StoreError('UPSTREAM_ERROR')
    if 'application/json' not in response.headers.get('content-type','').lower(): raise StoreError('ALI_FEED_UNAVAILABLE')
    try: data = json.loads(raw)
    except (ValueError,RecursionError): raise StoreError('ALI_SCHEMA_CHANGED') from None
    return data


def items(data):
    from .fashion import base_item, images, product_id
    if not isinstance(data,dict) or data.get('error') or not isinstance(data.get('data'),dict): raise StoreError('ALI_SCHEMA_CHANGED')
    feed = data['data'].get('productsFeed')
    if not isinstance(feed,dict): raise StoreError('ALI_SCHEMA_CHANGED')
    rows = feed.get('productsV2')
    if not isinstance(rows,list): raise StoreError('ALI_SCHEMA_CHANGED')
    out=[]
    for index, row in enumerate(rows[:100]):
        if not isinstance(row,dict): raise StoreError('ALI_SCHEMA_CHANGED')
        container=row.get('snippetContainer')
        if not isinstance(container,dict): continue  # Explicit non-product widgets are not products.
        try:
            own=container['itemData']; props=own['properties']; pdp=own['pdpInfo']; pre=pdp['preloadedData']
            try: sku=product_id('aliexpress',props['id'])
            except StoreError as exc:
                if str(exc)=='INVALID_PRODUCT': _invalid_identity('id',props['id'],index)
                raise
            if _one_price_widget(pdp['url']):
                if not isinstance(pre['title'],str) or not pre['title'].strip(): raise ValueError
                continue  # Observed landing-page widget, not a product PDP.
            try: url_sku=product_id('aliexpress',pdp['url'])
            except StoreError as exc:
                if str(exc)=='INVALID_PRODUCT': _invalid_identity('url',pdp['url'],index)
                raise
            if url_sku != sku: raise StoreError('PRODUCT_IDENTITY_UNVERIFIED')
            if not isinstance(pre['title'],str) or not pre['title'].strip(): raise ValueError
        except StoreError: raise
        except (KeyError,TypeError,ValueError): raise StoreError('ALI_SCHEMA_CHANGED') from None
        item=base_item('aliexpress',sku,pre['title'])
        gallery=[];queue=[container.get('presentations',[])];seen=0
        while queue and seen < 3000:
            node=queue.pop();seen+=1
            if isinstance(node,list):queue.extend(node[:100])
            elif isinstance(node,dict):
                g=node.get('gallery')
                if isinstance(g,dict) and isinstance(g.get('images'),list):gallery.extend(g['images'])
                queue.extend(x for x in node.values() if isinstance(x,(dict,list)))
        item['images']=images('aliexpress',gallery)
        price=pre.get('price')
        if isinstance(price,dict) and price.get('currency') in ('RUB','USD','EUR','CNY'):
            item['price']={'amount':amount(price.get('value'),'rub'),'currency':price['currency'],
                           'basis':'search_preselected_sku_not_checkout'}
        item['selected_sku_id']=str(props.get('preselectSkuId',''))[:80] or None
        out.append(item)
    if rows and not out: raise StoreError('ALI_SCHEMA_CHANGED')
    return out
