"""Offline tests for the isolated Lavka guest transport and address evidence."""
import json
import time as wall_time
from http.cookiejar import CookieJar
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest

from ozon_mcp import grocery, store_gate
from ozon_mcp import lavka_native as lavka
from ozon_mcp.store_sessions import import_snapshot

QUERY = 'молоко'
ADDRESS = 'Санкт-Петербург, Тестовый проспект, 10 корпус 2'
LON, LAT = 30.25, 59.88
HTML = '<html><script>{"csrfToken":"CSRF_A","authProxyCsrfToken":"CSRF_B"}</script></html>'


@pytest.fixture(autouse=True)
def fake_clock(monkeypatch):
    class Clock:
        now = 100.0
        def monotonic(self):
            return self.now
        def sleep(self, delay):
            self.now += delay
    clock = Clock()
    monkeypatch.setattr(lavka, 'time', clock)
    return clock


def fixtures():
    return [
        ('text/html', HTML),
        ('application/json', {'items': [{'full': ADDRESS, 'position': [LON, LAT]}]}),
        ('application/json', {'lat': LAT, 'lon': LON, 'city': 'Санкт-Петербург',
                              'street': 'Тестовый проспект', 'house': '10к2'}),
        ('application/json', {'exists': True, 'available': True, 'cityName': 'Санкт-Петербург',
                              'depots': [{'depotId': 'private-depot', 'available': True, 'isSupermarket': True}]}),
        ('application/json', {'offerId': 'private-offer', 'layoutItems': [], 'cacheProducts': []}),
        ('application/json', {'status': 'open', 'depotId': 'private-depot'}),
    ]


class FakeSession:
    def __init__(self, responses=None):
        self.responses = list(fixtures() if responses is None else responses)
        self.calls = []
        self.request_times = []
        self.closed = False
        self.cookies = SimpleNamespace(jar=CookieJar())

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        self.request_times.append(lavka.time.monotonic())
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        mime, payload = item[:2]
        status = item[2] if len(item) == 3 else 200
        if not isinstance(payload, (str, bytes)):
            payload = json.dumps(payload, ensure_ascii=False)
        if isinstance(payload, str):
            payload = payload.encode()
        if kwargs['content_callback'](payload) == 0xFFFFFFFF:
            raise RuntimeError('transfer aborted with private details')
        return SimpleNamespace(status_code=status, headers={'content-type': mime})

    def close(self):
        self.closed = True


def run(fake, query=QUERY, address=ADDRESS, **kwargs):
    return lavka.search(query, address, session_factory=lambda: fake, **kwargs)


def test_guest_flow_uses_same_temporary_session_and_exact_read_contract():
    fake = FakeSession()
    evidence = run(fake, limit=3, delivery_max_minutes=30)
    assert fake.closed and len(fake.calls) == 6
    assert all(later - earlier >= 1 for earlier, later in zip(fake.request_times, fake.request_times[1:]))
    assert evidence._address == {'city': 'Санкт-Петербург', 'street': 'Тестовый проспект',
                                  'house': '10к2', 'lon': LON, 'lat': LAT}
    assert evidence._limit == 3 and evidence._delivery_max_minutes == 30
    assert 'CSRF' not in repr(evidence) and 'private' not in repr(evidence)
    assert fake.calls[0][0:2] == ('GET', 'https://lavka.yandex.ru/')
    for method, url, kw in fake.calls:
        assert urlsplit(url).netloc == 'lavka.yandex.ru'
        assert kw['allow_redirects'] is False and kw['verify'] is True and 0 < kw['timeout'] <= 20
        assert 'cookies' not in kw and 'proxy' not in kw
    for method, url, kw in fake.calls[1:]:
        assert kw['headers']['x-csrf-token'] == 'CSRF_B'
        assert kw['headers']['x-csrf-token-bff'] == 'CSRF_A'
    assert fake.calls[1][2]['json'] == {'input': ADDRESS, 'origin': lavka._CENTER}
    assert fake.calls[2][2]['json'] == {'location': {'lon': LON, 'lat': LAT}}
    assert fake.calls[3][2]['json'] == {'latitude': LAT, 'longitude': LON}
    body = fake.calls[4][2]['json']
    assert body['cart'] == {'cartItems': []} and body['position']['location'] == [LON, LAT]
    assert body['productsLimit'] == 32 and body['depotType'] == 'supermarket'
    service_url = urlsplit(fake.calls[5][1])
    assert fake.calls[5][0] == 'GET' and service_url.path == '/api/v1/providers/v2/service-info'
    assert parse_qs(service_url.query)['offerId'] == ['private-offer']


