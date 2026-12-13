"""Lamoda challenge structure, with synthetic URLs and no imported session."""
from http.cookiejar import CookieJar
from contextlib import contextmanager
import json
import time
from types import SimpleNamespace

import pytest

from ozon_mcp import fashion, store_gate
from ozon_mcp.grocery import StoreError
from ozon_mcp.store_sessions import import_snapshot, read_private, save_private


CHALLENGE = '''<html><head></head><body><js-challenge-loader></js-challenge-loader>
<script src="https://synthetic.servicepipe.tech/static/checkjs/version/check.js"></script>
</body></html>'''


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    store_gate._STATE.clear()
    monkeypatch.setattr(fashion.time, 'sleep', lambda _: None)
    yield
    store_gate._STATE.clear()


def test_observed_titleless_lamoda_js_check_is_not_empty_catalogue():
    assert not store_gate.is_challenge(CHALLENGE)
    assert fashion.lamoda_challenge(CHALLENGE)
    with pytest.raises(StoreError, match='CHALLENGE_REQUIRED'):
        fashion.html_items('lamoda', CHALLENGE)


@pytest.mark.parametrize('html', [
    '<article>js-challenge-loader servicepipe.tech</article>',
    '<script src="https://synthetic.servicepipe.tech/static/checkjs/v/check.js"></script>',
    CHALLENGE.replace('synthetic.servicepipe.tech', 'synthetic.servicepipe.tech.evil.test'),
    CHALLENGE.replace('https://synthetic', 'http://synthetic'),
    CHALLENGE.replace('/static/checkjs/', '/other/'),
])
def test_unrelated_product_text_or_script_does_not_trigger_check(html):
    assert not fashion.lamoda_challenge(html)


def test_lamoda_js_check_refuses_followup_before_network(tmp_path):
    class Session:
        cookies = SimpleNamespace(jar=CookieJar())
        calls = 0
        closed = False
        def request(self, method, url, **kwargs):
            self.calls += 1
            kwargs['content_callback'](CHALLENGE.encode())
            return SimpleNamespace(status_code=200, headers={'content-type': 'text/html'})
        def close(self): self.closed = True
    session = Session()
    with pytest.raises(StoreError, match='CHALLENGE_REQUIRED'):
        fashion.search('lamoda', 'пальто', root=tmp_path, factory=lambda: session)
    assert session.calls == 1 and session.closed
    assert store_gate.status('lamoda')['blocked']
    with pytest.raises(StoreError, match='STORE_COOLDOWN'):
        fashion.card('lamoda', 'MP002XM12345', root=tmp_path,
                     factory=lambda: pytest.fail('must not start a new session'))


def test_servicepipe_marker_is_not_applied_to_other_stores(tmp_path):
    class Session:
        cookies = SimpleNamespace(jar=CookieJar())
        def request(self, method, url, **kwargs):
            kwargs['content_callback'](CHALLENGE.encode())
            return SimpleNamespace(status_code=200, headers={'content-type': 'text/html'})
        def close(self): pass
    with pytest.raises(StoreError, match='ALI_FEED_UNAVAILABLE'):
        fashion.search('aliexpress', 'пальто', root=tmp_path, factory=Session)
    assert not store_gate.status('aliexpress')['blocked']

CATALOGUE = ('<article><a href="/p/mp002xm12345/clothes-example/">'
             '<img alt="Пальто" src="https://a.lmcdn.ru/p.jpg"></a></article>')


def test_incidental_servicepipe_loader_does_not_hide_valid_catalogue(tmp_path):
    class Session:
        cookies = SimpleNamespace(jar=CookieJar())
        def request(self, method, url, **kwargs):
            kwargs['content_callback']((CHALLENGE + CATALOGUE).encode())
            return SimpleNamespace(status_code=200, headers={'content-type': 'text/html'})
        def close(self): pass
    result = fashion.search('lamoda', 'пальто', root=tmp_path, factory=Session)
    assert result['items'][0]['id'] == 'MP002XM12345'
    assert result['response_diagnostic'] == {
        'http_status': 200, 'classification': 'catalogue', 'challenge_reason': None,
        'product_count': 1, 'servicepipe_loader': True,
    }
    assert not store_gate.status('lamoda')['blocked']


