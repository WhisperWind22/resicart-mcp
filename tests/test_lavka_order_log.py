"""Synthetic protocol fixtures only; no personal account/order data or network."""
import copy
import json

import pytest

from ozon_mcp.accounts import adapters, http, lavka_history as history, runtime
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.store_sessions import normalize_snapshot, save_private
from test_store_sessions import sample

# Deliberately synthetic identity, not a captured buyer UID.
CONFIG = {'history_transport': 'order_log_bff', 'passport_uid': '123456789012345',
          'web_city': '2', 'locale': 'ru-RU'}
HTML = b'<title>Lavka synthetic fixture</title><script>{"csrfToken":"main\\u002Fcsrf","authProxyCsrfToken":"proxy\\u002Fcsrf"}</script>'

HTML += b'<script id="__page_props__-data" type="application/json">{"pageData":{"passportInfo":{"uid":"123456789012345"}}}</script>'

def order(index, count=2):
    return {'orderId': f'fixture-order-{index}', 'createdAt': 'unproven-date-shape',
            'closedAt': 1234, 'status': 'closed',
            'calculation': {'currencyCode': 'RUB', 'items': [
                {'productId': f'fixture-product-{index}', 'name': f'Fixture milk {index}',
                 'cost': '99.90', 'count': count, 'imageUrl': 'https://unused.example/photo.jpg'}]}}


class FakeHTTP:
    def __init__(self, response):
        self.response = response
        self.calls = []
    def request(self, operation, **kwargs):
        self.calls.append((operation, kwargs))
        return copy.deepcopy(self.response)


class Response:
    def __init__(self, value, status=200):
        self.status_code = status
        self.raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.headers = {'content-type': 'text/html' if isinstance(value, bytes) else 'application/json'}
        self.closed = False
    def iter_content(self):
        yield self.raw
    def close(self):
        self.closed = True


class Wire:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []
    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        assert kwargs['allow_redirects'] is False and kwargs['verify'] is True
        return next(self.responses)
    def close(self):
        pass


def reader(responses, config=None):
    wire = Wire(responses)
    transport = http.HTTP('lavka', normalize_snapshot(sample('lavka')),
                          copy.deepcopy(CONFIG if config is None else config),
                          session_factory=lambda **kwargs: wire)
    return transport, wire


@pytest.fixture(autouse=True)
def no_network_and_isolated_gate(monkeypatch):
    import socket
    monkeypatch.setattr(socket, 'create_connection', lambda *a, **k: pytest.fail('real network attempted'))
    monkeypatch.setattr(http, 'BLOCKED', {})


def test_opt_in_transport_body_and_both_json_decoded_csrf_headers():
    responses = [Response(HTML), Response({'orders': [order(1)]})]
    transport, wire = reader(responses)
    result = adapters.Lavka(transport, CONFIG).history(limit=1)
    assert result['rows'][0]['product_id'] == 'fixture-product-1'
    assert len(wire.calls) == 2
    bootstrap, actual = wire.calls
    assert bootstrap[0:2] == ('GET', 'https://lavka.yandex.ru/')
    assert actual[0:2] == ('POST', 'https://lavka.yandex.ru' + history.PATH)
    assert actual[2]['json'] == {'range': {'count': 2},
                                 'userIdentity': {'yandexUid': CONFIG['passport_uid'], 'boundYandexUids': []},
                                 'includeServiceMetadata': False}
    assert actual[2]['headers']['X-CSRF-Token'] == 'proxy/csrf'
    assert actual[2]['headers']['X-CSRF-Token-Bff'] == 'main/csrf'
    assert all(response.closed for response in responses)
    assert transport.csrf is None  # BFF headers do not overwrite legacy bootstrap state.