def test_imported_lavka_cookies_are_applied_only_to_the_selected_context(tmp_path):
    captured = wall_time.time()
    snapshot = {
        "version": 1, "store": "lavka", "context_id": "home", "scope": "catalog",
        "incognito": True, "captured_at": captured, "account_consent": False,
        "yandex_sso_consent": False, "user_agent": "Fixture Browser",
        "cookies": [{"domain": ".lavka.yandex.ru", "name": "session_fixture", "value": "synthetic",
                     "path": "/", "secure": True, "hostOnly": False, "httpOnly": True,
                     "sameSite": "lax", "session": True, "expires": None}],
    }
    import_snapshot(snapshot, tmp_path)
    fake = FakeSession()

    evidence = lavka.search(QUERY, ADDRESS, session_factory=lambda: fake,
                            session_context="home", config_root=tmp_path)

    [cookie] = list(fake.cookies.jar)
    assert cookie.value == "synthetic" and cookie.expires is None and cookie.discard is True
    assert evidence._session_applied is True
    assert all("Cookie" not in kwargs["headers"] and "Authorization" not in kwargs["headers"]
               for _, _, kwargs in fake.calls)
    status = lavka.session_status("home", tmp_path)
    assert status["session_cookies_present"] is True
    assert status["authenticated_verified"] is False
    assert "synthetic" not in json.dumps(status)


def test_missing_lavka_import_remains_guest_mode(tmp_path):
    fake = FakeSession()
    evidence = lavka.search(QUERY, ADDRESS, session_factory=lambda: fake,
                            session_context="home", config_root=tmp_path)
    assert evidence._session_applied is False
    assert list(fake.cookies.jar) == []


def test_two_searches_use_separate_guest_sessions_and_cart_ids():
    a, b = FakeSession(), FakeSession()
    run(a)
    run(b)
    assert a is not b and a.closed and b.closed
    assert a.calls[4][2]['json']['additionalData']['cartId'] != b.calls[4][2]['json']['additionalData']['cartId']


def test_nearby_search_selects_regular_depot_for_search_and_service():
    responses = fixtures()
    responses[3][1]['depots'].append({'depotId': 'nearby-depot', 'available': True, 'isSupermarket': False})
    responses[5][1]['depotId'] = 'nearby-depot'
    fake = FakeSession(responses)
    evidence = run(fake, lavka_format='nearby')
    assert evidence._format == 'nearby'
    assert fake.calls[4][2]['json']['depotType'] == 'regular'
    assert parse_qs(urlsplit(fake.calls[5][1]).query)['depotType'] == ['regular']
    assert fake.closed


def test_nearby_requires_a_nearby_depot_before_search():
    fake = FakeSession()
    with pytest.raises(grocery.StoreError, match='LAVKA_DEPOT_UNVERIFIED'):
        run(fake, lavka_format='nearby')
    assert len(fake.calls) == 4 and fake.closed


@pytest.mark.parametrize('value', ['other', '', None, [], True])
def test_unknown_format_fails_before_opening_session(value):
    fake = FakeSession()
    with pytest.raises(grocery.StoreError, match='INVALID_LAVKA_FORMAT'):
        run(fake, lavka_format=value)
    assert not fake.calls


@pytest.mark.parametrize('html', [
    '<script>{"csrfToken":"A"}</script>',
    '<script>{"csrfToken":"A","csrfToken":"A","authProxyCsrfToken":"B"}</script>',
    '<script>{"csrfToken":"A\\nB","authProxyCsrfToken":"B"}</script>',
])
def test_missing_ambiguous_or_control_character_tokens_fail_closed(html):
    responses = fixtures(); responses[0] = ('text/html', html); fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_SESSION_UNVERIFIED'):
        run(fake)
    assert len(fake.calls) == 1 and fake.closed


def test_bootstrap_decodes_json_escaped_slash_before_sending_header():
    responses = fixtures()
    responses[0] = ('text/html', r'<script>{"csrfToken":"CSRF_A","authProxyCsrfToken":"CSRF\u002FB"}</script>')
    fake = FakeSession(responses)
    run(fake)
    assert fake.closed and len(fake.calls) == 6
    assert all(kwargs['headers']['x-csrf-token'] == 'CSRF/B'
               for _, _, kwargs in fake.calls[1:])


