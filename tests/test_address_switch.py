"""Synthetic Ozon address wizard: no real addresses, identifiers or credentials."""
import io
import hashlib
import json
import os
from http.cookiejar import CookieJar
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlencode

import pytest

from ozon_mcp import address_switch as switcher, courier
from ozon_mcp import http_transport as http

CITY = 'Санкт-Петербург'
OLD = CITY + ', Тестовый проспект, 10 корпус 2'
NEW = CITY + ', Тестовый проспект, 11 корпус 2'
OPEN = '/modal/commonDelivery?src_main=%2F&tab=pp'
COURIER = '/modal/commonDelivery?src_main=%2F&tab=c'
CONTINUE = '/modal/commonDelivery?dt=1&lat=59&long=30&pid=5&src_main=%2F&tab=c'
SAVE = '/modal/commonDelivery?dt=1&lat=59&long=30&pid=7&said=1&src_main=%2F&tab=c'
VALIDATE = 'validateCourierAddressV2?area_id=1&lat=59&long=30&src_main=%2F&status=FORM_TYPE_SHORT&tab=c&q={q}'
PROVIDERS = {'suggest': ['maps_registry', 'yandex'], 'geocode': ['maps_registry'], 'revGeocode': ['fallback_gate']}
BOX = {'leftBottom': {'latitude': 58, 'longitude': 29}, 'rightTop': {'latitude': 60, 'longitude': 31}}


def test_geocoder_city_prefix_preserves_house_and_corpus_identity():
    assert courier.canonical_address('город ' + NEW) == courier.canonical_address(NEW)
    assert courier.canonical_address('г.' + NEW) == courier.canonical_address(NEW)
    assert courier.canonical_address('город ' + NEW) != courier.canonical_address(OLD)


def action(link):
    return {'action': {'behavior': 'BEHAVIOR_TYPE_COMPOSER_NESTED_PAGE', 'link': link}}


def page(**widgets):
    return {'widgetStates': {name + '-test': json.dumps(value) for name, value in widgets.items()}}


def row(address=NEW, selected=False, mode='Доставка по адресу'):
    return {'isEnabled': True, 'isSelected': selected, 'title': {'text': mode},
            'elements': [{'text': address}], **action('/modal/addressbook?select_address=00000000-0000-0000-0000-000000000022&src_main=%2F')}


class State:
    def __init__(self, document=None):
        self.document = document
        self.saved = []

    def save(self, **document):
        self.saved.append(document)
        self.document = document


