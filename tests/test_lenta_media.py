import pytest

from ozon_mcp.fashion import image_url
from ozon_mcp.grocery import StoreError


IMAGE = 'https://cdn.api.lenta.com/resample/webp/500x500/photo/721842/catalog-image/f70d796c-3e28-4925-945f-cd5000000000.png'


def test_observed_lenta_product_cdn_is_accepted():
    assert image_url('lenta', IMAGE) == IMAGE


@pytest.mark.parametrize('url', [
    IMAGE.replace('cdn.api.lenta.com', 'cdn.api.lenta.com.evil.test'),
    IMAGE.replace('500x500', '9999x9999'),
    IMAGE.replace('721842', '0'),
    IMAGE.replace('catalog-image', 'content-management-system'),
    IMAGE + '?token=private', IMAGE + '#fragment',
    IMAGE.replace('https:', 'http:'), IMAGE.replace('/photo/', '/photo/../'),
])
def test_lenta_image_rejects_unobserved_destinations(url):
    with pytest.raises(StoreError, match='IMAGE_DESTINATION_DENIED'):
        image_url('lenta', url)


def test_lenta_mcp_photo_dispatch_preserves_exact_product_and_typed_image(monkeypatch):
    import sys
    from types import SimpleNamespace
    from ozon_mcp import fashion_tools, product_media
    calls = []
    def read_product(product, context):
        calls.append((product, context))
        return {'id': '721842', 'name': 'Milk', 'url': 'https://lenta.com/product/milk-721842/', 'images': [IMAGE]}
    monkeypatch.setitem(sys.modules, 'ozon_mcp.lenta_reviews', SimpleNamespace(read_product=read_product))
    def load(store, urls, maximum):
        assert (store, urls, maximum) == ('lenta', [IMAGE], 1)
        return [{'index': 1, 'width': 10, 'height': 10, 'data': '/9j/fixture'}], []
    monkeypatch.setattr(product_media, 'load_images', load)
    class Capture:
        def __init__(self): self.tools = {}
        def tool(self, **kwargs):
            def register(fn): self.tools[fn.__name__] = fn; return fn
            return register
    server = Capture(); fashion_tools.register_tools(server)
    result = server.tools['view_product_images']('lenta', '721842', max_images=1).model_dump(by_alias=True)
    assert calls == [('721842', 'home')]
    assert result['structuredContent']['product_id'] == '721842'
    assert result['structuredContent']['pdp_identity_verified'] is True
    assert result['structuredContent']['authenticated_verified'] is False
    assert result['structuredContent']['delivery_verified'] is False
    assert result['structuredContent']['stock_verified'] is False
    assert 'data' not in result['structuredContent']
    assert any(c['type'] == 'image' and c['mimeType'] == 'image/jpeg' for c in result['content'])
    from mcp.server.mcpserver.exceptions import ToolError
    with pytest.raises(ToolError, match='BROWSER_CATALOG_PARAMETERS_UNSUPPORTED'):
        server.tools['view_product_images']('lenta', '721842', source='browser_snapshot')
    assert len(calls) == 1
