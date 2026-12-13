"""Offline regression tests: redirects are not in themselves an access refusal."""
from contextlib import contextmanager
from http.cookiejar import CookieJar
from types import SimpleNamespace

import pytest

from ozon_mcp import grocery, lavka_native, store_gate
from ozon_mcp.accounts import http as account_http
from ozon_mcp.accounts.core import AccountError

ORIGIN = 'https://lavka.yandex.ru'
HTML = b'<title>Lavka</title><script>{"csrfToken":"fresh-a","authProxyCsrfToken":"fresh-b"}</script>'
SEARCH = '/api/v1/providers/search/v3/lavka'


class Response:
    def __init__(self, status=200, body=HTML, location=None, mime='text/html'):
        self.status_code = status
        self.headers = {'content-type': mime}
        if location is not None:
            self.headers['location'] = location
        self.body = body
        self.closed = False

    def iter_content(self):
        yield self.body

    def close(self):
        self.closed = True


class Session:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []
        self.cookies = SimpleNamespace(jar=CookieJar())
        self.closed = False
        self.after_request = lambda: None

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        response = self.responses.pop(0)
        if 'content_callback' in kwargs:
            if kwargs['content_callback'](response.body) == 0xFFFFFFFF:
                raise RuntimeError('bounded transfer aborted')
        self.after_request()
        return response

    def close(self):
        self.closed = True


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    clock = SimpleNamespace(now=100.0, wall=1000.0)
    clock.monotonic = lambda: clock.now
    clock.time = lambda: clock.wall
    def sleep(delay):
        clock.now += delay
        clock.wall += delay
    clock.sleep = sleep
    for module in (lavka_native, account_http, store_gate):
        monkeypatch.setattr(module, 'time', clock)
    monkeypatch.setattr(store_gate, 'generation', lambda _: None)
    monkeypatch.setattr(account_http, 'generation', lambda _: None)
    store_gate._STATE.clear()
    store_gate._GENERATIONS.clear()
    account_http.BLOCKED.clear()
    account_http._RESET_GENERATIONS.clear()
    yield clock
    store_gate._STATE.clear()
    account_http.BLOCKED.clear()


@contextmanager
def client(kind, session):
    if kind == 'catalog':
        with lavka_native._Guest(session_factory=lambda: session) as obj:
            yield obj
    else:
        obj = account_http.HTTP('lavka', {'valid_until': 2000, 'cookies': [], 'user_agent': 'Fixture'},
                                {'web_city': '2', 'locale': 'ru-RU'}, session_factory=lambda **_: session)
        try:
            yield obj
        finally:
            obj.close()


def bootstrap(kind, obj):
    if kind == 'catalog':
        obj.bootstrap()
        assert obj._headers['x-csrf-token'] == 'fresh-b'
    else:
        assert obj._fetch('GET', '/', text=True) == HTML.decode()


def blocked(kind):
    return store_gate.status('lavka')['blocked'] if kind == 'catalog' else bool(account_http.BLOCKED.get('lavka'))


@pytest.mark.parametrize('kind', ['catalog', 'account'])
@pytest.mark.parametrize('status', [301, 302, 303, 307, 308])
def test_bootstrap_follows_same_origin_redirect_without_cooldown(kind, status):
    first, last = Response(status, b'not the bootstrap', '/supermarket/'), Response()
    session = Session([first, last])
    with client(kind, session) as obj:
        bootstrap(kind, obj)
    assert [url for _, url, _ in session.calls] == [ORIGIN + '/', ORIGIN + '/supermarket/']
    assert all(kw['allow_redirects'] is False and kw['verify'] is True for _, _, kw in session.calls)
    assert session.closed and first.closed
    assert not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_relative_chain_uses_only_final_response_body(kind):
    session = Session([Response(302, b'bad', '/supermarket/'),
                       Response(307, b'bad', 'catalog/grocery/'), Response()])
    with client(kind, session) as obj:
        bootstrap(kind, obj)
    assert session.calls[-1][1] == ORIGIN + '/supermarket/catalog/grocery/'
    assert not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
