"""Observed public review contract, synthetic identity and shared refusal fences."""
import copy
import json
from types import SimpleNamespace

import pytest

from ozon_mcp import dixy_control as control, dixy_reviews as reviews, store_gate
from ozon_mcp.grocery import StoreError

SKU = '2000271385'
URL = 'https://dixy.ru/product/moloko-khutorok-pasterizovannoe-otbornoe-tselnoe-900ml-2000271385/'
PDP = f'<h1 class="detail-card__title" data-xml="{SKU}">Milk</h1>'.encode()


def row(identity='501', **changes):
    return {'id': identity, 'xml_id': SKU, 'date': '12.11.2026 15:30:00',
            'rating': '5', 'comment': 'Good', 'user_name': 'Private reviewer', **changes}


def data(*rows):
    values = list(rows) if rows else [row()]
    return {'page': 1, 'page_size': 10, 'reviews': values,
            'quantity': {'1': 0, '2': 0, '3': 0, '4': 0, '5': len(values), 'all': len(values)}}


class FakeSession:
    def __init__(self, responses=None, after=None):
        self.responses = list(responses if responses is not None else [PDP, data()])
        self.calls = []; self.closed = False; self.after = after
    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        value = self.responses.pop(0)
        if isinstance(value, Exception):
            raise value
        status, mime, headers = 200, 'text/html', {}
        if isinstance(value, tuple):
            status, value, mime, headers = value
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        if kwargs['content_callback'](raw) == 0xFFFFFFFF:
            raise RuntimeError('bounded transfer aborted')
        if self.after:
            self.after()
        return SimpleNamespace(status_code=status, headers={'content-type': mime, **headers})
    def close(self):
        self.closed = True


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    monkeypatch.setattr(reviews.time, 'sleep', lambda _: None)
    store_gate._STATE.clear()
    yield
    store_gate._STATE.clear()


def run(fake, **kwargs):
    return reviews.reviews(URL, factory=lambda: fake, **kwargs)


def test_network_failure_is_unknown_and_prevents_a_later_catalogue_request(tmp_path):
    fake = FakeSession([PDP, TimeoutError('do not expose transport detail')])
    with pytest.raises(StoreError, match='^REVIEWS_HTTP_FAILED$'):
        run(fake)
    assert fake.closed and len(fake.calls) == 2
    gate = control.status()
    assert gate['requires_recovery'] and gate['reason'] == 'OUTCOME_UNKNOWN'
    with pytest.raises(StoreError, match='^DIXY_CONTROL_RECOVERY_REQUIRED$'):
        run(FakeSession())


def test_exact_id_rows_and_typed_counts_preserve_no_reviewer_or_photo_claims():
    fake = FakeSession()
    result = run(fake)
    assert result['product_id'] == result['sku'] == SKU and result['scope'] == 'sku'
    assert result['product_identity_verified'] and result['live_verified']
    assert result['reviews_in_scope'] == 1 and result['rating_counts']['5'] == 1
    assert result['session_cookies_applied'] is result['authenticated_verified'] is False
    [item] = result['reviews']
    assert item['review_id'] == '501' and item['date'] == '2026-11-12T15:30:00'
    assert item['date_timezone_verified'] is False and item['rating'] == 5
    assert item['photos'] is None and item['photos_verified'] is False and item['photo_urls'] == []
    assert 'Private reviewer' not in str(result) and 'user_name' not in str(result)
    assert fake.closed and control.status()['status'] == 'idle'
    assert [c[:2] for c in fake.calls] == [('GET', URL), ('GET',
        'https://dixy.ru/ajax/reviews-json.php?sort=rating&order=desc&page_size=10&page=1&xml_id=2000271385&stars=null')]
    for _, _, options in fake.calls:
        assert options['allow_redirects'] is False and options['verify'] is True
        assert 0 < options['timeout'] <= 15 and 'cookies' not in options


@pytest.mark.parametrize('product,error', [
    (SKU, 'PRODUCT_URL_REQUIRED'),
    ('http://dixy.ru/product/milk-2000271385/', 'INVALID_PRODUCT_URL'),
    ('https://evil.test/product/milk-2000271385/', 'INVALID_PRODUCT_URL'),
    ('https://dixy.ru@evil.test/product/milk-2000271385/', 'INVALID_PRODUCT_URL'),
    (URL+'?other=1', 'INVALID_PRODUCT_URL'),
    (URL+'#reviews', 'INVALID_PRODUCT_URL'),
    ('https://dixy.ru/product/milk%2f-2000271385/', 'INVALID_PRODUCT_URL'),
])
def test_bad_product_never_opens_transport(product, error):
    with pytest.raises(StoreError, match='^'+error+'$'):
        reviews.reviews(product, factory=lambda: pytest.fail('no request'))
    assert control.status()['status'] == 'idle'


@pytest.mark.parametrize('kwargs', [{'context':'other'}, {'page':2}, {'page':True},
    {'offset':11}, {'offset':True}, {'limit':0}, {'limit':True}])
def test_unsupported_context_or_cursor_is_local(kwargs):
    with pytest.raises(StoreError, match='^REVIEWS_PARAMETERS_'):
        reviews.reviews(URL, factory=lambda: pytest.fail('no request'), **kwargs)
    assert control.status()['status'] == 'idle'


@pytest.mark.parametrize('body', [b'<h1>No product echo</h1>',
    PDP.replace(SKU.encode(), b'2000271386'), PDP+PDP])
