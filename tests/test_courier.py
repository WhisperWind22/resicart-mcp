"""Synthetic destination evidence; no real user address or cookies."""
import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from http.cookiejar import CookieJar
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import quote

import pytest

from ozon_mcp import courier
from ozon_mcp import http_transport as http
from ozon_mcp.client import OzonClient

CITY = 'Санкт-Петербург'
ADDRESS = CITY + ', Тестовый проспект, 10 корпус 2'
OBSERVED = CITY + ', Тестовый пр-кт, 10 к. 2'


def page(address=OBSERVED):
    return {'location': {'current': {'city': CITY, 'fullName': address}}}


def book(address=OBSERVED, mode='Доставка по адресу', selected=True):
    return {'widgetStates': {'commonAddressBook-test': json.dumps({'addresses': [{
        'isSelected': selected, 'isEnabled': True, 'title': {'text': mode},
        'elements': [{'text': address}],
    }]})}}


@pytest.fixture(autouse=True)
def private_defaults():
    with patch.dict(os.environ, {'OZON_EXPECT_CITY': CITY, 'OZON_EXPECT_ADDRESS': '', 'OZON_USER_AGENT': ''}):
        yield


def test_local_default_and_explicit_address_are_request_scoped():
    with patch.dict(os.environ, {'OZON_EXPECT_ADDRESS': ADDRESS}):
        with courier.request_destination():
            courier.verify_selection(SimpleNamespace(addressbook=lambda: book()))
            courier.verify_page(page())
            result = courier.region()
            assert result['address'] == OBSERVED
            assert result['mode'] == 'courier'
            assert result['address_verified'] and result['courier_mode_verified']
        assert courier.region() is None
        with courier.request_destination('Тестовый проспект, 10 корпус 2'):
            courier.verify_selection(SimpleNamespace(addressbook=lambda: book()))
            courier.verify_page(page())
            assert courier.region()['requested_address'] == ADDRESS


@pytest.mark.parametrize('prefix', ['Россия, ', 'Российская Федерация, '])
def test_explicit_russian_country_prefix_preserves_the_same_house(prefix):
    with courier.request_destination(ADDRESS):
        courier.verify_selection(SimpleNamespace(addressbook=lambda: book()))
        courier.verify_page(page(prefix + OBSERVED))
        assert courier.region()['address_verified']


@pytest.mark.parametrize('other', [
    'Беларусь, ' + OBSERVED, 'Россия, Москва, Тестовый пр-кт, 10 к. 2',
])
def test_another_country_or_city_is_not_normalized_away(other):
    with courier.request_destination(ADDRESS), pytest.raises(ValueError, match='COURIER_ADDRESS_MISMATCH'):
        courier.verify_page(page(other))


@pytest.mark.parametrize('other', [
    CITY + ', Тестовый пр-кт, 11 к. 2', CITY + ', Тестовый пр-кт, 10 к. 3',
    CITY + ', Тестовый пр-кт, 10', CITY,
])
def test_house_and_corpus_mismatch_are_never_normalized_away(other):
    with courier.request_destination(ADDRESS), pytest.raises(ValueError, match='COURIER_ADDRESS_MISMATCH'):
        courier.verify_selection(SimpleNamespace(addressbook=lambda: book(other)))


@pytest.mark.parametrize('mode,selected,error', [
    ('Пункт Ozon', True, 'COURIER_MODE_MISMATCH'),
    ('Самовывоз', True, 'COURIER_MODE_MISMATCH'),
    ('Доставка по адресу', False, 'COURIER_ADDRESS_UNVERIFIED'),
])
def test_same_building_pickup_or_unselected_address_does_not_prove_courier(mode, selected, error):
    with courier.request_destination(ADDRESS), pytest.raises(ValueError, match=error):
        courier.verify_selection(SimpleNamespace(addressbook=lambda: book(mode=mode, selected=selected)))


def test_missing_or_changed_page_never_reuses_previous_location():
    with courier.request_destination(ADDRESS):
        courier.verify_selection(SimpleNamespace(addressbook=lambda: book()))
        courier.verify_page(page())
        assert courier.region()['address_verified']
        for data in ({}, page(CITY), page(CITY + ', Тестовый проспект, 11 корпус 2')):
            with pytest.raises(ValueError, match='COURIER_ADDRESS_'):
                courier.verify_page(data)
            with pytest.raises(ValueError, match='COURIER_ADDRESS_UNVERIFIED'):
                courier.region()


