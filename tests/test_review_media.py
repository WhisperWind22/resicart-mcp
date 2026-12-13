import copy
from contextlib import nullcontext
import io

import pytest
from mcp.server.mcpserver.exceptions import ToolError

from ozon_mcp import review_media as media, server
from ozon_mcp.grocery import StoreError


class Capture:
    def __init__(self):
        self.tools = {}
    def tool(self, **kwargs):
        def register(fn):
            self.tools[fn.__name__] = fn
            return fn
        return register


def page():
    return {'item_id': 12345, 'variant_mode': 1, 'page': 2,
            'reviews': [{'review_id': 'review-1', 'sku': 12345,
                         'photo_urls': ['https://ir.ozone.ru/review-one.jpg']},
                        {'review_id': 'review-2', 'sku': 12345,
                         'photo_urls': ['https://ir.ozone.ru/review-two.jpg']}]}


@pytest.fixture
def upstream(monkeypatch):
    calls = []
    raw = {'upstream': 'only one page'}
    class Client:
        def reviews(self, sku, page, sort, *, this_sku_only):
            calls.append((sku, page, sort, this_sku_only))
            return raw
        def product(self, *args):
            pytest.fail('Review images must not read a product gallery')
    monkeypatch.setattr(server, 'ozon_operation', lambda: nullcontext())
    monkeypatch.setattr(server, 'client', lambda: Client())
    monkeypatch.setattr(media.parse, 'reviews_page', lambda value: page() if value is raw else pytest.fail('wrong page'))
    return calls


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_one_page_exact_sku_review_uses_only_its_own_photos(upstream, store):
    result = media.review_photos(store, '12345', 'review-2', 2)
    assert upstream == [(12345, 2, 'helpful', True)]
    assert result['images'] == ['https://ir.ozone.ru/review-two.jpg']
    assert result['product_id'] == '12345' and result['review_id'] == 'review-2'


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_ozon_review_alias_nonhome_never_requests_reviews(monkeypatch, store):
    monkeypatch.setattr(server, 'client', lambda: pytest.fail('unexpected review request'))
    with pytest.raises(StoreError, match='^REVIEWS_PARAMETERS_UNSUPPORTED$'):
        media.review_photos(store, '12345', 'review-1', context='work')


