"""Synthetic protocol checks; no account cookies, buyer identities or live calls."""
import json
from types import SimpleNamespace

import pytest

from ozon_mcp import store_gate, store_reviews as reviews
from ozon_mcp.grocery import StoreError

SKU = '952379554'
CARD = {'nm_id': int(SKU), 'imt_id': 1491194177, 'imt_name': 'Футболка'}
PHOTO = {'id': 0, 'key': '6/36b89766-a86b-445f-aae9-b9d423a0cd75',
         'isReady': True, 'isBlurred': False}
PHOTO_URL = 'https://feedback-06.wbbasket.ru/36b89766-a86b-445f-aae9-b9d423a0cd75/ms.webp'


def row(identity='review-one', sku=int(SKU), **values):
    return {'id': identity, 'nmId': sku, 'text': 'Приятная ткань', 'pros': 'Мягкая',
            'cons': '', 'productValuation': 5, 'createdDate': '2026-10-30T10:43:40.212Z',
            'updatedDate': '2026-10-30T20:29:27.364Z', 'photos': [dict(PHOTO)],
            'votes': {'pluses': 3, 'minuses': 1}, 'size': 'XL', 'color': 'Черный',
            'wbUserId': 999, 'userName': 'Not public output', **values}


def feedback(*rows):
    return {'feedbackCount': 1829, 'valuation': '4.8', 'feedbacks': list(rows)}


class FakeSession:
    def __init__(self, responses=None):
        self.responses = list(responses if responses is not None else [CARD, feedback(row())])
        self.calls = []
        self.closed = False

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        value = self.responses.pop(0)
        status, mime, headers = 200, 'application/json', {}
        if isinstance(value, tuple):
            status, value, mime, headers = value
        payload = value if isinstance(value, bytes) else json.dumps(value).encode()
        if kwargs['content_callback'](payload) == 0xFFFFFFFF:
            raise RuntimeError('bounded transfer aborted')
        return SimpleNamespace(status_code=status, headers={'content-type': mime, **headers})

    def close(self):
        self.closed = True


@pytest.fixture(autouse=True)
def clear_gate():
    store_gate._STATE.clear()
    yield
    store_gate._STATE.clear()


def run(fake, product=SKU, **kwargs):
    return reviews.reviews('wildberries', product, factory=lambda: fake, **kwargs)


def test_public_feedbacks_are_bound_to_exact_card_and_exact_nm_id():
    fake = FakeSession([CARD, feedback(row(), row('other-review', 952379555))])
    result = run(fake)
    assert result['sku'] == SKU and result['product_id'] == SKU
    assert result['returned'] == result['matched_in_response'] == 1
    assert result['complete'] is False and result['reviews_in_scope'] is None
    assert result['line_total'] == 1829 and result['scope'] == 'sku'
    assert fake.closed and [c[:2] for c in fake.calls] == [
        ('GET', 'https://basket-40.wbbasket.ru/vol9523/part952379/952379554/info/ru/card.json'),
        ('GET', 'https://feedbacks1.wb.ru/feedbacks/v2/1491194177'),
    ]
    for _, _, kwargs in fake.calls:
        assert kwargs['allow_redirects'] is False and kwargs['verify'] is True
        assert 0 < kwargs['timeout'] <= 20
        assert kwargs['headers'] == {'Accept': 'application/json'}
        assert 'cookies' not in kwargs
    [item] = result['reviews']
    assert item['review_id'] == 'review-one' and item['sku'] == int(SKU)
    assert item['rating'] == 5 and item['text'] == 'Приятная ткань' and item['pros'] == 'Мягкая'
    assert item['cons'] is None and item['date'] == '2026-10-30T10:43:40.212000+00:00'
    assert item['helpful'] == 3 and item['unhelpful'] == 1
    assert item['photos'] == 1 and item['photo_urls'] == [PHOTO_URL]
    assert 'wbUserId' not in str(result) and 'Not public output' not in str(result)


def test_variant_only_response_is_not_attributed_to_requested_sku():
    result = run(FakeSession([CARD, feedback(row(sku=952379555))]))
    assert result['reviews'] == [] and result['returned'] == 0
    assert result['complete'] is False


def test_local_offset_is_honest_about_fresh_merged_response():
    data = feedback(row('first'), row('second'), row('variant', 952379555), row('third'))
    result = run(FakeSession([CARD, data]), limit=1, offset=1)
    assert [r['review_id'] for r in result['reviews']] == ['second']
    assert result['next_offset'] == 2 and result['matched_in_response'] == 3
    assert 'no stable snapshot' in result['pagination_scope']


