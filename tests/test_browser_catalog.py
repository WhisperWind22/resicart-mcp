import copy
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

import pytest

from ozon_mcp import browser_catalog as catalog
from ozon_mcp.accounts.core import AccountError
from ozon_mcp.grocery import StoreError


def snapshot(now=None):
    return {'version': 1, 'store': 'lamoda', 'context_id': 'home', 'incognito': True,
            'query': 'футболка', 'source_url': 'https://www.lamoda.ru/catalogsearch/result/?q=футболка',
            'captured_at': time.time() if now is None else now, 'capture_id': str(uuid.uuid4()), 'browser_login_observed': True,
            'items': [{'id': 'MP002XM12345', 'name': 'Example Футболка',
                       'url': 'https://www.lamoda.ru/p/mp002xm12345/', 'price_rub': '1234.50'}]}


def test_explicit_browser_reader_uses_no_network_and_keeps_original_time(tmp_path):
    value = snapshot()
    receipt = catalog.import_snapshot(value, tmp_path)
    result = catalog.search('Футболка', root=tmp_path)
    assert receipt['imported'] and result['source'] == 'explicit_browser_snapshot'
    assert result['captured_at'] == value['captured_at']
    assert result['valid_until'] == value['captured_at'] + 600
    assert result['returned'] == 1 and result['items'][0]['id'] == 'MP002XM12345'
    assert result['authenticated_verified'] is False and result['live_verified'] is False
    assert result['items'][0]['availability']['for_delivery'] is None
    assert (tmp_path / 'contexts/home/lamoda-browser-catalog.json').stat().st_mode & 0o777 == 0o600


def test_product_photos_preserve_exact_browser_card_and_snapshot_identity(tmp_path):
    value = snapshot()
    value['items'][0]['images'] = ['https://a.lmcdn.ru/img600x866/M/P/MP002XM12345_1.jpg']
    receipt = catalog.import_snapshot(value, tmp_path)
    item = catalog.product('MP002XM12345', 'футболка', root=tmp_path)
    assert item['images'] == value['items'][0]['images']
    assert item['capture_id'] == receipt['capture_id']
    assert item['snapshot_sha256'] == receipt['snapshot_sha256']
    assert item['source'] == 'explicit_browser_snapshot'
    with pytest.raises(StoreError, match='PRODUCT_NOT_IN_BROWSER_CATALOG'):
        catalog.product('MP002XM99999', 'футболка', root=tmp_path)
    with pytest.raises(StoreError, match='QUERY_MISMATCH'):
        catalog.product('MP002XM12345', 'пальто', root=tmp_path)


@pytest.mark.parametrize('image', ['https://evil.test/x.jpg', 'https://a.lmcdn.ru/x.jpg?token=private',
                                  'https://a.lmcdn.ru/%2e%2e/x.jpg', 'https://a.lmcdn.ru:443/x.jpg'])
def test_browser_photo_urls_fail_closed(image):
    value = snapshot(); value['items'][0]['images'] = [image]
    with pytest.raises(AccountError, match='BROWSER_CATALOG_INVALID'):
        catalog.normalize(value)


def test_image_tool_explicit_browser_source_preserves_capture_and_never_reads_http(tmp_path, monkeypatch):
    from ozon_mcp import fashion_tools, fashion, product_media
    value = snapshot(); value['items'][0]['images'] = ['https://a.lmcdn.ru/x.jpg']
    catalog.import_snapshot(value, tmp_path)
    monkeypatch.setattr(catalog, 'config_dir', lambda: tmp_path)
    monkeypatch.setattr(fashion, 'card', lambda *args: pytest.fail('no HTTP fallback'))
    calls = []
    def load(store, urls, limit):
        calls.append((store, urls, limit))
        return ([{'data': '/9j/', 'index': 1, 'width': 1, 'height': 1}], [])
    monkeypatch.setattr(product_media, 'load_images', load)
    class Capture:
        def __init__(self): self.tools = {}
        def tool(self, **kwargs):
            def bind(fn): self.tools[fn.__name__] = fn; return fn
            return bind
    mcp = Capture(); fashion_tools.register_tools(mcp)
    view = mcp.tools['view_product_images']
    result = view('lamoda', 'MP002XM12345', source='browser_snapshot', query='футболка')
    assert calls == [('lamoda', value['items'][0]['images'], 3)]
    assert result.structured_content['capture_id'] == value['capture_id']
    assert result.structured_content['source'] == 'explicit_browser_snapshot'
    assert any(content.type == 'image' for content in result.content)
    with pytest.raises(Exception, match='BROWSER_CATALOG_PARAMETERS_UNSUPPORTED'):
        view('aliexpress', '1005001234567890', source='browser_snapshot', query='футболка')
    with pytest.raises(Exception, match='QUERY_MISMATCH'):
        view('lamoda', 'MP002XM12345', source='browser_snapshot', query='пальто')
    assert len(calls) == 1


