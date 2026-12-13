import copy
import json
import pytest
from ozon_mcp.accounts.adapters import Ozon
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.accounts.http import route


def item(pid, n=1):
    return {'product': {'id': int(pid), 'titleColumn': {'text': 'Fixture item '+str(pid)}},
            'controls': {'quantity': {'current': n}}, 'checkbox': {'isChecked': True}}


def page(ids, count=None, links=()):
    states={'cartSplit-1': {'cartItems': [item(i) for i in ids]}}
    if count is not None: states['header-1']={'tabs':[{'name':'Корзина','count':count}]}
    for i, link in enumerate(links): states[f'paginator-{i}']={'nextPage':link}
    return {'widgetStates': {k:json.dumps(v) for k,v in states.items()}}


class Replay:
    def __init__(self, data): self.data=data; self.calls=[]
    def request(self, op, **kw):
        self.calls.append((op,kw))
        return copy.deepcopy(self.data[kw.get('params',{}).get('url','first')])


NEXT='/cart?layout_container=SplitInCartPaginator&layout_page_index=2'


def test_follows_cart_pages_and_proves_header_count():
    r=Replay({'first':page([101],2,[NEXT]),NEXT:page([102],2)})
    c=Ozon(r,{}).cart()
    assert c['complete'] is True and len(c['items'])==2
    assert c['pages_read']==2 and c['declared_count']==2
    assert r.calls[1]==('cart_page',{'params':{'url':NEXT}})


def test_skip_recommendations_and_read_alternate_candidate():
    bad='/cart?layout_container=recom_cart&layout_page_index=2'
    r=Replay({'first':page([101],2,[bad,NEXT]),NEXT:page([102],2)})
    assert Ozon(r,{}).cart()['complete'] is True
    assert len(r.calls)==2


def test_unknown_count_stays_partial_and_loop_is_bounded():
    r=Replay({'first':page([101],None,[NEXT]),NEXT:page([101],None,[NEXT])})
    c=Ozon(r,{}).cart()
    assert c['complete'] is False and len(r.calls)==2


def test_conflicting_overlap_and_changing_counts_are_errors():
    a=page([101],2,[NEXT]); b=page([101],2)
    state=json.loads(b['widgetStates']['cartSplit-1']);state['cartItems'][0]['controls']['quantity']['current']=2
    b['widgetStates']['cartSplit-1']=json.dumps(state)
    with pytest.raises(AccountError,match='CART_CHANGED_DURING_READ'):Ozon(Replay({'first':a,NEXT:b}),{}).cart()
    with pytest.raises(AccountError,match='CART_CHANGED_DURING_READ'):Ozon(Replay({'first':a,NEXT:page([102],3)}),{}).cart()


def test_ordering_alone_does_not_change_revision():
    a=Ozon(Replay({'first':page([101,102],2)}),{}).cart()
    b=Ozon(Replay({'first':page([102,101],2)}),{}).cart()
    assert a['cart_revision']==b['cart_revision']


@pytest.mark.parametrize('url',[
 'https://attacker.invalid/cart','//attacker.invalid/cart','/my/orders',
 '/cart/../account','/cart?url=https://attacker.invalid','/cart?layout_container=recom_cart',
 '/cart?layout_page_index=2&layout_page_index=3','/cart?non_found=1',
 '/cart?layout_container=%2572ecom','/cart?layout_page_index=0'])
def test_paginator_route_rejects_other_operations(url):
    with pytest.raises(AccountError):route('ozon','cart_page',params={'url':url})


def test_readonly_entrypoint_route():
    method,path,q=route('ozon','cart_page',params={'url':NEXT})
    assert method=='GET' and path=='/api/entrypoint-api.bx/page/json/v2' and q=={'url':NEXT}


def test_bad_paginator_never_sent_and_truncation_is_explicit():
    r=Replay({'first':page([101],2,['https://attacker.invalid/cart'])})
    result=Ozon(r,{}).cart()
    assert not result['complete'] and len(r.calls)==1


def test_complete_absence_proves_removal_but_partial_does_not():
    class Removal:
        def __init__(self,count): self.removed=False;self.count=count
        def request(self,op,**kw):
            if op=='cart_write': self.removed=True;return {}
            return page([] if self.removed else [101],(0 if self.removed else 1) if self.count else None)
    r=Removal(True);a=Ozon(r,{});before=a.cart()
    assert a.set_quantity('101',0,before['cart_revision'])['items']==[]
    r=Removal(False);a=Ozon(r,{});before=a.cart()
    with pytest.raises(AccountError):a.set_quantity('101',0,before['cart_revision'])