def test_bound_lookahead_does_not_skip_the_unconsumed_order():
    source = [order(i) for i in range(1, 8)]
    class Pages:
        def __init__(self):
            self.bodies = []
        def request(self, operation, *, body):
            assert operation == 'history_log'
            history.validate_body(body, CONFIG)
            self.bodies.append(body)
            anchor = body['range'].get('olderThan')
            start = next((i + 1 for i, row in enumerate(source) if row['orderId'] == anchor), 0)
            return {'orders': copy.deepcopy(source[start:start + body['range']['count']])}
    wire = Pages(); adapter = adapters.Lavka(wire, CONFIG)
    observed, cursor = [], None
    for _ in range(10):
        result = adapter.history(limit=2, cursor=cursor)
        observed.extend(row['order_id'] for row in result['rows'])
        cursor = result['next_cursor']
        if cursor is None:
            break
    assert observed == [row['orderId'] for row in source]
    assert len(observed) == len(set(observed))
    assert wire.bodies[1]['range']['olderThan'] == 'fixture-order-2'
    assert all(body['range']['count'] == 3 for body in wire.bodies)


def test_newer_insert_does_not_shift_continuation_anchor():
    wire = FakeHTTP({'orders': [order(3), order(4), order(5)]})
    result = adapters.Lavka(wire, CONFIG).history(limit=2, cursor='fixture-order-2')
    assert [row['order_id'] for row in result['rows']] == ['fixture-order-3', 'fixture-order-4']
    assert result['next_cursor'] == 'fixture-order-4'
    assert wire.calls[0][1]['body']['range']['olderThan'] == 'fixture-order-2'


@pytest.mark.parametrize('limit', [1, 2, 5])
def test_lookahead_size_is_exact_limit_plus_one(limit):
    wire = FakeHTTP({'orders': [order(i) for i in range(limit + 1)]})
    result = adapters.Lavka(wire, CONFIG).history(limit=limit)
    assert len(result['rows']) == limit and result['next_cursor'] == f'fixture-order-{limit - 1}'
    assert wire.calls[0][1]['body']['range']['count'] == limit + 1
    assert result['complete'] is False


@pytest.mark.parametrize('wrapper', [False, True])
def test_observed_direct_or_single_data_envelope(wrapper):
    data = {'orders': [order(1)], 'tabs': []}
    wire = FakeHTTP({'data': data} if wrapper else data)
    assert adapters.Lavka(wire, CONFIG).history(limit=2)['next_cursor'] is None


@pytest.mark.parametrize('config,code', [
    ({**CONFIG, 'history_transport': 'unknown'}, 'ADAPTER_CONFIG_INVALID'),
    ({'history_transport': 'order_log_bff'}, 'LAVKA_ACCOUNT_UID_REQUIRED'),
    ({'passport_uid': '123'}, 'ADAPTER_CONFIG_INVALID'),
    ({}, 'LAVKA_HISTORY_TRANSPORT_REQUIRED'),
    ({**CONFIG, 'passport_uid': '01'}, 'ADAPTER_CONFIG_INVALID'),
    ({**CONFIG, 'passport_uid': 123}, 'ADAPTER_CONFIG_INVALID'),
    ({**CONFIG, 'passport_uid': True}, 'ADAPTER_CONFIG_INVALID'),
    ({**CONFIG, 'passport_uid': None}, 'ADAPTER_CONFIG_INVALID'),
    ({**CONFIG, 'passport_uid': '1' * 21}, 'ADAPTER_CONFIG_INVALID'),
])
def test_identity_must_be_configured_canonical_before_any_dispatch(config, code):
    transport, wire = reader([], config)
    with pytest.raises(AccountError, match='^' + code + '$'):
        transport.request('history_log', body={})
    assert not wire.calls


@pytest.mark.parametrize('mutate,code', [
    (lambda b: b.update(extra=True), 'REQUEST_BODY_DENIED'),
    (lambda b: b.update(includeServiceMetadata=True), 'REQUEST_BODY_DENIED'),
    (lambda b: b['range'].update(count=21), 'REQUEST_BODY_DENIED'),
    (lambda b: b['range'].update(count=True), 'REQUEST_BODY_DENIED'),
    (lambda b: b['range'].update(filterByOrderType='other'), 'REQUEST_BODY_DENIED'),
    (lambda b: b['range'].update(olderThan='../../account'), 'LAVKA_HISTORY_SCHEMA_CHANGED'),
    (lambda b: b['userIdentity'].update(yandexUid='987654321'), 'LAVKA_HISTORY_IDENTITY_MISMATCH'),
    (lambda b: b['userIdentity'].update(boundYandexUids=['987654321']), 'REQUEST_BODY_DENIED'),
    (lambda b: b['userIdentity'].update(other='private'), 'REQUEST_BODY_DENIED'),
])
def test_fixed_read_body_rejects_identity_or_scope_expansion_before_bootstrap(mutate, code):
    body = history.request_body(CONFIG, 2); mutate(body)
    transport, wire = reader([])
    with pytest.raises(AccountError, match='^' + code + '$'):
        transport.request('history_log', body=body)
    assert not wire.calls