@pytest.mark.parametrize('mutate', [
    lambda d: d.update(cookies=[{'value': 'secret'}]),
    lambda d: d.update(incognito=0),
    lambda d: d.update(store='ozon'),
    lambda d: d.update(context_id='../other'),
    lambda d: d.update(source_url='https://evil.test/catalogsearch/result/?q=футболка'),
    lambda d: d.update(source_url='https://www.lamoda.ru/catalogsearch/result/?q=other'),
    lambda d: d.update(source_url='https://www.lamoda.ru/catalogsearch/result/?q=футболка&token=secret'),
    lambda d: d['items'][0].update(url='https://www.lamoda.ru/p/mp002xm99999/'),
    lambda d: d['items'][0].update(price_rub='NaN'),
    lambda d: d['items'][0].update(headers={'Authorization': 'secret'}),
    lambda d: d.update(items=[]),
    lambda d: d.update(captured_at=True),
])
def test_snapshot_trust_boundary(mutate):
    value = snapshot()
    mutate(value)
    with pytest.raises(AccountError):
        catalog.normalize(value, importing=True)


def test_expiry_query_and_context_never_fall_back(tmp_path):
    value = snapshot()
    catalog.import_snapshot(value, tmp_path)
    with pytest.raises(StoreError, match='QUERY_MISMATCH'):
        catalog.search('пальто', root=tmp_path)
    with pytest.raises(StoreError, match='CAPTURE_REQUIRED'):
        catalog.search('футболка', context='other', root=tmp_path)
    value['captured_at'] -= 601
    from ozon_mcp.store_sessions import save_private
    save_private(tmp_path / 'contexts/home/lamoda-browser-catalog.json', value)
    with pytest.raises(StoreError, match='EXPIRED'):
        catalog.search('футболка', root=tmp_path)


def test_older_capture_cannot_replace_newer(tmp_path):
    value = snapshot()
    catalog.import_snapshot(value, tmp_path)
    old = copy.deepcopy(value)
    old['capture_id'] = str(uuid.uuid4())
    old['captured_at'] -= 1
    with pytest.raises(AccountError, match='NEWER_CAPTURE_PRESENT'):
        catalog.import_snapshot(old, tmp_path)


def test_native_real_receiver_and_unknown_outcome(tmp_path):
    value = snapshot()
    message = {'version': 1, 'operation': 'import_browser_catalog', 'request_id': str(uuid.uuid4()),
               'context_id': 'home', 'snapshot': value}
    target = {'version': 1, 'transport': 'local', 'python': sys.executable,
              'source_dir': str(Path(__file__).parents[1] / 'src'),
              'config_dir': str(tmp_path / 'private'), 'state_dir': str(tmp_path / 'state')}
    result = catalog.handle(message, target=target)
    assert result['imported'] is True and result['items'] == 1
    assert catalog.search('футболка', root=tmp_path / 'private')['returned'] == 1
    calls = []
    def timeout(args, **kwargs):
        calls.append(args)
        assert 'Example Футболка' not in ' '.join(args)
        raise subprocess.TimeoutExpired(args, 1)
    result = catalog.handle(message, target=target, runner=timeout)
    assert result['imported'] is None and result['error'] == 'SESSION_SYNC_OUTCOME_UNKNOWN'
    assert len(calls) == 1


