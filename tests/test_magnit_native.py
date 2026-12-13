"""Synthetic replicas of observed public schema; no live requests or private IDs."""
import copy
import json
from types import SimpleNamespace
import pytest
from ozon_mcp import grocery, magnit_native as m, store_gate


ADDRESS = 'Санкт-Петербург, Тестовая улица, 10 корпус 2'


def config():
    proof = {'source': 'lavka_exact_house', 'verified': True, 'address': ADDRESS,
             'latitude': 59.123, 'longitude': 30.321, 'observed_at': 1700000000}
    return {'version': 1, 'store': 'magnit', 'context_id': 'home', 'address': ADDRESS,
            'latitude': 59.123, 'longitude': 30.321, 'format': 'express',
            'client_version': '2026.11.11-16.54', 'geocode_witness': proof}


def save(root, data=None):
    path = root/'contexts/home/magnit-native.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(config() if data is None else data))
    path.chmod(0o600)
    return path


def responses():
    point = {'shops': [{'id': 'point-id', 'xml_id': 'test-store', 'active': True,
                        'delivery': True, 'delivery_type': 'express', 'store_type': 10,
                        'coordinates': {'x': 59.12, 'y': 30.32}}], 'webview': 'unneeded'}
    lookup = {'externalId': {'owner': 'OWNER_MAGNIT', 'storeCode': 'test-store'},
              'status': 'STATUS_ACTIVE', 'isActive': True, 'storeType': 'STORE_TYPE_DARKSTORE',
              'storeTypeV2': 'DARKSTORE', 'deliveryTypeList': ['DELIVERY_TYPE_DELIVERY', 'DELIVERY_TYPE_PICKUP']}
    row = {'id': 1234567, 'productId': 9876543, 'seoCode': 'moloko_testovoe_1l',
           'name': 'Молоко тестовое 1л', 'price': 12900, 'quantity': 16,
           'storeCode': 'test-store', 'service': 'express', 'catalogType': '2', 'pickupOnly': False,
           'gallery': [{'type': 'IMAGE', 'url': 'https://images-foodtech.magnit.ru/test/milk.jpg'},
                       {'type': 'VIDEO', 'url': 'https://evil.test/not-an-image'}],
           'orderProperties': {'minOrderQuantity': 1, 'orderStepQuantity': 1},
           'weighted': {'isWeighted': False}, 'targetCart': 'PRIVATE_UNUSED_CART'}
    return [point, lookup, {'items': [row], 'pagination': {'offset': 0, 'limit': 36, 'hasMore': False}}]


class Fake:
    def __init__(self, rows=None, status=200):
        self.rows = copy.deepcopy(responses() if rows is None else rows)
        self.status = status
        self.calls = []
        self.closed = False

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        value = self.rows.pop(0)
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        kwargs['content_callback'](raw)
        return SimpleNamespace(status_code=self.status, headers={'content-type': 'application/json'})

    def close(self):
        self.closed = True


@pytest.fixture(autouse=True)
def isolate_gate(monkeypatch,tmp_path):
    monkeypatch.setenv('SHOPPING_CONFIG_DIR',str(tmp_path))
    store_gate._STATE.pop('magnit', None)
    yield
    store_gate._STATE.pop('magnit', None)


def test_http_journal_records_only_fixed_operation_and_response_metadata(tmp_path):
    from ozon_mcp import diagnostics
    save(tmp_path)
    m.search('PRIVATE_SEARCH',root=tmp_path,available_only=False,session_factory=Fake)
    rows=diagnostics.read_log(root=tmp_path)['events']
    assert [e['operation'] for e in rows]==['point','store','search']
    assert all(e['component']=='addressed_http' and e['event']=='http_response' and e['status']==200 for e in rows)
    raw=json.dumps(rows)
    assert 'PRIVATE_SEARCH' not in raw and 'PRIVATE_UNUSED_CART' not in raw
    assert ADDRESS not in raw and 'X-App-Version' not in raw


