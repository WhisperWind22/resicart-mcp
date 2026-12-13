"""Normalize one observed Ozon browser order; no transport or authentication claim.

The collector exports only these fields from orderList/shipmentWidget. Rendered
prices lack proven line-payment/quantity semantics; retain them in the private
projection, never infer a paid amount. Pagination belongs to a separate capture.
"""
from urllib.parse import parse_qsl, urlsplit
import re

from .core import AccountError, canonical, validate_history

SNAPSHOT_VERSION=8
BROWSER_SOURCE='profile'
SOURCE_KIND='ozon_browser_rendered_snapshot'
SOURCE_SERVER_FRESHNESS='unknown'
MAX_BYTES=256*1024
MAX_ROWS=1000
PROJECTION_KEYS=frozenset({'order_url','listed_order_urls','shipments'})
SHIPMENT_KEYS=frozenset({'shipment_id','status_display','products'})
PRODUCT_KEYS=frozenset({'product_id','title','display_prices'})


def _invalid():raise AccountError('OZON_BROWSER_HISTORY_INVALID')


def _text(value,maximum):
    if (not isinstance(value,str) or not value.strip() or len(value)>maximum
            or any(ord(c)<32 or ord(c)==127 for c in value)):_invalid()
    return value


def _object(value,keys):
    if not isinstance(value,dict) or set(value)!=keys:_invalid()
    return value


def _list(value,maximum,*,empty=False):
    if not isinstance(value,list) or not (0 if empty else 1)<=len(value)<=maximum:_invalid()
    return value


def _order(value,*,listed=False):
    value=_text(value,4096)
    try:
        url=urlsplit(value)
        if ((url.scheme or url.netloc) and (url.scheme!='https' or url.netloc!='www.ozon.ru')
                or url.path!='/my/orderdetails/' or url.fragment):_invalid()
        pairs=parse_qsl(url.query,keep_blank_values=True,strict_parsing=True,
                        encoding='utf-8',errors='strict',max_num_fields=2)
        args=dict(pairs)
        allowed={'order','selectedTab'}
        if (len(args)!=len(pairs) or not {'order'}<=set(args)<=allowed
                or not re.fullmatch(r'[0-9]{6,20}-[0-9]{3,20}',args['order'])):_invalid()
        # Both fresh list links and the actual ordinary detail navigation retain
        # this observed archive tab. Never synthesize or strip its URL value.
        if 'selectedTab' in args and args['selectedTab']!='archive':_invalid()
        return args['order']
    except (ValueError,UnicodeError):_invalid()


def rows_from_projection(projection):
    """Return one order's normal history rows, or reject the entire projection.

    This validates structure and list membership only. The caller must separately
    bind the actual after-arm browser capture to the profile, existing buyer,
    session/configuration, nonce and original timestamps. It is never an HTTP
    fallback, proof of full history, or permission to import a saved artifact.
    """
    try:
        if len(canonical(projection).encode())>MAX_BYTES:_invalid()
    except (ValueError,TypeError,RecursionError,UnicodeError):_invalid()
    _object(projection,PROJECTION_KEYS)
    order=_order(projection['order_url'])
    listed={_order(url,listed=True) for url in _list(projection['listed_order_urls'],100)}
    if order not in listed:_invalid()
    result=[];seen=set();shipments=set()
    for shipment in _list(projection['shipments'],100):
        _object(shipment,SHIPMENT_KEYS)
        sid=_text(shipment['shipment_id'],40)
        if not re.fullmatch(r'[0-9]{1,40}',sid) or sid in shipments:_invalid()
        shipments.add(sid)
        display=_text(shipment['status_display'],512)
        status=('received' if display.startswith('Получен') else 'cancelled'
                if display.startswith(('Отменён','Отменен')) else 'unknown')
        for product in _list(shipment['products'],MAX_ROWS):
            _object(product,PRODUCT_KEYS)
            pid=_text(product['product_id'],20)
            if not re.fullmatch(r'[0-9]{1,20}',pid):_invalid()
            title=_text(product['title'],512)
            for price in _list(product['display_prices'],10,empty=True):_text(price,2048)
            line=sid+':'+pid
            if line in seen or len(result)>=MAX_ROWS:_invalid()
            seen.add(line)
            try:
                result.append(validate_history(dict(order_id=order,line_id=line,product_id=pid,title=title,
                    quantity=None,paid_minor=None,currency='RUB',status=status,occurred_at=None,date_kind='unknown')))
            except AccountError:_invalid()
    return result
