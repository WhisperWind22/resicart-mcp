from ozon_mcp.lavka_results import product_images


def test_observed_product_snippet_is_validated_and_sized():
    raw = {'snippetImage': {'url': 'https://avatars.mds.yandex.net/get-grocery-goods/5485741/6b7aa247-fac5-4d29-8a18-f2cdd9ea72a2/{w}x{h}'}}
    assert product_images(raw) == ['https://avatars.mds.yandex.net/get-grocery-goods/5485741/6b7aa247-fac5-4d29-8a18-f2cdd9ea72a2/100x100?webp=true']


def test_unrelated_yandex_routes_and_untrusted_urls_are_not_images():
    for raw in [None, {}, {'url': 'https://evil.test/a'}, {'url': 'https://avatars.mds.yandex.net/get-user-avatar/1/id/100x100?webp=true'},
                {'url': 'https://avatars.mds.yandex.net/get-grocery-goods/1/id/100x100?webp=true?token=secret'}]:
        assert product_images({'snippetImage': raw}) == []


def test_verified_webp_transform_is_sent_and_arbitrary_query_is_denied(monkeypatch):
    import time
    import pytest
    from ozon_mcp import product_media, store_proxy
    from ozon_mcp.grocery import StoreError
    calls = []
    class Response:
        status = 200
        def getheader(self, key, default=None):
            return {'Content-Type': 'image/webp', 'Content-Length': '4'}.get(key, default)
        def read(self, n):
            if getattr(self, 'done', False):
                return b''
            self.done = True
            return b'test'
    class Connection:
        sock = None
        def __init__(self, *a):
            pass
        def request(self, method, path, **kw):
            calls.append((method, path, kw))
        def getresponse(self):
            return Response()
        def close(self):
            pass
    monkeypatch.setattr(store_proxy, 'store_proxy', lambda: None)
    monkeypatch.setattr(product_media, 'public_address', lambda _: '8.8.8.8')
    monkeypatch.setattr(product_media, 'PinnedHTTPS', Connection)
    url = 'https://avatars.mds.yandex.net/get-grocery-goods/5485741/image-id/100x100?webp=true'
    assert product_media.download('lavka', url, deadline=time.monotonic()+10) == (b'test', 'image/webp')
    assert calls[0][1] == '/get-grocery-goods/5485741/image-id/100x100?webp=true'
    assert 'Cookie' not in calls[0][2]['headers']
    with pytest.raises(StoreError, match='DESTINATION_DENIED'):
        product_media.download('lavka', url+'&token=private', deadline=time.monotonic()+10)
    assert len(calls) == 1