def test_delivery_catalogue_binds_axes_format_store_and_units_without_account_selection(tmp_path):
    save(tmp_path); fake = Fake()
    result = m.search('молоко', root=tmp_path, limit=1, available_only=False, session_factory=lambda: fake)
    assert len(fake.calls) == 3 and fake.closed
    assert fake.calls[0][0:2] == ('GET', 'https://magnit.ru/webgate/shops/v1/shop_by_point')
    assert fake.calls[0][2]['params'] == {'x': 59.123, 'y': 30.321}
    assert fake.calls[1][2]['json'] == {'externalId': {'owner': 'OWNER_MAGNIT', 'storeCode': 'test-store'}}
    assert fake.calls[2][2]['json'] == {
        'term': 'молоко', 'pagination': {'offset': 0, 'limit': 36},
        'sort': {'order': 'desc', 'type': 'popularity'}, 'includeAdultGoods': True,
        'storeCode': 'test-store', 'storeType': 'express', 'catalogType': '2'}
    assert all(call[2]['allow_redirects'] is False and call[2]['verify'] is True for call in fake.calls)
    headers = fake.calls[0][2]['headers']
    assert headers['X-App-Version'] == '2026.11.11-16.54' and headers['X-Client-Name'] == 'magnit'
    assert not {'Authorization', 'Cookie', 'User-Agent', 'X-Device-ID'} & set(headers)
    item = result['items'][0]
    assert item['price']['amount'] == '129.00'
    assert item['images'] == ['https://images-foodtech.magnit.ru/test/milk.jpg']
    assert item['url'] == 'https://magnit.ru/product/1234567-moloko_testovoe_1l?shopCode=test-store&shopType=express'
    assert item['url_status'] == 'official_frontend_route' and item['url_http_verified'] is False
    assert item['availability']['for_delivery'] is None
    assert item['availability']['catalog_quantity'] == 16
    assert item['availability']['pickup_only'] is False
    assert result['location']['house_coordinates_verified'] is True
    assert result['location']['serviceability_verified'] is False
    assert result['location']['address_verified'] is False
    assert result['location']['selected_account_address_verified'] is False
    assert 'PRIVATE' not in json.dumps(result)


def test_available_only_never_promotes_store_quantity_to_house_delivery(tmp_path):
    save(tmp_path)
    result = m.search('молоко', root=tmp_path, session_factory=Fake)
    assert result['returned'] == 0 and result['items'] == []


def test_status_and_check_separate_local_readiness_from_live_stock(tmp_path):
    assert m.enabled(root=tmp_path) is False
    assert m.status(root=tmp_path)['configured'] is False
    save(tmp_path)
    assert m.enabled(root=tmp_path) is True
    assert m.status(root=tmp_path)['live_verified'] is False
    fake = Fake()
    checked = m.check(root=tmp_path, session_factory=lambda: fake)
    assert checked['live_verified'] is True and checked['stock_verified'] is False
    assert len(fake.calls) == 2


@pytest.mark.parametrize('change', [
    lambda d: d.update(format='pickup'),
    lambda d: d.update(client_version='bad\nheader'),
    lambda d: d.update(latitude=True),
    lambda d: d['geocode_witness'].update(latitude=30.321),
    lambda d: d['geocode_witness'].update(verified=False),
    lambda d: d['geocode_witness'].update(address='another house'),
    lambda d: d['geocode_witness'].update(observed_at=float('nan')),
])
def test_unverified_profile_fails_before_network(tmp_path, change):
    data = config(); change(data); save(tmp_path, data)
    with pytest.raises(grocery.StoreError):
        m.search('milk', root=tmp_path, session_factory=lambda: pytest.fail('network forbidden'))


def test_address_mismatch_and_symlink_fail_before_network(tmp_path):
    path = save(tmp_path)
    with pytest.raises(grocery.StoreError, match='MAGNIT_ADDRESS_MISMATCH'):
        m.search('milk', root=tmp_path, delivery_address=ADDRESS.replace('10', '11'),
                 session_factory=lambda: pytest.fail('network forbidden'))
    original = path.with_suffix('.original');path.rename(original);path.symlink_to(original)
    with pytest.raises(grocery.StoreError, match='CONFIG_SYMLINK'):
        m.search('milk', root=tmp_path, session_factory=lambda: pytest.fail('network forbidden'))