def test_visible_challenge_title_is_not_overridden_by_product_markup():
    html = '<title>Пройдите проверку</title>' + CATALOGUE
    with pytest.raises(StoreError, match='CHALLENGE_REQUIRED'):
        fashion.html_items('lamoda', html)


def test_challenge_error_has_only_safe_structural_diagnostics(tmp_path):
    secret = 'synthetic-token-must-not-escape'
    class Session:
        cookies = SimpleNamespace(jar=CookieJar())
        def request(self, method, url, **kwargs):
            kwargs['content_callback']((CHALLENGE + '<script>"token":"' + secret + '"</script>').encode())
            return SimpleNamespace(status_code=200, headers={'content-type': 'text/html'})
        def close(self): pass
    with pytest.raises(StoreError, match='CHALLENGE_REQUIRED') as caught:
        fashion.search('lamoda', 'пальто', root=tmp_path, factory=Session)
    code, raw = str(caught.value).split(': ', 1)
    assert code == 'CHALLENGE_REQUIRED'
    diagnostic = json.loads(raw)
    assert diagnostic == {'http_status': 200, 'classification': 'challenge',
                          'challenge_reason': 'SERVICEPIPE_JS', 'product_count': 0,
                          'servicepipe_loader': True}
    assert secret not in str(caught.value)
    assert 'servicepipe.tech' not in str(caught.value)
    assert store_gate.status('lamoda')['blocked']


def test_loader_with_invalid_product_markup_remains_challenge():
    html = CHALLENGE + '<article><a href="/p/not-a-sku/">Unknown</a></article>'
    assert fashion.lamoda_challenge(html)
    with pytest.raises(StoreError, match='CHALLENGE_REQUIRED'):
        fashion.html_items('lamoda', html)


def test_no_products_or_challenge_is_unavailable_not_an_empty_catalogue():
    with pytest.raises(StoreError, match='SSR_DATA_UNAVAILABLE'):
        fashion.html_items('lamoda', '<title>Lamoda</title><div>Loading</div>')


def lamoda_snapshot():
    return {'version': 1, 'store': 'lamoda', 'context_id': 'home', 'scope': 'catalog',
            'incognito': True, 'captured_at': time.time(), 'account_consent': False,
            'yandex_sso_consent': False, 'user_agent': 'Imported Fixture Browser', 'cookies': [
                {'domain': '.lamoda.ru', 'name': 'fixture', 'value': 'synthetic', 'path': '/',
                 'secure': True, 'hostOnly': False, 'httpOnly': True, 'session': True,
                 'sameSite': 'lax', 'expires': None}]}


@pytest.mark.parametrize('legacy_envelope', [False, True])
def test_reader_uses_same_snapshot_ua_and_keeps_legacy_profile_fallback(tmp_path, legacy_envelope):
    root = tmp_path / 'private'
    snapshot = lamoda_snapshot()
    import_snapshot(snapshot, root)
    base = root / 'contexts/home'
    save_private(base / 'lamoda-fashion.json', {'user_agent': 'Older Profile Browser'})
    if legacy_envelope:
        envelope = read_private(base / 'lamoda-cookies.json')
        envelope.pop('user_agent')
        save_private(base / 'lamoda-cookies.json', envelope)
    requests = []
    class Session:
        cookies = SimpleNamespace(jar=CookieJar())
        def request(self, method, url, **kwargs):
            requests.append(kwargs['headers'])
            kwargs['content_callback'](CATALOGUE.encode())
            return SimpleNamespace(status_code=200, headers={'content-type': 'text/html'})
        def close(self): pass
    result = fashion.search('lamoda', 'пальто', root=root, factory=Session)
    assert requests[0]['User-Agent'] == ('Older Profile Browser' if legacy_envelope else snapshot['user_agent'])
    assert result['session_cookies_applied'] is True
    assert result['authenticated_verified'] is False


@pytest.mark.parametrize('bad_ua', [None, '', 'x\r\ny', 'не ASCII', 'x' * 513, 123])
def test_malformed_imported_ua_rejected_before_reader_creation(tmp_path, bad_ua):
    root = tmp_path / 'private'
    import_snapshot(lamoda_snapshot(), root)
    path = root / 'contexts/home/lamoda-cookies.json'
    envelope = read_private(path)
    envelope['user_agent'] = bad_ua
    save_private(path, envelope)
    with pytest.raises(StoreError, match='^SESSION_USER_AGENT_INVALID$'):
        fashion.Reader('lamoda', 'home', root=root, factory=lambda: pytest.fail('must not create a session'))


