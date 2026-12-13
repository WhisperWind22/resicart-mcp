"""Source-shaped synthetic Lamoda reviews; no store requests or identity invention."""
import json
import time
from http.cookiejar import CookieJar
from types import SimpleNamespace

import pytest

from ozon_mcp import fashion, review_media, store_gate, store_reviews
from ozon_mcp.grocery import StoreError
from ozon_mcp.store_sessions import import_snapshot

SKU = 'MP002XW17G01'
PHOTO = 'https://a.lmcdn.ru/review/photo-one.jpg'


def review(**values):
    return {'id': 12345, 'text': 'Отзыв покупателя', 'rating': 4,
            'created_time': '2026-10-30T12:00:00+03:00',
            'photos': [{'url': PHOTO}], **values}


class FakeSession:
    def __init__(self, payload=None, status=200, mime='application/json'):
        self.payload = {'total': 1, 'reviews': [review()]} if payload is None else payload
        self.status = status;self.mime = mime;self.calls = [];self.closed = False
        self.cookies = SimpleNamespace(jar=CookieJar())

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        value = self.payload
        payload = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode()
        if kwargs['content_callback'](payload) == 0xFFFFFFFF:
            raise RuntimeError('bounded body aborted')
        return SimpleNamespace(status_code=self.status, headers={'content-type': self.mime})

    def close(self):self.closed = True


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    store_gate._STATE.clear();fashion._LAST_REQUEST.pop('lamoda', None)
    monkeypatch.setattr(fashion.time, 'sleep', lambda _: None)
    yield
    store_gate._STATE.clear();fashion._LAST_REQUEST.pop('lamoda', None)


def run(fake, tmp_path, **kwargs):
    return store_reviews.reviews('lamoda', kwargs.pop('product', SKU), factory=lambda: fake, root=tmp_path, **kwargs)


def test_fixed_post_normalizes_review_and_photo_metadata_without_claiming_exact_row_sku(tmp_path):
    fake = FakeSession()
    result = run(fake, tmp_path)
    assert fake.closed and len(fake.calls) == 1
    method, url, kwargs = fake.calls[0]
    assert method == 'POST' and url == 'https://www.lamoda.ru/api/v1/product/reviews_v2'
    assert kwargs['json'] == {'limit': 20, 'offset': 0, 'only_with_photos': False, 'sku': SKU,
                              'sort': 'ranking_score', 'sort_direction': 'desc', 'with_related': False}
    assert kwargs['allow_redirects'] is False and kwargs['verify'] is True and 0 < kwargs['timeout'] <= 20
    assert result['requested_sku'] == result['product_id'] == SKU
    assert result['scope'] == 'request_scoped' and result['product_identity_verified'] is False
    assert result['complete'] is False and result['authenticated_verified'] is False
    [row] = result['reviews']
    assert row['review_id'] == '12345' and row['text'] == 'Отзыв покупателя' and row['rating'] == 4
    assert row['date'] == '2026-10-30T12:00:00+03:00'
    assert row['sku'] is None and row['product_identity_verified'] is False
    assert row['photos'] == 1 and row['photo_urls'] == [PHOTO]


def test_scoped_imported_cookies_and_user_agent_are_applied(tmp_path):
    import_snapshot({'version': 1, 'store': 'lamoda', 'context_id': 'home', 'scope': 'catalog',
        'incognito': True, 'captured_at': time.time(), 'account_consent': False,
        'yandex_sso_consent': False, 'user_agent': 'Synthetic Lamoda Browser',
        'cookies': [{'name': 'session_fixture', 'value': 'synthetic-cookie', 'domain': '.lamoda.ru',
                     'path': '/', 'secure': True, 'httpOnly': True, 'hostOnly': False,
                     'sameSite': 'lax', 'session': True, 'expires': None}]}, tmp_path)
    fake = FakeSession()
    result = run(fake, tmp_path)
    assert result['session_cookies_applied'] is True
    assert fake.calls[0][2]['headers']['User-Agent'] == 'Synthetic Lamoda Browser'
    assert [c.domain for c in fake.cookies.jar] == ['.lamoda.ru']
    assert 'synthetic-cookie' not in str(result)