@pytest.mark.parametrize('location', [
    'https://example.org/private?secret=synthetic', '//example.org/',
    'http://lavka.yandex.ru/', 'https://lavka.yandex.ru.evil.invalid/',
    'https://lavka.yandex.ru@evil.invalid/', 'https://user:password@lavka.yandex.ru/',
    'https://lavka.yandex.ru:8443/', '/logout', '/api/v1/orders/submit',
    '/%2e%2e/logout', '/supermarket/../../logout', '/\\evil.invalid/',
    '/supermarket/\r\nAuthorization:secret', ' /supermarket/', '/supermarket/#fragment',
    None, '', 'https://[malformed',
])
def test_unsafe_or_missing_location_never_leaks_or_sets_cooldown(kind, location):
    session = Session([Response(302, location=location)])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError)) as exc:
            bootstrap(kind, obj)
    assert len(session.calls) == 1
    assert 'secret' not in str(exc.value) and 'password' not in str(exc.value)
    assert not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_loop_stops_without_cooldown(kind):
    session = Session([Response(302, location='/supermarket/'), Response(302, location='/')])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='REDIRECT_LOOP'):
            bootstrap(kind, obj)
    assert len(session.calls) == 2 and not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_chain_limit_stops_without_cooldown(kind):
    session = Session([Response(302, location=f'/?step={i}') for i in range(7)])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='REDIRECT_LIMIT'):
            bootstrap(kind, obj)
    assert len(session.calls) == 6 and not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
@pytest.mark.parametrize('location', ['/showcaptcha?retpath=synthetic', '/captcha',
                                     'https://smartcaptcha.yandexcloud.net/captcha'])
def test_challenge_redirect_is_not_followed_and_remains_blocked(kind, location):
    session = Session([Response(302, location=location)])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='CHALLENGE_REQUIRED|ACCOUNT_ACCESS_BLOCKED'):
            bootstrap(kind, obj)
    assert len(session.calls) == 1 and blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
@pytest.mark.parametrize('location', ['/login', '/auth', 'https://passport.yandex.ru/auth?retpath=synthetic'])
def test_login_redirect_requests_reauthentication_without_global_cooldown(kind, location):
    session = Session([Response(302, location=location)])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='SESSION_REAUTH_REQUIRED'):
            bootstrap(kind, obj)
    assert len(session.calls) == 1 and not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
@pytest.mark.parametrize('status', [403, 429])
def test_real_block_after_safe_redirect_is_preserved(kind, status):
    session = Session([Response(302, location='/supermarket/'), Response(status)])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='SESSION_BLOCKED_OR_REDIRECTED|ACCOUNT_ACCESS_BLOCKED'):
            bootstrap(kind, obj)
    assert len(session.calls) == 2 and blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_challenge_html_after_redirect_is_still_blocked(kind):
    session = Session([Response(302, location='/supermarket/'), Response(body=b'<title>CAPTCHA</title>')])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='CHALLENGE_REQUIRED|ACCOUNT_ACCESS_BLOCKED'):
            bootstrap(kind, obj)
    assert len(session.calls) == 2 and blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_redirect_does_not_renew_total_deadline(kind, isolate):
    session = Session([Response(302, location='/supermarket/')])
    session.after_request = lambda: setattr(isolate, 'now', 300)
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='BUDGET_EXCEEDED|DEADLINE_OR_SESSION_EXPIRED'):
            bootstrap(kind, obj)
    assert len(session.calls) == 1 and not blocked(kind)