class Client:
    def __init__(self, rows=None):
        self.rows = rows if rows is not None else [row(OLD, True), row()]
        self.address = OLD
        self.calls = []
        self.fail_write = False
        self.fail_verify = False
        self._thread = SimpleNamespace(call=lambda fn: fn(self))

    def export_cookies(self):
        return [{'name': 'session', 'value': 'synthetic', 'domain': '.ozon.ru', 'secure': True}]

    def addressbook(self):
        return page(commonAddressBook={'addresses': self.rows, 'addAddressButton': action(OPEN)})

    def page(self, path):
        if self.fail_verify:
            raise RuntimeError('synthetic failure')
        data = {'location': {'current': {'city': CITY, 'fullName': self.address}}}
        courier.verify_page(data)
        return 200, data

    def address_request(self, kind, link, body=None):
        switcher.validate_address_request(kind, switcher.address_url(kind, link), 'POST' if body else 'GET', body)
        self.calls.append((kind, link, body))
        if kind in ('select', 'save'):
            if self.fail_write:
                raise RuntimeError('private details must not escape')
            self.address = NEW
            self.rows = [row(OLD), row(NEW, True)]
            return {}
        if kind == 'open' and link == OPEN:
            return page(addressEditSelector={'dsTabs': {'tabs': [{'title': 'Курьером', 'common': action(COURIER)}]}})
        if kind == 'open':
            return page(addressEditForm={'locationUid': 'synthetic', 'rows': [{'name': 'addressTail',
                        'searchOptions': {'boundingBox': BOX, **action(VALIDATE)}}]})
        if kind == 'providers':
            return {'providers': [{'info': {
                'name': 'maps_v1_courier_vector_v2_misspell_faiss', 'sdk': 'maplibre',
                'suggestPreferredProvider': json.dumps(PROVIDERS['suggest']),
                'geocodePreferredProvider': json.dumps(PROVIDERS['geocode']),
                'revGeocodePreferredProvider': json.dumps(PROVIDERS['revGeocode'])}}]}
        if kind == 'validate':
            assert body['geoSessionId'] == next(c[2]['requestSessionId'] for c in self.calls if c[0] == 'suggest')
            point_link = '/modal/commonDelivery?' + urlencode({
                'available': 't', 'lat': '59', 'long': '30', 'pid': '3', 'src_main': '/',
                'searchString': NEW, 'suggestValue': NEW, 'sie': 't', 'suggest': 't', 'tab': 'c'})
            return {'data': {'isExact': True, 'isAvailable': True, **action(point_link)}}
        if kind == 'point':
            return page(addressEditMap={'viewport': BOX},
                        addressEditConfirmButton={'buttonsWeb': [{'text': 'Продолжить', **action(CONTINUE)}]})
        if kind == 'suggest':
            return {'suggestions': [{'address': {'fullText': NEW,
                    'components': {'house': {'number': '11 корпус 2'}},
                    'geometry': {'point': {'lat': 59, 'lon': 30}, 'viewPort': {
                        'leftLowerCorner': {'lat': 58, 'lon': 29}, 'rightUpperCorner': {'lat': 60, 'lon': 31}}}}}]}
        if kind == 'continue':
            return page(addressEditForm={'rows': [{'name': 'addressTail', 'value': NEW}]},
                        addressEditConfirmButton={'buttonsWeb': [{'text': 'Сохранить адрес', **action(SAVE)}]})
        raise AssertionError(kind)


@pytest.fixture(autouse=True)
def defaults():
    with patch.dict(os.environ, {'OZON_EXPECT_CITY': CITY, 'OZON_EXPECT_ADDRESS': OLD}):
        yield


def test_select_saved_address_verifies_and_persists():
    client, state = Client(), State()
    result = switcher.switch(client, NEW, state)
    assert result['changed'] and result['address_verified'] and result['courier_mode_verified']
    assert [call[0] for call in client.calls] == ['select']
    assert [doc['status'] for doc in state.saved] == ['pending', 'pending', 'verified']
    assert 'cookies' not in result


def test_already_selected_does_not_mutate():
    client, state = Client([row(OLD, True)]), State()
    result = switcher.switch(client, OLD, state)
    assert result['changed'] is False
    assert not client.calls
    assert [doc['status'] for doc in state.saved] == ['verified']


def test_create_new_house_only_from_exact_suggestion_and_confirmation():
    client, state = Client([row(OLD, True)]), State()
    result = switcher.switch(client, NEW, state)
    assert result['changed']
    assert [call[0] for call in client.calls] == ['open', 'open', 'providers', 'suggest', 'validate', 'point', 'continue', 'save']
    save_body = client.calls[-1][2]
    assert save_body['form']['receiverPhone'] == save_body['form']['receiverName'] == ''
    assert save_body['form']['addressTail'] == NEW


def test_pickup_at_same_house_does_not_select_pickup():
    client, state = Client([row(OLD, True), row(mode='Пункт Ozon')]), State()
    switcher.switch(client, NEW, state)
    assert 'select' not in [call[0] for call in client.calls]
    assert client.calls[-1][0] == 'save'


def test_ambiguous_saved_entries_fail_before_mutation():
    client = Client([row(OLD, True), row(), row()])
    with pytest.raises(http.BrowserError, match='ADDRESS_AMBIGUOUS'):
        switcher.switch(client, NEW, State())
    assert not client.calls


