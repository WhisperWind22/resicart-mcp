import json
from contextlib import nullcontext
from datetime import date
from pathlib import Path

import pytest

from ozon_mcp import fashion, fashion_tools, parse, server
from ozon_mcp.grocery import StoreError

FIXTURES = Path(__file__).parent / 'fixtures'
TODAY = date(2026, 9, 25)


class Capture:
    def __init__(self):
        self.tools = {}
    def tool(self, **kwargs):
        def register(fn):
            self.tools[fn.__name__] = fn
            return fn
        return register


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_explicit_ozon_media_alias_uses_exact_recorded_pdp_and_ozon_cdn(monkeypatch, store):
    page = json.loads((FIXTURES / 'product_1837133915.json').read_text())
    calls = []
    class Client:
        def product(self, sku):
            calls.append(sku)
            return page
        def today(self):
            return TODAY
    monkeypatch.setattr(server, 'ozon_operation', lambda: nullcontext())
    monkeypatch.setattr(server, 'client', Client)
    def load(source, urls, maximum):
        assert source == 'ozon' and urls == [parse.product(page, TODAY)['image']]
        return [{'index': 1, 'source': urls[0], 'data': '/9j/fixture', 'width': 10, 'height': 10}], []
    monkeypatch.setattr(fashion_tools.product_media, 'load_images', load)
    mcp = Capture(); fashion_tools.register_tools(mcp)
    result = mcp.tools['view_product_images'](store, '1837133915').model_dump(by_alias=True)
    assert calls == [1837133915]
    assert result['structuredContent']['store'] == store
    assert result['content'][-1]['type'] == 'image'
    if store == 'ozon_fresh':
        assert all(result['structuredContent'][name] is False for name in
                   ('fresh_channel_verified', 'stock_verified', 'delivery_verified'))


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
@pytest.mark.parametrize('product,context', [('not-a-sku', 'home'), ('12345', 'work')])
def test_ozon_alias_invalid_input_or_nonhome_never_requests_pdp(monkeypatch, store, product, context):
    from mcp.server.mcpserver.exceptions import ToolError
    monkeypatch.setattr(server, 'client', lambda: pytest.fail('unexpected PDP request'))
    mcp = Capture(); fashion_tools.register_tools(mcp)
    with pytest.raises(ToolError):
        mcp.tools['view_product_images'](store, product, context_id=context)


def test_search_fixture_retains_the_actual_tile_photographs():
    page = json.loads((FIXTURES / 'search_naushniki.json').read_text())
    grid = parse.widgets(page, 'tileGridDesktop')[0]
    raw = grid['items'][0]
    expected = [item['image']['link'] for item in raw['tileImage']['items'] if item.get('type') == 'image']
    result = parse.tile(raw, TODAY)
    assert len(expected) > 1
    assert result['images'] == expected[:8]


def test_tile_only_accepts_allowlisted_photos_from_its_own_image_items():
    good = 'https://ir.ozone.ru/s3/a.jpg'
    tile = {'sku': 123, 'tileImage': {'items': [
        {'type': 'image', 'image': {'link': good}},
        {'type': 'image', 'image': {'link': good}},
        {'type': 'image', 'image': {'link': 'https://evil.example/b.jpg'}},
        {'type': 'image', 'image': {'link': 'https://[broken/'}},
        {'type': 'image', 'image': {'link': 'https://ir.ozone.ru/s3/a.jpg?token=secret'}},
        {'type': 'video', 'image': {'link': 'https://ir.ozone.ru/s3/video.jpg'}},
    ]}, 'recommendations': [{'image': {'link': 'https://ir.ozone.ru/s3/other.jpg'}}]}
    assert parse.tile(tile, TODAY)['images'] == [good]


def test_malformed_cdn_url_is_safely_rejected():
    with pytest.raises(StoreError, match='IMAGE_DESTINATION_DENIED'):
        fashion.image_url('ozon', 'https://[broken/')


def test_ozon_media_uses_recorded_pdp_and_checks_selected_sku(monkeypatch):
    page = json.loads((FIXTURES / 'product_1837133915.json').read_text())
    class Client:
        def product(self, sku):
            assert sku == 1837133915
            return page
        def today(self):
            return TODAY
    monkeypatch.setattr(server, 'ozon_operation', lambda: nullcontext())
    monkeypatch.setattr(server, 'client', Client)
    media = fashion_tools.ozon_media('1837133915')
    expected = parse.product(page, TODAY)['image']
    assert media['id'] == '1837133915'
    assert media['images'] == [expected]
    with pytest.raises(StoreError, match='PRODUCT_VARIANT_CHANGED'):
        monkeypatch.setattr(server, '_sku', lambda _: 123)
        monkeypatch.setattr(Client, 'product', lambda self, _: page)
        fashion_tools.ozon_media('123')


def test_ozon_media_rejects_conflicting_jsonld_sku_and_unbound_gallery(monkeypatch):
    page = json.loads((FIXTURES / 'product_1837133915.json').read_text())
    page['widgetStates']['webGallery-1-default-1'] = json.dumps({
        'images': ['https://ir.ozone.ru/s3/other-variant.jpg']})
    class Client:
        def product(self, _):
            return page
        def today(self):
            return TODAY
    monkeypatch.setattr(server, 'ozon_operation', lambda: nullcontext())
    monkeypatch.setattr(server, 'client', Client)
    media = fashion_tools.ozon_media('1837133915')
    assert 'https://ir.ozone.ru/s3/other-variant.jpg' not in media['images']
    script = next(s for s in page['seo']['script'] if s.get('type') == 'application/ld+json'
                  and json.loads(s['innerHTML']).get('@type') == 'Product')
    ld = json.loads(script['innerHTML'])
    ld['sku'] = '686632091'
    script['innerHTML'] = json.dumps(ld)
    assert str(parse.product(page, TODAY)['sku']) == '1837133915'  # webDetailSKU wins
    assert parse.product(page, TODAY)['image'] is None
    with pytest.raises(StoreError, match='IMAGE_SKU_UNVERIFIED'):
        fashion_tools.ozon_media('1837133915')


def test_product_image_output_preserves_string_or_list_and_rejects_other_origins():
    page = json.loads((FIXTURES / 'product_1837133915.json').read_text())
    script = next(s for s in page['seo']['script'] if s.get('type') == 'application/ld+json'
                  and json.loads(s['innerHTML']).get('@type') == 'Product')
    ld = json.loads(script['innerHTML'])
    original = ld['image']
    assert isinstance(parse.product(page, TODAY)['image'], str)
    ld['image'] = [original, 'https://example.invalid/foreign.jpg']
    script['innerHTML'] = json.dumps(ld)
    assert parse.product(page, TODAY)['image'] == [original]
    ld['image'] = 'https://example.invalid/foreign.jpg'
    script['innerHTML'] = json.dumps(ld)
    assert parse.product(page, TODAY)['image'] is None