def test_explicit_mcp_source_does_not_call_http(monkeypatch):
    from ozon_mcp import fashion_tools
    registered = {}
    class MCP:
        def tool(self, **kwargs):
            def register(f):
                registered[f.__name__] = f
                return f
            return register
    fashion_tools.register_tools(MCP())
    monkeypatch.setattr(catalog, 'search', lambda *args, **kwargs: {'source': 'explicit_browser_snapshot'})
    monkeypatch.setattr(fashion_tools.fashion, 'search', lambda *a, **k: pytest.fail('HTTP must not run'))
    assert registered['search_fashion_products']('lamoda', 'футболка', source='browser_snapshot')['source'] == 'explicit_browser_snapshot'
    with pytest.raises(Exception, match='PARAMETERS_UNSUPPORTED'):
        registered['search_fashion_products']('aliexpress', 'футболка', source='browser_snapshot')


def test_receipt_recovery_retains_expiry_and_does_not_modify_capture(tmp_path, monkeypatch):
    value = snapshot()
    catalog.import_snapshot(value, tmp_path)
    monkeypatch.setattr(catalog.time, 'time', lambda: value['captured_at'] + 601)
    path = tmp_path / 'contexts/home/lamoda-browser-catalog.json'
    original = path.read_bytes(), path.stat().st_mtime_ns
    receipt = catalog.lookup_receipt({'context_id': 'home', 'capture_id': value['capture_id']}, tmp_path)
    assert receipt['imported'] is True and receipt['capture_id'] == value['capture_id']
    assert receipt['captured_at'] == value['captured_at']
    assert receipt['valid_until'] == value['captured_at'] + 600 < time.time()
    assert 'query' not in receipt and 'items' in receipt and type(receipt['items']) is int
    assert (path.read_bytes(), path.stat().st_mtime_ns) == original
    with pytest.raises(StoreError, match='EXPIRED'):
        catalog.search('футболка', root=tmp_path)


@pytest.mark.parametrize('lookup', [
    {'context_id': '../outside', 'capture_id': str(uuid.uuid4())},
    {'context_id': 'home', 'capture_id': 'not-uuid'},
    {'context_id': 'home', 'capture_id': True},
    {'context_id': 'home', 'capture_id': str(uuid.uuid4()), 'snapshot': {}},
])
def test_receipt_recovery_rejects_invalid_identity(tmp_path, lookup):
    with pytest.raises(AccountError, match='RECEIPT_UNCONFIRMED'):
        catalog.lookup_receipt(lookup, tmp_path)
    assert not list(tmp_path.iterdir())


def test_receipt_recovery_never_adopts_another_capture_or_context(tmp_path):
    value = snapshot()
    catalog.import_snapshot(value, tmp_path)
    for context, capture_id in [('home', str(uuid.uuid4())), ('other', value['capture_id'])]:
        with pytest.raises(AccountError, match='RECEIPT_UNCONFIRMED'):
            catalog.lookup_receipt({'context_id': context, 'capture_id': capture_id}, tmp_path)


def test_native_receipt_uses_only_exact_read_receiver_and_correlated_identity(tmp_path):
    value = snapshot()
    root = tmp_path / 'private'
    catalog.import_snapshot(value, root)
    target = {'version': 1, 'transport': 'local', 'python': sys.executable,
              'source_dir': str(Path(__file__).parents[1] / 'src'),
              'config_dir': str(root), 'state_dir': str(tmp_path / 'state')}
    message = {'version': 1, 'operation': 'browser_catalog_receipt', 'request_id': str(uuid.uuid4()),
               'context_id': 'home', 'capture_id': value['capture_id']}
    calls = []
    def bounded(args, **kwargs):
        calls.append((args, kwargs))
        assert kwargs['timeout'] == 45
        assert json.loads(kwargs['input']) == {'version': 1, 'request_id': message['request_id'],
                                                'snapshot': {'context_id': 'home', 'capture_id': value['capture_id']}}
        assert catalog.RECEIPT_RECEIVER in args and catalog.RECEIVER not in args
        return subprocess.run(args, **kwargs)
    path = root / 'contexts/home/lamoda-browser-catalog.json'
    before = path.read_bytes(), path.stat().st_mtime_ns
    result = catalog.handle(message, target=target, runner=bounded)
    assert len(calls) == 1 and result['imported'] is True
    assert result['request_id'] == message['request_id'] and result['capture_id'] == value['capture_id']
    assert result['captured_at'] == value['captured_at'] and result['valid_until'] == value['captured_at'] + 600
    assert 'Example' not in json.dumps(result) and 'query' not in result
    assert (path.read_bytes(), path.stat().st_mtime_ns) == before
    message['capture_id'] = str(uuid.uuid4())
    missing = catalog.handle(message, target=target)
    assert missing['imported'] is False and missing['error'] == 'BROWSER_CATALOG_RECEIPT_UNCONFIRMED'


