"""Synthetic structure only: never copy private browser history into fixtures."""
from copy import deepcopy
import pytest
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.accounts.ozon_browser_history import rows_from_projection


def projection():
    return {'order_url':'https://www.ozon.ru/my/orderdetails/?order=12345678-0001',
        'listed_order_urls':['/my/orderdetails/?order=12345678-0001&selectedTab=archive'],
        'shipments':[{'shipment_id':'987654321','status_display':'Получен',
            'products':[{'product_id':'7654321','title':'Synthetic item','display_prices':['123\u202f₽']}]}]}


def test_known_rendered_projection_maps_only_evidenced_fields():
    value=projection();before=deepcopy(value);rows=rows_from_projection(value)
    assert value==before
    assert rows==[dict(order_id='12345678-0001',line_id='987654321:7654321',product_id='7654321',
        title='Synthetic item',quantity=None,paid_minor=None,currency='RUB',status='received',occurred_at=None,date_kind='unknown')]


def test_actual_ordinary_detail_archive_query_is_preserved():
    value=projection();value['order_url']+='&selectedTab=archive';before=deepcopy(value)
    assert len(rows_from_projection(value))==1 and value==before


@pytest.mark.parametrize('status,expected',[('Получен','received'),('Отменён','cancelled'),
    ('Отменен','cancelled'),('В пути','unknown'),('Доставлен','unknown')])
def test_status_never_invents_receipt_for_unrecognized_display(status,expected):
    value=projection();value['shipments'][0]['status_display']=status
    assert rows_from_projection(value)[0]['status']==expected


def test_repeated_list_cards_are_membership_evidence_not_extra_orders():
    value=projection();value['listed_order_urls']*=2
    assert len(rows_from_projection(value))==1


@pytest.mark.parametrize('mutate',[
    lambda p:p.update(extra=True),lambda p:p.update(order_url='/my/orderdetails/?order=99999999-0002'),
    lambda p:p.update(listed_order_urls=[]),lambda p:p.update(order_url='https://evil.example/my/orderdetails/?order=12345678-0001'),
    lambda p:p.update(order_url='http://www.ozon.ru/my/orderdetails/?order=12345678-0001'),
    lambda p:p.update(order_url='/my/orderdetails/?order=12345678-0001&order=99999999-0002'),
    lambda p:p.update(order_url='/my/orderdetails/?order=12345678-0001&token=secret'),
    lambda p:p.update(order_url='/my/orderdetails/?order=12345678-0001&selectedTab=3'),
    lambda p:p.update(order_url='/my/orderdetails/?order=12345678-0001#fragment'),
    lambda p:p.update(order_url='//evil.example/my/orderdetails/?order=12345678-0001'),
    lambda p:p.update(order_url='/my/orderdetails/?order=12345678-0001%0A'),
    lambda p:p.update(shipments=[]),lambda p:p['shipments'][0].update(recipient='private'),
    lambda p:p['shipments'][0].update(shipment_id=''),lambda p:p['shipments'][0].update(status_display=None),
    lambda p:p['shipments'][0]['products'][0].update(product_id='not-a-sku'),
    lambda p:p['shipments'][0]['products'][0].update(product_id=7654321),
    lambda p:p['shipments'][0]['products'][0].update(title=''),
    lambda p:p['shipments'][0]['products'][0].update(quantity=2),
    lambda p:p['shipments'][0]['products'][0].update(display_prices=[float('nan')]),
    lambda p:p['shipments'][0]['products'][0].update(display_prices=['x'*2049]),
    lambda p:p['shipments'].append(deepcopy(p['shipments'][0])),
    lambda p:p['shipments'][0]['products'].append(deepcopy(p['shipments'][0]['products'][0])),
])
def test_malformed_or_unbound_projection_refuses_atomically(mutate):
    value=projection();mutate(value)
    with pytest.raises(AccountError,match='^OZON_BROWSER_HISTORY_INVALID$'):rows_from_projection(value)


def test_display_price_is_not_claimed_as_line_payment_or_quantity():
    value=projection();value['shipments'][0]['products'][0]['display_prices']=['Price unavailable']
    r=rows_from_projection(value)[0]
    assert r['currency']=='RUB' and r['paid_minor'] is r['quantity'] is None


def test_same_product_in_distinct_shipments_retains_distinct_line_identity():
    value=projection();other=deepcopy(value['shipments'][0]);other['shipment_id']='987654322'
    value['shipments'].append(other)
    assert len({r['line_id'] for r in rows_from_projection(value)})==2


def test_projection_has_finite_defensive_bounds():
    value=projection();value['listed_order_urls']*=101
    with pytest.raises(AccountError,match='^OZON_BROWSER_HISTORY_INVALID$'):rows_from_projection(value)


def test_rows_bound_is_global_across_shipments():
    value=projection();base=value['shipments'][0]['products'][0]
    value['shipments'][0]['products']=[dict(base,product_id=str(i+1)) for i in range(1000)]
    assert len(rows_from_projection(value))==1000
    other=deepcopy(value['shipments'][0]);other['shipment_id']='987654322';other['products']=other['products'][:1]
    value['shipments'].append(other)
    with pytest.raises(AccountError,match='^OZON_BROWSER_HISTORY_INVALID$'):rows_from_projection(value)


def test_projection_byte_bound_precedes_nested_parser_work():
    value=projection();value['listed_order_urls']=['x'*(256*1024)]
    with pytest.raises(AccountError,match='^OZON_BROWSER_HISTORY_INVALID$'):rows_from_projection(value)


def test_parser_cannot_promote_capture_or_freshness_metadata():
    from ozon_mcp.accounts import ozon_browser_history as browser
    assert browser.SNAPSHOT_VERSION==8 and browser.BROWSER_SOURCE=='profile'
    assert browser.SOURCE_KIND=='ozon_browser_rendered_snapshot'
    assert browser.SOURCE_SERVER_FRESHNESS=='unknown'
    value=projection();value['live_verified']=True
    with pytest.raises(AccountError,match='^OZON_BROWSER_HISTORY_INVALID$'):rows_from_projection(value)
