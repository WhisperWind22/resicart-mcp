import copy
import io

import pytest
from mcp.server.mcpserver.exceptions import ToolError

from ozon_mcp import grocery_media as media
from ozon_mcp.grocery import StoreError


class Capture:
    def __init__(self):
        self.tools = {}
    def tool(self, **kwargs):
        def register(fn):
            self.tools[fn.__name__] = fn
            return fn
        return register


def page(lavka_format='large'):
    good_path = '/supermarket/good/' if lavka_format == 'large' else '/good/'
    return {'store': 'lavka', 'context_id': 'home', 'query': 'молоко', 'lavka_format': lavka_format,
            'live_verified': True, 'fetched_at': '2026-11-03T12:00:00+00:00',
            'items': [{'id': 'milk-1', 'name': 'Молоко первое', 'url': 'https://lavka.yandex.ru' + good_path + 'milk-one',
                       'images': ['https://avatars.mds.yandex.net/get-grocery-goods/1/milk-one/orig']},
                      {'id': 'milk-2', 'name': 'Молоко второе', 'url': 'https://lavka.yandex.ru' + good_path + 'milk-two',
                       'images': ['https://avatars.mds.yandex.net/get-grocery-goods/1/milk-two/orig']} ]}


def test_exact_product_is_selected_from_same_fresh_query(monkeypatch):
    calls = []
    def search(query, **kwargs):
        calls.append((query, kwargs))
        return page('nearby')
    monkeypatch.setattr(media.lavka_results, 'search', search)
    result = media.card('lavka', 'milk-2', 'home', 'молоко', 'nearby')
    assert result['id'] == 'milk-2' and result['name'] == 'Молоко второе'
    assert result['images'] == page()['items'][1]['images']
    assert calls == [('молоко', {'context_id': 'home', 'limit': 50, 'available_only': False,
                                 'lavka_format': 'nearby'})]


@pytest.mark.parametrize('store', ['samokat', 'kuper', 'ozon_fresh', 'lenta', 'perekrestok',
                                  'pyaterochka'])
def test_unsupported_store_performs_no_catalog_or_image_request(monkeypatch, store):
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: pytest.fail('unexpected search'))
    monkeypatch.setattr(media.product_media, 'load_images', lambda *a, **k: pytest.fail('unexpected image request'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^GROCERY_MEDIA_UNAVAILABLE$'):
        mcp.tools['view_grocery_product_images'](store, 'milk-1', 'молоко')


@pytest.mark.parametrize('product,context,query', [
    ('https://lavka.yandex.ru/good/milk', 'home', 'молоко'),
    ('../milk', 'home', 'молоко'), ('milk-1', 'other', 'молоко'),
    ('milk-1', 'home', ''), ('milk-1', 'home', 'молоко\nsecret')])
def test_bad_arguments_fail_before_search(monkeypatch, product, context, query):
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: pytest.fail('unexpected search'))
    with pytest.raises(StoreError):
        media.card('lavka', product, context, query)


@pytest.mark.parametrize('change,error', [
    (lambda p: p.update(query='other'), 'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p: p.update(live_verified=False), 'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p: p.update(lavka_format='nearby'), 'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p: p.update(context_id='other'), 'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p: p['items'].pop(0), 'PRODUCT_NOT_IN_SEARCH_RESULTS'),
    (lambda p: p['items'].append(copy.deepcopy(p['items'][0])), 'PRODUCT_ID_AMBIGUOUS'),
    (lambda p: p['items'][0].update(url='https://evil.test/milk'), 'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p: p['items'][0].update(url='https://lavka.yandex.ru/good/milk'), 'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
])
def test_mismatched_source_never_substitutes_a_photo(monkeypatch, change, error):
    source = page(); change(source)
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: source)
    monkeypatch.setattr(media.product_media, 'load_images', lambda *a, **k: pytest.fail('unexpected image request'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^' + error + '$'):
        mcp.tools['view_grocery_product_images']('lavka', 'milk-1', 'молоко')


def test_typed_image_content_has_exact_id_and_no_base64_in_metadata(monkeypatch):
    calls = []
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: page())
    def load(store, urls, maximum):
        calls.append((store, urls, maximum))
        return [{'index': 1, 'source': urls[0], 'width': 50, 'height': 50, 'data': '/9j/fixture'}], []
    monkeypatch.setattr(media.product_media, 'load_images', load)
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_grocery_product_images']('lavka', 'milk-2', 'молоко', max_images=1).model_dump(by_alias=True)
    assert calls == [('lavka', page()['items'][1]['images'], 1)]
    assert payload['structuredContent']['product_id'] == 'milk-2'
    assert 'data' not in str(payload['structuredContent'])
    assert payload['content'][-1] == {'type': 'image', 'data': '/9j/fixture', 'mimeType': 'image/jpeg', 'annotations': None, '_meta': None}
    assert payload['isError'] is False


def test_actual_loader_produces_jpeg_image_content(monkeypatch):
    Image = pytest.importorskip('PIL.Image')
    raw = io.BytesIO(); Image.new('RGB', (1000, 500), 'white').save(raw, 'PNG')
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: page())
    original = media.product_media.load_images
    monkeypatch.setattr(media.product_media, 'load_images', lambda s, u, m: original(s, u, m, fetch=lambda *a, **k: (raw.getvalue(), 'image/png')))
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_grocery_product_images']('lavka', 'milk-1', 'молоко').model_dump(by_alias=True)
    assert payload['isError'] is False and payload['content'][-1]['mimeType'] == 'image/jpeg'
    assert payload['structuredContent']['photos'][0]['width'] == 768


def test_no_images_is_explicit_not_a_generated_or_other_product_photo(monkeypatch):
    source = page(); source['items'][0]['images'] = []
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: source)
    mcp = Capture(); media.register_tools(mcp)
    payload = mcp.tools['view_grocery_product_images']('lavka', 'milk-1', 'молоко').model_dump(by_alias=True)
    assert payload['isError'] is True and len(payload['content']) == 1
    assert payload['structuredContent']['error'] == 'NO_VERIFIED_PRODUCT_IMAGES'