@pytest.mark.parametrize('value', [
    r'"A\qB"', r'"A\u00ZZB"', r'"A\u000aB"', r'"A\u007fB"', r'"A\u0080B"',
    '""', '"' + 'A' * 301 + '"', '"' + r'\u0041' * 301 + '"',
    'null', '"unterminated', '"A"garbage', '"A","csrfToken":null',
])
def test_token_rejects_invalid_json_nonprintable_overlong_or_duplicate(value):
    with pytest.raises(grocery.StoreError, match='^LAVKA_SESSION_UNVERIFIED$'):
        lavka._token('<script>{"csrfToken":' + value + '}</script>', 'csrfToken')


@pytest.mark.parametrize('index,title', [
    (0, 'Are you a robot?'),
    (0, 'Доступ ограничен'),
    (0, 'КАПЧА'),
    (0, 'CAPTCHA'),
])
def test_challenge_title_stops_before_next_request(index, title):
    responses = fixtures()
    responses[index] = ('text/html', '<html><title>' + title + '</title>' + HTML + '</html>')
    fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='^CHALLENGE_REQUIRED$'):
        run(fake)
    assert len(fake.calls) == index + 1 and fake.closed
    assert store_gate.status('lavka')['blocked']


def test_lavka_cooldown_blocks_before_opening_a_session():
    store_gate.refuse('lavka', 'CHALLENGE')
    with pytest.raises(grocery.StoreError, match='STORE_COOLDOWN:lavka'):
        lavka.search(QUERY, ADDRESS, session_factory=lambda: pytest.fail('must not open session'))
    assert store_gate.status('lavka')['reason'] == 'CHALLENGE'


def test_challenge_word_in_script_is_not_a_challenge_title():
    responses = fixtures()
    responses[0] = ('text/html', '<title>Лавка</title><script>const captchaEnabled = false;</script>' + HTML)
    fake = FakeSession(responses)
    run(fake)
    assert len(fake.calls) == 6 and fake.closed


@pytest.mark.parametrize('items', [[],
    [{'full': ADDRESS, 'position': [LON, LAT]}, {'full': ADDRESS, 'position': [LON, LAT]}],
    [{'full': ADDRESS.replace('10 корпус 2', '10 корпус 3'), 'position': [LON, LAT]}],
])
def test_missing_ambiguous_or_different_house_suggestions_stop_before_geocode(items):
    responses = fixtures(); responses[1] = ('application/json', {'items': items}); fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_ADDRESS_NOT_EXACT'):
        run(fake)
    assert len(fake.calls) == 2 and fake.closed


def test_geocode_mismatch_fails_before_search():
    responses = fixtures(); responses[2][1]['house'] = '10к3'; fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_ADDRESS_MISMATCH'):
        run(fake)
    assert len(fake.calls) == 3 and fake.closed


def test_geocode_coordinates_mismatch_fails_before_search():
    responses = fixtures(); responses[2][1]['lat'] = LAT + .01; fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_GEO_MISMATCH'):
        run(fake)
    assert len(fake.calls) == 3 and fake.closed


def test_geocode_small_correction_is_used_for_all_later_requests():
    responses = fixtures()
    corrected_lat = LAT + 0.00016  # Approximately 18 metres.
    responses[2][1]['lat'] = corrected_lat
    responses[2][1]['text'] = ADDRESS
    fake = FakeSession(responses)
    evidence = run(fake)
    assert evidence._address['lat'] == corrected_lat
    assert fake.calls[3][2]['json'] == {'latitude': corrected_lat, 'longitude': LON}
    assert fake.calls[4][2]['json']['position']['location'] == [LON, corrected_lat]
    assert float(parse_qs(urlsplit(fake.calls[5][1]).query)['position[location][1]'][0]) == corrected_lat


def test_geocode_correction_over_100_meters_fails_before_startup():
    responses = fixtures()
    responses[2][1]['lat'] = LAT + 0.001  # Approximately 111 metres.
    fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_GEO_MISMATCH'):
        run(fake)
    assert len(fake.calls) == 3 and fake.closed


def test_geocode_text_must_match_the_requested_house():
    responses = fixtures()
    responses[2][1]['text'] = ADDRESS.replace('10 корпус 2', '10 корпус 3')
    fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_ADDRESS_MISMATCH'):
        run(fake)
    assert len(fake.calls) == 3 and fake.closed


