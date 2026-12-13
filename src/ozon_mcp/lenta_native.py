"""Observed first-page Lenta catalogue POST; imported home headers, no delivery claim."""
from datetime import datetime,timezone
from decimal import Decimal
import re

from . import fashion,lenta_reviews,lenta_session
from .grocery import StoreError

URL='https://lenta.com/api-gateway/v1/catalog/items'
FLAGS=('isLoyaltyCardPrice','isPromoactionPrice','isQuantPrice','isSubscriptionPrice')


def _money(value):
    if type(value) is not int or not 0<=value<=10**10:
        raise StoreError('LENTA_SEARCH_SCHEMA_CHANGED')
    # Official frontend formatPrice: (t/100).toFixed(2); use exact arithmetic.
    return format(Decimal(value)/100,'.2f')


def _items(data):
    rows,total=data.get('items'),data.get('total')
    if (not isinstance(rows,list) or len(rows)>40 or type(total) is not int
            or not len(rows)<=total<=10**9 or not rows and total!=0):
        raise StoreError('LENTA_SEARCH_SCHEMA_CHANGED')
    output=[];seen=set()
    for row in rows:
        if not isinstance(row,dict):raise StoreError('LENTA_SEARCH_SCHEMA_CHANGED')
        sku,name,slug,store=(row.get(k) for k in ('id','name','slug','storeId'))
        if (type(sku) is not int or not 1<=sku<10**12 or sku in seen
                or not isinstance(name,str) or not 1<=len(name.strip())<=2000
                or any(ord(c)<32 or ord(c)==127 for c in name)
                or not isinstance(slug,str) or not re.fullmatch(lenta_reviews._SLUG,slug)
                or type(store) is not int or not 1<=store<10**12):
            raise StoreError('LENTA_SEARCH_SCHEMA_CHANGED')
        seen.add(sku)
        prices=row.get('prices')
        if not isinstance(prices,dict) or any(type(prices.get(k)) is not bool for k in FLAGS):
            raise StoreError('LENTA_SEARCH_SCHEMA_CHANGED')
        price=_money(prices.get('cost'));regular=_money(prices.get('costRegular'))
        _money(prices.get('price'));_money(prices.get('priceRegular'))
        images=row.get('images')
        if not isinstance(images,list) or len(images)>32:
            raise StoreError('LENTA_SEARCH_SCHEMA_CHANGED')
        urls=[];positions=set()
        for image in images:
            if (not isinstance(image,dict) or type(image.get('id')) is not int or image['id']!=sku
                    or type(image.get('position')) is not int or image['position'] not in (*range(1,33),99,100)
                    or image['position'] in positions):
                raise StoreError('LENTA_SEARCH_PRODUCT_IDENTITY_UNVERIFIED')
            raw=image.get('medium')
            if not isinstance(raw,str) or not re.fullmatch(
                    r'https://cdn\.api\.lenta\.com/resample/webp/500x500/photo/'+str(sku)
                    +r'/(?:(?:catalog-image/)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{16})\.png',raw):
                raise StoreError('IMAGE_DESTINATION_DENIED')
            urls.append(fashion.image_url('lenta',raw));positions.add(image['position'])
        output.append({'id':str(sku),'name':name.strip(),'url':'https://lenta.com/product/'+slug+'-'+str(sku)+'/',
            'price_rub':price,'regular_price_rub':regular,'price_basis':'catalogue_cost_not_checkout',
            'price_conditions':{k:prices[k] for k in FLAGS},'catalog_store_id':str(store),'images':urls,
            'for_delivery':None,'delivery_verified':False,'stock_verified':False,'authenticated_verified':False})
    return output,total


def search(query,context='home',limit=20,*,available_only=True,page=1,offset=0,
           delivery_max_minutes=None,delivery_address=None,factory=None):
    if (context!='home' or type(page) is not int or page!=1 or type(offset) is not int or offset!=0
            or delivery_max_minutes is not None or delivery_address is not None):
        raise StoreError('UNSUPPORTED_STORE_PARAMETERS')
    if (not isinstance(query,str) or not 1<=len(query.strip())<=200
            or any(ord(c)<32 or ord(c)==127 for c in query)
            or type(limit) is not int or not 1<=limit<=100 or type(available_only) is not bool):
        raise StoreError('LENTA_SEARCH_PARAMETERS_INVALID')
    payload={'query':query,'filters':{'checkbox':[],'multicheckbox':[],'range':[]},
             'sort':{'type':'popular','order':'desc'},'limit':40,'offset':0}
    with lenta_reviews._reader(factory) as (session,deadline):
        data=lenta_reviews._read(session,URL,'search',deadline,method='POST',payload=payload)
    items,total=_items(data)
    returned=[] if available_only else items[:limit]
    return {'store':'lenta','context_id':'home','query':query,'items':returned,'returned':len(returned),
            'reported_total':total,'source_count':len(items),'source':'lenta_catalog_items',
            'source_url':URL,'source_method':'POST','query_binding':'request_scoped',
            'source_page_size':40,'page':1,'offset':0,'next_page':None,'next_offset':None,'complete':False,
            'excluded_unverified':len(items) if available_only else 0,'live_verified':True,
            'authenticated_verified':False,'delivery_verified':False,'stock_verified':False,
            'session_cookies_applied':False,'fetched_at':datetime.now(timezone.utc).isoformat(),
            'warning':'First upstream page only. Imported headers and catalogue store IDs do not verify account identity, selected house, delivery or stock. Conditional prices are not checkout prices; count is not courier availability.'}


def status(context='home'):
    result={'store':'lenta','context_id':context,'configured':False,'live_verified':False,
            'delivery_verified':False,'stock_verified':False,'authenticated_verified':False}
    if context!='home':return dict(result,error='UNSUPPORTED_STORE_PARAMETERS')
    try:lenta_session.load()
    except StoreError as exc:return dict(result,error=str(exc))
    return dict(result,configured=True,scope='local_catalog_session_only')