def test_pdp_identity_rejection_never_fetches_reviews_and_does_not_latch(body):
    fake = FakeSession([body])
    with pytest.raises(StoreError, match='^REVIEWS_PRODUCT_IDENTITY_UNVERIFIED$'):
        run(fake)
    assert fake.closed and len(fake.calls) == 1 and control.status()['status'] == 'idle'


@pytest.mark.parametrize('change', [
    lambda d: d['reviews'][0].update(xml_id='2000271386'),
    lambda d: d['reviews'][0].update(xml_id=int(SKU)),
    lambda d: d['reviews'][0].update(id=501),
    lambda d: d['reviews'][0].update(id='bad/id'),
    lambda d: d['reviews'][0].update(rating=5),
    lambda d: d['reviews'][0].update(rating='6'),
    lambda d: d['reviews'][0].update(date='31.02.2026 15:30:00'),
    lambda d: d['reviews'][0].update(date='2026-11-12T15:30:00Z'),
    lambda d: d['reviews'].append(copy.deepcopy(d['reviews'][0])),
    lambda d: d.update(page=2),
    lambda d: d.update(page=True),
    lambda d: d.update(page_size=20),
    lambda d: d['quantity'].update(all=2),
    lambda d: d['quantity'].update({'5':True}),
])
def test_completed_schema_rejections_keep_shared_gate_idle(change):
    value = data(); change(value)
    fake = FakeSession([PDP, value])
    with pytest.raises(StoreError, match='^REVIEWS_SCHEMA_CHANGED$'):
        run(fake)
    assert control.status()['status'] == 'idle' and fake.closed


@pytest.mark.parametrize('body', [b'{}', b'not json', b'{"page":1,"page":1}', b'{"page":NaN}'])
def test_completed_noncontract_json_is_not_an_unknown_request(body):
    with pytest.raises(StoreError, match='^REVIEWS_SCHEMA_CHANGED$'):
        run(FakeSession([PDP, body]))
    assert control.status()['status'] == 'idle'


def test_valid_empty_result_is_not_a_latched_failure():
    value = data(); value['reviews'] = []; value['quantity'].update({'5':0,'all':0})
    result = run(FakeSession([PDP, value]))
    assert result['reviews'] == [] and result['returned'] == 0 and result['next_offset'] is None
    assert control.status()['status'] == 'idle'


def test_offset_is_only_a_slice_of_one_first_page():
    result = run(FakeSession([PDP, data(row('501'), row('502'), row('503'))]), offset=1, limit=1)
    assert result['reviews'][0]['review_id'] == '502' and result['next_offset'] == 2
    assert result['complete'] is False and result['source_page_size'] == 10
    assert 'no stable snapshot' in result['pagination_scope']


@pytest.mark.parametrize('code', [302, 403, 429])
def test_refusal_latches_and_never_follows_redirect_or_retries(code):
    fake = FakeSession([(code, b'blocked', 'text/html', {'location':URL})])
    with pytest.raises(StoreError, match='^REVIEWS_(REDIRECT_DENIED|HTTP_BLOCKED)$'):
        run(fake)
    assert len(fake.calls) == 1 and fake.closed
    assert control.status()['requires_recovery'] and control.status()['reason'] == 'UPSTREAM_REFUSAL'


def test_size_abort_keeps_unknown_fence(monkeypatch):
    monkeypatch.setattr(reviews, 'MAX_BODY', 8)
    with pytest.raises(StoreError, match='^RESPONSE_TOO_LARGE$'):
        run(FakeSession())
    assert control.status()['requires_recovery']


def test_deadline_after_completed_pdp_does_not_dispatch_second_request(monkeypatch):
    now = [0.0]
    monkeypatch.setattr(reviews.time, 'monotonic', lambda: now[0])
    fake = FakeSession([PDP], after=lambda: now.__setitem__(0, 40.0))
    with pytest.raises(StoreError, match='^REQUEST_BUDGET_EXCEEDED$'):
        run(fake)
    assert len(fake.calls) == 1 and control.status()['status'] == 'idle'


def test_shared_catalogue_guard_prevents_a_concurrent_review_session():
    with control.operation() as lease:
        with pytest.raises(StoreError, match='^DIXY_CONTROL_BUSY$'):
            reviews.reviews(URL, factory=lambda: pytest.fail('no request'))
        lease.complete()
    assert control.status()['status'] == 'idle'


@pytest.mark.parametrize('mime',['application/json','text/html'])
def test_json_review_copy_cannot_set_local_or_shared_refusal(mime):
    text='Текст <title>Captcha</title> отзыва'
    fake=FakeSession([PDP,(200,data(row(comment=text)),mime,{})])
    result=run(fake)
    assert result['reviews'][0]['text']==text
    assert len(fake.calls)==2 and fake.closed
    assert store_gate.status('dixy')['blocked'] is False
    assert control.status()['status']=='idle'


@pytest.mark.parametrize('mime',['text/html','application/json'])
def test_actual_html_challenge_preserves_dixy_refusal_latch(mime):
    fake=FakeSession([(200,b'\xef\xbb\xbf \r\n<html><title>Captcha</title></html>',mime,{})])
    with pytest.raises(StoreError,match='^CHALLENGE_REQUIRED$'):
        run(fake)
    assert len(fake.calls)==1 and fake.closed
    assert store_gate.status('dixy')['reason']=='CHALLENGE'
    assert control.status()['requires_recovery']
    assert control.status()['reason']=='UPSTREAM_REFUSAL'