@pytest.mark.parametrize('status', [307, 308])
def test_catalog_read_post_preserves_method_body_and_tokens(status):
    path = '/api/v1/providers/v2/startup'
    session = Session([Response(status, location=path + '/'),
                       Response(body=b'{"exists":true}', mime='application/json')])
    with client('catalog', session) as obj:
        obj._headers = {'x-csrf-token': 'synthetic'}
        body = {'latitude': 59.9, 'longitude': 30.3}
        assert obj._request('POST', ORIGIN + path, body) == {'exists': True}
    assert [method for method, _, _ in session.calls] == ['POST', 'POST']
    assert all(kw['json'] == body and kw['headers']['x-csrf-token'] == 'synthetic' for _, _, kw in session.calls)
    assert session.calls[1][1] == ORIGIN + path + '/'
    assert not blocked('catalog')


@pytest.mark.parametrize('status', [301, 302, 303])
def test_read_post_does_not_silently_become_get(status):
    path = '/api/v1/providers/v2/startup'
    session = Session([Response(status, location=path + '/')])
    with client('catalog', session) as obj:
        obj._headers = {'x-csrf-token': 'synthetic'}
        with pytest.raises(grocery.StoreError):
            obj._request('POST', ORIGIN + path, {'latitude': 59.9, 'longitude': 30.3})
    assert len(session.calls) == 1 and not blocked('catalog')


def test_account_public_read_uses_redirected_bootstrap_and_api():
    session = Session([Response(302, location='/supermarket/'), Response(),
                       Response(308, location=SEARCH + '/'),
                       Response(body=b'{"items":[]}', mime='application/json')])
    with client('account', session) as obj:
        assert obj.request('search', body={'text': 'milk'}) == {'items': []}
    assert len(session.calls) == 4
    assert session.calls[-1][0] == 'POST' and session.calls[-1][2]['json'] == {'text': 'milk'}
    assert session.calls[-1][2]['headers']['X-CSRF-Token'] == 'fresh-a'
    assert not blocked('account')


@pytest.mark.parametrize('operation', ['cart_write', 'submit'])
def test_account_writes_are_never_replayed(operation):
    path = account_http.LAVKA[operation][1]
    session = Session([Response(307, location=path + '/')])
    with client('account', session) as obj:
        obj.csrf = 'synthetic'
        with pytest.raises(AccountError, match='ACCOUNT_REDIRECT_REQUIRED'):
            obj.request(operation, body={'synthetic': True})
    assert len(session.calls) == 1 and not blocked('account')


def test_account_redirect_does_not_duplicate_query_parameters():
    path = account_http.LAVKA['history'][1]
    session = Session([Response(308, location=path + '/?count=5'),
                       Response(body=b'{"items":[]}', mime='application/json')])
    with client('account', session) as obj:
        obj.csrf = 'synthetic'
        assert obj.request('history', params={'count': 5}) == {'items': []}
    url, kw = session.calls[-1][1:]
    assert url == ORIGIN + path + '/?count=5' and not kw.get('params')


@pytest.mark.parametrize('store', ['ozon', 'lamoda'])
def test_other_stores_keep_their_existing_redirect_policy(store):
    session = Session([Response(302, location='/')])
    obj = account_http.HTTP(store, {'valid_until': 2000, 'cookies': [], 'user_agent': 'Fixture'},
                            {}, session_factory=lambda **_: session)
    try:
        with pytest.raises(AccountError, match='ACCOUNT_REDIRECT_REQUIRED'):
            obj._fetch('GET', '/')
    finally:
        obj.close()
    assert len(session.calls) == 1 and store in account_http.BLOCKED


@pytest.mark.parametrize('kind', ['catalog', 'account'])
@pytest.mark.parametrize('status', [300, 304, 305, 306, 399])
def test_non_redirect_3xx_is_not_followed_or_misreported_as_block(kind, status):
    response = Response(status, location='/supermarket/')
    session = Session([response])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='REDIRECT_UNSUPPORTED'):
            bootstrap(kind, obj)
    assert len(session.calls) == 1 and response.closed and not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_401_after_redirect_is_reauthentication_not_cooldown(kind):
    session = Session([Response(302, location='/supermarket/'), Response(401)])
    with client(kind, session) as obj:
        with pytest.raises((grocery.StoreError, AccountError), match='SESSION_REAUTH_REQUIRED'):
            bootstrap(kind, obj)
    assert len(session.calls) == 2 and not blocked(kind)


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_default_tls_port_and_host_case_are_canonicalized(kind):
    session = Session([Response(302, location='https://LAVKA.YANDEX.RU:443/supermarket/'), Response()])
    with client(kind, session) as obj:
        bootstrap(kind, obj)
    assert session.calls[-1][1] == ORIGIN + '/supermarket/'