def test_native_receipt_failure_or_forged_reply_does_not_release_unknown(tmp_path):
    from types import SimpleNamespace
    value = snapshot()
    target = {'version': 1, 'transport': 'local', 'python': sys.executable,
              'source_dir': str(Path(__file__).parents[1] / 'src'),
              'config_dir': str(tmp_path / 'private'), 'state_dir': str(tmp_path / 'state')}
    message = {'version': 1, 'operation': 'browser_catalog_receipt', 'request_id': str(uuid.uuid4()),
               'context_id': 'home', 'capture_id': value['capture_id']}
    def timeout(*a, **k):
        raise subprocess.TimeoutExpired(a[0], 45)
    runners = [timeout]
    for change in [{'capture_id': str(uuid.uuid4())}, {'items': True}, {'live_verified': True},
                   {'valid_until': value['captured_at'] + 1200}, {'snapshot_sha256': 'private-token'},
                   {'query': 'private-query'}]:
        reply = {**catalog._receipt(value), **change}
        runners.append(lambda *a, reply=reply, **k: SimpleNamespace(returncode=0, stdout=json.dumps(reply).encode()))
    for runner in runners:
        result = catalog.handle(message, target=target, runner=runner)
        assert result['imported'] is False and result['error'] == 'BROWSER_CATALOG_RECEIPT_UNCONFIRMED'
        assert 'private' not in json.dumps(result)


def test_native_launcher_dispatches_browser_receipt_without_import(monkeypatch):
    import importlib.util
    script = Path(__file__).parents[1] / 'scripts/localcart-wb-native.py'
    spec = importlib.util.spec_from_file_location('native_catalog_receipt', script)
    native = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(native)
    message = {'operation': 'browser_catalog_receipt'}
    calls = []
    monkeypatch.setattr(catalog, 'handle', lambda m, **kw: calls.append((m, kw)) or {'receipt': True})
    assert native.handle(message, config_path='paired-config') == {'receipt': True}
    assert calls == [(message, {'config_path': 'paired-config'})]


def wb_snapshot(now=None):
    value = snapshot(now)
    value.update(store='wildberries', query='рубашка',
                 source_url='https://www.wildberries.ru/catalog/0/search.aspx?search=рубашка')
    value['items'] = [{'id': '506304244', 'name': 'Example Рубашка',
                       'url': 'https://www.wildberries.ru/catalog/506304244/detail.aspx',
                       'price_rub': '522.00',
                       'images': ['https://basket-27.wbbasket.ru/vol5063/part506304/506304244/images/c516x688/1.webp']}]
    return value


def test_wb_snapshot_store_query_identity_expiry_and_files_are_independent(tmp_path, monkeypatch):
    lamoda, wb = snapshot(), wb_snapshot()
    catalog.import_snapshot(lamoda, tmp_path)
    receipt = catalog.import_snapshot(wb, tmp_path)
    assert receipt['store'] == 'wildberries' and receipt['valid_until'] == wb['captured_at'] + 600
    result = catalog.search('РУБАШКА', root=tmp_path, store='wildberries')
    assert result['source'] == 'explicit_browser_snapshot' and result['store'] == 'wildberries'
    assert result['capture_id'] == wb['capture_id'] and result['captured_at'] == wb['captured_at']
    assert result['live_verified'] is False and result['authenticated_verified'] is False
    assert result['location']['address_verified'] is False
    assert result['items'][0]['availability']['for_delivery'] is None
    assert result['items'][0]['price']['amount'] == '522.00'
    assert result['items'][0]['images'] == wb['items'][0]['images']
    assert catalog.product('506304244', 'рубашка', root=tmp_path, store='wildberries')['id'] == '506304244'
    assert catalog.search('футболка', root=tmp_path)['capture_id'] == lamoda['capture_id']
    for store in ('wildberries', 'lamoda'):
        assert (tmp_path / f'contexts/home/{store}-browser-catalog.json').stat().st_mode & 0o777 == 0o600
    with pytest.raises(StoreError, match='QUERY_MISMATCH'):
        catalog.search('футболка', root=tmp_path, store='wildberries')
    with pytest.raises(AccountError, match='RECEIPT_UNCONFIRMED'):
        catalog.lookup_receipt({'context_id': 'home', 'capture_id': wb['capture_id']}, tmp_path)
    monkeypatch.setattr(catalog.time, 'time', lambda: wb['captured_at'] + 601)
    with pytest.raises(StoreError, match='EXPIRED'):
        catalog.search('рубашка', root=tmp_path, store='wildberries')
    historical = catalog.lookup_receipt({'context_id': 'home', 'capture_id': wb['capture_id']}, tmp_path, store='wildberries')
    assert historical['valid_until'] < time.time() and historical['store'] == 'wildberries'


