"""Bounded account HTTP; only vetted Lavka read redirects, no implicit retries."""
from __future__ import annotations
from http.cookiejar import Cookie, CookieJar
import json
import math
import re
import threading
import time
from urllib.parse import urlencode
from .core import AccountError, digest
from .adapters import key
from ..store_gate import is_challenge
from ..cooldown_reset import generation
from ..lavka_redirects import RedirectError, next_url

BLOCKED={}
_BLOCKED_LOCK=threading.Lock()
_RESET_GENERATIONS={}
_IDENTITY_FAILED={}
MAX_BODY=4*1024*1024
ORIGIN={'ozon':'https://www.ozon.ru','lavka':'https://lavka.yandex.ru','lamoda':'https://www.lamoda.ru'}
LAVKA={
 'search':('POST','/api/v1/providers/search/v3/lavka'),
 'cart':('POST','/api/v1/providers/cart/v1/retrieve'),
 'cart_write':('POST','/api/v1/providers/cart/v1/update'),
 'product':('POST','/api/v1/providers/v1/product'),
 'history':('GET','/api/v1/orders/v1/history/list'),
 'geo':('POST','/api/v1/providers/geo/v1/geocode'),
 'service':('GET','/api/v1/providers/v2/service-info'),
 'submit':('POST','/api/v1/orders/submit')}


def _consume_reset(store):
    token=generation(store)
    if token is not None and _RESET_GENERATIONS.get(store)!=token:
        _RESET_GENERATIONS[store]=token
        BLOCKED.pop(store,None)


def _check_cooldown(store):
    with _BLOCKED_LOCK:
        _consume_reset(store)
        if time.monotonic()<BLOCKED.get(store,0):raise AccountError('ACCOUNT_COOLDOWN')


def _refuse(store):
    with _BLOCKED_LOCK:
        # A reset observed before this refusal cannot release the new refusal.
        _consume_reset(store)
        BLOCKED[store]=time.monotonic()+900


def _record_response(store,method,url,status,*,operation=None,response=None):
    """Fixed HTTP metadata only; logging can never alter the request outcome."""
    try:
        from ..diagnostics import record,safe_url
        metadata={'component':'account_http','store':store,'status':status,
                  'code':'HTTP_'+str(status),'method':method,'source':safe_url(url)}
        if operation is not None:metadata['operation']=operation
        record('http_response',**metadata)
        if 300<=status<400:
            location=response.headers.get('location') or response.headers.get('Location')
            record('redirect',**metadata,target=safe_url(location,url),
                   location_present=isinstance(location,str) and bool(location))
    except Exception:
        pass


