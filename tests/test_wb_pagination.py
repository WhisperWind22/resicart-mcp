"""WB continuation uses raw upstream page positions, never a fabricated destination."""
import json
from urllib.parse import parse_qs, urlsplit
import pytest
from ozon_mcp import fashion as f, store_gate
from ozon_mcp.grocery import StoreError
from test_fashion import Fake, wb_product, private

@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    store_gate._STATE.clear()
    monkeypatch.setattr(f.time, 'sleep', lambda _: None)
    yield
    store_gate._STATE.clear()

def setup(tmp_path):
    private(tmp_path/'contexts/home/wildberries-fashion.json', {'dest':'-123456'})

def test_wb_returns_up_to_100_and_keeps_next_page(tmp_path):
    setup(tmp_path)
    fake=Fake(data={'products':[wb_product(12345000+i) for i in range(100)]})
    result=f.search('wildberries','пальто',limit=100,root=tmp_path,factory=lambda:fake)
    assert result['returned']==100 and len(result['items'])==100
    assert (result['next_page'],result['next_offset'])==(2,0)
    assert result['complete'] is False
    assert result['location']['address_verified'] is False

def test_cursor_retains_unconsumed_results_and_passes_page_upstream(tmp_path):
    setup(tmp_path)
    fake=Fake(data={'products':[wb_product(12345000+i) for i in range(7)]})
    result=f.search('wildberries','пальто',limit=3,page=4,offset=2,root=tmp_path,factory=lambda:fake)
    assert [x['id'] for x in result['items']]==['12345002','12345003','12345004']
    assert (result['next_page'],result['next_offset'])==(4,5)
    params=parse_qs(urlsplit(fake.calls[0][1]).query)
    assert params['page']==['4'] and params['dest']==['-123456']

def test_empty_page_and_page_cap_do_not_create_invalid_cursor(tmp_path):
    setup(tmp_path)
    for rows,page in [([],1),([wb_product()],1000)]:
        result=f.search('wildberries','пальто',page=page,root=tmp_path,factory=lambda:Fake(data={'products':rows}))
        assert result['next_page'] is None and result['next_offset'] is None

@pytest.mark.parametrize('args',[{'limit':101},{'page':True},{'page':0},{'page':1001},{'offset':-1},{'offset':100}])
def test_invalid_cursor_does_not_open_session(args):
    with pytest.raises(StoreError,match='INVALID_QUERY'):
        f.search('wildberries','пальто',factory=lambda:pytest.fail('network forbidden'),**args)


def test_oversized_upstream_page_is_not_silently_truncated(tmp_path):
    setup(tmp_path)
    fake=Fake(data={'products':[wb_product(12345000+i) for i in range(101)]})
    with pytest.raises(StoreError, match='WB_SCHEMA_CHANGED'):
        f.search('wildberries','пальто',limit=100,root=tmp_path,factory=lambda:fake)


def test_wb_search_uses_observed_primary_endpoint_without_personal_service_params(tmp_path):
    setup(tmp_path)
    fake=Fake()
    f.search('wildberries','футболка & dest=other',root=tmp_path,factory=lambda:fake)
    u=urlsplit(fake.calls[0][1]);params=parse_qs(u.query)
    assert u.scheme=='https' and u.netloc=='www.wildberries.ru'
    assert u.path=='/__internal/u-search/exactmatch/ru/common/v18/search'
    assert params['query']==['футболка & dest=other']
    assert params['lang']==['ru'] and params['dest']==['-123456']
    assert not set(params) & {'lb','ldg','loyalty','uclusters','uf','mdg'}
