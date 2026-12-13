"""Synthetic review-photo keys only; never copy private probe URLs into tests."""
import time

import pytest

from ozon_mcp import fashion, product_media, store_reviews
from ozon_mcp.grocery import StoreError

KEY = '12345678-abcd-1234-abcd-123456789abc-Abc123Def45-A9.jpeg'
URL = 'https://a.lmcdn.ru/photoreview/?key=' + KEY


def test_observed_lamoda_review_url_is_preserved_including_its_opaque_key():
    assert len(KEY) == 56
    assert fashion.image_url('lamoda', URL) == URL
    assert fashion.images('lamoda', [{'url': URL}]) == [URL]


def test_review_row_retains_the_verified_url_without_stripping_the_key():
    row = store_reviews._lamoda_review({'id': 123, 'rating': 5, 'text': 'Отзыв', 'photos': [{'url': URL}]})
    assert row['photo_urls'] == [URL] and row['photos'] == 1
    assert row['product_identity_verified'] is False


@pytest.mark.parametrize('url', [
    URL + '&other=x', URL + '&key=' + KEY, URL + '#fragment',
    URL.replace('?key=', '?token='), URL.replace('?key=', '?Key='),
    URL.replace('/photoreview/', '/product/'), URL.replace('/photoreview/', '/photoreview//'),
    URL.replace('a.lmcdn.ru', 'b.lmcdn.ru'), URL.replace('a.lmcdn.ru', 'a.lmcdn.ru.evil.test'),
    URL.replace('.jpeg', '.jpg'), URL.replace('Abc123Def45', 'short'),
    URL.replace('-A9.jpeg', '-../private.jpeg'), URL.replace('key=', 'key=%2e'),
    'https://a.lmcdn.ru/photo.jpg?key=' + KEY,
])
def test_query_exception_is_limited_to_exact_host_route_and_key_shape(url):
    with pytest.raises(StoreError, match='^IMAGE_DESTINATION_DENIED$'):
        fashion.image_url('lamoda', url)


@pytest.mark.parametrize('store,url', [
    ('ozon', 'https://ir.ozone.ru/photo.jpg?key=' + KEY),
    ('wildberries', 'https://basket-01.wbbasket.ru/photo.jpg?key=' + KEY),
    ('aliexpress', 'https://ae01.alicdn.com/photo.jpg?key=' + KEY),
])
def test_other_store_query_policies_remain_denied(store, url):
    with pytest.raises(StoreError, match='^IMAGE_DESTINATION_DENIED$'):
        fashion.image_url(store, url)


def test_downloader_sends_the_original_validated_query_without_account_headers(monkeypatch):
    monkeypatch.delenv('LOCALCART_PROXY', raising=False)
    calls = []
    class Response:
        status = 200
        body = b'fixture-image'
        def getheader(self, name, default=None):
            return {'Content-Type': 'image/jpeg', 'Content-Length': '13'}.get(name, default)
        def read(self, size):
            value, self.body = self.body[:size], self.body[size:]
            return value
    class Connection:
        sock = None
        def __init__(self, *args):calls.append(('connect', args))
        def request(self, method, path, **kwargs):calls.append(('request', method, path, kwargs))
        def getresponse(self):return Response()
        def close(self):pass
    monkeypatch.setattr(product_media, 'public_address', lambda host: '8.8.8.8')
    monkeypatch.setattr(product_media, 'PinnedHTTPS', Connection)
    raw, mime = product_media.download('lamoda', URL, deadline=time.monotonic()+10)
    assert raw == b'fixture-image' and mime == 'image/jpeg'
    [request] = [call for call in calls if call[0] == 'request']
    assert request[1] == 'GET' and request[2] == '/photoreview/?key=' + KEY
    assert set(request[3]['headers']) == {'Accept', 'Accept-Encoding', 'User-Agent'}
    assert request[3]['headers']['User-Agent'] == 'ResiCart-ProductMedia/1.0'
    assert sum(call[0] == 'request' for call in calls) == 1
