"""Synthetic responses only. No credentials, private addresses or live store calls."""
import json
import time
from http.cookiejar import CookieJar
from types import SimpleNamespace
import pytest
from ozon_mcp import fashion as f, store_gate as gate
from ozon_mcp.grocery import StoreError


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    gate._STATE.clear()
    monkeypatch.setattr(f.time, 'sleep', lambda _: None)
    yield
    gate._STATE.clear()


def private(p, data):
    p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps(data)); p.chmod(0o600)


def wb_product(sku=12345678):
    return {'id': sku, 'name': 'Тестовое пальто', 'brand': 'Example', 'pics': 3,
            'sizes': [{'name':'M', 'optionId': 1, 'price': {'product':123400, 'basic':200000}},
                      {'name':'L', 'optionId': 2, 'price': {'product':134500}}]}


def test_wb_price_belongs_to_size_and_not_address():
    p = f.wb_items({'products':[wb_product()]})[0]
    assert p['price'] is None
    assert [s['price']['amount'] for s in p['sizes']] == ['1234.00', '1345.00']
    assert p['availability']['for_delivery'] is None
    assert len(p['images']) == 3
    assert '/12345678/images/c516x688/1.webp' in p['images'][0]


def test_unknown_image_shard_does_not_probe_random_hosts():
    assert f.wb_images('9999999999', 9) == []
    assert f.wb_images('12345678', True) == []


@pytest.mark.parametrize('store,ref', [('wildberries','12345678'),('lamoda','MP002XM12345'),('aliexpress','1005001234567890')])
def test_product_identity(store, ref):
    assert f.product_id(store, f.product_url(store, ref) + '?affiliate=discard') == ref
    for bad in ('http://127.0.0.1/a', 'https://www.lamoda.ru.evil.test/p/MP002XM12345/', '//localhost/x', '../secret'):
        with pytest.raises(StoreError): f.product_id(store, bad)


@pytest.mark.parametrize('url', ['http://ir.ozone.ru/a.jpg','https://ir.ozone.ru.evil.test/a.jpg',
    'https://user@ir.ozone.ru/a.jpg','https://ir.ozone.ru:443/a.jpg','https://ir.ozone.ru/a.jpg?token=secret',
    'https://ir.ozone.ru/%2e%2e/a.jpg','https://127.0.0.1/a.jpg','file:///tmp/x'])
def test_image_url_denied(url):
    with pytest.raises(StoreError): f.image_url('ozon', url)


def test_no_default_destination_or_arbitrary_profile_fields(tmp_path):
    with pytest.raises(StoreError, match='WB_DEST_REQUIRED'): f.profile('wildberries','home',tmp_path)
    p = tmp_path/'contexts/home/wildberries-fashion.json'
    private(p, {'dest':'-123456'})
    assert f.profile('wildberries','home',tmp_path)[0]['dest'] == '-123456'
    private(p, {'dest':'-123456','url':'http://localhost'})
    with pytest.raises(StoreError, match='PROFILE_INVALID'): f.profile('wildberries','home',tmp_path)
    with pytest.raises(StoreError): f.profile('lamoda','../home',tmp_path)


def test_cookies_scoped_to_store_context_expiry(tmp_path):
    base = tmp_path/'contexts/home'; until=time.time()+1000
    d={'version':2,'store':'lamoda','context_id':'home','valid_until':until,'cookies':[
        {'name':'synthetic','value':'NOT_REAL','domain':'.lamoda.ru','path':'/', 'expires':until}]}
    p=base/'lamoda-cookies.json';private(p,d)
    assert len(f.cookies('lamoda','home',base))==1
    d['cookies'][0]['domain']='.aliexpress.ru';private(p,d)
    with pytest.raises(StoreError,match='DOMAIN_DENIED'):f.cookies('lamoda','home',base)
    d['cookies'][0]['domain']='.lamoda.ru';d['context_id']='work';private(p,d)
    with pytest.raises(StoreError,match='WRONG_CONTEXT'):f.cookies('lamoda','home',base)


def ld(store='lamoda'):
    return '<script type="application/ld+json">'+json.dumps({'@type':'Product','sku':'MP002XM12345',
       'url':'https://www.lamoda.ru/p/mp002xm12345/clothes-example/', 'name':'Пальто Example',
       'image':['https://a.lmcdn.ru/product.jpg'],'offers':{'price':'1234.50','priceCurrency':'RUB'}})+'</script>'


def test_ld_card_with_real_image_urls_and_nullable_delivery():
    p=f.html_items('lamoda',ld())[0]
    assert p['id']=='MP002XM12345' and p['price']['amount']=='1234.50'
    assert p['images']==['https://a.lmcdn.ru/product.jpg']
    assert p['url'].endswith('/clothes-example/')
    assert p['availability']['for_delivery'] is None


def test_empty_spa_is_not_empty_search():
    with pytest.raises(StoreError,match='SSR_DATA_UNAVAILABLE'):
        f.html_items('aliexpress','<html><script>window.__AER_DATA__={}</script></html>')


def test_unambiguous_html_tiles_keep_canonical_url():
    html='''<article><a href="/p/mp002xm12345/clothes-example/"><img alt="Пальто" src="https://a.lmcdn.ru/p.jpg"></a>
       <span class="price">1 299 ₽</span><span class="old-price">1 999 ₽</span></article>'''
    p=f.html_items('lamoda',html)[0]
    assert p['name']=='Пальто' and p['price'] is None
    assert p['url'].endswith('/clothes-example/')
    assert p['images']==['https://a.lmcdn.ru/p.jpg']