@pytest.mark.parametrize('change,error,calls', [
    (lambda r: r[0]['shops'].append(dict(r[0]['shops'][0])), 'MAGNIT_DEPOT_AMBIGUOUS', 1),
    (lambda r: r[0]['shops'][0].update(delivery=False), 'MAGNIT_DELIVERY_UNVERIFIED', 1),
    (lambda r: r[0]['shops'][0].update(store_type=3), 'MAGNIT_DELIVERY_UNVERIFIED', 1),
    (lambda r: r[1]['externalId'].update(storeCode='other'), 'MAGNIT_DELIVERY_UNVERIFIED', 2),
    (lambda r: r[1].update(deliveryTypeList=['DELIVERY_TYPE_PICKUP']), 'MAGNIT_DELIVERY_UNVERIFIED', 2),
    (lambda r: r[2]['items'][0].update(storeCode='other'), 'MAGNIT_CATALOG_CONTEXT_MISMATCH', 3),
    (lambda r: r[2]['items'][0].update(service='dostavka'), 'MAGNIT_CATALOG_CONTEXT_MISMATCH', 3),
    (lambda r: r[2]['items'][0].update(catalogType='1'), 'MAGNIT_CATALOG_CONTEXT_MISMATCH', 3),
    (lambda r: r[2]['items'][0].update(price=True), 'MAGNIT_PRICE_UNVERIFIED', 3),
])
def test_scope_or_identity_mismatch_stops_at_its_boundary(tmp_path, change, error, calls):
    save(tmp_path);rows=responses();change(rows);fake=Fake(rows)
    with pytest.raises(grocery.StoreError, match=error):
        m.search('milk', root=tmp_path, available_only=False, session_factory=lambda: fake)
    assert len(fake.calls) == calls and fake.closed


@pytest.mark.parametrize('status', [302, 401, 403, 429])
def test_refusal_never_retries_or_follows_redirect(tmp_path, status):
    save(tmp_path);fake=Fake(status=status)
    with pytest.raises(grocery.StoreError, match='HTTP_ONLY_BLOCKED'):
        m.search('milk', root=tmp_path, session_factory=lambda: fake)
    assert len(fake.calls) == 1 and fake.closed
    with pytest.raises(grocery.StoreError, match='STORE_COOLDOWN'):
        m.search('milk', root=tmp_path, session_factory=lambda: pytest.fail('must stay stopped'))


@pytest.mark.parametrize('body,error', [(b'<html>challenge</html>', 'CHALLENGE_REQUIRED'),
                                        (b'{"shops":[],"shops":[]}', 'MAGNIT_RESPONSE_INVALID'),
                                        (b'x'*(m.MAX_BODY+1), 'RESPONSE_TOO_LARGE')])
def test_challenge_duplicate_json_and_body_limit_fail_closed(tmp_path, body, error):
    save(tmp_path);fake=Fake([body])
    with pytest.raises(grocery.StoreError, match=error):
        m.search('milk', root=tmp_path, session_factory=lambda: fake)
    assert len(fake.calls) == 1 and fake.closed


def test_images_never_accept_unreviewed_hosts_query_or_deceptive_authority():
    row={'gallery':[{'type':'IMAGE','url':url} for url in [
        'https://images-foodtech.magnit.ru/a.jpg',
        'https://images-foodtech.magnit.ru.evil.test/a.jpg',
        'https://images-foodtech.magnit.ru:443/a.jpg',
        'https://images-foodtech.magnit.ru/a.jpg?token=PRIVATE',
        'https://images-foodtech.magnit.ru/%2e/a.jpg']]}
    assert m._images(row) == ['https://images-foodtech.magnit.ru/a.jpg']


@pytest.mark.parametrize('address', ['short', 'x'*301, ADDRESS+'\x7f', ADDRESS+'\n', 123])
def test_invalid_delivery_address_rejected_before_network(tmp_path, address):
    save(tmp_path)
    with pytest.raises(grocery.StoreError, match='INVALID_DELIVERY_ADDRESS'):
        m.search('milk', root=tmp_path, delivery_address=address,
                 session_factory=lambda: pytest.fail('network forbidden'))


@pytest.mark.parametrize('action', ['edit', 'delete'])
def test_profile_changed_during_request_never_publishes_old_address_result(tmp_path, action):
    path = save(tmp_path)
    fake = Fake()
    original = fake.request
    def request(*args, **kwargs):
        result = original(*args, **kwargs)
        if len(fake.calls) == 3:
            if action == 'edit':
                data = config(); data['client_version'] = 'new-version';save(tmp_path, data)
            else:
                path.unlink()
        return result
    fake.request = request
    with pytest.raises(grocery.StoreError, match='CONTEXT_CHANGED_RETRY'):
        m.search('milk', root=tmp_path, available_only=False, session_factory=lambda: fake)
    assert len(fake.calls) == 3 and fake.closed