def duplicate_row(identifier, phone='79000000000', recipient='Тестовый Клиент'):
    """Observed addressbook shape, with entirely synthetic destination/contact."""
    return {'addressBookId': identifier, 'title': {'text': 'Доставка по адресу', 'textStyle': 'body'},
            'isEnabled': True,
            'elements': [{'text': NEW, 'textStyle': 'body', 'textColor': 'primary'},
                         {'text': 'кв. 2, этаж 3', 'textStyle': 'body', 'textColor': 'primary'},
                         {'text': recipient + ', ' + phone, 'textStyle': 'body', 'textColor': 'primary'}],
            'controls': [{'text': 'Изменить', **action('/edit/' + identifier),
                          'trackingInfo': {'click': {'key': identifier}}}],
            'bottomElements': [],
            'webControls': [{'leftBlock': {'common': {'text': 'Изменить', **action('/edit/' + identifier),
                                                     'trackingInfo': {'click': {'key': identifier}}}}}],
            'trackingInfo': {'click': {'key': 'synthetic-' + identifier}},
            **action('/modal/addressbook?select_address=' + identifier + '&src_main=%2F')}


def test_selected_exact_entry_is_verified_without_choosing_between_other_contacts():
    first = duplicate_row('00000000-0000-0000-0000-000000000021')
    second = duplicate_row('00000000-0000-0000-0000-000000000022', phone='79111111111')
    first['isSelected'] = True
    client, state = Client([first, second]), State()
    client.address = NEW
    result = switcher.switch(client, NEW, state)
    assert result['changed'] is False and not client.calls
    assert result['_selected_address_book_id'] == first['addressBookId']


def test_pinned_entry_selects_only_that_contact_and_verifies_identity():
    first = duplicate_row('00000000-0000-0000-0000-000000000021')
    second = duplicate_row('00000000-0000-0000-0000-000000000022', phone='79111111111')
    client, state = Client([row(OLD, True), first, second]), State()
    original = client.address_request
    def select(kind, link, body=None):
        result = original(kind, link, body)
        if kind == 'select':
            assert 'select_address='+second['addressBookId'] in link
            client.rows = [first, dict(second, isSelected=True)]
        return result
    client.address_request = select
    result = switcher.switch(client, NEW, state, address_book_id=second['addressBookId'])
    assert result['changed'] and result['_selected_address_book_id'] == second['addressBookId']
    assert state.document['status'] == 'verified'
    other = Client([first, second])
    with pytest.raises(http.BrowserError, match='ADDRESS_ENTRY_UNAVAILABLE'):
        switcher.switch(other, NEW, State(), address_book_id='missing-entry')
    assert not other.calls
    mismatched = dict(second, **action('/modal/addressbook?select_address='+first['addressBookId']+'&src_main=%2F'))
    other = Client([first, mismatched])
    state = State()
    with pytest.raises(http.BrowserError, match='ADDRESS_ENTRY_MISMATCH'):
        switcher.switch(other, NEW, state, address_book_id=second['addressBookId'])
    assert not other.calls and not state.saved


def test_equivalent_saved_contacts_with_phone_formatting_select_once_deterministically():
    first = '00000000-0000-0000-0000-000000000021'
    second = '00000000-0000-0000-0000-000000000022'
    for rows in ([duplicate_row(second, '+7 900 000 00 00'), duplicate_row(first)],
                 [duplicate_row(first), duplicate_row(second, '+7 900 000 00 00')]):
        client, state = Client(rows), State()
        result = switcher.switch(client, NEW, state)
        assert result['changed'] and result['address_verified']
        assert len(client.calls) == 1 and client.calls[0][0] == 'select'
        assert 'select_address=' + first in client.calls[0][1]
        assert [doc['status'] for doc in state.saved] == ['pending', 'pending', 'verified']