def test_card_keeps_html_diagnostic_when_sizes_are_unavailable(tmp_path):
    class Session:
        cookies = SimpleNamespace(jar=CookieJar())
        def request(self, method, url, **kwargs):
            if method == 'POST':
                return SimpleNamespace(status_code=404, headers={})
            kwargs['content_callback'](CATALOGUE.encode())
            return SimpleNamespace(status_code=200, headers={'content-type': 'text/html'})
        def close(self): pass
    result = fashion.card('lamoda', 'MP002XM12345', root=tmp_path, factory=Session)
    assert result['sizes_verified'] is False
    assert result['response_diagnostic']['classification'] == 'catalogue'
    assert result['response_diagnostic']['http_status'] == 200
    assert result['response_diagnostic']['product_count'] == 1


def reader_with_sizes(monkeypatch, sizes, *, card_sku='MP002XM12345'):
    html = '<script type="application/ld+json">' + json.dumps({
        '@type': 'Product', 'sku': card_sku, 'name': 'Пальто Example',
        'url': f'https://www.lamoda.ru/p/{card_sku.lower()}/example/',
        'image': ['https://a.lmcdn.ru/example.jpg'],
        'offers': {'price': '1234.50', 'priceCurrency': 'RUB'},
    }) + '</script>'
    calls = []
    def request(operation, **kwargs):
        calls.append(operation)
        if operation == 'card': return html
        if isinstance(sizes, Exception): raise sizes
        return sizes
    @contextmanager
    def reader(*args, **kwargs):
        yield SimpleNamespace(request=request)
    monkeypatch.setattr(fashion, 'reader', reader)
    return calls


def test_verified_card_and_photo_survive_secondary_sizes_transport_failure(monkeypatch):
    reader_with_sizes(monkeypatch, StoreError('HTTP_ONLY_BLOCKED: details suppressed'))
    item = fashion.card('lamoda', 'MP002XM12345')
    assert item['id'] == 'MP002XM12345'
    assert item['images'] == ['https://a.lmcdn.ru/example.jpg']
    assert item['price']['amount'] == '1234.50'
    assert item['sizes'] == [] and item['sizes_verified'] is False
    assert item['sizes_error'] == 'HTTP_ONLY_BLOCKED'
    assert item['availability']['for_delivery'] is None
    assert item['location']['address_verified'] is False


def test_wrong_card_identity_is_not_returned_when_sizes_fail(monkeypatch):
    calls = reader_with_sizes(monkeypatch, StoreError('HTTP_ONLY_BLOCKED'), card_sku='MP002XM99999')
    with pytest.raises(StoreError, match='PRODUCT_IDENTITY_UNVERIFIED'):
        fashion.card('lamoda', 'MP002XM12345')
    assert calls == ['card']


def test_sizes_response_identity_errors_still_fail_closed(monkeypatch):
    reader_with_sizes(monkeypatch, {'data': {'products': [{'sku': 'MP002XM99999', 'sizes': []}]}})
    with pytest.raises(StoreError, match='PRODUCT_IDENTITY_UNVERIFIED'):
        fashion.card('lamoda', 'MP002XM12345')


def test_sizes_verified_only_after_matching_secondary_response(monkeypatch):
    reader_with_sizes(monkeypatch, {'data': {'products': [{
        'sku': 'MP002XM12345', 'sizes': [{'size': 'M', 'is_available': True}],
    }]}})
    item = fashion.card('lamoda', 'MP002XM12345')
    assert item['sizes_verified'] is True
    assert item['sizes'] == [{'label': 'M', 'available': True, 'for_delivery': None}]
    assert item['availability']['size_and_address_verified'] is False


@pytest.mark.parametrize('sizes', [None, [None], [{}], [{'size': ''}], [{'size': 'M', 'is_available': 'yes'}]])
def test_malformed_size_rows_are_never_verified(monkeypatch, sizes):
    reader_with_sizes(monkeypatch, {'data': {'products': [{'sku': 'MP002XM12345', 'sizes': sizes}]}})
    with pytest.raises(StoreError, match='LAMODA_SCHEMA_CHANGED'):
        fashion.card('lamoda', 'MP002XM12345')