def test_empty_point_result_is_unverified_not_storewide_unavailable(tmp_path):
    save(tmp_path);fake=Fake([{'shops':[]}])
    with pytest.raises(grocery.StoreError, match='^MAGNIT_DELIVERY_UNVERIFIED$'):
        m.search('milk', root=tmp_path, session_factory=lambda: fake)
    assert len(fake.calls) == 1


def test_untrusted_json_html_field_is_not_a_catalogue_or_a_challenge(tmp_path):
    save(tmp_path);fake=Fake([{'html':'<title>Access denied</title>'}])
    with pytest.raises(grocery.StoreError, match='^MAGNIT_POINT_SCHEMA_CHANGED$'):
        m.search('milk', root=tmp_path, session_factory=lambda: fake)
    assert len(fake.calls) == 1 and fake.closed
    assert store_gate.status('magnit')['blocked'] is False


def test_empty_verified_delivery_results_report_unverified_source_matches(tmp_path):
    save(tmp_path)
    result = m.search('milk', root=tmp_path, session_factory=Fake)
    assert result['returned'] == 0
    assert result['source_count'] == result['unverified_matches'] == 1
    assert result['fetched_at'].endswith('+00:00')
    assert 'available_only=false' in result['warning']


def test_card_link_uses_item_id_and_the_live_validated_store_context(tmp_path):
    from urllib.parse import parse_qs, urlsplit
    save(tmp_path)
    rows=responses()
    code='bound-store_2'
    rows[0]['shops'][0]['xml_id']=code
    rows[1]['externalId']['storeCode']=code
    rows[2]['items'][0]['storeCode']=code
    fake=Fake(rows)
    result=m.search('milk',root=tmp_path,available_only=False,session_factory=lambda:fake)
    item=result['items'][0];url=urlsplit(item['url'])
    assert (url.scheme,url.netloc,url.path)==('https','magnit.ru','/product/1234567-moloko_testovoe_1l')
    assert parse_qs(url.query)=={'shopCode':[code],'shopType':['express']}
    assert '9876543' not in item['url']  # A different productId must never choose the route.
    assert len(fake.calls)==3  # Link construction adds no HTTP/card request.
    assert item['url_http_verified'] is False
    assert item['price']['amount']=='129.00' and item['availability']['for_delivery'] is None
    assert result['location']['serviceability_verified'] is False


@pytest.mark.parametrize('slug',[
    None,123,True,'','milk/name','milk\\name',r'milk\u002fname','milk%2fname',
    'milk%252fname','milk?shopCode=other','milk#fragment','milk&shopType=pickup',
    '../milk','milk.name','milk\nname','milk\x7fname','milk name','молоко','ｍilk','a'*401,
])
def test_untrusted_seocode_cannot_create_a_route_or_change_the_catalogue(tmp_path,slug):
    save(tmp_path);rows=responses();rows[2]['items'][0]['seoCode']=slug
    result=m.search('milk',root=tmp_path,available_only=False,session_factory=lambda:Fake(rows))
    item=result['items'][0]
    assert item['url'] is None and item['url_status']=='canonical_card_route_unverified'
    assert item['url_http_verified'] is False
    assert item['price']['amount']=='129.00' and item['availability']['catalog_quantity']==16


def test_missing_seocode_keeps_existing_catalogue_evidence_without_inventing_a_link(tmp_path):
    save(tmp_path);rows=responses();rows[2]['items'][0].pop('seoCode')
    item=m.search('milk',root=tmp_path,available_only=False,session_factory=lambda:Fake(rows))['items'][0]
    assert item['url'] is None and item['url_http_verified'] is False
    assert item['id']=='1234567' and item['availability']['for_delivery'] is None


@pytest.mark.parametrize('ident',[None,True,1.0,0,-1,'0','01','+1','1/2','1%2f2','1\n','1'*21,'not-numeric'])
def test_only_positive_bounded_decimal_item_id_can_form_a_card_route(ident):
    assert m._card_url({'id':ident,'productId':123,'seoCode':'milk'},'test-store') is None


@pytest.mark.parametrize('code',[None,123,'','store?shopType=pickup','store&other=1','store/name','store\n','x'*65])
def test_card_query_cannot_accept_unvalidated_store_identifiers(code):
    assert m._card_url({'id':123,'seoCode':'milk'},code) is None