@pytest.mark.parametrize('kwargs', [{'params': {'url': 'https://evil.test'}}, {'identifier': '../foreign'}])
def test_route_rejects_arbitrary_parameters_before_dispatch(kwargs):
    transport, wire = reader([])
    with pytest.raises(AccountError, match='^REQUEST_PARAMETERS_DENIED$'):
        transport.request('history_log', body=history.request_body(CONFIG, 1), **kwargs)
    assert not wire.calls


@pytest.mark.parametrize('html', [
    b'<script>{"csrfToken":"one"}</script>',
    b'<script>{"csrfToken":"one","authProxyCsrfToken":"two","authProxyCsrfToken":"three"}</script>',
    b'<script>{"csrfToken":"one","authProxyCsrfToken":"bad\\nline"}</script>',
])
def test_ambiguous_or_missing_bff_tokens_never_reach_post(html):
    transport, wire = reader([Response(html)])
    with pytest.raises(AccountError, match='^AUTH_BOOTSTRAP_UNVERIFIED$'):
        adapters.Lavka(transport, CONFIG).history(1)
    assert len(wire.calls) == 1


@pytest.mark.parametrize('status,code', [(307, 'ACCOUNT_REDIRECT_REQUIRED: LAVKA_REDIRECT_MISSING_LOCATION'), (403, 'ACCOUNT_ACCESS_BLOCKED')])
def test_refusal_keeps_cooldown_without_retry(status, code):
    transport, wire = reader([Response(HTML), Response({}, status=status)])
    adapter = adapters.Lavka(transport, CONFIG)
    with pytest.raises(AccountError, match='^' + code + '$'):
        adapter.history(1)
    if status == 403:
        with pytest.raises(AccountError, match='^ACCOUNT_COOLDOWN$'):
            adapter.history(1)
    else:
        assert 'lavka' not in http.BLOCKED
    assert len(wire.calls) == 2


@pytest.mark.parametrize('value,expected', [(2, '2'), (1.5, '1.5'), (0, None), (True, None),
                                           ('2', None), (None, None), (float('nan'), None), (1001, None), (10**500, None)])
def test_quantity_is_only_numeric_valid_evidence_other_fields_remain_unknown(value, expected):
    result = adapters.Lavka(FakeHTTP({'orders': [order(1, value)]}), CONFIG).history(1)
    row = result['rows'][0]
    assert row['quantity'] == expected
    assert row['status'] == 'unknown' and row['paid_minor'] is None
    assert row['occurred_at'] is None and row['date_kind'] == 'unknown'
    assert set(row) == {'order_id', 'line_id', 'product_id', 'title', 'quantity', 'paid_minor',
                        'currency', 'status', 'occurred_at', 'date_kind'}


@pytest.mark.parametrize('value,error', [
    ({'orders': [order(1), order(2), order(3)]}, 'LAVKA_HISTORY_SCHEMA_CHANGED'),
    ({'orders': [order(1), order(1)]}, 'LAVKA_HISTORY_SCHEMA_CHANGED'),
    ({'orders': [{}]}, 'LAVKA_HISTORY_SCHEMA_CHANGED'),
    ({'orders': [order(1)], 'data': {'orders': []}}, 'LAVKA_HISTORY_SCHEMA_CHANGED'),
    ({'data': []}, 'LAVKA_HISTORY_SCHEMA_CHANGED'),
    ({'orders': [dict(order(1), calculation={'currencyCode': 'USD', 'items': []})]}, 'UNSUPPORTED_CURRENCY'),
])
def test_schema_ambiguity_and_wrong_currency_are_explicit(value, error):
    with pytest.raises(AccountError, match='^' + error + '$'):
        adapters.Lavka(FakeHTTP(value), CONFIG).history(1)


