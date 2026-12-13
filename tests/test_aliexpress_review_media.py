"""An Ali review photo belongs to the selected parent product and review only."""
import copy

import pytest

from ozon_mcp import review_media, store_reviews
from ozon_mcp.grocery import StoreError

SKU='1005010636652052'
PHOTO='https://ae-pic-a1.aliexpress-media.com/kf/fixture-selected.jpg'


def response():
    return {'store':'aliexpress','product_id':SKU,'scope':'product',
            'product_identity_verified':True,'first_page':1,'requested_page':1,'page_identity_verified':False,'upstream_page_size':10,
            'source':'aliexpress_product_reviews_v5',
            'source_url':'https://aliexpress.ru/aer-jsonapi/review/v5/desktop/product-reviews',
            'source_method':'POST','reviews':[
                {'review_id':'other','product_id':SKU,'product_identity_verified':True,
                 'photo_urls':['https://ae-pic-a1.aliexpress-media.com/kf/fixture-other.jpg']},
                {'review_id':'selected','product_id':SKU,'product_identity_verified':True,
                 'photo_urls':[PHOTO]}]}


def test_ali_selects_only_one_review_from_one_verified_parent_product(monkeypatch):
    calls=[]
    def read(*args,**kwargs):
        calls.append((args,kwargs));return response()
    monkeypatch.setattr(store_reviews,'reviews',read)
    result=review_media.review_photos('aliexpress',SKU,'selected')
    assert len(calls)==1 and calls[0][0]==('aliexpress',SKU)
    assert calls[0][1]=={'context':'home','limit':10,'page':1,'offset':0}
    assert result['images']==[PHOTO] and result['scope']=='product'
    assert result['product_identity_verified'] is True
    assert result['variant_identity_verified'] is False


@pytest.mark.parametrize('change,error',[
    (lambda r:r.update(store='lamoda'),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(product_id='99999'),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(product_identity_verified=False),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(scope='request_scoped'),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(first_page=2),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(first_page=True),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(requested_page=2),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(page_identity_verified=True),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(upstream_page_size=10.0),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r.update(source_url='https://evil.test/private'),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r['reviews'][1].update(product_id='99999'),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r['reviews'][1].update(product_identity_verified=False),'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r:r['reviews'].pop(),'REVIEW_NOT_ON_PAGE'),
    (lambda r:r['reviews'].append(copy.deepcopy(r['reviews'][1])),'REVIEW_ID_AMBIGUOUS'),
])
def test_ali_never_substitutes_another_product_review_or_scope(monkeypatch,change,error):
    raw=response();change(raw)
    monkeypatch.setattr(store_reviews,'reviews',lambda *a,**k:raw)
    with pytest.raises(StoreError,match='^'+error+'$'):
        review_media.review_photos('aliexpress',SKU,'selected')


@pytest.mark.parametrize('kwargs',[{'context':'other'},{'offset':1}])
def test_ali_unsupported_scope_is_rejected_before_transport(monkeypatch,kwargs):
    monkeypatch.setattr(store_reviews,'reviews',lambda *a,**k:pytest.fail('unexpected merchant request'))
    with pytest.raises(StoreError,match='^REVIEWS_PARAMETERS_UNSUPPORTED$'):
        review_media.review_photos('aliexpress',SKU,'selected',**kwargs)


def test_ali_photo_host_is_revalidated_without_using_a_product_gallery(monkeypatch):
    raw=response();raw['reviews'][1]['photo_urls']=[PHOTO,'http://127.0.0.1/private',
                                                'https://evil.test/private']
    monkeypatch.setattr(store_reviews,'reviews',lambda *a,**k:raw)
    assert review_media.review_photos('aliexpress',SKU,'selected')['images']==[PHOTO]


@pytest.mark.parametrize('page',[2,500])
def test_ali_photo_selection_binds_one_fresh_requested_numeric_page(monkeypatch,page):
    raw=response();raw.update(first_page=page,requested_page=page);calls=[]
    def read(*a,**kw):calls.append((a,kw));return raw
    monkeypatch.setattr(store_reviews,'reviews',read)
    result=review_media.review_photos('aliexpress',SKU,'selected',page=page)
    assert len(calls)==1 and calls[0][1]['page']==page
    assert result['page']==page and result['page_identity_verified'] is False
    assert result['images']==[PHOTO] and result['variant_identity_verified'] is False


def test_ali_photo_helper_rejects_a_different_requested_page(monkeypatch):
    monkeypatch.setattr(store_reviews,'reviews',lambda *a,**kw:response())
    with pytest.raises(StoreError,match='REVIEW_SCOPE_UNVERIFIED'):
        review_media.review_photos('aliexpress',SKU,'selected',page=2)


def test_ali_photo_page_two_uses_one_fresh_real_adapter_response(monkeypatch,tmp_path):
    from test_aliexpress_reviews import Session, row
    from ozon_mcp import fashion, store_gate
    store_gate._STATE.clear();fashion._LAST_REQUEST.pop('aliexpress',None)
    monkeypatch.setattr(fashion.time,'sleep',lambda _:None)
    item=row();item['product']['id']=SKU;item['root']['id']='selected';item['root']['images']=[{'url':PHOTO}]
    fake=Session({'data':{'reviews':[item]}})
    original=store_reviews.reviews
    def read(*args,**kwargs):return original(*args,**kwargs,root=tmp_path,factory=lambda:fake)
    monkeypatch.setattr(store_reviews,'reviews',read)
    result=review_media.review_photos('aliexpress',SKU,'selected',page=2)
    assert len(fake.calls)==1 and fake.calls[0][2]['json']['pagination']=={'pageNum':2,'pageSize':10}
    assert result['images']==[PHOTO] and result['page']==2 and result['page_identity_verified'] is False
    store_gate._STATE.clear();fashion._LAST_REQUEST.pop('aliexpress',None)