@pytest.mark.parametrize('kind', ['catalog', 'account'])
def test_five_redirects_are_allowed_but_budget_is_not_extended(kind):
    session = Session([Response(302, location=f'/?step={i}') for i in range(5)] + [Response()])
    with client(kind, session) as obj:
        bootstrap(kind, obj)
    assert len(session.calls) == 6 and not blocked(kind)


def test_catalog_response_limit_applies_to_entire_chain(monkeypatch):
    monkeypatch.setattr(lavka_native, '_MAX_RESPONSE', len(HTML) + 5)
    session = Session([Response(302, b'123456', '/supermarket/'), Response()])
    with client('catalog', session) as obj:
        with pytest.raises(grocery.StoreError, match='RESPONSE_TOO_LARGE'):
            obj.bootstrap()
    assert len(session.calls) == 2 and not blocked('catalog')


def test_catalog_paces_each_hop(isolate):
    times = []
    session = Session([Response(302, location='/supermarket/'),
                       Response(308, location='catalog/grocery/'), Response()])
    session.after_request = lambda: times.append(isolate.monotonic())
    with client('catalog', session) as obj:
        bootstrap('catalog', obj)
    assert times == [100.0, 101.0, 102.0]


def test_new_cooldown_during_redirect_is_not_cleared():
    session = Session([Response(302, location='/supermarket/')])
    session.after_request = lambda: store_gate.refuse('lavka', 'HTTP_429')
    with client('catalog', session) as obj:
        with pytest.raises(grocery.StoreError, match='STORE_COOLDOWN'):
            obj.bootstrap()
    assert len(session.calls) == 1 and blocked('catalog')


def test_account_expired_snapshot_stops_before_next_hop(isolate):
    session = Session([Response(302, location='/supermarket/')])
    session.after_request = lambda: setattr(isolate, 'wall', 2001)
    with client('account', session) as obj:
        with pytest.raises(AccountError, match='ACCOUNT_DEADLINE_OR_SESSION_EXPIRED'):
            obj._fetch('GET', '/', text=True)
    assert len(session.calls) == 1 and not blocked('account')


@pytest.mark.parametrize('location', [
    SEARCH + '/?other=synthetic', '/api/v1/orders/submit', '/api/v1/providers/v1/product',
    '/supermarket/', 'https://example.org/api/v1/providers/search/v3/lavka',
])
def test_api_redirect_cannot_change_operation_query_or_origin(location):
    session = Session([Response(308, location=location)])
    with client('account', session) as obj:
        obj.csrf = 'synthetic'
        with pytest.raises(AccountError, match='ACCOUNT_REDIRECT_REQUIRED'):
            obj.request('search', body={'text': 'milk'})
    assert len(session.calls) == 1 and not blocked('account')


def test_account_redirect_stream_is_closed_without_reading_it():
    first = Response(302, location='/supermarket/')
    first.iter_content = lambda: pytest.fail('redirect body must not be consumed')
    session = Session([first, Response()])
    with client('account', session) as obj:
        bootstrap('account', obj)
    assert first.closed


def test_account_direct_post_is_not_assumed_read_only():
    session = Session([Response(307, location=SEARCH + '/')])
    with client('account', session) as obj:
        with pytest.raises(AccountError, match='REDIRECT_WRITE_DENIED'):
            obj._fetch('POST', SEARCH, body={'text': 'milk'})
    assert len(session.calls) == 1 and not blocked('account')
