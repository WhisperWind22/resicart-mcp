"""Observed Lamoda browser orders and data-only buyer witness; no network or login."""
from __future__ import annotations
from html.parser import HTMLParser
import json
import math
import re
from .core import AccountError,LABEL,canonical,digest,identifier,quantity,validate_history
from .adapters import key

VERSION=9
SOURCE='https://www.lamoda.ru/sales/order/history/'
LIST_PATH='/api/v1/orders/list'
DETAIL_PATH='/api/v1/orders/details'
SOURCE_KIND='lamoda_orders'
MAX_BYTES=4*1024*1024
SKU=re.compile(r'[A-Za-z]{2}[A-Za-z0-9]{6,30}')


def customer_fingerprint(value,account):
    if (not isinstance(account,str) or not LABEL.fullmatch(account)
            or type(value)not in(int,str) or type(value)is int and not 0<value<=2**53-1
            or not re.fullmatch(r'[1-9][0-9]{0,19}',str(value))):
        raise AccountError('BROWSER_HISTORY_INVALID')
    return digest({'store':'lamoda','account':account,'buyer':str(value),'basis':'bound_browser_history_identity'})


def rows_from_projection(projection):
    """Only source-selected first-page details; no customer/contact/payment projection."""
    try:
        if len(canonical(projection).encode())>MAX_BYTES:raise ValueError
        if not isinstance(projection,dict)or set(projection)!={'list','details'}:raise ValueError
        listing=projection['list'];details=projection['details']
        if not isinstance(listing,dict)or set(listing)!={'orders','total','active_total'}:raise ValueError
        orders=listing['orders'];total=listing['total'];active=listing['active_total']
        if (not isinstance(orders,list)or len(orders)>10 or type(total)is not int or not 0<=total<=10000000
                or type(active)is not int or not 0<=active<=total or len(orders)>total
                or len(orders)<10 and len(orders)!=total or not isinstance(details,list)or len(details)>5):raise ValueError
        numbers=[]
        for order in orders:
            if not isinstance(order,dict)or set(order)!={'order_number'}:raise ValueError
            numbers.append(key(order['order_number']))
        if len(set(numbers))!=len(numbers):raise ValueError
        seen=set();output=[]
        for detail in details:
            if not isinstance(detail,dict)or set(detail) not in ({'order_number','status_code','cart_info'},{'order_number','cart_info'}):raise ValueError
            number=key(detail['order_number']);status=detail.get('status_code');cart=detail['cart_info']
            if (number not in numbers or number in seen or status is not None and(not isinstance(status,str)or len(status)>128)
                    or not isinstance(cart,dict)or set(cart)!={'items'}or not isinstance(cart['items'],list)
                    or len(output)+len(cart['items'])>1000):raise ValueError
            seen.add(number)
            for index,item in enumerate(cart['items']):
                if not isinstance(item,dict)or set(item)!={'product','size','quantity'}:raise ValueError
                product=item['product'];size=item['size'];count=item['quantity']
                if(not isinstance(product,dict)or set(product)!={'sku','title'}
                        or not isinstance(product['sku'],str)or not SKU.fullmatch(product['sku'])
                        or size is not None and(not isinstance(size,dict)or set(size)!={'sku'}or not isinstance(size['sku'],str)or not SKU.fullmatch(size['sku']))
                        or type(count)is not int or not 1<=count<=1000):raise ValueError
                pid=((size or {}).get('sku')or product['sku']).upper()
                output.append(validate_history({'order_id':number,'line_id':f'{index}:{pid}','product_id':pid,
                    'title':identifier(product['title'],512),'quantity':quantity(str(count)),'paid_minor':None,
                    'currency':'RUB','status':{'delivered':'received','canceled':'cancelled'}.get(status,'unknown'),
                    'occurred_at':None,'date_kind':'unknown'}))
        return output
    except (AccountError,ValueError,TypeError,KeyError,OverflowError,RecursionError):
        raise AccountError('BROWSER_HISTORY_INVALID')from None


class _Scripts(HTMLParser):
    def __init__(self):super().__init__();self.active=None;self.scripts=[]
    def handle_starttag(self,tag,attrs):
        if tag=='script':
            if self.active is not None:raise ValueError
            if len({k for k,_ in attrs})!=len(attrs):raise ValueError
            values=dict(attrs)
            skip=bool(values.get('src')) or values.get('type','').lower()not in('','text/javascript','application/javascript')
            self.active=['',skip]
    def handle_data(self,data):
        if self.active is not None:self.active[0]+=data
    def handle_endtag(self,tag):
        if tag=='script'and self.active is not None:
            if not self.active[1]:self.scripts.append(self.active[0])
            self.active=None


class _Literal:
    """Restricted JS data literals only: never eval, expressions, calls or properties."""
    pattern=re.compile(r'\s*(?:("(?:\\.|[^"\\])*")|([A-Za-z_$][\w$]*)|(-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|([{}\[\]:,]))')
    def __init__(self,text):self.text=text;self.pos=0;self.steps=0
    def token(self):
        self.steps+=1
        if self.steps>100000:raise ValueError
        t=self.pattern.match(self.text,self.pos)
        if not t:raise ValueError
        self.pos=t.end()
        if t[1]is not None:return 'str',json.loads(t[1])
        if t[2]is not None:return 'id',t[2]
        if t[3]is not None:
            value=json.loads(t[3])
            if isinstance(value,float)and not math.isfinite(value):raise ValueError
            return 'num',value
        return 'punc',t[4]
    def value(self,t=None,depth=0):
        if depth>32:raise ValueError
        kind,v=t or self.token()
        if kind in('str','num'):return v
        if kind=='id':
            if v not in('null','true','false','undefined'):raise ValueError
            return {'null':None,'true':True,'false':False,'undefined':None}[v]
        if v=='{':
            out={};k=self.token()
            while k!=('punc','}'):
                if k[0]not in('id','str')or k[1]in out or self.token()!=('punc',':'):raise ValueError
                out[k[1]]=self.value(depth=depth+1);separator=self.token()
                if separator==('punc','}'):return out
                if separator!=('punc',','):raise ValueError
                k=self.token()
            return out
        if v=='[':
            out=[];t=self.token()
            while t!=('punc',']'):
                out.append(self.value(t,depth+1));separator=self.token()
                if separator==('punc',']'):return out
                if separator!=('punc',','):raise ValueError
                t=self.token()
            return out
        raise ValueError


def bootstrap_fingerprint(html,account):
    """Read the exact observed fresh-document path, returning only a buyer hash."""
    try:
        if not isinstance(html,str)or len(html.encode())>MAX_BYTES:raise ValueError
        parser=_Scripts();parser.feed(html);parser.close()
        if parser.active is not None:raise ValueError
        assignment=re.compile(r'(?:^|;)\s*(?:var\s+|window\.)?__NUXT__\s*=\s*')
        found=[(script,match)for script in parser.scripts for match in assignment.finditer(script)]
        if len(found)!=1:raise ValueError
        script,match=found[0];literal=_Literal(script[match.end():]);state=literal.value()
        if not re.fullmatch(r'\s*;?\s*(?:LMDA\.pageState\s*=\s*(?:window\.)?__NUXT__\s*;?)?\s*',literal.text[literal.pos:]):raise ValueError
        customer=state['payload']['state']['user']['customer']
        if not isinstance(customer,dict)or customer.get('is_active')is not True:raise ValueError
        return customer_fingerprint(customer.get('id'),account)
    except (AccountError,ValueError,TypeError,KeyError,OverflowError,RecursionError):
        raise AccountError('BROWSER_HISTORY_INVALID')from None