@pytest.mark.parametrize('city_name', ['Saint Petersburg', 'SAINT-PETERSBURG', 'saint.petersburg'])
def test_startup_known_saint_petersburg_alias_is_accepted(city_name):
    responses = fixtures()
    responses[3][1]['cityName'] = city_name
    fake = FakeSession(responses)
    assert run(fake)._address['city'] == 'Санкт-Петербург'
    assert fake.closed


def test_startup_other_city_is_not_guessed_or_accepted():
    responses = fixtures()
    responses[3][1]['cityName'] = 'Moscow'
    fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_ADDRESS_UNVERIFIED'):
        run(fake)
    assert len(fake.calls) == 4 and fake.closed
    assert not lavka._same_city('Москва', 'Moscow')
    assert lavka._same_city('Москва', 'МОСКВА')


def test_long_address_up_to_300_characters_with_query_still_limited_to_200():
    street = 'Тестовый ' + 'а' * 210
    address = 'Санкт-Петербург, ' + street + ', 10 корпус 2'
    assert 200 < len(address) <= 300
    responses = fixtures()
    responses[1][1]['items'][0]['full'] = address
    responses[2][1]['street'] = street
    fake = FakeSession(responses)
    assert run(fake, address=address)._address['street'] == street
    with pytest.raises(grocery.StoreError, match='INVALID_QUERY'):
        run(FakeSession(), query='а' * 201)
    with pytest.raises(grocery.StoreError, match='INVALID_DELIVERY_ADDRESS'):
        run(FakeSession(), address='а' * 301 + '1')


@pytest.mark.parametrize('change', [
    {'exists': False}, {'available': False}, {'exists': 1}, {'cityName': 'Другой город'},
    {'depots': []}, {'depots': [{'depotId': 'x', 'available': True, 'isSupermarket': False}]},
])
def test_serviceability_requires_explicit_guest_address_evidence(change):
    responses = fixtures(); responses[3][1].update(change); fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError):
        run(fake)
    assert len(fake.calls) == 4 and fake.closed


@pytest.mark.parametrize('lavka_format,allowed', [('large', True), ('nearby', False)])
def test_night_supermarket_does_not_inherit_closed_regular_depot(lavka_format, allowed):
    responses = fixtures()
    responses[3][1].update(available=False)
    responses[3][1]['depots'].append({'depotId': 'regular', 'available': False, 'isSupermarket': False})
    fake = FakeSession(responses)
    if allowed:
        assert run(fake, lavka_format=lavka_format)._startup['available'] is False
        assert len(fake.calls) == 6
    else:
        with pytest.raises(grocery.StoreError, match='LAVKA_DELIVERY_UNAVAILABLE'):
            run(fake, lavka_format=lavka_format)
        assert len(fake.calls) == 4


@pytest.mark.parametrize('query,address,limit', [
    ('', ADDRESS, 1), ('milk\nfoo', ADDRESS, 1), ('молоко', 'коротко', 1),
    ('молоко', ADDRESS, True), ('молоко', ADDRESS, 0), ('молоко', ADDRESS, 101),
])
def test_invalid_input_no_session_created(query, address, limit):
    def forbidden():
        pytest.fail('unexpected session')
    with pytest.raises(grocery.StoreError):
        lavka.search(query, address, limit, session_factory=forbidden)


def test_transport_rejects_foreign_destinations_and_extra_actions():
    guest = lavka._Guest(session_factory=FakeSession)
    with guest:
        with pytest.raises(grocery.StoreError, match='ENDPOINT_DENIED'):
            guest._request('GET', 'https://example.org/search?text=milk', html=True)
        with pytest.raises(grocery.StoreError, match='ENDPOINT_DENIED'):
            guest._request('GET', 'https://lavka.yandex.ru/search?text=milk&other=x', html=True)
        guest._headers = {'x-csrf-token': 'test'}
        with pytest.raises(grocery.StoreError, match='ENDPOINT_DENIED'):
            guest._request('POST', 'https://lavka.yandex.ru/api/v1/providers/cart/add', {})
        with pytest.raises(grocery.StoreError, match='ENDPOINT_DENIED'):
            guest._request('GET', lavka._SERVICE + '?offerId=x')


@pytest.mark.parametrize('bad', [
    ('text/html', '<html>redirect</html>', 302),
    ('text/html', '<html>blocked</html>', 403),
    ('text/html', '<html>blocked</html>', 429),
])
def test_no_retry_on_redirect_or_block(bad):
    responses = fixtures(); responses[0] = bad; fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='SESSION_BLOCKED_OR_REDIRECTED'):
        run(fake)
    assert len(fake.calls) == 1 and fake.closed


