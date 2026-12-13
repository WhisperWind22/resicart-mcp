"""Narrow buyer HTTP adapters. Source protocol references: docs/ACCOUNTS.ru.md."""
from __future__ import annotations
import json
import math
import re
import uuid
from .core import AccountError, canonical, digest, identifier, money_from_rubles, quantity, validate_history, validate_quote


def obj(raw):
    if not isinstance(raw,dict):raise AccountError('UPSTREAM_SCHEMA_CHANGED')
    return raw


def rows(raw):
    if not isinstance(raw,list) or len(raw)>1000:raise AccountError('UPSTREAM_SCHEMA_CHANGED')
    return raw


def key(value):
    if not isinstance(value,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',value):raise AccountError('INVALID_IDENTIFIER')
    return value


def walk(raw):
    todo=[raw];count=0
    while todo:
        node=todo.pop();count+=1
        if count>100000:raise AccountError('UPSTREAM_COMPLEXITY_LIMIT')
        if isinstance(node,dict):yield node;todo.extend(node.values())
        elif isinstance(node,list):todo.extend(node)


def decode_widget(value):
    if not isinstance(value,str):return obj(value)
    def unique(pairs):
        result={}
        for k,v in pairs:
            if k in result:raise ValueError('duplicate')
            result[k]=v
        return result
    try:
        return obj(json.loads(value,object_pairs_hook=unique,
                   parse_constant=lambda _: (_ for _ in ()).throw(ValueError('non-finite'))))
    except (ValueError,UnicodeError,RecursionError):raise AccountError('UPSTREAM_SCHEMA_CHANGED') from None


def widgets(raw,name):
    states=obj(obj(raw).get('widgetStates'));out=[]
    for label,value in states.items():
        if isinstance(label,str) and re.fullmatch(re.escape(name)+r'(?:-[A-Za-z0-9_-]+)?',label):
            out.append(decode_widget(value))
    if not out:raise AccountError('UPSTREAM_SCHEMA_CHANGED')
    return out


def text(raw):
    if isinstance(raw,dict):raw=raw.get('text')
    return raw if isinstance(raw,str) else None


class Unavailable:
    supports=frozenset()


class Ozon:
    supports=frozenset({'history','cart','cart_write','catalog'})
    def __init__(self,http,config):self.http=http;self.config=dict(config)

    def search(self,query,limit=20):
        from .catalog import search_arguments,ozon_search
        query,limit=search_arguments(query,limit)
        return ozon_search(self.http.request('search',params={'query':query,'limit':limit,'page':1}),query,limit)

    def product(self,pid):
        from .catalog import ozon_product
        if not isinstance(pid,str) or not re.fullmatch('[0-9]{1,20}',pid):raise AccountError('INVALID_IDENTIFIER')
        return ozon_product(self.http.request('product',identifier=pid),pid)

    @staticmethod
    def _cart_items(raw):
        items=[]
        for group in widgets(raw,'cartSplit'):
            for entry in rows(group.get('cartItems')):
                entry=obj(entry);p=obj(entry.get('product'));controls=obj(entry.get('controls'))
                title=next((n['text'] for n in walk(p.get('titleColumn')) if isinstance(n.get('text'),str)),None)
                pid=str(p.get('id') or '')
                if not re.fullmatch('[0-9]{1,20}',pid) or title is None:raise AccountError('UPSTREAM_SCHEMA_CHANGED')
                q=obj(controls.get('quantity')).get('current')
                if type(q) is not int or q<1:raise AccountError('UPSTREAM_SCHEMA_CHANGED')
                selected=obj(entry.get('checkbox',{})).get('isChecked')
                items.append({'product_id':pid,'title':identifier(title,512),'quantity':str(q),'unit_minor':None,
                              'selected': selected if type(selected) is bool else None})
        return items

    def cart(self):
        from .ozon_cart import read
        return read(self.http,self._cart_items,widgets,walk)

    def set_quantity(self,pid,count,revision):
        if not re.fullmatch('[0-9]{1,20}',pid):raise AccountError('INVALID_IDENTIFIER')
        if self.cart()['cart_revision']!=revision:raise AccountError('CART_CHANGED')
        self.http.request('cart_write',body=[{'id':int(pid),'quantity':count}])
        current=self.cart();found=next((r for r in current['items'] if r['product_id']==pid),None)
        # A partial first page cannot prove removal or absence; report unknown.
        if found is None and count==0 and current['complete'] is True:return current
        if found is None or found['quantity']!=str(count):raise AccountError('CART_WRITE_NOT_VERIFIED')
        return current

    def history(self,limit=5,cursor=None):
        if type(limit) is not int or not 1<=limit<=5:raise AccountError('HISTORY_LIMIT_INVALID')
        cursor=cursor or '0:0'
        if not isinstance(cursor,str) or not re.fullmatch(r'[0-9]{1,20}:[0-9]{1,4}',cursor):raise AccountError('CURSOR_INVALID')
        page,offset=cursor.split(':');offset=int(offset)
        raw=self.http.request('history',params={'archiveOrdersStart':page} if page!='0' else {})
        states=widgets(raw,'orderList');numbers=[]
        for state in states:
            for row in rows(state.get('ordersV2')):
                for node in walk(row):
                    link=node.get('link')
                    match=re.search(r'/my/orderdetails/\?order=(\d{6,}-\d{3,})(?:&|$)',link) if isinstance(link,str) else None
                    if match and match[1] not in numbers:numbers.append(match[1])
        if offset>len(numbers):raise AccountError('CURSOR_STALE')
        output=[]
        for number in numbers[offset:offset+limit]:
            detail=self.http.request('order',identifier=number)
            for shipment in widgets(detail,'shipmentWidget'):
                sid=identifier(str(shipment.get('shipmentId') or ''),128)
                status='unknown'
                for node in walk(shipment.get('header')):
                    common=node.get('common') if isinstance(node.get('common'),dict) else node
                    if (common.get('testInfo') or {}).get('automatizationId')=='shipment-status':
                        value=text(node) or ''
                        if value.startswith('Получен'):status='received'
                        elif value.startswith(('Отменён','Отменен')):status='cancelled'
                for item in rows(shipment.get('items')):
                    for seller in rows(obj(item).get('sellers')):
                        for product in rows(obj(seller).get('products')):
                            title=obj(obj(product).get('title'));action=obj(obj(title.get('common')).get('action'))
                            pid=str(action.get('id') or '')
                            if not re.fullmatch('[0-9]{1,20}',pid):raise AccountError('ORDER_PRODUCT_UNVERIFIED')
                            output.append(validate_history({'order_id':number,'line_id':sid+':'+pid,'product_id':pid,
                              'title':text(title.get('name')),'quantity':None,'paid_minor':None,'currency':'RUB',
                              'status':status,'occurred_at':None,'date_kind':'unknown'}))
        next_cursor=f'{page}:{offset+limit}' if offset+limit<len(numbers) else None
        if next_cursor is None:
            for node in walk(states):
                link=node.get('link')
                match=re.search(r'/my/orderlist\?[^\s]*archiveOrdersStart=(\d{1,20})(?:&|$)',link) if isinstance(link,str) else None
                if match and match[1]!=page:next_cursor=match[1]+':0';break
        return {'rows':output,'next_cursor':next_cursor,'complete':False}


class Lavka:
    supports=frozenset({'history','cart','cart_write','checkout','catalog'})
    def __init__(self,http,config):self.http=http;self.config=dict(config);self.prepared=None

    def base(self):
        p=self.config.get('position')
        if not isinstance(p,list) or len(p)!=2 or any(type(v) not in (int,float) or not math.isfinite(v) for v in p) or not -180<=p[0]<=180 or not -90<=p[1]<=90:raise AccountError('DELIVERY_CONTEXT_REQUIRED')
        depot=self.config.get('depot_type')
        if depot not in ('regular','supermarket'):raise AccountError('DEPOT_TYPE_REQUIRED')
        return {'depotType':depot,'currencySign':'₽','position':{'location':p},'additionalData':self.config.get('address',{})}

    def search(self,query,limit=20):
        from .catalog import search_arguments,lavka_product
        query,limit=search_arguments(query,limit)
        raw=obj(self.http.request('search',body={**self.base(),'text':query,'productsLimit':limit,
                'subcategoriesLimit':0,'useRetail':True,'source':'manual_input'}))
        values=rows(raw.get('cacheProducts'))
        return {'items':[lavka_product(p) for p in values[:limit]],'complete':False,
                'address_verified':False,'query':query}

    def product(self,pid):
        from .catalog import lavka_product
        key(pid)
        raw=obj(self.http.request('product',body={**self.base(),'productId':pid,'needCatalogPaths':True,
                'isEcomboReward':False,'rewardPriceTemplate':'','enableUnavailable':True}))
        return lavka_product(raw.get('product'),pid)

    def delivery_mode(self):
        if (self.config.get('delivery_type')!='eats_dispatch'
                or self.config.get('delivery_time_info')!={'tariff':'default','kind':'on_demand'}):
            raise AccountError('DELIVERY_MODE_UNSUPPORTED')

    def raw_cart(self):
        raw=obj(self.http.request('cart',body=self.base()))
        c=obj(raw['cart']) if 'cart'in raw else raw
        key(c.get('cartId'))
        if type(c.get('cartVersion')) is not int or c['cartVersion']<0:raise AccountError('CART_VERSION_UNVERIFIED')
        rows(c.get('items'));return c

    def cart(self):
        c=self.raw_cart();items=[]
        for raw in c['items']:
            p=obj(raw);pid=key(p.get('id') or p.get('product_id'))
            q=quantity(str(p.get('quantity',p.get('count',''))))
            items.append({'product_id':pid,'title':identifier(p.get('title') or p.get('name'),512),
              'quantity':q,'unit_minor':money_from_rubles(p.get('currentPrice',p.get('price'))),
              'unavailable':p.get('isUnavailableOnDepot') is True})
        return {'cart_revision':f"{c['cartId']}:{c['cartVersion']}",'items':items,'complete':True,
                'total_minor':money_from_rubles(c.get('totalPriceValue',c.get('totalPrice'))),
                'available_for_checkout':c.get('availableForCheckout') if type(c.get('availableForCheckout')) is bool else None}

    def set_quantity(self,pid,count,revision):
        self.delivery_mode();key(pid);cart=self.raw_cart()
        if revision!=f"{cart['cartId']}:{cart['cartVersion']}":raise AccountError('CART_CHANGED')
        p=next((p for p in cart['items'] if p.get('id',p.get('product_id'))==pid),None)
        if p is None:
            data=obj(self.http.request('product',body={**self.base(),'productId':pid,'needCatalogPaths':True,
                'isEcomboReward':False,'rewardPriceTemplate':'','enableUnavailable':True}))
            p=data.get('product')
            if not isinstance(p,dict) or p.get('id')!=pid or p.get('available') is not True:raise AccountError('CART_PRODUCT_PRICE_REQUIRED')
        price=money_from_rubles(p.get('currentPrice',p.get('price')))
        if price is None:raise AccountError('CART_PRODUCT_PRICE_REQUIRED')
        body={'items':[{'id':pid,'quantity':str(count),'pricePerCount':'1','quantityType':'unit',
              'price':f'{price//100}.{price%100:02d}','title':'','currency':'RUB'}],
              'deliveryTimeInfo':self.config.get('delivery_time_info'),'deliveryType':self.config.get('delivery_type'),
              'position':self.base()['position'],'additionalData':self.config.get('address',{}),
              'cartId':cart['cartId'],'cartVersion':cart['cartVersion'],'idempotencyToken':uuid.uuid4().hex,
              'isUserOrderEdit':False,'depotType':self.config['depot_type']}
        self.http.request('cart_write',body=body)
        result=self.cart();actual=next((r['quantity'] for r in result['items'] if r['product_id']==pid),'0')
        if actual!=str(count):raise AccountError('CART_WRITE_NOT_VERIFIED')
        return result

    def preview(self):
        self.delivery_mode();c=self.raw_cart()
        if c.get('availableForCheckout') is not True or not c['items']:raise AccountError('CHECKOUT_UNVERIFIED')
        a=obj(self.config.get('address'));pos=self.base()['position']['location']
        geo=obj(self.http.request('geo',body={'point':{'lon':pos[0],'lat':pos[1]},'lang':'ru','suppressError':True,'action':'pin_drop'}))
        for field in ('city','street','house'):
            expected=identifier(a.get(field),128)
            if not isinstance(geo.get(field),str) or geo[field].casefold().strip()!=expected.casefold().strip():raise AccountError('ADDRESS_MISMATCH')
        if any(type(geo.get(k)) not in (int,float) or not math.isfinite(geo[k]) or abs(geo[k]-v)>0.00001 for k,v in zip(('lon','lat'),pos)):raise AccountError('ADDRESS_MISMATCH')
        service=obj(self.http.request('service',params={'position[location][0]':pos[0],'position[location][1]':pos[1],'fallbackCurrencySign':'₽','depotType':self.config['depot_type']}))
        depot=key(self.config.get('depot_id'))
        if service.get('depotId')!=depot or service.get('status')!='open':raise AccountError('DEPOT_UNVERIFIED')
        if c.get('cashback') not in (None,{}):raise AccountError('LOYALTY_PAYMENT_UNSUPPORTED')
        pm=obj(c.get('paymentMethod'))
        if pm.get('type')!='card':raise AccountError('PAYMENT_UNSUPPORTED')
        key(pm.get('id'));conditions=obj(c.get('orderConditions'));eta=identifier(conditions.get('eta'),256)
        if money_from_rubles(conditions.get('deliveryCost')) is None:raise AccountError('DELIVERY_COST_UNVERIFIED')
        items=[]
        for p in c['items']:
            if p.get('isUnavailableOnDepot') is not False:raise AccountError('ITEM_AVAILABILITY_UNVERIFIED')
            items.append({'product_id':key(p.get('id')),'title':identifier(p.get('title'),512),
              'quantity':quantity(str(p.get('quantity'))),'unit_minor':money_from_rubles(p.get('currentPrice',p.get('price')))})
        address_label=', '.join(a[k] for k in ('city','street','house'))
        if a.get('flat'):address_label+=', flat '+identifier(a['flat'],64)
        quote=validate_quote({'currency':'RUB','total_minor':money_from_rubles(c.get('totalPriceValue',c.get('totalPrice'))),
          'cart_revision':f"{c['cartId']}:{c['cartVersion']}",'destination':{'id':digest({'position':pos,'address':a}),'label':address_label},
          'payment':{'id':pm['id'],'label':'Saved payment method ID ending '+pm['id'][-4:]+' (not card digits)'},
          'delivery':{'id':digest({'depot':depot,'conditions':conditions,'depot_type':self.config['depot_type'],
             'delivery_type':self.config.get('delivery_type'),'delivery_time_info':self.config.get('delivery_time_info'),'flow_version':c.get('orderFlowVersion'),'cashback':c.get('cashback')}),'label':eta},'items':items,'checkout_verified':True})
        flow=c.get('orderFlowVersion')
        if not isinstance(flow,str) or not flow:raise AccountError('CHECKOUT_FLOW_UNVERIFIED')
        self.prepared=(quote,c,depot,flow);return quote

    def submit(self,quote,operation_id):
        if not self.prepared or digest(quote)!=digest(self.prepared[0]):raise AccountError('QUOTE_CHANGED')
        _,cart,depot,flow=self.prepared;self.prepared=None
        address=self.config['address']
        fields=('city','street','house','flat','entrance','floor','comment','doorcode','doorbellName','country','placeId')
        position={k:address.get(k,'') for k in fields}
        position.update(buildingName='',depotId=depot,location=self.config['position'],leftAtDoor=False,meetOutside=False,noDoorCall=False)
        # Exactly one POST. A local operation ID is not claimed as upstream idempotency.
        data=obj(self.http.request('submit',body={'cartId':cart['cartId'],'cartVersion':cart['cartVersion'],'flowVersion':flow,
           'position':position,'paymentMethodType':'card','paymentMethodId':quote['payment']['id'],'cashback':{},'useRover':False,
           'depotOrderContext':{'depotType':self.config['depot_type'],'position':self.config['position']}}))
        return {'order_id':key(obj(data.get('data')).get('orderId')),'payment_status':'not_checked'}

    def history(self,limit=5,cursor=None):
        if self.config.get('history_transport')=='order_log_bff':
            from .lavka_history import history
            return history(self.http,self.config,limit,cursor)
        if type(limit) is not int or not 1<=limit<=5:raise AccountError('HISTORY_LIMIT_INVALID')
        params={'count':limit}
        if cursor:params['lastOrderId']=key(cursor)
        response=obj(self.http.request('history',params=params));orders=rows(obj(response.get('data')).get('orders'))
        out=[];last=None
        for entry in orders[:limit]:
            info=obj(obj(entry).get('deliveryInfo'));oid=key(info.get('orderId') or info.get('id'));last=oid
            d=obj(self.http.request('order',identifier=oid));d=obj(d.get('data',d));info=obj(d.get('deliveryInfo'))
            if (info.get('orderId') or info.get('id'))!=oid:raise AccountError('ORDER_ID_MISMATCH')
            if obj(d.get('calculation')).get('currencyCode')!='RUB':raise AccountError('UNSUPPORTED_CURRENCY')
            for index,p in enumerate(rows(d.get('positions'))):
                p=obj(p)
                out.append(validate_history({'order_id':oid,'line_id':f'{index}:{key(p.get("id"))}','product_id':p['id'],
                 'title':identifier(p.get('title') or p.get('name'),512),'quantity':quantity(str(p.get('count',p.get('quantity','')))),
                 'paid_minor':None,'currency':'RUB','status':'cancelled' if info.get('isCanceled') is True else 'unknown',
                 'occurred_at':info.get('createdAt'),'date_kind':'placed_at' if info.get('createdAt') else 'unknown'}))
        return {'rows':out,'next_cursor':last if len(orders)>=limit else None,'complete':False}


class Lamoda:
    """Observed account order list/details protocol; history only, no cart access."""
    supports=frozenset({'history'})
    def __init__(self,http,config):self.http=http;self.config=dict(config)

    def history(self,limit=5,cursor=None):
        if type(limit) is not int or not 1<=limit<=5:raise AccountError('HISTORY_LIMIT_INVALID')
        cursor='0:0' if cursor is None else cursor
        if not isinstance(cursor,str) or not re.fullmatch(r'[0-9]{1,7}:[0-9]{1,2}',cursor):raise AccountError('CURSOR_INVALID')
        offset,inner=map(int,cursor.split(':'))
        if offset>1000000 or offset%10 or inner>=10:raise AccountError('CURSOR_INVALID')
        raw=obj(self.http.request('history',params={'offset':offset,'limit':10,'is_active_only':False}))
        orders=rows(raw.get('orders'));total=raw.get('total')
        if (len(orders)>10 or type(total) is not int or not 0<=total<=10000000
                or offset+len(orders)>total or (len(orders)<10 and offset+len(orders)<total)):
            raise AccountError('UPSTREAM_SCHEMA_CHANGED')
        numbers=[key(obj(order).get('order_number')) for order in orders]
        if len(set(numbers))!=len(numbers):raise AccountError('UPSTREAM_SCHEMA_CHANGED')
        if inner>len(numbers):raise AccountError('CURSOR_STALE')
        selected=numbers[inner:inner+limit];out=[]
        for number in selected:
            detail=obj(self.http.request('order',identifier=number))
            if detail.get('order_number')!=number:raise AccountError('ORDER_ID_MISMATCH')
            code=detail.get('status_code')
            if code is not None and not isinstance(code,str):raise AccountError('UPSTREAM_SCHEMA_CHANGED')
            status={'delivered':'received','canceled':'cancelled'}.get(code,'unknown')
            for index,item in enumerate(rows(obj(detail.get('cart_info')).get('items'))):
                item=obj(item);product=obj(item.get('product'));size=item.get('size')
                if size is not None:size=obj(size)
                # The official model prefers size.sku (full SKU), falling back to product.sku.
                pid=(size or {}).get('sku') or product.get('sku')
                if not isinstance(pid,str) or not re.fullmatch(r'[A-Za-z]{2}[A-Za-z0-9]{6,30}',pid):
                    raise AccountError('ORDER_PRODUCT_UNVERIFIED')
                count=item.get('quantity')
                if type(count) is not int or not 1<=count<=1000:raise AccountError('INVALID_QUANTITY')
                pid=pid.upper()
                out.append(validate_history({'order_id':number,'line_id':f'{index}:{pid}','product_id':pid,
                    'title':identifier(product.get('title'),512),'quantity':quantity(str(count)),
                    # total_price is a displayed major-currency amount; final charged
                    # line amount and its quantity arithmetic have not been verified.
                    'paid_minor':None,'currency':'RUB','status':status,
                    # status_date is a transition date, not a proven placement date.
                    'occurred_at':None,'date_kind':'unknown'}))
        consumed=inner+len(selected)
        next_cursor=(f'{offset}:{consumed}' if consumed<len(numbers)
                     else f'{offset+len(numbers)}:0' if offset+len(numbers)<total else None)
        return {'rows':out,'next_cursor':next_cursor,'complete':False}


def make_adapter(store,http,config):
    if store=='lavka':return Lavka(http,config)
    if store=='ozon':return Ozon(http,config)
    if store=='lamoda':return Lamoda(http,config)
    if store=='wildberries':return Unavailable()
    raise AccountError('STORE_UNSUPPORTED')