@pytest.mark.parametrize('mutate', [
    lambda d: d.update(source_url='https://www.lamoda.ru/catalog/0/search.aspx?search=рубашка'),
    lambda d: d.update(source_url='https://www.wildberries.ru/catalog/0/search.aspx?search=рубашка&token=secret'),
    lambda d: d.update(source_url='https://www.wildberries.ru/catalog/0/search.aspx?search=рубашка&search=рубашка'),
    lambda d: d.update(source_url='https://www.wildberries.ru/catalog/0/search.aspx?search=футболка'),
    lambda d: d['items'][0].update(id='MP002XM12345'),
    lambda d: d['items'][0].update(id='https://www.wildberries.ru/catalog/506304244/detail.aspx'),
    lambda d: d['items'][0].update(url='https://www.lamoda.ru/p/mp002xm12345/'),
    lambda d: d['items'][0].update(url='https://www.wildberries.ru/catalog/99999999/detail.aspx'),
    lambda d: d['items'][0].update(images=['https://a.lmcdn.ru/x.jpg']),
    lambda d: d['items'][0].update(images=['https://basket-27.wbbasket.ru/x.webp?token=secret']),
    lambda d: d.update(cookies=[{'value': 'secret'}]),
])
def test_wb_snapshot_does_not_accept_cross_store_or_account_fields(mutate):
    value = wb_snapshot(); mutate(value)
    with pytest.raises(AccountError, match='BROWSER_CATALOG_INVALID'):
        catalog.normalize(value)


def test_wb_native_import_and_receipt_operations_are_store_bound(tmp_path):
    value = wb_snapshot()
    target = {'version': 1, 'transport': 'local', 'python': sys.executable,
              'source_dir': str(Path(__file__).parents[1] / 'src'),
              'config_dir': str(tmp_path / 'private'), 'state_dir': str(tmp_path / 'state')}
    message = {'version': 1, 'operation': 'import_browser_catalog', 'request_id': str(uuid.uuid4()),
               'context_id': 'home', 'snapshot': value}
    invalid = catalog.handle(message, target=target, runner=lambda *a, **k: pytest.fail('wrong store must not dispatch'))
    assert invalid['imported'] is False and invalid['error'] == 'BROWSER_CATALOG_INVALID'
    message['operation'] = 'import_wb_browser_catalog'
    imported = catalog.handle(message, target=target)
    assert imported['imported'] is True and imported['store'] == 'wildberries'
    lookup = {'version': 1, 'operation': 'wb_browser_catalog_receipt', 'request_id': str(uuid.uuid4()),
              'context_id': 'home', 'capture_id': value['capture_id']}
    receipt = catalog.handle(lookup, target=target)
    assert receipt['imported'] is True and receipt['snapshot_sha256'] == imported['snapshot_sha256']
    assert receipt['store'] == 'wildberries' and receipt['request_id'] == lookup['request_id']
    lookup['operation'] = 'browser_catalog_receipt'
    wrong_store = catalog.handle(lookup, target=target)
    assert wrong_store['imported'] is False and wrong_store['error'] == 'BROWSER_CATALOG_RECEIPT_UNCONFIRMED'
    assert not (tmp_path / 'private/contexts/home/lamoda-browser-catalog.json').exists()