def test_network_error_and_oversize_are_redacted():
    responses = fixtures(); responses[0] = RuntimeError('synthetic private token')
    fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='^HTTP_REQUEST_FAILED$'):
        run(fake)
    assert fake.closed
    responses = fixtures(); responses[0] = ('text/html', b'x' * (lavka._MAX_RESPONSE + 1))
    fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='^RESPONSE_TOO_LARGE$'):
        run(fake)
    assert fake.closed


def test_whole_operation_deadline_is_checked():
    fake = FakeSession()
    with lavka._Guest(session_factory=lambda: fake) as guest:
        guest._deadline = lavka.time.monotonic() - 1
        with pytest.raises(grocery.StoreError, match='REQUEST_BUDGET_EXCEEDED'):
            guest.bootstrap()
    assert fake.closed and not fake.calls


def test_pacing_wait_is_included_in_operation_budget(fake_clock):
    fake = FakeSession()
    with lavka._Guest(session_factory=lambda: fake) as guest:
        guest._deadline = fake_clock.monotonic() + 0.5
        guest.bootstrap()
        with pytest.raises(grocery.StoreError, match='REQUEST_BUDGET_EXCEEDED'):
            guest.resolve(ADDRESS)
    assert fake.closed and len(fake.calls) == 1
    assert fake_clock.monotonic() == 100.0


def test_post_contract_denies_cart_changes_and_added_fields():
    body = {'additionalData': {'cartId': '00000000-0000-4000-8000-000000000000',
                               'city': 'Санкт-Петербург', 'street': 'Тестовый проспект',
                               'house': '10к2', 'comment': ''},
            'text': 'молоко', 'position': {'location': [LON, LAT]}, 'productsLimit': 32,
            'subcategoriesLimit': 0, 'depotType': 'supermarket', 'useRetail': True,
            'source': 'manual_input', 'cart': {'cartItems': []}, 'currencySign': '₽'}
    lavka._validate_post(lavka._SEARCH, body)
    body['cart'] = {'cartItems': [{'id': 'item'}]}
    with pytest.raises(grocery.StoreError, match='ENDPOINT_DENIED'):
        lavka._validate_post(lavka._SEARCH, body)
    body['cart'] = {'cartItems': []}
    body['extra'] = 'not allowed'
    with pytest.raises(grocery.StoreError, match='ENDPOINT_DENIED'):
        lavka._validate_post(lavka._SEARCH, body)


def test_duplicate_json_fields_are_not_accepted():
    responses = fixtures()
    responses[1] = ('application/json', '{"items":[],"items":[]}')
    fake = FakeSession(responses)
    with pytest.raises(grocery.StoreError, match='LAVKA_RESPONSE_SCHEMA_CHANGED'):
        run(fake)
    assert len(fake.calls) == 2 and fake.closed


def test_guest_never_reads_or_creates_saved_session_files(tmp_path, monkeypatch):
    monkeypatch.setenv('XDG_CONFIG_HOME', str(tmp_path))
    monkeypatch.setenv('SHOPPING_CONFIG_DIR', str(tmp_path))
    monkeypatch.setattr(grocery, 'load_session', lambda *a, **k: pytest.fail('saved cookies read'))
    monkeypatch.setattr(grocery, 'private_json', lambda *a, **k: pytest.fail('saved profile read'))
    fake = FakeSession()
    run(fake)
    assert list(tmp_path.iterdir()) == []
    assert all('cookies' not in kwargs for _, _, kwargs in fake.calls)


def test_search_schema_stages_do_not_export_provider_values():
    guest = lavka._Guest()
    guest._request = lambda *a, **kw: {'layoutItems': 'PRIVATE_RESPONSE', 'cacheProducts': []}
    with pytest.raises(grocery.StoreError, match='^LAVKA_SEARCH_SCHEMA_CHANGED: result_arrays_or_limit$'):
        guest.search('молоко', {'city':'Санкт-Петербург','street':'Тестовая улица','house':'1','lon':30.0,'lat':59.0})
    with pytest.raises(grocery.StoreError, match='^LAVKA_SEARCH_SCHEMA_CHANGED: offer_id$'):
        guest.service_info({}, {'offerId': None, 'private': 'PRIVATE_RESPONSE'})