@pytest.mark.parametrize('maximum', [0, 5, True])
def test_image_limit_rejected_before_network(monkeypatch, maximum):
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: pytest.fail('unexpected search'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^INVALID_IMAGE_LIMIT$'):
        mcp.tools['view_grocery_product_images']('lavka', 'milk-1', 'молоко', max_images=maximum)


def test_errors_do_not_expose_private_exception_text(monkeypatch):
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: (_ for _ in ()).throw(RuntimeError('/private/cookie')))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^GROCERY_MEDIA_FAILED$'):
        mcp.tools['view_grocery_product_images']('lavka', 'milk-1', 'молоко')


def test_large_format_keeps_its_own_product_path(monkeypatch):
    source = page(); source['lavka_format'] = 'large'
    source['items'][0]['url'] = 'https://lavka.yandex.ru/supermarket/good/milk-one'
    monkeypatch.setattr(media.lavka_results, 'search', lambda *a, **k: source)
    result = media.card('lavka', 'milk-1', 'home', 'молоко', 'large')
    assert result['lavka_format'] == 'large' and '/supermarket/good/' in result['url']


def test_real_sdk_tool_registration():
    from mcp.server.mcpserver import MCPServer
    media.register_tools(MCPServer('grocery-media-test'))


MAGNIT_PHOTO = ('https://images-foodtech.magnit.ru/XErNduSvU0QwXM9YVIpm6dsEWTESEtWXQ-JCKHkFbpQ/'
                'rs:fit:416:416/plain/s3://img-dostavka/uf/015/0159f799ec179a1e13552b596fb9d492/'
                '4662e1e98484fb9142fd1f6110a7e7ec.jpeg@webp')
DIXY_PHOTO = 'https://dixy.ru/upload/iblock/8ab/po46pl6y42d3yfn6e4fj7kctmej0o676.webp'