def test_wb_explicit_mcp_snapshot_and_image_never_fall_back_to_http(tmp_path, monkeypatch):
    from ozon_mcp import fashion_tools, product_media
    value = wb_snapshot(); catalog.import_snapshot(value, tmp_path)
    monkeypatch.setattr(catalog, 'config_dir', lambda: tmp_path)
    calls = []
    def refuse(*args, **kwargs):
        calls.append(args)
        raise StoreError('HTTP_ONLY_BLOCKED')
    monkeypatch.setattr(fashion_tools.fashion, 'search', refuse)
    monkeypatch.setattr(fashion_tools.fashion, 'card', lambda *a, **k: pytest.fail('no product HTTP'))
    monkeypatch.setattr(product_media, 'load_images', lambda *a: ([{'data': '/9j/', 'index': 1, 'width': 1, 'height': 1}], []))
    registered = {}
    class MCP:
        def tool(self, **kwargs):
            def bind(fn): registered[fn.__name__] = fn; return fn
            return bind
    fashion_tools.register_tools(MCP())
    search = registered['search_fashion_products']
    result = search('wildberries', 'рубашка', source='browser_snapshot')
    assert result['capture_id'] == value['capture_id'] and not calls
    image = registered['view_product_images']('wildberries', '506304244', source='browser_snapshot', query='рубашка')
    assert image.structured_content['capture_id'] == value['capture_id'] and not calls
    with pytest.raises(Exception, match='QUERY_MISMATCH'):
        search('wildberries', 'футболка', source='browser_snapshot')
    with pytest.raises(Exception, match='PARAMETERS_UNSUPPORTED'):
        search('wildberries', 'рубашка', source='browser_snapshot', page=2)
    with pytest.raises(Exception, match='HTTP_ONLY_BLOCKED'):
        search('wildberries', 'рубашка')
    assert len(calls) == 1


def test_browser_wb_wallet_price_is_explicit_and_keeps_observed_photo_revision(tmp_path):
    value = wb_snapshot()
    value['items'][0].update(id='240385498', url='https://www.wildberries.ru/catalog/240385498/detail.aspx',
                             price_rub='388', price_basis='wb_wallet', images=[
        'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2'])
    receipt = catalog.import_snapshot(value, tmp_path)
    result = catalog.search('рубашка', root=tmp_path, store='wildberries')
    assert result['capture_id'] == receipt['capture_id']
    assert result['items'][0]['price'] == {'amount': '388', 'currency': 'RUB',
                                          'basis': 'browser_wb_wallet_displayed_not_checkout'}
    assert result['items'][0]['images'] == value['items'][0]['images']
    assert result['live_verified'] is False and result['items'][0]['availability']['for_delivery'] is None


@pytest.mark.parametrize('store,price,basis', [
    ('wildberries', None, 'wb_wallet'),
    ('wildberries', '388', 'regular'),
    ('wildberries', '388', None),
    ('wildberries', '388', ['wb_wallet']),
    ('lamoda', '388', 'wb_wallet'),
])
def test_browser_wallet_basis_requires_wb_nonnull_price_and_exact_label(store, price, basis):
    value = wb_snapshot() if store == 'wildberries' else snapshot()
    value['items'][0].update(price_rub=price, price_basis=basis)
    with pytest.raises(AccountError, match='BROWSER_CATALOG_INVALID'):
        catalog.normalize(value)

@pytest.mark.parametrize('store', ['lamoda', 'wildberries'])
@pytest.mark.parametrize('incognito', [False, True])
def test_fashion_profile_boolean_survives_import_receipt_and_exact_query_search(tmp_path, store, incognito):
    value = wb_snapshot() if store == 'wildberries' else snapshot()
    value['incognito'] = incognito
    receipt = catalog.import_snapshot(value, tmp_path)
    persisted = json.loads((tmp_path / 'contexts/home' / f'{store}-browser-catalog.json').read_text())
    assert persisted['incognito'] is incognito
    recovered = catalog.lookup_receipt({'context_id': 'home', 'capture_id': value['capture_id']}, tmp_path, store=store)
    assert recovered == receipt
    result = catalog.search(value['query'], root=tmp_path, store=store)
    assert result['capture_id'] == value['capture_id']
    assert result['valid_until'] == value['captured_at'] + catalog.TTL
    assert result['authenticated_verified'] is False


@pytest.mark.parametrize('value', [0, 1, None, 'false', 'true', [], {}])
def test_fashion_profile_requires_actual_boolean(value):
    data = snapshot(); data['incognito'] = value
    with pytest.raises(AccountError, match='BROWSER_CATALOG_INVALID'):
        catalog.normalize(data)