@pytest.mark.parametrize('card', [
    {**CARD, 'nm_id': 952379555}, {**CARD, 'nm_id': True},
    {**CARD, 'imt_id': '1491194177/../../private'}, {**CARD, 'imt_id': None},
])
def test_card_identity_must_be_verified_before_feedback_request(card):
    fake = FakeSession([card])
    with pytest.raises(StoreError, match='PRODUCT_IDENTITY_UNVERIFIED|REVIEWS_SCHEMA_CHANGED'):
        run(fake)
    assert len(fake.calls) == 1 and fake.closed


@pytest.mark.parametrize('product', [
    'https://feedbacks1.wb.ru/feedbacks/v2/1491194177',
    'https://www.wildberries.ru.evil.test/catalog/952379554/detail.aspx',
    'https://127.0.0.1/private', '../secret', '952379554/../../private',
])
def test_caller_cannot_supply_review_or_card_endpoint(product):
    fake = FakeSession()
    with pytest.raises(StoreError, match='INVALID_PRODUCT'):
        run(fake, product=product)
    assert fake.calls == []


def test_unknown_wb_shard_is_not_probed():
    fake = FakeSession()
    with pytest.raises(StoreError, match='REVIEWS_SHARD_UNVERIFIED'):
        run(fake, product='9999999999')
    assert fake.calls == []


@pytest.mark.parametrize('status', [401, 403, 429])
def test_rate_or_auth_refusal_stops_once_and_sets_shared_store_cooldown(status):
    fake = FakeSession([(status, {}, 'application/json', {'retry-after': '1200'})])
    with pytest.raises(StoreError, match='^REVIEWS_HTTP_BLOCKED$'):
        run(fake)
    assert len(fake.calls) == 1 and fake.closed
    assert store_gate.status('wildberries')['blocked']
    with pytest.raises(StoreError, match='STORE_COOLDOWN'):
        reviews.reviews('wildberries', SKU, factory=lambda: pytest.fail('must not open session'))


def test_feedback_refusal_does_not_retry_another_host():
    fake = FakeSession([CARD, (429, {}, 'application/json', {})])
    with pytest.raises(StoreError, match='REVIEWS_HTTP_BLOCKED'):
        run(fake)
    assert len(fake.calls) == 2 and fake.closed


def test_challenge_html_is_classified_without_leaking_body():
    fake = FakeSession([(200, b'<title>Access denied</title>private provider data', 'text/html', {})])
    with pytest.raises(StoreError, match='^CHALLENGE_REQUIRED$'):
        run(fake)
    assert store_gate.status('wildberries')['reason'] == 'CHALLENGE'
    assert len(fake.calls) == 1 and fake.closed


def test_redirect_is_not_followed():
    fake = FakeSession([(302, {}, 'application/json', {'location': 'https://evil.test/private'})])
    with pytest.raises(StoreError, match='^REVIEWS_REDIRECT_DENIED$'):
        run(fake)
    assert len(fake.calls) == 1 and fake.closed


def test_streamed_response_limit_is_enforced():
    fake = FakeSession([(200, b'x' * (reviews.MAX_BODY + 1), 'application/json', {})])
    with pytest.raises(StoreError, match='^RESPONSE_TOO_LARGE$'):
        run(fake)
    assert fake.closed


@pytest.mark.parametrize('value', [
    b'{"nm_id":952379554,"nm_id":952379555}',
    b'{"nm_id":NaN}', b'not json', b'[]',
])
def test_invalid_or_ambiguous_json_is_rejected(value):
    fake = FakeSession([value])
    with pytest.raises(StoreError, match='^REVIEWS_SCHEMA_CHANGED$'):
        run(fake)
    assert len(fake.calls) == 1 and fake.closed


@pytest.mark.parametrize('photo', [
    {**PHOTO, 'key': '6/../../private'}, {**PHOTO, 'key': 'https://evil.test/a'},
    {**PHOTO, 'key': '0/36b89766-a86b-445f-aae9-b9d423a0cd75'},
    {**PHOTO, 'key': '100/36b89766-a86b-445f-aae9-b9d423a0cd75'},
    {**PHOTO, 'isReady': False}, {**PHOTO, 'isReady': 1},
    {**PHOTO, 'isBlurred': True}, {'id': 123}, 123,
])
def test_unverified_legacy_or_blurred_photo_has_count_but_no_invented_url(photo):
    result = run(FakeSession([CARD, feedback(row(photos=[photo]))]))
    [item] = result['reviews']
    assert item['photos'] == 1 and item['photo_urls'] == []