@pytest.mark.parametrize('change', [
    lambda r: r['elements'][1].update(text='кв. 3, этаж 3'),
    lambda r: r['elements'][2].update(text='Другой Клиент, 79000000000'),
    lambda r: r['elements'][2].update(text='Тестовый Клиент, 79000000001'),
    lambda r: r['elements'][2].update(text='Тестовый Клиент 79000000000'),
    lambda r: r['elements'][2].update(text=''),
    lambda r: r['elements'][2].update(text='Тестовый Клиент, 9000000000'),
    lambda r: r['elements'][2].update(text='Тестовый Клиент, ٧٩٠٠٠٠٠٠٠٠٠'),
    lambda r: r.update(deliveryInstructions='unknown semantic field'),
    lambda r: r['elements'][1].update(extra='unknown semantic field'),
    lambda r: r.update(bottomElements=[{'text': 'Дополнительные условия'}]),
    lambda r: r['title'].update(textStyle='different'),
    lambda r: r['elements'][1].update(textStyle='different'),
    lambda r: r['controls'][0].update(text='Удалить'),
    lambda r: r['webControls'][0]['leftBlock']['common'].update(text='Удалить'),
    lambda r: r['action'].update(link='/modal/addressbook?delete_address=00000000-0000-0000-0000-000000000022&src_main=%2F'),
    lambda r: r.update(addressBookId='00000000-0000-0000-0000-000000000021'),
    lambda r: r.update(isSelected='true'),
])
def test_distinct_or_unproven_duplicate_destinations_remain_ambiguous(change):
    first = duplicate_row('00000000-0000-0000-0000-000000000021')
    second = duplicate_row('00000000-0000-0000-0000-000000000022', '+7 900 000 00 00')
    change(second)
    client, state = Client([first, second]), State()
    with pytest.raises(http.BrowserError, match='ADDRESS_AMBIGUOUS'):
        switcher.switch(client, NEW, state)
    assert not client.calls and not state.saved


def test_equivalent_duplicates_keep_existing_selected_entry_without_mutation():
    first = duplicate_row('00000000-0000-0000-0000-000000000021')
    second = duplicate_row('00000000-0000-0000-0000-000000000022', '+7 900 000 00 00')
    second['isSelected'] = True
    client, state = Client([first, second]), State()
    client.address = NEW
    result = switcher.switch(client, NEW, state)
    assert result['changed'] is False and not client.calls
    assert [doc['status'] for doc in state.saved] == ['verified']


def test_equivalent_duplicate_selection_lost_ack_remains_pending_without_replay():
    rows = [duplicate_row('00000000-0000-0000-0000-000000000021'),
            duplicate_row('00000000-0000-0000-0000-000000000022', '+7 900 000 00 00')]
    client, state = Client(rows), State()
    client.fail_write = True
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert state.document['status'] == 'pending'
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert len(client.calls) == 1


@pytest.mark.parametrize('stage', ['suggest', 'continue'])
def test_another_house_is_rejected_before_save(stage):
    client, state = Client([row(OLD, True)]), State()
    original = client.address_request
    def changed(kind, link, body=None):
        result = original(kind, link, body)
        if kind == stage:
            if kind == 'suggest':
                result['suggestions'][0]['address']['fullText'] = OLD
            else:
                result = page(addressEditForm={'rows': [{'name': 'addressTail', 'value': OLD}]})
        return result
    client.address_request = changed
    error = 'ADDRESS_NOT_EXACT' if stage == 'suggest' else 'ADDRESS_OUTCOME_UNKNOWN'
    with pytest.raises(http.BrowserError, match=error):
        switcher.switch(client, NEW, state)
    assert 'save' not in [call[0] for call in client.calls]
    if stage == 'suggest':
        assert not state.saved
    else:
        assert state.document['status'] == 'pending'
        with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
            switcher.switch(client, NEW, state)
        assert [call[0] for call in client.calls].count('continue') == 1


def test_lost_ack_stays_pending_and_does_not_replay():
    client, state = Client(), State()
    client.fail_write = True
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN') as error:
        switcher.switch(client, NEW, state)
    assert 'private details' not in str(error.value)
    assert state.document['status'] == 'pending'
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert len(client.calls) == 1


def test_pending_reconciliation_is_read_only():
    client = Client([row(NEW, True)])
    client.address = NEW
    state = State({'address': NEW, 'status': 'pending'})
    result = switcher.switch(client, NEW, state)
    assert result['reconciled'] and not result['changed']
    assert not client.calls
    assert state.document['status'] == 'verified'


def test_pending_different_target_cannot_dispatch():
    client = Client()
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, OLD, State({'address': NEW, 'status': 'pending'}))
    assert not client.calls


