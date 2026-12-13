"""Operator-disabled catalogue verification never becomes delivery evidence."""
import json
from contextlib import nullcontext
from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ozon_mcp import courier, fresh, server

ADDRESS = 'Тестовый город, Тестовая улица, 10 корпус 2'


@pytest.fixture(autouse=True)
def private_settings(monkeypatch):
    monkeypatch.setenv('OZON_EXPECT_CITY', 'Тестовый город')
    monkeypatch.setenv('OZON_EXPECT_ADDRESS', ADDRESS)
    monkeypatch.setenv('OZON_CATALOG_ADDRESS_CHECK_ENABLED', '0')


def test_disabled_catalogue_skips_broken_addressbook_and_reports_unknown():
    fake = Mock()
    with courier.request_destination(catalogue=True):
        courier.verify_selection(fake)
        courier.verify_page({})
        result = courier.region()
        assert result['address_verified'] is False
        assert result['courier_mode_verified'] is False
        assert result['verification_scope'] == 'disabled_for_catalogue'
        assert result['mode'] == 'unverified'
        assert 'address' not in result and 'requested_address' not in result
        assert courier.selected_entry_id() is None
    fake.addressbook.assert_not_called()
    assert courier.region() is None


@pytest.mark.parametrize('setting', [None, '1', 'false', 'garbage'])
def test_only_explicit_zero_disables_catalogue_guard(monkeypatch, setting):
    if setting is None:
        monkeypatch.delenv('OZON_CATALOG_ADDRESS_CHECK_ENABLED')
    else:
        monkeypatch.setenv('OZON_CATALOG_ADDRESS_CHECK_ENABLED', setting)
    with courier.request_destination(catalogue=True):
        with pytest.raises(ValueError, match='COURIER_ADDRESS_UNVERIFIED'):
            courier.verify_selection(SimpleNamespace(addressbook=lambda: {}))


def test_explicit_address_and_non_catalogue_selection_stay_strict():
    for kwargs in ({'address': ADDRESS, 'catalogue': True}, {}):
        with courier.request_destination(**kwargs):
            with pytest.raises(ValueError, match='COURIER_ADDRESS_UNVERIFIED'):
                courier.verify_selection(SimpleNamespace(addressbook=lambda: {}))


def test_fresh_still_refuses_unknown_address_before_product_search(monkeypatch):
    fake = Mock()
    fake.addressbook.return_value = {}
    monkeypatch.setattr(fresh, '_client', lambda context: fake)
    monkeypatch.setattr(server, 'ozon_operation', nullcontext)
    with pytest.raises(ValueError, match='COURIER_ADDRESS_UNVERIFIED'):
        fresh.search('молоко', limit=1)
    fake.fresh_search.assert_not_called()


def test_real_search_entrypoint_reaches_catalogue_and_never_claims_delivery(monkeypatch):
    fake = Mock()
    fake.today.return_value = date(2026, 11, 16)
    fake.region.side_effect = courier.region
    fake.search.side_effect = lambda *a, **k: (courier.verify_page({}) or {})
    monkeypatch.setattr(server, 'client', lambda: fake)
    monkeypatch.setattr(server.parse, 'search_page', lambda *a: {
        'items': [{'sku': 123, 'name': 'Тестовый товар'}], 'effective_url': '/search/',
        'category': None, 'category_predicted': False, 'active_filters': [],
        'price_range_of_results': None, 'has_next_link': False,
    })
    result = server.search_products(query='молоко', limit=1)
    result = json.loads(result.content[0].text)
    assert result['returned'] == 1
    assert result['region']['address_verified'] is False
    assert result['region']['courier_mode_verified'] is False
    fake.search.assert_called_once()
    fake.addressbook.assert_not_called()