def test_upstream_offset_is_not_a_local_response_slice(tmp_path):
    fake = FakeSession({'total': 30, 'reviews': [review()]})
    result = run(fake, tmp_path, offset=10, limit=2)
    assert fake.calls[0][2]['json']['offset'] == 10 and fake.calls[0][2]['json']['limit'] == 2
    assert result['returned'] == 1 and result['first_offset'] == 10 and result['next_offset'] == 11
    assert 'upstream offset' in result['pagination_scope']


def test_offset_past_current_total_is_not_an_upstream_schema_error(tmp_path):
    result = run(FakeSession({'total': 3, 'reviews': []}), tmp_path, offset=10)
    assert result['returned'] == 0 and result['next_offset'] is None and result['complete'] is False


def test_review_text_containing_challenge_markup_does_not_trigger_html_classifier(tmp_path):
    text = '<title>Access denied</title><js-challenge-loader></js-challenge-loader><script src="https://synthetic.servicepipe.tech/static/checkjs/x.js"></script>'
    result = run(FakeSession({'total': 1, 'reviews': [review(text=text)]}), tmp_path)
    assert result['reviews'][0]['text'] == text
    assert not store_gate.status('lamoda')['blocked']


@pytest.mark.parametrize('mime', ['text/html', 'application/json'])
def test_actual_html_challenge_stops_with_shared_lamoda_cooldown(tmp_path, mime):
    body = b'<title>Lamoda</title><js-challenge-loader></js-challenge-loader><script src="https://synthetic.servicepipe.tech/static/checkjs/x.js"></script>'
    fake = FakeSession(body, mime=mime)
    with pytest.raises(StoreError, match='^CHALLENGE_REQUIRED:'):
        run(fake, tmp_path)
    assert len(fake.calls) == 1 and fake.closed
    assert store_gate.status('lamoda')['blocked']
    with pytest.raises(StoreError, match='STORE_COOLDOWN'):
        run(FakeSession(), tmp_path)


@pytest.mark.parametrize('status', [302, 403, 429])
def test_block_or_redirect_has_no_retry_or_browser_fallback(tmp_path, status):
    fake = FakeSession({}, status=status)
    with pytest.raises(StoreError, match='HTTP_ONLY_BLOCKED'):
        run(fake, tmp_path)
    assert len(fake.calls) == 1 and fake.closed and store_gate.status('lamoda')['blocked']


def test_401_requires_reauthentication_without_retry(tmp_path):
    fake = FakeSession({}, status=401)
    with pytest.raises(StoreError, match='SESSION_REAUTH_REQUIRED'):
        run(fake, tmp_path)
    assert len(fake.calls) == 1 and fake.closed
    assert store_gate.status('lamoda')['blocked']
    fresh = FakeSession()
    with pytest.raises(StoreError, match='STORE_COOLDOWN'):
        run(fresh, tmp_path)
    assert fresh.calls == []


@pytest.mark.parametrize('photo', [
    'https://evil.test/photo.jpg', 'http://a.lmcdn.ru/photo.jpg',
    'https://a.lmcdn.ru/photo.jpg?session=private', 'https://a.lmcdn.ru/%2e%2e/photo.jpg',
])
def test_photo_urls_reuse_strict_lamoda_cdn_policy_without_changing_count(tmp_path, photo):
    result = run(FakeSession({'total': 1, 'reviews': [review(photos=[{'url': photo}])]}), tmp_path)
    assert result['reviews'][0]['photos'] == 1 and result['reviews'][0]['photo_urls'] == []


@pytest.mark.parametrize('payload', [
    {}, {'reviews': [], 'total': True}, {'reviews': {}, 'total': 1},
    {'reviews': [review(), review()], 'total': 2},
    {'reviews': [review(rating=True)], 'total': 1},
    {'reviews': [review(rating=6)], 'total': 1},
    {'reviews': [review(photos={})], 'total': 1},
    {'reviews': [review(id='../private')], 'total': 1},
])
def test_unknown_or_ambiguous_response_schema_fails_closed(tmp_path, payload):
    fake = FakeSession(payload)
    with pytest.raises(StoreError, match='REVIEWS_SCHEMA_CHANGED'):
        run(fake, tmp_path)
    assert fake.closed


@pytest.mark.parametrize('payload', [
    b'{"total":0,"total":1,"reviews":[]}', b'{"total":NaN,"reviews":[]}', b'[]',
])
def test_reviews_json_rejects_duplicate_keys_nonfinite_and_wrong_root(tmp_path, payload):
    with pytest.raises(StoreError, match='NON_JSON_OR_CHALLENGE|SCHEMA_CHANGED'):
        run(FakeSession(payload), tmp_path)


