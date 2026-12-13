"""Address suggestions are choices, never silent substitutions or delivery proof."""
import json

import pytest

from ozon_mcp import grocery, lavka_native as lavka
from test_lavka_native import ADDRESS, FakeSession, fixtures, fake_clock


def validate(fake, address=ADDRESS, **kwargs):
    return lavka.validate_address(address, session_factory=lambda: fake, **kwargs)


def test_exact_address_and_zone_are_verified_without_claiming_courier_delivery():
    fake = FakeSession(fixtures()[:4])
    result = validate(fake)
    assert result['status'] == 'exact'
    assert result['exact_verified'] and result['delivery_zone_verified']
    assert result['delivery_verified'] is False and result['courier_selection_verified'] is False
    assert result['verification_scope'] == 'geocoded_house_and_startup_delivery_zone'
    assert 'search/service-info' in result['warning']
    assert result['candidates'] == [] and result['requires_confirmation'] is False
    assert lavka.courier.canonical_address(result['normalized_address']) == lavka.courier.canonical_address(ADDRESS)
    assert len(fake.calls) == 4 and fake.closed
    assert [u for _, u, _ in fake.calls[1:]] == [lavka._SUGGEST, lavka._GEOCODE, lavka._STARTUP]
    serialized = json.dumps(result)
    for secret in ('private-depot', 'CSRF_A', 'CSRF_B', '59.88', '30.25'):
        assert secret not in serialized


def test_missing_corpus_returns_provider_choices_without_geocode_or_delivery():
    fake = FakeSession(fixtures()[:2])
    partial = ADDRESS.replace(' корпус 2', '')
    result = validate(fake, partial)
    assert result['status'] == 'ambiguous'
    assert result['requested_address'] == partial
    assert result['candidates'] == [ADDRESS]
    assert result['requires_confirmation'] is True
    assert not result['exact_verified'] and not result['delivery_verified']
    assert result['delivery_zone_verified'] is False
    assert result['verification_scope'] == 'unverified'
    assert 'normalized_address' not in result and len(fake.calls) == 2 and fake.closed


def test_search_error_preserves_code_and_carries_same_safe_candidates():
    fake = FakeSession(fixtures()[:2])
    partial = ADDRESS.replace(' корпус 2', '')
    with pytest.raises(lavka.AddressNotExact, match='LAVKA_ADDRESS_NOT_EXACT') as error:
        lavka.search('молоко', partial, session_factory=lambda: fake)
    assert error.value.candidates == [ADDRESS]
    assert error.value.reason == 'ambiguous'
    assert 'validate_delivery_address' in str(error.value)
    assert len(fake.calls) == 2


def test_empty_suggest_is_not_found_not_an_unsupported_transport():
    rows = fixtures()[:2]; rows[1][1]['items'] = []
    fake = FakeSession(rows)
    result = validate(fake)
    assert result['status'] == 'not_found' and result['candidates'] == []
    assert not result['requires_confirmation'] and not result['delivery_verified']
    assert len(fake.calls) == 2


def test_duplicate_exact_provider_rows_remain_ambiguous():
    rows = fixtures()[:2]; rows[1][1]['items'] *= 2
    result = validate(FakeSession(rows))
    assert result['status'] == 'ambiguous' and result['candidates'] == [ADDRESS]
    assert not result['exact_verified']


def test_candidate_labels_are_sanitized_deduplicated_and_bounded():
    rows = fixtures()[:2]
    labels = ['Другой проспект, ' + str(i) for i in range(20)]
    rows[1][1]['items'] = ([{'full': '\nsecret\n'}, {'full': 'x' * 301}, {}]
                          + [{'full': x, 'position': ['secret-coordinate']} for x in labels for _ in range(2)])
    result = validate(FakeSession(rows))
    assert result['candidates'] == labels[:10]
    assert not result['exact_verified']


@pytest.mark.parametrize('startup,reason', [
    ({'exists': False}, 'LAVKA_DELIVERY_UNAVAILABLE'),
    ({'available': False}, 'LAVKA_DELIVERY_UNAVAILABLE'),
    ({'depots': []}, 'LAVKA_DEPOT_UNVERIFIED'),
])
def test_exact_house_does_not_imply_delivery(startup, reason):
    rows = fixtures()[:4]; rows[3][1].update(startup)
    result = validate(FakeSession(rows))
    assert result['status'] == 'exact' and result['exact_verified']
    assert not result['delivery_verified'] and not result['delivery_zone_verified']
    assert result['courier_selection_verified'] is False and result['reason'] == reason


def test_selected_format_requires_its_own_depot():
    result = validate(FakeSession(fixtures()[:4]), lavka_format='nearby')
    assert result['exact_verified'] and not result['delivery_verified']
    assert result['delivery_zone_verified'] is False and result['courier_selection_verified'] is False
    assert result['reason'] == 'LAVKA_DEPOT_UNVERIFIED'


def test_reverse_geocode_mismatch_never_confirms_suggested_address():
    rows = fixtures()[:3]; rows[2][1]['house'] = '11к2'
    result = validate(FakeSession(rows))
    assert result['status'] == 'unsupported' and result['reason'] == 'LAVKA_ADDRESS_MISMATCH'
    assert not result['exact_verified'] and not result['delivery_verified']


def test_transport_failure_is_not_reported_as_an_absent_house():
    fake = FakeSession([RuntimeError('private session token')])
    result = validate(fake)
    assert result['status'] == 'unsupported' and result['reason'] == 'HTTP_REQUEST_FAILED'
    assert 'private' not in json.dumps(result) and fake.closed


@pytest.mark.parametrize('address', ['', 'Москва', 'Дом\n10', True])
def test_invalid_address_fails_before_opening_session(address):
    fake = FakeSession()
    with pytest.raises(grocery.StoreError, match='INVALID_DELIVERY_ADDRESS'):
        validate(fake, address)
    assert not fake.calls


def test_nonempty_malformed_suggestions_are_not_reported_as_no_house():
    rows = fixtures()[:2]; rows[1][1]['items'] = [{}]
    result = validate(FakeSession(rows))
    assert result['status'] == 'unsupported' and result['reason'] == 'LAVKA_GEO_SCHEMA_CHANGED'
    assert result['candidates'] == []
