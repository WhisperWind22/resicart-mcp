import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

import pytest

from ozon_mcp import browser_catalog as catalog, diagnostics


SOURCE = str(Path(__file__).parents[1] / 'src')


def snapshot(store):
    if store in ('kuper', 'samokat', 'perekrestok', 'pyaterochka'):
        module = __import__('ozon_mcp.' + store + '_catalog', fromlist=['project'])
        name = 'kuper_multisearch_public.json' if store == 'kuper' else store + '_search_public.json'
        payload = json.loads((Path(__file__).parent / 'fixtures' / name).read_text())
        args = [payload, 'молоко']
        if store == 'samokat': args.append(payload['result'][0]['showcaseId'])
        return module.project(*args, captured_at=time.time(), capture_id=str(uuid.uuid4()))
    wb = store == 'wildberries'
    return {'version': 1, 'store': store, 'context_id': 'home', 'incognito': True,
            'query': 'PRIVATE SEARCH TEXT',
            'source_url': ('https://www.wildberries.ru/catalog/0/search.aspx?search=PRIVATE+SEARCH+TEXT' if wb else
                           'https://www.lamoda.ru/catalogsearch/result/?q=PRIVATE+SEARCH+TEXT'),
            'captured_at': time.time(), 'capture_id': str(uuid.uuid4()), 'browser_login_observed': False,
            'items': [{'id': '123456' if wb else 'MP002XM12345', 'name': 'PRIVATE PRODUCT NAME',
                       'url': 'https://www.wildberries.ru/catalog/123456/detail.aspx' if wb else
                              'https://www.lamoda.ru/p/mp002xm12345/', 'price_rub': '1234.50'}]}


def envelope(value, request_id=None):
    return {'version': 1, 'request_id': request_id or str(uuid.uuid4()), 'snapshot': value}


def run(raw, root, *, recovering=False):
    receiver = catalog.RECEIPT_RECEIVER if recovering else catalog.RECEIVER
    data = raw if isinstance(raw, bytes) else json.dumps(raw).encode()
    completed = subprocess.run([sys.executable, '-c', receiver, SOURCE, str(root)], input=data,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10, check=False)
    assert completed.stderr == b''
    return completed.returncode, json.loads(completed.stdout)


@pytest.mark.parametrize('store', ['lamoda', 'wildberries', 'kuper', 'samokat', 'perekrestok', 'pyaterochka'])
def test_actual_receiver_correlates_original_uuid_for_import_and_exact_read_receipt(tmp_path,store):
    root = tmp_path/'private'; value = snapshot(store); request = envelope(value)
    code, receipt = run(request,root)
    assert code == 0 and receipt['imported'] is True and receipt['store'] == store
    events = diagnostics.read_log(root)['events']
    assert len(events) == 1 and events[0]['request_id'] == request['request_id']
    assert events[0]['store'] == store and events[0]['imported'] is True and events[0]['code'] == 'SUCCESS'
    expected = {'lamoda':'import_browser_catalog','wildberries':'import_wb_browser_catalog',
                'kuper':'import_kuper_browser_catalog','samokat':'import_samokat_browser_catalog',
                'perekrestok':'import_perekrestok_browser_catalog','pyaterochka':'import_pyaterochka_browser_catalog'}
    assert events[0]['operation'] == expected[store]
    path = root/'contexts/home'/f'{store}-browser-catalog.json'
    before = path.read_bytes(),path.stat().st_mtime_ns
    lookup = envelope({'context_id':'home','capture_id':value['capture_id'],'store':store})
    code, recovered = run(lookup,root,recovering=True)
    assert code == 0 and recovered == receipt
    events = diagnostics.read_log(root)['events']
    assert events[-1]['request_id'] == lookup['request_id'] and events[-1]['store'] == store
    assert events[-1]['code'] == 'SUCCESS' and events[-1]['operation'].endswith('catalog_receipt')
    assert (path.read_bytes(),path.stat().st_mtime_ns) == before
    # Only scalar allowlisted metadata, never body, query, product or tokens.
    assert all(set(event) <= {'timestamp_ms','component','event','store','code','pid',
                              'operation','request_id','imported','ok'} for event in events)
    logged = json.dumps(events)
    assert value['capture_id'] not in logged and value['query'] not in logged
    assert value['items'][0]['name'] not in logged and value['items'][0]['id'] not in logged