def test_readback_failure_never_reports_success():
    client, state = Client(), State()
    client.fail_verify = True
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert state.document['status'] == 'pending'


@pytest.mark.parametrize('kind,link', [
    ('open', '/cart/'), ('save', '/api/composer-api.bx/_action/purchase'),
    ('select', '/modal/addressbook?delete_address=22&src_main=%2F'),
    ('select', '/modal/addressbook?select_address=00000000-0000-0000-0000-000000000022&src_main=https%3A%2F%2Fevil.test'),
    ('open', '//evil.test/modal/commonDelivery'),
    ('open', '/modal/commonDelivery?src_main=%2F&tab=c&delete_address=1'),
])
def test_address_gate_rejects_unrelated_actions(kind, link):
    with pytest.raises(http.BrowserError, match='ADDRESS_ENDPOINT_DENIED'):
        switcher.validate_address_request(kind, switcher.address_url(kind, link), 'GET', None)


def test_ordinary_readonly_gate_still_rejects_address_mutations():
    with pytest.raises(http.BrowserError, match='ENDPOINT_DENIED'):
        http.validate_url(switcher.address_url('select', '/modal/addressbook?select_address=00000000-0000-0000-0000-000000000022&src_main=%2F'), 'GET')


def test_snapshot_preserves_partition_provenance_and_expiry():
    values = [{'name': 'session', 'value': 'synthetic', 'domain': '.ozon.ru', 'path': '/',
               'secure': True, 'httpOnly': True, 'hostOnly': False, 'expires': 4102444800,
               'partitionKey': dict(http.OZON_PARTITION_KEY)}]
    class Export:
        def open(self, mode):
            return io.BytesIO(json.dumps(values).encode())
    browser = http.Browser('/unused')
    jar = CookieJar()
    for cookie in http.load_cookies(Export()):
        jar.set_cookie(cookie)
    browser._session = SimpleNamespace(cookies=SimpleNamespace(jar=jar))
    exported = browser.export_cookies()
    assert exported == values
    browser._cookie_namespace_failed = True
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        browser.export_cookies()


def test_snapshot_refresh_preserves_cooldown_pacing_and_namespace_refusal(monkeypatch, tmp_path):
    from ozon_mcp import address_state
    from test_http import FakeSession
    cookie_file = tmp_path / 'cookies.json'
    cookie_file.write_text('[]')
    state = SimpleNamespace(cookie_path=cookie_file, document={'generation': 2}, base_cookie_sha256='a' * 64)
    monkeypatch.setattr(address_state, 'current', lambda: state)
    browser = http.Browser('/unused')
    browser.address_state_generation = 1
    browser._last_request = 123.0
    browser._cooldown_until = 456.0
    browser._session = FakeSession([])
    previous = browser._session
    monkeypatch.setattr(browser, '_new_session', lambda: FakeSession([]))
    browser.sync_address_state()
    assert previous.closed
    assert browser.address_state_generation == 2
    assert browser.address_state_base_hash == 'a' * 64
    assert browser._last_request == 123.0 and browser._cooldown_until == 456.0
    browser._cookie_namespace_failed = True
    state.document['generation'] = 3
    with pytest.raises(http.BrowserError, match='COOKIE_NAMESPACE_INVALID'):
        browser.sync_address_state()
    assert browser._last_request == 123.0 and browser._cooldown_until == 456.0


def test_readiness_reports_pending_without_hiding_other_stores(monkeypatch):
    from ozon_mcp import address_state, fresh
    state = SimpleNamespace(document={'status': 'pending', 'address': NEW})
    monkeypatch.setattr(address_state, 'current', lambda: state)
    assert courier.configuration_status() == {'configured': False, 'error': 'ADDRESS_STATE_PENDING'}
    monkeypatch.setenv('OZON_FRESH_ENABLED', '1')
    assert fresh.status()['error'] == 'ADDRESS_STATE_PENDING'