def test_receipt_survives_later_catalog_overwrite_without_retaining_products(tmp_path):
    first = snapshot(time.time() - 1)
    expected = catalog.import_snapshot(first, tmp_path)
    later = snapshot()
    catalog.import_snapshot(later, tmp_path)
    recovered = catalog.lookup_receipt({'context_id': 'home', 'capture_id': first['capture_id']}, tmp_path)
    assert recovered == expected
    assert catalog.search('футболка', root=tmp_path)['capture_id'] == later['capture_id']


def test_historical_capture_cannot_be_reused_with_changed_content(tmp_path):
    first = snapshot(time.time() - 1)
    catalog.import_snapshot(first, tmp_path)
    later = snapshot()
    catalog.import_snapshot(later, tmp_path)
    changed = copy.deepcopy(first)
    changed['captured_at'] = later['captured_at'] + 1
    with pytest.raises(AccountError, match='CAPTURE_CONFLICT'):
        catalog.import_snapshot(changed, tmp_path)
    with pytest.raises(AccountError, match='NEWER_CAPTURE'):
        catalog.import_snapshot(first, tmp_path)
    assert catalog.search('футболка', root=tmp_path)['capture_id'] == later['capture_id']


def test_receipt_history_is_bounded_private_metadata(tmp_path, monkeypatch):
    monkeypatch.setattr(catalog, 'MAX_RECEIPTS', 2)
    values = [snapshot(time.time() - 3 + index) for index in range(3)]
    for value in values:
        catalog.import_snapshot(value, tmp_path)
    history = tmp_path / 'contexts/home/lamoda-browser-catalog-receipts.json'
    raw = history.read_text()
    rows = json.loads(raw)['receipts']
    assert len(rows) == 2 and [r['capture_id'] for r in rows] == [v['capture_id'] for v in values[1:]]
    assert 'https' not in raw and 'футболка' not in raw and 'source_url' not in raw
    assert history.stat().st_mode & 0o777 == 0o600
    assert history.parent.stat().st_mode & 0o777 == 0o700
    with pytest.raises(AccountError, match='RECEIPT_UNCONFIRMED'):
        catalog.lookup_receipt({'context_id': 'home', 'capture_id': values[0]['capture_id']}, tmp_path)


def test_failed_snapshot_publication_cannot_create_receipt(tmp_path, monkeypatch):
    first = snapshot(time.time() - 1)
    expected = catalog.import_snapshot(first, tmp_path)
    later = snapshot()
    save = catalog.save_private
    def fail_snapshot(path, value):
        if path.name == 'lamoda-browser-catalog.json':
            raise OSError('synthetic publication failure')
        save(path, value)
    monkeypatch.setattr(catalog, 'save_private', fail_snapshot)
    with pytest.raises(OSError):
        catalog.import_snapshot(later, tmp_path)
    assert catalog.lookup_receipt({'context_id': 'home', 'capture_id': first['capture_id']}, tmp_path) == expected
    with pytest.raises(AccountError, match='RECEIPT_UNCONFIRMED'):
        catalog.lookup_receipt({'context_id': 'home', 'capture_id': later['capture_id']}, tmp_path)


def test_snapshot_directory_sync_precedes_receipt_and_failure_leaves_no_attestation(tmp_path, monkeypatch):
    value = snapshot()
    save = catalog.save_private
    events = []
    def track_save(path, data):
        events.append(path.name)
        save(path, data)
    def fail_sync(path):
        events.append('sync')
        raise OSError('synthetic durability failure')
    monkeypatch.setattr(catalog, 'save_private', track_save)
    monkeypatch.setattr(catalog, '_sync_directory', fail_sync)
    with pytest.raises(OSError):
        catalog.import_snapshot(value, tmp_path)
    assert events == ['lamoda-browser-catalog.json', 'sync']
    assert not (tmp_path / 'contexts/home/lamoda-browser-catalog-receipts.json').exists()
    # Even a visible rename is not confirmed while its durability remains unknown.
    with pytest.raises(AccountError, match='RECEIPT_UNCONFIRMED'):
        catalog.lookup_receipt({'context_id': 'home', 'capture_id': value['capture_id']}, tmp_path)