def test_duplicate_exact_review_ids_fail_instead_of_duplicating_counts():
    with pytest.raises(StoreError, match='REVIEWS_SCHEMA_CHANGED'):
        run(FakeSession([CARD, feedback(row(), row())]))


@pytest.mark.parametrize('store', sorted(reviews.STORES - {'ozon', 'ozon_fresh', 'wildberries', 'lamoda', 'dixy', 'lenta', 'perekrestok', 'aliexpress', 'magnit'}))
def test_unimplemented_store_is_explicit_and_never_opens_transport(store):
    with pytest.raises(StoreError, match='^REVIEWS_UNAVAILABLE$'):
        reviews.reviews(store, 'known-id', factory=lambda: pytest.fail('no transport'))


def test_dixy_dispatch_reads_only_proven_product_url_and_review_route(tmp_path, monkeypatch):
    monkeypatch.setattr(reviews.time, 'sleep', lambda _: None)
    sku = '2000271385'
    url = 'https://dixy.ru/product/moloko-khutorok-pasterizovannoe-otbornoe-tselnoe-900ml-2000271385/'
    pdp = ('<h1 class="detail-card__title" data-xml="'+sku+'">Milk</h1>').encode()
    data = {'page': 1, 'page_size': 10, 'quantity': {'1': 0, '2': 0, '3': 0, '4': 0, '5': 1, 'all': 1},
            'reviews': [{'id': '501', 'xml_id': sku, 'date': '12.11.2026 15:30:00',
                         'rating': '5', 'comment': 'Good', 'user_name': 'Do not return this'}]}
    fake = FakeSession([(200, pdp, 'text/html', {}), (200, data, 'text/html', {})])
    result = reviews.reviews('dixy', url, factory=lambda: fake, root=tmp_path)
    assert result['store'] == 'dixy' and result['product_id'] == sku
    assert result['reviews'][0]['review_id'] == '501' and result['reviews'][0]['sku'] == sku
    assert result['reviews'][0]['date'] == '2026-11-12T15:30:00'
    assert result['reviews'][0]['date_timezone_verified'] is False
    assert result['reviews'][0]['photo_urls'] == [] and result['reviews'][0]['photos_verified'] is False
    assert 'Do not return this' not in str(result) and 'user_name' not in str(result)
    assert fake.closed and len(fake.calls) == 2


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_ozon_uses_existing_exact_sku_review_helper(monkeypatch, store):
    from ozon_mcp import server
    calls = []
    def get_reviews(product, **kwargs):
        calls.append((product, kwargs))
        return SimpleNamespace(structured_content={'sku': 12345678, 'reviews': []})
    monkeypatch.setattr(server, 'get_reviews', get_reviews)
    result = reviews.reviews(store, '12345678', context='home', limit=3, page=2)
    assert result['store'] == store and result['product_id'] == '12345678'
    assert calls == [('12345678', {'page': 2, 'limit': 3, 'scope': 'sku'})]


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
@pytest.mark.parametrize('context', ['primary', 'other'])
def test_ozon_nonhome_context_does_not_read_the_home_session(monkeypatch, store, context):
    from ozon_mcp import server
    calls = []
    def get_reviews(*args, **kwargs):
        calls.append((args, kwargs))
        return SimpleNamespace(structured_content={'sku': 12345678, 'reviews': []})
    monkeypatch.setattr(server, 'get_reviews', get_reviews)
    with pytest.raises(StoreError, match='^REVIEWS_PARAMETERS_UNSUPPORTED$'):
        reviews.reviews(store, '12345678', context=context)
    assert calls == []


def test_wb_nonhome_label_remains_public_guest_without_private_profile(monkeypatch):
    monkeypatch.setattr(reviews.fashion, 'profile', lambda *a, **k: pytest.fail('private profile'))
    fake = FakeSession([CARD, feedback(row())])
    result = run(fake, context='primary')
    assert result['source'] == 'public_feedbacks_v2_exact_nmId'
    assert result['authenticated_verified'] is False and result['returned'] == 1
    assert len(fake.calls) == 2
    for _, _, kwargs in fake.calls:
        assert kwargs['headers'] == {'Accept': 'application/json'}
        assert 'cookies' not in kwargs


def test_pagination_and_context_are_validated_without_requests():
    fake = FakeSession()
    for kwargs in ({'page': 2}, {'offset': -1}, {'limit': True}, {'context': '../home'}):
        with pytest.raises(StoreError, match='REVIEWS_PARAMETERS_'):
            run(fake, **kwargs)
    assert fake.calls == []