def test_observed_courier_tab_transition_flags_are_open_only():
    link = ('/modal/commonDelivery?azimuth=0.8&init=t&lat=59&long=30&'
            'msid=00000000-0000-0000-0000-000000000000&nfr=t&pid=3&prevpid=1&pv=2&'
            'src_main=%2F&src_modal=%2Fmodal%2Faddressbook&switchTab=t&tab=c')
    switcher.validate_address_request('open', switcher.address_url('open', link), 'GET', None)
    for flag in ('init', 'switchTab'):
        invalid = link.replace(flag + '=t', flag + '=false')
        with pytest.raises(http.BrowserError, match='ADDRESS_ENDPOINT_DENIED'):
            switcher.validate_address_request('open', switcher.address_url('open', invalid), 'GET', None)
    invalid = link.replace('prevpid=1', 'prevpid=delete')
    with pytest.raises(http.BrowserError, match='ADDRESS_ENDPOINT_DENIED'):
        switcher.validate_address_request('open', switcher.address_url('open', invalid), 'GET', None)
    for kind in ('continue', 'save'):
        with pytest.raises(http.BrowserError, match='ADDRESS_ENDPOINT_DENIED'):
            switcher.validate_address_request(kind, switcher.address_url(kind, link), 'POST', {})


def test_changed_base_cookie_hash_reloads_even_without_state_document(monkeypatch, tmp_path):
    from ozon_mcp import address_state
    from test_http import FakeSession
    cookie_file = tmp_path / 'cookies.json'
    def export(value):
        cookie_file.write_text(json.dumps([{'name': 'session', 'value': value,
                                          'domain': '.ozon.ru', 'secure': True}]))
    export('source-a')
    state = SimpleNamespace(document=None, base_cookie_sha256=hashlib.sha256(cookie_file.read_bytes()).hexdigest())
    monkeypatch.setattr(address_state, 'current', lambda: state)
    browser = http.Browser('/unused')
    browser.cookie_path = str(cookie_file)
    monkeypatch.setattr(browser, '_new_session', lambda: FakeSession([]))
    browser.start()
    previous = browser._session
    assert next(iter(previous.cookies.jar)).value == 'source-a'
    assert browser.address_state_generation == 0
    browser._last_request, browser._cooldown_until = 123.0, 456.0
    export('source-b')
    state.base_cookie_sha256 = hashlib.sha256(cookie_file.read_bytes()).hexdigest()
    browser.sync_address_state()
    assert previous.closed
    assert browser.address_state_generation == 0
    assert browser.address_state_base_hash == state.base_cookie_sha256
    assert next(iter(browser._session.cookies.jar)).value == 'source-b'
    assert browser._last_request == 123.0 and browser._cooldown_until == 456.0


def test_wizard_continue_records_pending_before_dispatch_and_lost_ack_never_replays():
    client, state = Client([row(OLD, True)]), State()
    original = client.address_request
    def fail_continue(kind, link, body=None):
        if kind == 'continue':
            assert state.document['status'] == 'pending'
            assert state.document['address'] == NEW
            client.calls.append((kind, link, body))
            raise RuntimeError('private wizard detail')
        return original(kind, link, body)
    client.address_request = fail_continue
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN') as error:
        switcher.switch(client, NEW, state)
    assert 'private wizard detail' not in str(error.value)
    assert state.document['status'] == 'pending'
    before = len(client.calls)
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert len(client.calls) == before
    assert 'save' not in [call[0] for call in client.calls]


def test_wizard_invalid_confirmation_action_keeps_pending_without_save():
    client, state = Client([row(OLD, True)]), State()
    original = client.address_request
    def malformed_confirmation(kind, link, body=None):
        result = original(kind, link, body)
        if kind == 'continue':
            result = page(addressEditForm={'rows': [{'name': 'addressTail', 'value': NEW}]},
                          addressEditConfirmButton={'buttonsWeb': [
                              {'text': 'Сохранить адрес', **action('/cart/')}]})
        return result
    client.address_request = malformed_confirmation
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert state.document['status'] == 'pending'
    assert 'save' not in [call[0] for call in client.calls]