@pytest.mark.parametrize('store', [s for s in media.Store.__args__ if s not in ('ozon', 'ozon_fresh', 'wildberries', 'lamoda', 'aliexpress')])
def test_unsupported_store_never_requests_reviews_or_images(monkeypatch, store):
    monkeypatch.setattr(server, 'client', lambda: pytest.fail('unexpected retailer request'))
    monkeypatch.setattr(media.product_media, 'load_images', lambda *a: pytest.fail('unexpected image request'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^REVIEWS_UNAVAILABLE$'):
        mcp.tools['view_review_images'](store, '12345', 'review-1')


@pytest.mark.parametrize('product,review,page_number,error', [
    ('https://www.ozon.ru/product/12345/', 'review-1', 1, 'INVALID_PRODUCT'),
    ('12345?token=secret', 'review-1', 1, 'INVALID_PRODUCT'),
    ('12345', 'https://evil.test/review', 1, 'INVALID_REVIEW_ID'),
    ('12345', 'review-1', 0, 'INVALID_REVIEW_PAGE'),
    ('12345', 'review-1', 501, 'INVALID_REVIEW_PAGE'),
    ('12345', 'review-1', True, 'INVALID_REVIEW_PAGE'),
])
@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_invalid_inputs_never_contact_retailer(monkeypatch, product, review, page_number, error, store):
    monkeypatch.setattr(server, 'client', lambda: pytest.fail('unexpected retailer request'))
    with pytest.raises(StoreError, match='^' + error + '$'):
        media.review_photos(store, product, review, page_number)


@pytest.mark.parametrize('change,error', [
    (lambda p: p.update(variant_mode=2), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda p: p.update(item_id=99999), 'REVIEW_SKU_MISMATCH'),
    (lambda p: p.update(page=1), 'REVIEW_PAGE_MISMATCH'),
    (lambda p: p['reviews'][0].update(sku=99999), 'REVIEW_SKU_MISMATCH'),
    (lambda p: p['reviews'][0].update(sku='12345'), 'REVIEW_SKU_MISMATCH'),
    (lambda p: p['reviews'].pop(0), 'REVIEW_NOT_ON_PAGE'),
    (lambda p: p['reviews'].append(copy.deepcopy(p['reviews'][0])), 'REVIEW_ID_AMBIGUOUS'),
])
@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_wrong_variant_or_review_never_substitutes_images(upstream, monkeypatch, change, error, store):
    source = page(); change(source)
    monkeypatch.setattr(media.parse, 'reviews_page', lambda _: source)
    monkeypatch.setattr(media.product_media, 'load_images', lambda *a: pytest.fail('unexpected image request'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^' + error + '$'):
        mcp.tools['view_review_images'](store, '12345', 'review-1', page=2)


def test_out_of_policy_photo_urls_are_not_requested(upstream, monkeypatch):
    source = page()
    source['reviews'][0]['photo_urls'] = ['https://evil.test/x.jpg', 'http://ir.ozone.ru/x.jpg',
                                        'https://ir.ozone.ru/x.jpg?secret=private',
                                        'https://ir.ozone.ru/valid-review.jpg']
    monkeypatch.setattr(media.parse, 'reviews_page', lambda _: source)
    urls = media.review_photos('ozon', '12345', 'review-1', 2)['images']
    assert urls == ['https://ir.ozone.ru/valid-review.jpg']


def test_no_review_photos_is_explicit_without_other_review_fallback(upstream, monkeypatch):
    source = page(); source['reviews'][0].pop('photo_urls')
    monkeypatch.setattr(media.parse, 'reviews_page', lambda _: source)
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_review_images']('ozon', '12345', 'review-1', page=2).model_dump(by_alias=True)
    assert payload['isError'] is True and len(payload['content']) == 1
    assert payload['structuredContent']['error'] == 'NO_VERIFIED_REVIEW_IMAGES'
    assert payload['structuredContent']['review_id'] == 'review-1'


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_typed_image_belongs_to_exact_review_without_metadata_base64(upstream, monkeypatch, store):
    calls = []
    def load(store, urls, maximum):
        calls.append((store, urls, maximum))
        return [{'index': 1, 'source': urls[0], 'data': '/9j/fixture', 'width': 50, 'height': 25}], []
    monkeypatch.setattr(media.product_media, 'load_images', load)
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_review_images'](store, '12345', 'review-2', page=2, max_images=1).model_dump(by_alias=True)
    assert calls == [('ozon', ['https://ir.ozone.ru/review-two.jpg'], 1)]
    assert payload['isError'] is False
    assert payload['content'][-1]['type'] == 'image' and payload['content'][-1]['mimeType'] == 'image/jpeg'
    assert payload['structuredContent']['review_id'] == 'review-2'
    assert payload['structuredContent']['store'] == store
    if store == 'ozon_fresh':
        assert payload['structuredContent']['fresh_channel_verified'] is False
        assert payload['structuredContent']['stock_verified'] is False
        assert payload['structuredContent']['delivery_verified'] is False
    assert 'data' not in str(payload['structuredContent'])
    assert upstream == [(12345, 2, 'helpful', True)]


def test_actual_photo_decode_uses_existing_image_loader(upstream, monkeypatch):
    Image = pytest.importorskip('PIL.Image')
    raw = io.BytesIO(); Image.new('RGB', (1000, 500), 'white').save(raw, 'PNG')
    original = media.product_media.load_images
    monkeypatch.setattr(media.product_media, 'load_images', lambda s, u, m: original(s, u, m, fetch=lambda *a, **k: (raw.getvalue(), 'image/png')))
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_review_images']('ozon', '12345', 'review-1', page=2).model_dump(by_alias=True)
    assert payload['isError'] is False and payload['structuredContent']['photos'][0]['width'] == 768


@pytest.mark.parametrize('maximum', [0, 5, True])
def test_image_limit_before_network(monkeypatch, maximum):
    monkeypatch.setattr(server, 'client', lambda: pytest.fail('unexpected retailer request'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^INVALID_IMAGE_LIMIT$'):
        mcp.tools['view_review_images']('ozon', '12345', 'review-1', max_images=maximum)


def test_provider_exception_text_is_not_returned(upstream, monkeypatch):
    monkeypatch.setattr(server, 'client', lambda: (_ for _ in ()).throw(RuntimeError('/private/token')))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^REVIEW_IMAGES_FAILED$'):
        mcp.tools['view_review_images']('ozon', '12345', 'review-1', page=2)


def test_real_sdk_registration():
    from mcp.server.mcpserver import MCPServer
    media.register_tools(MCPServer('review-media-test'))


def test_real_review_parser_projects_selected_reviews_own_photos(monkeypatch):
    import json
    raw = {'widgetStates': {'webListReviews-test': json.dumps({
        'itemId': '12345', 'fullRequestUrl': '/product/12345/reviews/?reviewsVariantMode=1',
        'paging': {'page': 2}, 'products': {},
        'reviews': [
            {'uuid': 'review-1', 'itemId': '12345',
             'author': {'avatar': 'https://ir.ozone.ru/avatar.jpg'},
             'content': {'score': 5, 'photos': [{'url': 'https://ir.ozone.ru/review-one.jpg'}]}},
            {'uuid': 'review-2', 'itemId': '12345',
             'content': {'score': 4, 'photos': [{'url': 'https://ir.ozone.ru/review-two.jpg'}]}}
        ]})}}
    calls = []
    class Client:
        def reviews(self, *args, **kwargs):
            calls.append((args, kwargs))
            return raw
    monkeypatch.setattr(server, 'ozon_operation', lambda: nullcontext())
    monkeypatch.setattr(server, 'client', lambda: Client())
    result = media.review_photos('ozon', '12345', 'review-1', 2)
    assert result['images'] == ['https://ir.ozone.ru/review-one.jpg']
    assert len(calls) == 1 and calls[0][1] == {'this_sku_only': True}


WB_PHOTO = 'https://feedback-06.wbbasket.ru/12345678-abcd-1234-abcd-123456789abc/ms.webp'
WB_OTHER_PHOTO = 'https://feedback-06.wbbasket.ru/22345678-abcd-1234-abcd-123456789abc/ms.webp'


def wb_page():
    return {'store': 'wildberries', 'product_id': '12345', 'sku': '12345', 'scope': 'sku',
            'first_offset': 100, 'reviews': [
                {'review_id': 'review-1', 'sku': 12345, 'photo_urls': [WB_PHOTO]},
                {'review_id': 'review-2', 'sku': 12345, 'photo_urls': [WB_OTHER_PHOTO]}]}


@pytest.fixture
def wb_upstream(monkeypatch):
    from ozon_mcp import store_reviews
    calls = []
    def reviews(*args, **kwargs):
        calls.append((args, kwargs))
        return wb_page()
    monkeypatch.setattr(store_reviews, 'reviews', reviews)
    monkeypatch.setattr(server, 'client', lambda: pytest.fail('WB must not access Ozon client'))
    return calls


def test_wb_review_uses_its_own_photo_and_explicit_bounded_slice(wb_upstream):
    result = media.review_photos('wildberries', '12345', 'review-2', 1, offset=100)
    assert result['images'] == [WB_OTHER_PHOTO]
    assert result['offset'] == 100 and result['store'] == 'wildberries'
    assert wb_upstream == [(('wildberries', '12345'), {'context': 'home', 'limit': 100, 'page': 1, 'offset': 100})]


@pytest.mark.parametrize('change,error', [
    (lambda p: p.update(product_id='99999'), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda p: p.update(sku='99999'), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda p: p.update(first_offset=0), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda p: p.update(scope='line'), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda p: p['reviews'][0].update(sku=99999), 'REVIEW_SKU_MISMATCH'),
    (lambda p: p['reviews'].append(copy.deepcopy(p['reviews'][0])), 'REVIEW_ID_AMBIGUOUS'),
    (lambda p: p['reviews'].pop(0), 'REVIEW_NOT_ON_PAGE'),
])
def test_wb_variant_and_review_boundaries(wb_upstream, monkeypatch, change, error):
    from ozon_mcp import store_reviews
    source = wb_page(); change(source)
    monkeypatch.setattr(store_reviews, 'reviews', lambda *a, **k: source)
    monkeypatch.setattr(media.product_media, 'load_images', lambda *a: pytest.fail('unexpected photo request'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^' + error + '$'):
        mcp.tools['view_review_images']('wildberries', '12345', 'review-1', offset=100)


def test_wb_never_substitutes_basket_product_images(wb_upstream, monkeypatch):
    from ozon_mcp import store_reviews
    source = wb_page()
    source['reviews'][0]['photo_urls'] = [
        'https://basket-01.wbbasket.ru/vol1/part1/12345/images/big/1.webp',
        'https://feedback-06.wbbasket.ru/12345678-abcd-1234-abcd-123456789abc/ms.webp?private=1',
        WB_PHOTO]
    monkeypatch.setattr(store_reviews, 'reviews', lambda *a, **k: source)
    assert media.review_photos('wildberries', '12345', 'review-1', offset=100)['images'] == [WB_PHOTO]


def test_wb_typed_image_uses_wb_loader(wb_upstream, monkeypatch):
    calls = []
    def load(store, urls, maximum):
        calls.append((store, urls, maximum))
        return [{'index': 1, 'source': urls[0], 'data': '/9j/wbphoto', 'width': 50, 'height': 25}], []
    monkeypatch.setattr(media.product_media, 'load_images', load)
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_review_images']('wildberries', '12345', 'review-1', offset=100).model_dump(by_alias=True)
    assert calls == [('wildberries', [WB_PHOTO], 3)]
    assert payload['structuredContent']['review_id'] == 'review-1'
    assert payload['content'][-1]['type'] == 'image'


@pytest.mark.parametrize('store,page_number,offset,context', [
    ('wildberries', 2, 0, 'home'), ('wildberries', 1, -1, 'home'),
    ('wildberries', 1, 0, 'other'), ('ozon', 1, 0, 'other'), ('ozon', 1, 100, 'home')])
def test_unsupported_pagination_and_context_stop_before_network(monkeypatch, store, page_number, offset, context):
    from ozon_mcp import store_reviews
    monkeypatch.setattr(store_reviews, 'reviews', lambda *a, **k: pytest.fail('unexpected request'))
    monkeypatch.setattr(server, 'client', lambda: pytest.fail('unexpected request'))
    with pytest.raises(StoreError):
        media.review_photos(store, '12345', 'review-1', page_number, offset=offset, context=context)



def test_wb_no_verified_urls_does_not_use_raw_keys_or_another_review(wb_upstream, monkeypatch):
    from ozon_mcp import store_reviews
    source = wb_page()
    source['reviews'][0].update(photo_urls=[], photos=[{'key': '6/12345678-abcd-1234-abcd-123456789abc'}])
    monkeypatch.setattr(store_reviews, 'reviews', lambda *a, **k: source)
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_review_images']('wildberries', '12345', 'review-1', offset=100).model_dump(by_alias=True)
    assert payload['isError'] is True and len(payload['content']) == 1
    assert payload['structuredContent']['error'] == 'NO_VERIFIED_REVIEW_IMAGES'