def test_inclusive_or_ignored_anchor_is_not_silently_replayed():
    with pytest.raises(AccountError, match='^CURSOR_STALE$'):
        adapters.Lavka(FakeHTTP({'orders': [order(1)]}), CONFIG).history(1, cursor='fixture-order-1')


@pytest.mark.parametrize('cursor', ['', '../foreign', 'https://evil.test/order', 123, True])
def test_invalid_cursor_never_dispatches(cursor):
    wire = FakeHTTP({'orders': []})
    with pytest.raises(AccountError, match='^CURSOR_INVALID$'):
        adapters.Lavka(wire, CONFIG).history(1, cursor)
    assert not wire.calls


def test_bff_config_is_explicit_and_store_scoped(tmp_path):
    root = tmp_path.resolve()
    config = {'version': 1, 'store': 'lavka', 'account': 'primary', 'live_access': True,
              'permissions': {'cart_write': False, 'checkout': False}, 'adapter': copy.deepcopy(CONFIG)}
    path = root / 'private/config.json'; save_private(path, config)
    assert runtime.load_config(path, 'lavka', 'primary')['adapter']['history_transport'] == 'order_log_bff'
    for store in ['ozon', 'lamoda', 'wildberries']:
        invalid = {**config, 'store': store}; save_private(path, invalid)
        with pytest.raises(AccountError, match='^ADAPTER_CONFIG_INVALID$'):
            runtime.load_config(path, store, 'primary')
    invalid = {**config, 'adapter': {**CONFIG, 'passport_uid': '001'}}; save_private(path, invalid)
    with pytest.raises(AccountError, match='^ADAPTER_CONFIG_INVALID$'):
        runtime.load_config(path, 'lavka', 'primary')


def bootstrap_props(raw, attributes='id="__page_props__-data" type="application/json"'):
    return HTML.split(b'<script id="__page_props__-data"')[0] + ('<script '+attributes+'>'+raw+'</script>').encode()


def test_csrf_without_bound_buyer_never_attempts_history_post():
    bootstrap = bootstrap_props('{"pageData":{"passportInfo":{}}}')
    transport, wire = reader([Response(bootstrap), Response({}, status=404)])
    with pytest.raises(AccountError, match='^LAVKA_HISTORY_AUTH_UNVERIFIED$'):
        adapters.Lavka(transport, CONFIG).history(1)
    assert len(wire.calls) == 1 and wire.calls[0][0] == 'GET'
    assert transport.history_csrf is None


@pytest.mark.parametrize('raw', [
    '{}', '{"props":{"pageData":{"passportInfo":{"uid":"123456789012345"}}}}',
    '{"pageData":{"passportInfo":{"uid":null}}}',
    '{"pageData":{"passportInfo":{"uid":true}}}',
    '{"pageData":{"passportInfo":{"uid":"01"}}}',
    '{"pageData":{"passportInfo":{"uid":9007199254740992}}}',
    '{"pageData":{"passportInfo":{"uid":123.0}}}',
    '{"pageData":{"passportInfo":{"uid":"123456789012345","uid":"123456789012345"}}}',
    '{"pageData":{},"pageData":{"passportInfo":{"uid":"123456789012345"}}}',
    '{"pageData":{"passportInfo":{"uid":"123456789012345"}},"other":NaN}',
    '{not-json}', '[]',
])
def test_unproven_bootstrap_identity_fails_closed_before_post(raw):
    transport, wire = reader([Response(bootstrap_props(raw))])
    with pytest.raises(AccountError, match='^LAVKA_HISTORY_AUTH_UNVERIFIED$'):
        adapters.Lavka(transport, CONFIG).history(1)
    assert len(wire.calls) == 1 and transport.history_csrf is None