def test_actual_receiver_logs_prewrite_rejection_and_missing_receipt_without_raw_error(tmp_path):
    value=snapshot('samokat');value['cookies']=[{'value':'PRIVATE BEARER TOKEN'}]
    request=envelope(value)
    code,result=run(request,tmp_path/'private')
    assert code==2 and result=={'imported':False,'error':'BROWSER_CATALOG_IMPORT_REJECTED'}
    record=diagnostics.read_log(tmp_path/'private')['events'][-1]
    assert record['request_id']==request['request_id'] and record['store']=='samokat'
    assert record['imported'] is False and record['code']=='BROWSER_CATALOG_INVALID'
    assert not list((tmp_path/'private').glob('contexts/*/*catalog.json'))
    lookup=envelope({'context_id':'home','capture_id':str(uuid.uuid4()),'store':'samokat'})
    code,result=run(lookup,tmp_path/'private',recovering=True)
    assert code==2 and result['error']=='BROWSER_CATALOG_RECEIPT_UNCONFIRMED'
    records=diagnostics.read_log(tmp_path/'private')['events']
    assert records[-1]['request_id']==lookup['request_id'] and records[-1]['imported'] is False
    assert 'PRIVATE BEARER TOKEN' not in json.dumps(records)
    # A failed first import does not create an insecure parent that breaks a later import.
    assert run(envelope(snapshot('samokat')),tmp_path/'private')[0]==0


@pytest.mark.parametrize('recovering',[False,True])
def test_legacy_unwrapped_receiver_never_fabricates_request_uuid(tmp_path,recovering):
    value=snapshot('lamoda')
    assert run(value,tmp_path/'private')[0]==0
    if recovering:
        value={'context_id':'home','capture_id':value['capture_id']}
        assert run(value,tmp_path/'private',recovering=True)[0]==0
    assert diagnostics.read_log(tmp_path/'private')['events']==[]


@pytest.mark.parametrize('mutation',[
    lambda x:x.update(version=True), lambda x:x.update(request_id='invalid'),
    lambda x:x.update(request_id='AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'), lambda x:x.update(store='samokat'),
    lambda x:x.pop('request_id'), lambda x:x.update(snapshot=[]),
])
def test_malformed_wrapper_cannot_dispatch_or_attribute_a_request(tmp_path,mutation):
    request=envelope(snapshot('samokat'));mutation(request)
    assert run(request,tmp_path/'private')[0]==2
    assert not list(tmp_path.rglob('*catalog.json'))
    assert diagnostics.read_log(tmp_path/'private')['events']==[]


def test_duplicate_and_oversized_envelope_does_not_dispatch_or_guess_uuid(tmp_path):
    request=envelope(snapshot('samokat'))
    raw=json.dumps(request).encode()
    duplicate=raw[:-1]+b',"request_id":'+json.dumps(str(uuid.uuid4())).encode()+b'}'
    assert run(duplicate,tmp_path/'private')[0]==2
    assert run(b' '* (catalog.MAX_BYTES+513),tmp_path/'private')[0]==2
    assert diagnostics.read_log(tmp_path/'private')['events']==[]


def test_unknown_write_outcome_and_logging_failure_do_not_become_false_success(tmp_path,monkeypatch):
    request=envelope(snapshot('samokat'))
    def ambiguous(*args,**kwargs):raise OSError('PRIVATE TOKEN MAY HAVE BEEN SAVED')
    monkeypatch.setattr(catalog,'import_snapshot',ambiguous)
    result=catalog.receive_snapshot(json.dumps(request).encode(),tmp_path/'private')
    assert result=={'imported':None,'error':'SESSION_SYNC_OUTCOME_UNKNOWN'}
    event=diagnostics.read_log(tmp_path/'private')['events'][-1]
    assert event['request_id']==request['request_id'] and event['imported'] is None
    assert event['code']=='SESSION_SYNC_OUTCOME_UNKNOWN' and 'PRIVATE' not in json.dumps(event)
    monkeypatch.setattr(diagnostics,'native_result',ambiguous)
    assert catalog.receive_snapshot(json.dumps(request).encode(),tmp_path/'private')==result