def route(store,operation,*,params=None,identifier=None):
    p=dict(params or {})
    if store=='ozon':
        prefix='/api/composer-api.bx/page/json/v2'
        if operation=='cart':return 'GET',prefix,{'url':'/cart'}
        if operation=='cart_page':
            from .ozon_cart import continuation
            if set(p)!={'url'}:raise AccountError('CART_CURSOR_INVALID')
            return 'GET','/api/entrypoint-api.bx/page/json/v2',{'url':continuation(p['url'])}
        if operation=='cart_write':return 'POST','/api/composer-api.bx/_action/v2/addToCart',{}
        if operation=='search':
            from .catalog import search_arguments
            if set(p)!={'query','limit','page'} or type(p['page']) is not int or p['page']!=1:raise AccountError('CATALOG_QUERY_INVALID')
            query,limit=search_arguments(p['query'],p['limit'])
            return 'GET',prefix,{'url':'/search/?'+urlencode({'text':query,'page':1})}
        if operation=='product':
            if not isinstance(identifier,str) or not re.fullmatch('[0-9]{1,20}',identifier):raise AccountError('INVALID_IDENTIFIER')
            return 'GET',prefix,{'url':'/product/'+identifier+'/'}
        if operation=='history':
            if set(p)-{'archiveOrdersStart'} or any(not isinstance(v,str) or not re.fullmatch('[0-9]{1,20}',v) for v in p.values()):raise AccountError('CURSOR_INVALID')
            return 'GET',prefix,{'url':'/my/orderlist?'+urlencode({'selectedTab':'archive',**p})}
        if operation=='order':
            if not isinstance(identifier,str) or not re.fullmatch(r'\d{6,}-\d{3,}',identifier):raise AccountError('INVALID_ORDER_ID')
            return 'GET',prefix,{'url':'/my/orderdetails/?order='+identifier}
    elif store=='lamoda':
        if operation=='history':
            if (set(p)!={'offset','limit','is_active_only'} or type(p['offset']) is not int
                    or not 0<=p['offset']<=1000000 or p['offset']%10
                    or type(p['limit']) is not int or p['limit']!=10 or p['is_active_only'] is not False):
                raise AccountError('CURSOR_INVALID')
            return 'GET','/api/v1/orders/list',{**p,'is_active_only':'false'}
        if operation=='order':
            if p:raise AccountError('REQUEST_PARAMETERS_DENIED')
            return 'GET','/api/v1/orders/details',{'order_number':key(identifier)}
    elif store=='lavka':
        if operation=='history_log':
            if p or identifier is not None:raise AccountError('REQUEST_PARAMETERS_DENIED')
            from .lavka_history import PATH
            return 'POST',PATH,{}
        if operation=='order':return 'GET','/api/v1/orders/v1/history/'+key(identifier),{}
        if operation in LAVKA:
            if operation=='history':
                if set(p)-{'count','lastOrderId'} or type(p.get('count')) is not int or not 1<=p['count']<=5:raise AccountError('CURSOR_INVALID')
                if 'lastOrderId' in p:key(p['lastOrderId'])
            elif operation=='service':
                if set(p)!={'position[location][0]','position[location][1]','fallbackCurrencySign','depotType'} or p['depotType'] not in ('regular','supermarket') or p['fallbackCurrencySign']!='₽':raise AccountError('DELIVERY_CONTEXT_INVALID')
                for name,limit in (('position[location][1]',90),('position[location][0]',180)):
                    if type(p[name]) not in (int,float) or not math.isfinite(p[name]) or not -limit<=p[name]<=limit:raise AccountError('DELIVERY_CONTEXT_INVALID')
            elif p:raise AccountError('REQUEST_PARAMETERS_DENIED')
            return (*LAVKA[operation],p)
    raise AccountError('CAPABILITY_UNAVAILABLE')