def native_page(store):
    if store == 'magnit':
        ident = '1000014681'
        url = 'https://magnit.ru/product/1000014681-moloko?shopCode=477502&shopType=express'
        image = MAGNIT_PHOTO
    else:
        ident = '2000271385'
        url = 'https://dixy.ru/product/moloko-khutorok-2000271385/'
        image = DIXY_PHOTO
    return {'store':store,'context_id':'home','query':'молоко','live_verified':True,
            'fetched_at':'2026-11-12T12:00:00+00:00',
            'items':[{'id':ident,'name':'Молоко','url':url,'url_status':'official_frontend_route',
                      'images':[image],'availability':{'for_delivery':None}}]}


@pytest.mark.parametrize('store',['magnit','dixy'])
def test_new_native_photo_exact_id_one_fresh_search_preserves_unknown_delivery(monkeypatch,store):
    source = native_page(store)
    calls = []
    native = media.magnit_native if store == 'magnit' else media.dixy_native
    def search(query, **kwargs):
        calls.append((query,kwargs))
        return source
    monkeypatch.setattr(native,'search',search)
    monkeypatch.setattr(media.lavka_results,'search',lambda *a,**k:pytest.fail('other store'))
    def load(actual,urls,maximum):
        assert actual == store and urls == source['items'][0]['images'] and maximum == 1
        return [{'index':1,'source':urls[0],'width':10,'height':10,'data':'jpeg-fixture'}],[]
    monkeypatch.setattr(media.product_media,'load_images',load)
    mcp = Capture();media.register_tools(mcp)
    result = mcp.tools['view_grocery_product_images'](store,source['items'][0]['id'],'молоко',max_images=1).model_dump(by_alias=True)
    assert calls == [('молоко',{'context':'home','limit':50,'available_only':False})]
    assert result['structuredContent']['availability'] == {'for_delivery':None}
    assert result['structuredContent']['catalog_live_verified'] is True
    assert 'lavka_format' not in result['structuredContent']
    assert result['content'][-2]['text'].startswith(store+':'+source['items'][0]['id'])
    assert result['isError'] is False