def test_different_products_are_never_joined_for_media():
    html='''<div><a href="/p/mp002xm12345/a/"><img alt="A" src="https://a.lmcdn.ru/a.jpg"></a>
                <a href="/p/mp002xm12346/b/"><img alt="B" src="https://a.lmcdn.ru/b.jpg"></a></div>'''
    with pytest.raises(StoreError,match='SSR_DATA_UNAVAILABLE'):f.html_items('lamoda',html)


class Fake:
    def __init__(self, status=200, data=None):
        self.code=status;self.data=data if data is not None else {'products':[wb_product()]}
        self.cookies=SimpleNamespace(jar=CookieJar());self.calls=[];self.closed=False
    def request(self, method, url, **kw):
        self.calls.append((method,url,kw))
        kw['content_callback'](json.dumps(self.data).encode())
        return SimpleNamespace(status_code=self.code,headers={'content-type':'application/json','retry-after':'1200'})
    def close(self): self.closed=True


def test_actual_reader_and_partial_search(tmp_path):
    private(tmp_path/'contexts/home/wildberries-fashion.json',{'dest':'-123456'})
    fake=Fake()
    r=f.search('wildberries','пальто','home',2,root=tmp_path,factory=lambda:fake)
    assert r['complete'] is False and r['pages_fetched']==1
    assert r['location']['address_verified'] is False
    assert 'dest=-123456' in fake.calls[0][1] and fake.closed
    assert fake.calls[0][2]['allow_redirects'] is False


def test_refusal_stops_next_tool_call_without_network(tmp_path):
    private(tmp_path/'contexts/home/wildberries-fashion.json',{'dest':'-123456'})
    fake=Fake(429)
    with pytest.raises(StoreError, match='HTTP_ONLY_BLOCKED'):
        f.search('wildberries','пальто',root=tmp_path,factory=lambda:fake)
    with pytest.raises(StoreError, match='STORE_COOLDOWN'):
        f.search('wildberries','пальто',root=tmp_path,factory=lambda:pytest.fail('must not open session'))
    assert len(fake.calls)==1 and fake.closed and gate.status('wildberries')['blocked']


def test_reader_body_cap(tmp_path):
    class Large(Fake):
        def request(self, method, url, **kw):
            kw['content_callback'](b'x'*(f.MAX_BODY+1))
            return SimpleNamespace(status_code=200,headers={})
    private(tmp_path/'contexts/home/wildberries-fashion.json',{'dest':'-123456'})
    with pytest.raises(StoreError, match='RESPONSE_TOO_LARGE'):
        f.search('wildberries','test',root=tmp_path,factory=Large)


def test_challenge_title_not_hidden_script_or_product_word():
    assert gate.is_challenge('<title>Пройдите проверку</title>')
    assert not gate.is_challenge('<title>Магазин</title><script src="captcha.js"></script>')
    assert not gate.is_challenge('<article>Книга captcha</article>')


def test_samokat_gate_is_shared_across_readers():
    gate.refuse('samokat','CHALLENGE')
    with pytest.raises(StoreError,match='STORE_COOLDOWN'):gate.check('samokat')
    gate.check('lamoda')
    assert gate.status('samokat')['retry_after_seconds']>0


def test_pacing_is_shared_across_tool_calls(tmp_path,monkeypatch):
    private(tmp_path/'contexts/home/wildberries-fashion.json',{'dest':'-123456'})
    clock={'t':100.0};delays=[]
    monkeypatch.setattr(f.time,'monotonic',lambda:clock['t'])
    def sleep(value): delays.append(value);clock['t']+=value
    monkeypatch.setattr(f.time,'sleep',sleep)
    for _ in range(2):f.search('wildberries','пальто',root=tmp_path,factory=Fake)
    assert delays==[0,2]


def test_refusal_diagnostics_keep_categories_not_payload_or_headers(tmp_path, monkeypatch):
    from ozon_mcp import diagnostics
    private(tmp_path/'contexts/home/wildberries-fashion.json', {'dest':'-123456'})
    fake = Fake(498, {'token':'PRIVATE_TOKEN', 'query':'PRIVATE_QUERY'})
    events = []
    monkeypatch.setattr(diagnostics, 'record', lambda event, **fields: events.append(dict(event=event, **fields)))
    with pytest.raises(StoreError, match='HTTP_ONLY_BLOCKED'):
        f.search('wildberries', 'PRIVATE_QUERY', root=tmp_path, factory=lambda:fake)
    refusal = next(row for row in events if row['event'] == 'response_refused')
    assert refusal['body_kind'] == 'json' and refusal['content_kind'] == 'json'
    assert refusal['status'] == 498 and refusal['body_bytes'] > 0
    assert refusal['auth_context_present'] is False
    assert 'PRIVATE' not in json.dumps(refusal)
    safe = diagnostics.sanitize_event(dict(refusal, timestamp_ms=123))
    assert safe['body_kind'] == 'json' and safe['status'] == 498
    assert 'PRIVATE' not in json.dumps(safe)


def test_observed_wb_product_picture_cache_revision_is_allowed_narrowly():
    url = 'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2'
    assert f.image_url('wildberries', url) == url
    assert f.images('wildberries', [url]) == [url]


@pytest.mark.parametrize('url', [
    'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?token=private',
    'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2&token=private',
    'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2&picsUpdate=3',
    'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=1234567',
    'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=-1',
    'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=',
    'https://basket-15.wbbasket.ru/other.webp?picsUpdate=2',
    'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.jpg?picsUpdate=2',
    'https://feedback-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2',
    'https://geobasket.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2',
    'https://basket-15.wbbasket.ru.evil.test/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2',
    'https://basket-15.wbbasket.ru:443/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2',
])
def test_wb_picture_revision_exception_rejects_other_routes_queries_and_origins(url):
    with pytest.raises(StoreError, match='IMAGE_DESTINATION_DENIED'):
        f.image_url('wildberries', url)