class HTTP:
    def __init__(self,store,snapshot,config,*,session_factory=None,proxy=None):
        if store not in ORIGIN:raise AccountError('CAPABILITY_UNAVAILABLE')
        if snapshot['valid_until']<=time.time():raise AccountError('SESSION_EXPIRED')
        self.store=store;self.snapshot=snapshot;self.origin=ORIGIN[store];self.config=config
        self.deadline=time.monotonic()+60;self.csrf=None;self.history_csrf=None;self.history_buyer=None
        jar=CookieJar()
        for c in snapshot['cookies']:
            if c['expires'] is not None and c['expires']<=time.time():continue
            jar.set_cookie(Cookie(0,c['name'],c['value'],None,False,c['domain'],not c['hostOnly'],c['domain'].startswith('.'),
              c['path'],True,c['secure'],None if c['session'] else int(c['expires']),c['session'],None,None,{},False))
        self._ozon_identity=None;self._identity_generation=None
        if store=='ozon' and config.get('history_identity')=='ozon_user_cookie':
            from ..http_transport import BrowserError,ozon_root_identity
            self._identity_generation=digest(snapshot)
            with _BLOCKED_LOCK:
                for key,until in list(_IDENTITY_FAILED.items()):
                    if until<=time.time():del _IDENTITY_FAILED[key]
                if self._identity_generation in _IDENTITY_FAILED:raise AccountError('SESSION_IDENTITY_CHANGED')
            try:self._ozon_identity=ozon_root_identity(jar)
            except BrowserError:raise AccountError('SESSION_IDENTITY_CHANGED') from None
            if self._ozon_identity is None:raise AccountError('SESSION_IDENTITY_CHANGED')
        if session_factory is None:
            from curl_cffi.requests import Session
            session_factory=Session
        options={'cookies':jar,'impersonate':'chrome','trust_env':False}
        if proxy:options['proxy']=proxy
        self.session=session_factory(**options)

    def close(self):self.session.close()

    def _check_identity(self):
        if self._ozon_identity is None:return
        from ..http_transport import BrowserError,require_ozon_identity
        try:
            with _BLOCKED_LOCK:
                if self._identity_generation in _IDENTITY_FAILED:raise BrowserError('SESSION_IDENTITY_CHANGED')
            cookies=getattr(self.session,'cookies',None)
            require_ozon_identity(getattr(cookies,'jar',cookies),self._ozon_identity)
        except (BrowserError,TypeError,AttributeError):
            with _BLOCKED_LOCK:_IDENTITY_FAILED[self._identity_generation]=self.snapshot['valid_until']
            try:self.session.close()
            except Exception:pass
            from ..diagnostics import record
            record('response_refused',component='account_http',store='ozon',code='SESSION_IDENTITY_CHANGED')
            raise AccountError('SESSION_IDENTITY_CHANGED') from None

    def _fetch(self,method,path,params=None,body=None,*,text=False,history=False,read_only=False,operation=None):
        self._check_identity()
        _check_cooldown(self.store)
        remaining=min(self.deadline-time.monotonic(),self.snapshot['valid_until']-time.time())
        if remaining<=0:raise AccountError('ACCOUNT_DEADLINE_OR_SESSION_EXPIRED')
        headers={'Accept':'application/json','User-Agent':self.snapshot['user_agent'],
                 'Origin':self.origin,'Referer':self.origin+'/','Accept-Language':'ru-RU,ru;q=0.9'}
        if self.store=='lavka':
            city=self.config.get('web_city');locale=self.config.get('locale')
            if not isinstance(city,str) or not re.fullmatch('[0-9]{1,10}',city) or locale!='ru-RU':raise AccountError('LAVKA_CITY_REQUIRED')
            headers.update({'X-Requested-With':'XMLHttpRequest','X-Lavka-Web-City':city,'X-Lavka-Web-Locale':locale,
                            'X-Captcha-Service':'lavka','X-Captcha-Language':'ru'})
            if self.csrf:headers['X-CSRF-Token']=self.csrf
            if history:
                if self.history_csrf is None:raise AccountError('AUTH_BOOTSTRAP_UNVERIFIED')
                headers.update(self.history_csrf)
        response=None
        url=self.origin+path
        effective_url=url+('?' + urlencode(params) if params else '')
        seen={effective_url}
        bootstrap=text and method=='GET' and path=='/' and body is None
        try:
            while True:
                _check_cooldown(self.store)
                remaining=min(self.deadline-time.monotonic(),self.snapshot['valid_until']-time.time())
                if remaining<=0:raise AccountError('ACCOUNT_DEADLINE_OR_SESSION_EXPIRED')
                response=self.session.request(method,url,params=params,json=body,headers=headers,
                    allow_redirects=False,verify=True,stream=True,timeout=min(15,remaining))
                self._check_identity()
                status=response.status_code
                _record_response(self.store,method,effective_url,status,operation=operation,response=response)
                if self.store!='lavka' or not 300<=status<400:
                    break
                try:
                    url=next_url(effective_url,response.headers.get('location') or response.headers.get('Location'),
                                 status,method=method,bootstrap=bootstrap,
                                 read_only=read_only or bootstrap,seen=seen)
                except RedirectError as exc:
                    code=str(exc)
                    if code=='CHALLENGE_REQUIRED':
                        _refuse(self.store);raise AccountError('ACCOUNT_ACCESS_BLOCKED') from None
                    if code=='SESSION_REAUTH_REQUIRED':raise AccountError(code) from None
                    raise AccountError('ACCOUNT_REDIRECT_REQUIRED: '+code) from None
                finally:
                    # Close redirect streams without draining untrusted bodies.
                    try:response.close()
                    except Exception:pass
                    response=None
                effective_url=url
                params=None  # Location is already the complete validated URL.
                seen.add(url)
            if status==401:raise AccountError('SESSION_REAUTH_REQUIRED')
            if status in (403,429,498):
                _refuse(self.store);raise AccountError('ACCOUNT_ACCESS_BLOCKED')
            if 300<=status<400:
                _refuse(self.store);raise AccountError('ACCOUNT_REDIRECT_REQUIRED')
            if status not in (200,201):raise AccountError('ACCOUNT_HTTP_ERROR')
            buf=bytearray()
            for chunk in response.iter_content():
                if time.monotonic()>self.deadline:raise AccountError('ACCOUNT_DEADLINE_OR_SESSION_EXPIRED')
                if len(buf)+len(chunk)>MAX_BODY:raise AccountError('ACCOUNT_RESPONSE_TOO_LARGE')
                buf.extend(chunk)
            self._check_identity()
            if text or 'text/html' in response.headers.get('content-type','').lower():
                html=bytes(buf).decode('utf-8')
                challenge=is_challenge(html)
                if self.store=='lamoda':
                    from ..fashion import lamoda_challenge
                    challenge=challenge or lamoda_challenge(html)
                if challenge:
                    _refuse(self.store);raise AccountError('ACCOUNT_ACCESS_BLOCKED')
                if text:return html
            def unique(pairs):
                result={}
                for k,v in pairs:
                    if k in result:raise ValueError('duplicate JSON key')
                    result[k]=v
                return result
            try:data=json.loads(buf,object_pairs_hook=unique,parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
            except (ValueError,UnicodeError,RecursionError):raise AccountError('UPSTREAM_SCHEMA_CHANGED') from None
            if not isinstance(data,dict):raise AccountError('UPSTREAM_SCHEMA_CHANGED')
            if data.get('type') in ('captcha','smartcaptcha') or data.get('captcha') is True:
                _refuse(self.store);raise AccountError('ACCOUNT_ACCESS_BLOCKED')
            return data
        except AccountError:raise
        except Exception:raise AccountError('ACCOUNT_REQUEST_FAILED') from None
        finally:
            if response is not None:
                try:response.close()
                except Exception:pass

    def prepare_lavka_catalog(self, operation, *, verify_buyer=False):
        html = self._fetch('GET', '/', text=True, operation=operation)
        if verify_buyer:
            from .lavka_history import bootstrap_buyer
            bootstrap_buyer(html, self.config)
        match = re.search(r'"csrfToken"\s*:\s*"([A-Za-z0-9_.:+=/-]{1,512})"', html)
        if not match:
            raise AccountError('AUTH_BOOTSTRAP_UNVERIFIED')
        self.csrf = match[1]

    def request(self,operation,*,params=None,body=None,identifier=None):
        if self.store=='lamoda' and body is not None:raise AccountError('REQUEST_BODY_DENIED')
        method,path,query=route(self.store,operation,params=params,identifier=identifier)
        if self.store=='lavka' and operation=='history_log':
            from .lavka_history import validate_body, bootstrap_buyer, require_uid
            validate_body(body,self.config)
            if self.history_csrf is None:
                from ..lavka_native import _token
                from ..grocery import StoreError
                html=self._fetch('GET','/',text=True,operation=operation)
                try:
                    csrf=_token(html,'csrfToken');auth=_token(html,'authProxyCsrfToken')
                except StoreError:raise AccountError('AUTH_BOOTSTRAP_UNVERIFIED') from None
                self.history_buyer=bootstrap_buyer(html,self.config)
                self.history_csrf={'X-CSRF-Token':auth,'X-CSRF-Token-Bff':csrf}
            if self.history_buyer!=require_uid(self.config):
                raise AccountError('LAVKA_HISTORY_IDENTITY_MISMATCH')
            return self._fetch(method,path,query,body,history=True,read_only=True,operation=operation)
        if self.store=='lavka' and self.csrf is None:
            self.prepare_lavka_catalog(operation)
        if self.store=='lavka':
            return self._fetch(method,path,query,body,read_only=operation in {
                'search','cart','product','history','order','geo','service'},operation=operation)
        return self._fetch(method,path,query,body,operation=operation)