@pytest.mark.parametrize('store',['magnit','dixy'])
@pytest.mark.parametrize('change,error',[
    (lambda p:p.update(store='lavka'),'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p:p.update(context_id='other'),'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p:p.update(query='сыр'),'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p:p.update(live_verified=False),'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p:p.update(items=[]),'PRODUCT_NOT_IN_SEARCH_RESULTS'),
    (lambda p:p['items'].append(copy.deepcopy(p['items'][0])),'PRODUCT_ID_AMBIGUOUS'),
    (lambda p:p['items'][0].update(url='https://evil.test/product'),'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p:p['items'][0].update(url=None),'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
    (lambda p:p['items'][0]['availability'].update(for_delivery='yes'),'GROCERY_MEDIA_SOURCE_UNVERIFIED'),
])
def test_new_native_unverified_result_never_fetches_other_photo(monkeypatch,store,change,error):
    source = native_page(store);ident = source['items'][0]['id'];change(source)
    native = media.magnit_native if store == 'magnit' else media.dixy_native
    monkeypatch.setattr(native,'search',lambda *a,**k:source)
    monkeypatch.setattr(media.product_media,'load_images',lambda *a,**k:pytest.fail('unexpected CDN'))
    mcp=Capture();media.register_tools(mcp)
    with pytest.raises(ToolError,match='^'+error+'$'):
        mcp.tools['view_grocery_product_images'](store,ident,'молоко')


@pytest.mark.parametrize('url',[
    'https://magnit.ru/product/999-moloko?shopCode=477502&shopType=express',
    'https://magnit.ru/product/1000014681-moloko?shopCode=477502&shopType=pickup',
    'https://magnit.ru/product/1000014681-moloko?shopCode=477502&shopType=express&token=secret',
    'https://magnit.ru/product/1000014681-moloko?shopCode=477502&shopCode=477503&shopType=express',
])
def test_magnit_card_stays_bound_to_exact_product_and_store_format(monkeypatch,url):
    source=native_page('magnit');source['items'][0]['url']=url
    monkeypatch.setattr(media.magnit_native,'search',lambda *a,**k:source)
    with pytest.raises(StoreError,match='^GROCERY_MEDIA_SOURCE_UNVERIFIED$'):
        media.card('magnit',source['items'][0]['id'],query='молоко')


@pytest.mark.parametrize('store,product',[('magnit','../1000014681'),('magnit','https://magnit.ru/product/1'),
                                        ('dixy','milk-1'),('dixy','2000271385/extra')])
def test_native_invalid_id_rejected_without_search(monkeypatch,store,product):
    native=media.magnit_native if store=='magnit' else media.dixy_native
    monkeypatch.setattr(native,'search',lambda *a,**k:pytest.fail('unexpected search'))
    with pytest.raises(StoreError,match='^INVALID_PRODUCT$'):
        media.card(store,product,query='молоко')


@pytest.mark.parametrize('store,url',[('magnit',MAGNIT_PHOTO),('dixy',DIXY_PHOTO)])
def test_observed_public_native_image_paths_are_accepted(store,url):
    from ozon_mcp.fashion import image_url
    assert image_url(store,url)==url


@pytest.mark.parametrize('store,url',[
    ('magnit',MAGNIT_PHOTO+'?token=secret'),('magnit',MAGNIT_PHOTO.replace('img-dostavka','other-bucket')),
    ('magnit',MAGNIT_PHOTO.replace('images-foodtech.magnit.ru','magnit.ru')),
    ('magnit',MAGNIT_PHOTO.replace('/uf/','/../')),
    ('dixy',DIXY_PHOTO.replace('/upload/iblock/','/account/')),
    ('dixy',DIXY_PHOTO.replace('dixy.ru','images.dixy.ru')),
    ('dixy',DIXY_PHOTO+'?token=secret'),('dixy',DIXY_PHOTO.replace('/8ab/','/%2e%2e/')),
    ('dixy',DIXY_PHOTO.replace('https://','http://')),
])
def test_other_native_image_destinations_denied(store,url):
    from ozon_mcp.fashion import image_url
    with pytest.raises(StoreError,match='^IMAGE_DESTINATION_DENIED$'):
        image_url(store,url)


@pytest.mark.parametrize('entrypoint', ['card', 'tool'])
def test_default_lavka_photo_uses_same_large_format_as_default_search(monkeypatch, entrypoint):
    source = page()
    source['lavka_format'] = 'large'
    source['items'][0]['url'] = 'https://lavka.yandex.ru/supermarket/good/milk-one'
    calls = []
    def search(query, **kwargs):
        calls.append((query, kwargs))
        if kwargs['lavka_format'] != 'large':
            raise StoreError('LAVKA_DELIVERY_UNAVAILABLE')
        return source
    monkeypatch.setattr(media.lavka_results, 'search', search)
    monkeypatch.setattr(media.product_media, 'load_images', lambda store, urls, maximum: (
        [{'index': 1, 'source': urls[0], 'width': 10, 'height': 10, 'data': 'jpeg-fixture'}], []))
    if entrypoint == 'card':
        result = media.card('lavka', 'milk-1', query='молоко')
    else:
        mcp = Capture(); media.register_tools(mcp)
        result = mcp.tools['view_grocery_product_images']('lavka', 'milk-1', 'молоко').structured_content
        assert result['photos_returned'] == 1
    assert result['lavka_format'] == 'large'
    assert calls == [('молоко', {'context_id': 'home', 'limit': 50,
                               'available_only': False, 'lavka_format': 'large'})]


def test_explicit_nearby_photo_does_not_fallback_to_large_when_unavailable(monkeypatch):
    calls = []
    def search(query, **kwargs):
        calls.append(kwargs['lavka_format'])
        raise StoreError('LAVKA_DELIVERY_UNAVAILABLE')
    monkeypatch.setattr(media.lavka_results, 'search', search)
    monkeypatch.setattr(media.product_media, 'load_images', lambda *a, **k: pytest.fail('unexpected CDN'))
    mcp = Capture(); media.register_tools(mcp)
    with pytest.raises(ToolError, match='^LAVKA_DELIVERY_UNAVAILABLE$'):
        mcp.tools['view_grocery_product_images']('lavka', 'milk-1', 'молоко', lavka_format='nearby')
    assert calls == ['nearby']