def test_no_address_default_leaves_existing_city_search_unchanged():
    fake = Mock()
    with courier.request_destination():
        courier.verify_selection(fake)
        courier.verify_page({})
        assert courier.region() is None
    fake.addressbook.assert_not_called()


@pytest.mark.parametrize('mode,address,reason', [
    ('Доставка по адресу', OBSERVED, None),
    ('Пункт Ozon', OBSERVED, 'COURIER_MODE_MISMATCH'),
    ('Доставка по адресу', CITY + ', Другая улица, 20', 'COURIER_ADDRESS_MISMATCH'),
])
def test_selection_status_is_private_read_only_and_does_not_claim_page_proof(mode, address, reason):
    fake = Mock()
    fake.addressbook.return_value = book(address=address, mode=mode)
    with patch.dict(os.environ, {'OZON_EXPECT_ADDRESS': ADDRESS}):
        result = courier.selection_status(fake)
    assert result['reason'] == reason
    assert result['selection_verified'] is (reason is None)
    assert result['page_address_verified'] is False
    assert result['requested_address'] == ADDRESS
    assert 'addresses' not in result and 'elements' not in result
    assert list(fake.method_calls) == [('addressbook', (), {})]
    assert courier.region() is None


def test_selection_status_without_target_sends_no_request():
    fake = Mock()
    assert courier.selection_status(fake)['reason'] == 'COURIER_ADDRESS_REQUIRED'
    fake.addressbook.assert_not_called()


@pytest.mark.parametrize('value', ['', '   ', 'Москва', 'Дом\n10 корпус 2', True, 'x' * 301])
def test_invalid_address_fails_before_network(value):
    fake = Mock()
    with pytest.raises(ValueError, match='INVALID_DELIVERY_ADDRESS'), courier.request_destination(value):
        courier.verify_selection(fake)
    fake.addressbook.assert_not_called()


def test_contexts_do_not_leak_between_threads_or_after_failure():
    def check(number):
        address = CITY + f', Тестовый проспект, {number} корпус 2'
        with courier.request_destination(address):
            courier.verify_selection(SimpleNamespace(addressbook=lambda: book(address)))
            courier.verify_page(page(address))
            return courier.region()['requested_address']
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert list(pool.map(check, [10, 11])) == [
            CITY + ', Тестовый проспект, 10 корпус 2', CITY + ', Тестовый проспект, 11 корпус 2',
        ]
    assert courier.region() is None


def test_addressbook_allowlist_is_one_fixed_read_only_url():
    http.validate_url(http.ADDRESSBOOK_URL, 'GET')
    for url, method, body in [
        (http.ADDRESSBOOK_URL, 'POST', None), (http.ADDRESSBOOK_URL, 'GET', {}),
        (http.ADDRESSBOOK_URL + '&extra=1', 'GET', None),
        (http.API + quote('/modal/addressbook', safe=''), 'GET', None),
        (http.ADDRESSBOOK_URL.replace('addressbook', 'addressbookEdit'), 'GET', None),
    ]:
        with pytest.raises(http.BrowserError):
            http.validate_url(url, method, body)


def test_fresh_response_check_occurs_before_returning_client_data():
    client = OzonClient.__new__(OzonClient)
    client._lock = threading.RLock()
    client._location = None
    client._thread = SimpleNamespace(
        location_status={}, call=lambda fn: fn(SimpleNamespace(fetch=lambda *args: SimpleNamespace(status=200, json=lambda: page(CITY)))),
    )
    with courier.request_destination(ADDRESS), pytest.raises(ValueError, match='COURIER_ADDRESS_MISMATCH'):
        client.page('/search/?text=test')


def test_user_agent_is_validated_and_used_for_the_existing_session(tmp_path):
    with patch.dict(os.environ, {'OZON_USER_AGENT': 'UnitTest Chrome/155.0.0.0'}):
        browser = http.Browser(tmp_path)
    fake = Mock()
    fake.cookies.jar = CookieJar()
    def request(method, url, **kwargs):
        assert kwargs['headers']['User-Agent'] == 'UnitTest Chrome/155.0.0.0'
        assert kwargs['headers']['x-o3-app-name'] == 'dweb_client'
        kwargs['content_callback'](b'{}')
        return SimpleNamespace(status_code=200, headers={'content-type': 'application/json'})
    fake.request.side_effect = request
    browser._session = fake
    browser._raw(http.ADDRESSBOOK_URL)
    with patch.dict(os.environ, {'OZON_USER_AGENT': 'UA\r\nInjected: value'}), pytest.raises(http.BrowserError, match='CONFIG_INVALID'):
        http.Browser(tmp_path)
