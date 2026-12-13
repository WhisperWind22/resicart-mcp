"""Offline refusal regressions: no retailer access and no redirect following."""
import pytest

from ozon_mcp.accounts import http
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.store_sessions import normalize_snapshot
from test_store_sessions import sample


class Headers(dict):
    def get(self, key, default=None):
        assert key.lower() != 'location', 'Redirect Location must not be inspected or echoed'
        return super().get(key, default)


class Response:
    def __init__(self, status=200, body=b'{"ok":true}', content_type='application/json'):
        self.status_code = status
        self.body = body
        self.headers = Headers({'content-type': content_type, 'Location': 'https://login.example/?private-token=secret'})
        self.closed = False
        self.body_read = False
    def iter_content(self):
        self.body_read = True
        yield self.body
    def close(self):
        self.closed = True


class Session:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []
    def request(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        assert kwargs['allow_redirects'] is False and kwargs['verify'] is True
        return next(self.responses)
    def close(self):
        pass


@pytest.fixture(autouse=True)
def isolated_gate(monkeypatch):
    monkeypatch.setattr(http, 'BLOCKED', {})


def client(store, responses):
    wire = Session(responses)
    config = {'web_city': '2', 'locale': 'ru-RU'} if store == 'lavka' else {}
    reader = http.HTTP(store, normalize_snapshot(sample(store)), config, session_factory=lambda **kwargs: wire)
    return reader, wire


@pytest.mark.parametrize('store', ['ozon', 'lavka'])
@pytest.mark.parametrize('status', [300, 301, 302, 303, 304, 307, 308, 399])
def test_redirect_refuses_closes_and_cools_down_without_following_or_reading_location(store, status):
    response = Response(status)
    reader, wire = client(store, [response])
    reader.csrf = 'fixture-csrf'  # Isolate the API refusal from Lavka bootstrap.
    params = {'count': 1} if store == 'lavka' else None
    if store == 'lavka':
        # Lavka's bounded redirect policy inspects Location, but never follows
        # an untrusted origin or exposes its query. Other stores refuse blindly.
        response.headers = dict(response.headers)
        reason = 'LAVKA_REDIRECT_UNSUPPORTED' if status in (300, 304, 399) else 'LAVKA_REDIRECT_DENIED'
        expected = '^ACCOUNT_REDIRECT_REQUIRED: ' + reason + '$'
    else:
        expected = '^ACCOUNT_REDIRECT_REQUIRED$'
    with pytest.raises(AccountError, match=expected) as error:
        reader.request('history', params=params)
    assert 'secret' not in str(error.value) and 'login.example' not in str(error.value)
    assert response.closed and not response.body_read
    assert len(wire.calls) == 1 and wire.calls[0][1]['allow_redirects'] is False
    if store == 'ozon':
        assert 899 <= http.BLOCKED[store] - http.time.monotonic() <= 900
        with pytest.raises(AccountError, match='^ACCOUNT_COOLDOWN$'):
            reader.request('history', params=params)
        assert len(wire.calls) == 1
    else:
        assert store not in http.BLOCKED


@pytest.mark.parametrize('title', ['Пройдите проверку', 'Access Denied', 'Just a moment', 'Проверка безопасности'])
def test_html_challenge_stops_before_csrf_bootstrap_and_blocks_repeated_request(title):
    html = ('<html><title>' + title + '</title><script>{"csrfToken":"fixture-token"}</script></html>').encode()
    response = Response(body=html, content_type='text/html')
    reader, wire = client('lavka', [response])
    with pytest.raises(AccountError, match='^ACCOUNT_ACCESS_BLOCKED$'):
        reader.request('history', params={'count': 1})
    assert reader.csrf is None and response.closed
    assert len(wire.calls) == 1 and wire.calls[0][0][1] == 'https://lavka.yandex.ru/'
    with pytest.raises(AccountError, match='^ACCOUNT_COOLDOWN$'):
        reader.request('history', params={'count': 1})
    assert len(wire.calls) == 1


def test_json_endpoint_returning_html_challenge_is_a_block_not_schema_failure():
    response = Response(body=b'<title>Access Denied</title>', content_type='text/html; charset=utf-8')
    reader, wire = client('ozon', [response])
    with pytest.raises(AccountError, match='^ACCOUNT_ACCESS_BLOCKED$'):
        reader.request('history')
    assert response.closed and len(wire.calls) == 1
    with pytest.raises(AccountError, match='^ACCOUNT_COOLDOWN$'):
        reader.request('history')
    assert len(wire.calls) == 1


def test_product_copy_is_not_a_challenge_and_normal_bootstrap_is_preserved():
    html = ('<title>Яндекс Лавка</title><div>Пройдите проверку Access Denied</div>'
            '<script>{"csrfToken":"fixture-csrf"}</script>').encode()
    responses = [Response(body=html, content_type='text/html'), Response()]
    reader, wire = client('lavka', responses)
    assert reader.request('history', params={'count': 1}) == {'ok': True}
    assert reader.csrf == 'fixture-csrf' and len(wire.calls) == 2
    assert 'lavka' not in http.BLOCKED and all(response.closed for response in responses)


def test_product_json_containing_html_title_text_does_not_trigger_html_gate():
    response = Response(body=b'{"product_copy":"<title>Access Denied</title>"}')
    reader, wire = client('ozon', [response])
    assert reader.request('history')['product_copy'] == '<title>Access Denied</title>'
    assert 'ozon' not in http.BLOCKED and len(wire.calls) == 1


@pytest.mark.parametrize('status,code,blocked', [(401, 'SESSION_REAUTH_REQUIRED', False),
                                               (403, 'ACCOUNT_ACCESS_BLOCKED', True),
                                               (429, 'ACCOUNT_ACCESS_BLOCKED', True),
                                               (498, 'ACCOUNT_ACCESS_BLOCKED', True),
                                               (500, 'ACCOUNT_HTTP_ERROR', False)])
def test_existing_status_classification_is_preserved(status, code, blocked):
    reader, wire = client('ozon', [Response(status)])
    with pytest.raises(AccountError, match='^' + code + '$'):
        reader.request('history')
    assert ('ozon' in http.BLOCKED) is blocked and len(wire.calls) == 1
