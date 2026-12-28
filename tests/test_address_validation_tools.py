"""MCP address recovery never turns suggestions into a product search or default."""
import pytest
from ozon_mcp import addressed, lavka_native, lavka_results

class MCP:
    def __init__(self): self.tools = {}
    def tool(self, **kwargs):
        def register(fn):
            self.tools[fn.__name__] = fn
            return fn
        return register

@pytest.fixture
def tools(monkeypatch):
    monkeypatch.setenv('OZON_EXPECT_CITY', 'Санкт-Петербург')
    monkeypatch.setenv('LAVKA_DEFAULT_ADDRESS', 'Санкт-Петербург, Тестовый проспект, 10 корпус 2')
    m = MCP()
    addressed.register_tools(m)
    return m.tools


def test_validation_does_not_substitute_default_for_explicit_house(tools, monkeypatch):
    calls = []
    expected = {'status': 'ambiguous', 'exact_verified': False, 'delivery_verified': False}
    def validate(address, fmt):
        calls.append((address, fmt))
        return expected
    monkeypatch.setattr(lavka_native, 'validate_address', validate)
    result = tools['validate_delivery_address']('lavka', 'Тестовый проспект, 10')
    assert result == expected
    assert calls == [('Санкт-Петербург, Тестовый проспект, 10', 'large')]


def test_search_returns_confirmation_without_retry_or_empty_catalogue(tools, monkeypatch):
    calls = []
    suggestions = ['Санкт-Петербург, Тестовый проспект, 10 корпус 2']
    def search(*args, **kwargs):
        calls.append(kwargs)
        raise lavka_native.AddressNotExact(suggestions, 'ambiguous')
    monkeypatch.setattr(lavka_results, 'search', search)
    result = tools['search_addressed_products']('lavka', 'молоко', delivery_address='Тестовый проспект, 10')
    assert len(calls) == 1
    assert result['status'] == 'address_requires_confirmation'
    assert result['candidates'] == suggestions
    assert result['requested_address'] == 'Санкт-Петербург, Тестовый проспект, 10'
    assert not result['search_performed'] and not result['delivery_verified']
    assert result['requires_confirmation'] and 'items' not in result


@pytest.mark.parametrize('ids,expected', [(['other'], None), (['sku', 'sku'], None), (['sku'], False)])
def test_addressed_sku_never_substitutes_a_neighbour_or_duplicate(tools, monkeypatch, ids, expected):
    def search(query, **options):
        assert options['available_only'] is False and options['delivery_address'] == 'Тестовый проспект, 10'
        return {'live_verified': True, 'fetched_at': 'date', 'search_scope': 'first_page',
                'items': [{'id': value, 'availability': {'for_delivery': value == 'other'}} for value in ids]}
    monkeypatch.setattr(lavka_results, 'search', search)
    result = tools['check_addressed_sku']('lavka', 'молоко', 'sku', 'Тестовый проспект, 10')
    assert result['for_delivery'] is expected
    assert result['stock_verified'] is (expected is not None)


def test_ozon_rejects_lavka_specific_parameter_before_network(tools, monkeypatch):
    from mcp.server.mcpserver.exceptions import ToolError
    with pytest.raises(ToolError, match='UNSUPPORTED_STORE_PARAMETERS'):
        tools['validate_delivery_address']('ozon', 'Тестовая улица, 10', lavka_format='nearby')