def test_geocoder_provider_variants_are_observed_and_bounded():
    provider = {'suggest': ['maps_vector_fallback_misspell_v6', 'yandex'],
                'geocode': ['maps_vector_fallback_misspell', 'yandex'],
                'revGeocode': ['fallback_gate', 'fallback_gate', 'yandex']}
    response = {'providers': [{'info': {
        'name': 'maps_v1_courier_vector_v2_misspell_faiss', 'sdk': 'maplibre',
        'suggestPreferredProvider': json.dumps(provider['suggest']),
        'geocodePreferredProvider': json.dumps(provider['geocode']),
        'revGeocodePreferredProvider': json.dumps(provider['revGeocode'])}}]}
    assert switcher._providers(response) == provider
    response['providers'][0]['info']['suggestPreferredProvider'] = json.dumps(['https://other.test'])
    with pytest.raises(http.BrowserError, match='ADDRESS_ENDPOINT_DENIED'):
        switcher._providers(response)


def test_coordinate_validation_starts_pending_before_dispatch():
    client, state = Client([row(OLD, True)]), State()
    original = client.address_request
    def reject_exactness(kind, link, body=None):
        if kind == 'validate':
            assert state.document['status'] == 'pending'
            assert state.document['address'] == NEW
            result = original(kind, link, body)
            result['data']['isExact'] = False
            return result
        return original(kind, link, body)
    client.address_request = reject_exactness
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert state.document['status'] == 'pending'
    assert 'point' not in [call[0] for call in client.calls]
    assert 'save' not in [call[0] for call in client.calls]
    before = len(client.calls)
    with pytest.raises(http.BrowserError, match='ADDRESS_OUTCOME_UNKNOWN'):
        switcher.switch(client, NEW, state)
    assert len(client.calls) == before


@pytest.mark.parametrize('kind,link', [
    ('providers', 'purchase'), ('validate', '/cart/'),
    ('validate', 'https://other.test/validateCourierAddressV2'),
    ('validate', 'validateCourierAddressV2/../purchase'),
    ('point', '/modal/commonDelivery?available=t&tab=c&delete_address=1'),
])
def test_new_wizard_endpoints_remain_narrow(kind, link):
    with pytest.raises(http.BrowserError, match='ADDRESS_ENDPOINT_DENIED'):
        switcher.validate_address_request(kind, switcher.address_url(kind, link), 'POST', {})


def test_geocoder_selects_unique_courier_provider_among_pickup_options():
    def provider(name, sdk='maplibre', marker='maps_registry'):
        return {'info': {'name': name, 'sdk': sdk,
                        **{key: json.dumps([marker]) for key in (
                            'suggestPreferredProvider', 'geocodePreferredProvider', 'revGeocodePreferredProvider')}}}
    pickup = provider('maps_vector_fallback_misspell_faiss')
    other = provider('maps_selfsuggest_vector_misspell_faiss')
    courier_provider = provider('maps_v1_courier_vector_v2_misspell_faiss', marker='maps_courier_selected')
    response = {'providers': [pickup, other, courier_provider]}
    assert switcher._providers(response) == {key: ['maps_courier_selected'] for key in ('suggest', 'geocode', 'revGeocode')}
    for options in ([pickup, other], [courier_provider, courier_provider],
                    [provider('maps_v1_courier_vector_v2_misspell_faiss', sdk='unknown')]):
        with pytest.raises(http.BrowserError, match='ADDRESS_SCHEMA_CHANGED'):
            switcher._providers({'providers': options})


def test_continue_area_id_is_optional_but_step_id_is_exact():
    client, state = Client([row(OLD, True)]), State()
    switcher.switch(client, NEW, state)
    body = next(call[2] for call in client.calls if call[0] == 'continue')
    body = {**body, 'form': {'addressTail': NEW}}
    for link in (CONTINUE, CONTINUE + '&said=1'):
        switcher.validate_address_request('continue', switcher.address_url('continue', link), 'POST', body)
    with pytest.raises(http.BrowserError, match='ADDRESS_ENDPOINT_DENIED'):
        switcher.validate_address_request('continue', switcher.address_url('continue', CONTINUE.replace('pid=5', 'pid=7')), 'POST', body)
