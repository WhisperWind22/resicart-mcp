"""Read-only Ozon suggestions never dispatch address writes or private-state saves."""
from unittest.mock import patch
import pytest
from ozon_mcp import ozon_address_validation as validation, courier
from test_address_switch import Client, OLD, NEW, page, row

@pytest.fixture(autouse=True)
def private_environment(monkeypatch):
    monkeypatch.delenv('OZON_ADDRESS_STATE_DIR', raising=False)
    monkeypatch.setenv('OZON_EXPECT_CITY','Санкт-Петербург')
    monkeypatch.setenv('OZON_EXPECT_ADDRESS',OLD)


def test_selected_courier_and_page_are_verified_without_wizard():
    c=Client([row(OLD,True)])
    d=validation.validate_address(OLD,client=c)
    assert d['status']=='exact' and d['exact_verified'] and not d['delivery_verified']
    assert d['courier_selection_verified'] and not d['delivery_zone_verified']
    assert d['verification_scope']=='selected_courier_and_page_address' and not c.calls


def test_exact_suggestion_does_not_prove_delivery_or_select_address():
    c=Client([row(OLD,True)])
    with patch('ozon_mcp.address_state.AddressState.save',side_effect=AssertionError('must not save')):
        d=validation.validate_address(NEW,client=c)
    assert d['status']=='exact' and d['exact_verified'] and not d['delivery_verified']
    assert d['verification_scope']=='provider_exact_house_suggestion'
    assert d['candidates']==[NEW] and c.address==OLD
    assert d['normalized_address']==NEW and not d['requires_confirmation']
    assert [a[0] for a in c.calls]==['open','open','providers','suggest']
    assert not set(d)&{'cookies','geometry','locationUid','geoSessionId'}


def test_missing_corpus_requires_confirmation_without_substitution():
    c=Client([row(OLD,True)])
    address=NEW.replace(' корпус 2','')
    d=validation.validate_address(address,client=c)
    assert d['status']=='ambiguous' and not d['exact_verified'] and not d['delivery_verified']
    assert d['requested_address']==address and d['candidates']==[NEW]
    assert d['normalized_address'] is None and d['requires_confirmation']
    assert c.address==OLD


def test_duplicate_exact_suggestions_are_not_resolved_silently():
    c=Client([row(OLD,True)]);request=c.address_request
    def duplicate(*args,**kwargs):
        data=request(*args,**kwargs)
        if args[0]=='suggest':data['suggestions']*=2
        return data
    c.address_request=duplicate
    d=validation.validate_address(NEW,client=c)
    assert d['status']=='ambiguous' and not d['exact_verified']


def test_street_suggestion_is_not_a_house():
    c=Client([row(OLD,True)]);request=c.address_request
    def street(*args,**kwargs):
        data=request(*args,**kwargs)
        if args[0]=='suggest':data['suggestions'][0]['address']['components']={}
        return data
    c.address_request=street
    d=validation.validate_address(NEW,client=c)
    assert d['status']=='not_found' and d['candidates']==[]


@pytest.mark.parametrize('kind',['select','validate','point','continue','save'])
def test_write_operations_are_not_available(kind):
    with pytest.raises(Exception,match='ADDRESS_ENDPOINT_DENIED'):
        validation._read(Client(),kind,'anything')


def test_wrong_page_does_not_verify_delivery():
    c=Client([row(OLD,True)]);c.address=NEW
    d=validation.validate_address(OLD,client=c)
    assert d['status']=='unsupported' and not d['delivery_verified']
    assert d['reason']=='COURIER_ADDRESS_MISMATCH'


@pytest.mark.parametrize('address',['',None,False,'x'*301,'Тестовый\n10'])
def test_invalid_input_never_starts_requests(address):
    c=Client();d=validation.validate_address(address,client=c)
    assert d['status']=='unsupported' and not c.calls


def test_response_failures_do_not_leak_exception_details():
    c=Client();c.addressbook=lambda: (_ for _ in ()).throw(ValueError('secret session data'))
    d=validation.validate_address(NEW,client=c)
    assert d['reason']=='OZON_ADDRESS_UNVERIFIED' and 'secret' not in str(d)


def test_blocked_errors_preserve_only_the_machine_code():
    from ozon_mcp.client import OzonError
    c=Client();c.addressbook=lambda: (_ for _ in ()).throw(OzonError('HTTP_ONLY_BLOCKED (HTTP 403): private response'))
    d=validation.validate_address(NEW,client=c)
    assert d['reason']=='HTTP_ONLY_BLOCKED' and 'private' not in str(d)


def test_explicit_other_city_is_not_prefixed_or_sent_to_network():
    c=Client()
    def forbidden():raise AssertionError('no request for unsupported city')
    c.addressbook=forbidden
    d=validation.validate_address('Москва, Тестовый проспект, 11 корпус 2',client=c)
    assert d['status']=='unsupported' and d['reason']=='UNSUPPORTED_CITY'
    assert d['requested_address']=='Москва, Тестовый проспект, 11 корпус 2'


def test_street_only_address_adds_configured_city_and_retains_house():
    c=Client([row(OLD,True)])
    street=NEW.split(', ',1)[1]
    d=validation.validate_address(street,client=c)
    assert d['status']=='exact' and d['requested_address']==NEW
    assert d['normalized_address']==NEW and not d['delivery_verified']