def test_history_write_failure_keeps_prior_receipt_and_can_reconcile_durable_current(tmp_path, monkeypatch):
    first = snapshot(time.time() - 1)
    expected = catalog.import_snapshot(first, tmp_path)
    later = snapshot()
    save = catalog.save_private
    def fail_history(path, value):
        if path.name.endswith('-receipts.json'):
            raise OSError('synthetic metadata failure')
        save(path, value)
    monkeypatch.setattr(catalog, 'save_private', fail_history)
    with pytest.raises(OSError):
        catalog.import_snapshot(later, tmp_path)
    assert catalog.lookup_receipt({'context_id': 'home', 'capture_id': first['capture_id']}, tmp_path) == expected
    assert catalog.lookup_receipt({'context_id': 'home', 'capture_id': later['capture_id']}, tmp_path) == catalog._receipt(later)


def test_receiver_permission_failure_after_publication_is_unknown_and_recoverable(tmp_path, monkeypatch):
    value = snapshot()
    root = tmp_path / 'private'
    base = root / 'contexts/home'
    path = base / 'lamoda-browser-catalog.json'
    synchronize = catalog._sync_directory

    def change_permissions_after_save(directory):
        synchronize(directory)
        if directory == base:
            directory.chmod(0o755)

    monkeypatch.setattr(catalog, '_sync_directory', change_permissions_after_save)
    try:
        result = catalog.receive_snapshot(json.dumps(value).encode(), root)
        assert json.loads(path.read_text()) == value
        assert not (base / 'lamoda-browser-catalog-receipts.json').exists()
        assert result == {'imported': None, 'error': 'SESSION_SYNC_OUTCOME_UNKNOWN'}
    finally:
        if base.exists():
            base.chmod(0o700)
        monkeypatch.setattr(catalog, '_sync_directory', synchronize)

    target = {'version': 1, 'transport': 'local', 'python': sys.executable,
              'source_dir': str(Path(__file__).parents[1] / 'src'),
              'config_dir': str(root), 'state_dir': str(tmp_path / 'state')}
    request = {'version': 1, 'operation': 'browser_catalog_receipt',
               'request_id': str(uuid.uuid4()), 'context_id': 'home', 'capture_id': value['capture_id']}
    before = path.read_bytes(), path.stat().st_mtime_ns
    recovered = catalog.handle(request, target=target)
    assert recovered['imported'] is True and recovered['capture_id'] == value['capture_id']
    assert recovered['captured_at'] == value['captured_at']
    assert recovered['valid_until'] == value['captured_at'] + 600
    assert recovered['snapshot_sha256'] == catalog._receipt(value)['snapshot_sha256']
    assert (path.read_bytes(), path.stat().st_mtime_ns) == before
    assert not (base / 'lamoda-browser-catalog-receipts.json').exists()


def test_receiver_permission_failure_before_publication_remains_confirmed_rejection(tmp_path):
    root = tmp_path / 'private'
    root.mkdir(mode=0o755)
    root.chmod(0o755)
    result = catalog.receive_snapshot(json.dumps(snapshot()).encode(), root)
    assert result == {'imported': False, 'error': 'BROWSER_CATALOG_IMPORT_REJECTED'}
    assert not (root / 'contexts').exists()


@pytest.mark.parametrize('unsafe', ['symlink', 'public', 'malformed'])
def test_unsafe_history_never_attests_or_allows_publication(tmp_path, unsafe):
    value = snapshot()
    catalog.import_snapshot(value, tmp_path)
    history = tmp_path / 'contexts/home/lamoda-browser-catalog-receipts.json'
    if unsafe == 'symlink':
        target = tmp_path / 'redirect.json'
        history.rename(target)
        history.symlink_to(target)
    elif unsafe == 'public':
        history.chmod(0o644)
    else:
        history.write_text('{"version":1,"receipts":[{"imported":true}]}')
    with pytest.raises(AccountError, match='RECEIPT_UNCONFIRMED'):
        catalog.lookup_receipt({'context_id': 'home', 'capture_id': value['capture_id']}, tmp_path)
    original = (history.parent / 'lamoda-browser-catalog.json').read_bytes()
    with pytest.raises(AccountError):
        catalog.import_snapshot(snapshot(), tmp_path)
    assert (history.parent / 'lamoda-browser-catalog.json').read_bytes() == original