def test_different_verified_bootstrap_buyer_is_distinct_and_never_logged():
    transport, wire = reader([Response(bootstrap_props('{"pageData":{"passportInfo":{"uid":"987654321"}}}'))])
    with pytest.raises(AccountError, match='^LAVKA_HISTORY_IDENTITY_MISMATCH$') as error:
        adapters.Lavka(transport, CONFIG).history(1)
    assert '987654321' not in str(error.value) and CONFIG['passport_uid'] not in str(error.value)
    assert len(wire.calls) == 1 and transport.history_csrf is None


@pytest.mark.parametrize('uid', [CONFIG['passport_uid'], int(CONFIG['passport_uid'])])
def test_bootstrap_buyer_matches_canonical_string_or_safe_integer(uid):
    html=bootstrap_props(json.dumps({'pageData':{'passportInfo':{'uid':uid}}}))
    transport, wire=reader([Response(html), Response({'orders':[order(1)]})])
    assert adapters.Lavka(transport,CONFIG).history(1)['rows'][0]['product_id']=='fixture-product-1'
    assert len(wire.calls)==2 and wire.calls[-1][0]=='POST'


def test_duplicate_page_props_scripts_are_not_resolved_by_picking_one():
    raw=json.dumps({'pageData':{'passportInfo':{'uid':CONFIG['passport_uid']}}})
    html=bootstrap_props(raw)+('<script id="__page_props__-data">'+raw+'</script>').encode()
    transport,wire=reader([Response(html)])
    with pytest.raises(AccountError,match='^LAVKA_HISTORY_AUTH_UNVERIFIED$'):
        adapters.Lavka(transport,CONFIG).history(1)
    assert len(wire.calls)==1


def test_duplicate_id_attribute_is_ambiguous():
    raw=json.dumps({'pageData':{'passportInfo':{'uid':CONFIG['passport_uid']}}})
    html=bootstrap_props(raw, 'id="__page_props__-data" id="other"')
    transport,wire=reader([Response(html)])
    with pytest.raises(AccountError,match='^LAVKA_HISTORY_AUTH_UNVERIFIED$'):
        adapters.Lavka(transport,CONFIG).history(1)
    assert len(wire.calls)==1


def test_oversized_page_props_fail_before_history_post():
    raw=json.dumps({'pageData':{'passportInfo':{'uid':CONFIG['passport_uid']}},'padding':'x'*(2*1024*1024)})
    transport,wire=reader([Response(bootstrap_props(raw))])
    with pytest.raises(AccountError,match='^LAVKA_HISTORY_AUTH_UNVERIFIED$'):
        adapters.Lavka(transport,CONFIG).history(1)
    assert len(wire.calls)==1


def test_successful_bootstrap_is_reused_only_for_the_same_configured_buyer():
    transport,wire=reader([Response(HTML),Response({'orders':[order(1)]})])
    adapters.Lavka(transport,CONFIG).history(1)
    transport.config['passport_uid']='987654321'
    with pytest.raises(AccountError,match='^LAVKA_HISTORY_IDENTITY_MISMATCH$'):
        transport.request('history_log',body=history.request_body(transport.config,1))
    assert len(wire.calls)==2


def test_no_uid_can_be_inferred_from_cookie_or_other_page_fields():
    raw=json.dumps({'pageData':{'passportInfo':{},'uid':CONFIG['passport_uid']},
                    'uid':CONFIG['passport_uid'],'yandexUid':CONFIG['passport_uid']})
    transport,wire=reader([Response(bootstrap_props(raw))])
    with pytest.raises(AccountError,match='^LAVKA_HISTORY_AUTH_UNVERIFIED$'):
        adapters.Lavka(transport,CONFIG).history(1)
    assert len(wire.calls)==1


def test_page_props_container_must_be_a_complete_script():
    raw=json.dumps({'pageData':{'passportInfo':{'uid':CONFIG['passport_uid']}}})
    for tail in [('<div id="__page_props__-data">'+raw+'</div>').encode(),
                 ('<script id="__page_props__-data">'+raw).encode()]:
        html=HTML.split(b'<script id="__page_props__-data"')[0]+tail
        transport,wire=reader([Response(html)])
        with pytest.raises(AccountError,match='^LAVKA_HISTORY_AUTH_UNVERIFIED$'):
            adapters.Lavka(transport,CONFIG).history(1)
        assert len(wire.calls)==1