@pytest.mark.parametrize('kwargs', [{'page': 2}, {'limit': True}, {'offset': -1}, {'product': 'https://evil.test/p/x'}])
def test_invalid_parameters_never_make_retailer_request(tmp_path, kwargs):
    fake = FakeSession()
    with pytest.raises(StoreError):run(fake, tmp_path, **kwargs)
    assert fake.calls == []


def test_unproven_creation_timestamp_remains_unknown(tmp_path):
    result = run(FakeSession({'total': 1, 'reviews': [review(created_time=1793700000)]}), tmp_path)
    assert result['reviews'][0]['date'] is None


def media_response():
    return {'store': 'lamoda', 'product_id': SKU, 'requested_sku': SKU, 'scope': 'request_scoped',
            'first_offset': 20, 'with_related': False, 'product_identity_verified': False,
            'source': 'lamoda_product_reviews_v2', 'source_method': 'POST',
            'source_url': 'https://www.lamoda.ru/api/v1/product/reviews_v2',
            'reviews': [{'review_id': '12345', 'sku': None, 'product_identity_verified': False,
                         'photo_urls': [PHOTO]},
                        {'review_id': '67890', 'sku': None, 'product_identity_verified': False,
                         'photo_urls': ['https://a.lmcdn.ru/review/other.jpg']}]}


def test_review_image_selection_binds_unique_review_and_preserves_request_scope(monkeypatch):
    calls = []
    def source(*args, **kwargs):
        calls.append((args, kwargs));return media_response()
    monkeypatch.setattr(store_reviews, 'reviews', source)
    result = review_media.review_photos('lamoda', SKU, '12345', context='primary', offset=20)
    assert result['images'] == [PHOTO] and result['scope'] == 'request_scoped'
    assert result['product_identity_verified'] is False and result['with_related'] is False
    assert calls == [(('lamoda', SKU), {'context': 'primary', 'limit': 100, 'page': 1, 'offset': 20})]


@pytest.mark.parametrize('change,error', [
    (lambda r: r.update(requested_sku='MP002XM0RSQT'), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r: r.update(with_related=True), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r: r.update(product_identity_verified=True), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r: r.update(first_offset=0), 'REVIEW_SCOPE_UNVERIFIED'),
    (lambda r: r['reviews'].append(dict(r['reviews'][0])), 'REVIEW_ID_AMBIGUOUS'),
    (lambda r: r['reviews'].pop(0), 'REVIEW_NOT_ON_PAGE'),
    (lambda r: r['reviews'][0].update(sku='MP002XM0RSQT'), 'REVIEW_SCOPE_UNVERIFIED'),
])
def test_review_image_scope_mismatch_never_substitutes_other_review_photos(monkeypatch, change, error):
    response = media_response();change(response)
    monkeypatch.setattr(store_reviews, 'reviews', lambda *a, **k: response)
    monkeypatch.setattr(review_media.product_media, 'load_images', lambda *a: pytest.fail('scope failure before image download'))
    with pytest.raises(StoreError, match='^' + error + '$'):
        review_media.review_photos('lamoda', SKU, '12345', offset=20)


def test_typed_lamoda_review_images_have_explicit_unverified_product_identity(monkeypatch):
    monkeypatch.setattr(store_reviews, 'reviews', lambda *a, **k: media_response())
    calls = []
    def images(store, urls, maximum):
        calls.append((store, urls, maximum))
        return [{'index': 1, 'source': urls[0], 'data': '/9j/fixture', 'width': 50, 'height': 25}], []
    monkeypatch.setattr(review_media.product_media, 'load_images', images)
    class MCP:
        def tool(self, **kwargs):
            def register(fn):self.fn=fn;return fn
            return register
    mcp = MCP();review_media.register_tools(mcp)
    payload = mcp.fn('lamoda', SKU, '12345', offset=20).model_dump(by_alias=True)
    assert calls == [('lamoda', [PHOTO], 3)]
    assert payload['isError'] is False and payload['content'][-1]['type'] == 'image'
    assert payload['structuredContent']['scope'] == 'request_scoped'
    assert payload['structuredContent']['product_identity_verified'] is False
    assert 'individual review SKU unverified' in payload['content'][-2]['text']
    assert 'data' not in str(payload['structuredContent'])
