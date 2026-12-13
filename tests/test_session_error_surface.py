"""Test tool surface/error routing with isolated transport and SDK doubles."""
import ast
import importlib.util
from pathlib import Path
import sys
import types
import pytest

ROOT = Path(__file__).parents[1] / 'src' / 'ozon_mcp'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


errors = load('_session_error_messages', ROOT / 'session_errors.py')


@pytest.mark.parametrize('code', list(errors._MESSAGES))
def test_error_codes_have_specific_recovery_without_reflecting_secret(code):
    message = errors.explain('wildberries', Exception(code + ': DO_NOT_ECHO_TOKEN'))
    assert message.startswith(code + ': ')
    assert 'DO_NOT_ECHO_TOKEN' not in message
    assert len(message) < 350


@pytest.mark.parametrize('code', ['HTTP_ONLY_BLOCKED', 'CHALLENGE_REQUIRED', 'HTTP_REQUEST_FAILED'])
def test_blocking_is_not_called_token_expiry(code):
    assert errors.explain('wildberries', Exception(code)) == code


def test_other_stores_unchanged():
    assert errors.explain('lamoda', Exception('SESSION_EXPIRED')) == 'SESSION_EXPIRED'


def test_status_and_business_tools_registered_in_source():
    tree = ast.parse((ROOT / 'fashion_tools.py').read_text())
    names = {n.name for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.decorator_list}
    assert names == {'get_fashion_status', 'search_fashion_products', 'get_fashion_product', 'view_product_images'}


@pytest.fixture
def tool_surface(monkeypatch):
    package = types.ModuleType('_localcart_ux_isolated')
    package.__path__ = []
    monkeypatch.setitem(sys.modules, package.__name__, package)
    for name in ('fashion', 'product_media', 'grocery', 'client'):
        m = types.ModuleType(package.__name__ + '.' + name)
        setattr(package, name, m)
        monkeypatch.setitem(sys.modules, m.__name__, m)
    package.grocery.StoreError = type('StoreError', (Exception,), {})
    package.client.OzonError = type('OzonError', (Exception,), {})
    monkeypatch.setitem(sys.modules, package.__name__ + '.session_errors', errors)
    package.session_errors = errors
    # The real SDK is integration-tested separately when installed; routing needs no network.
    for name in ('mcp', 'mcp.types', 'mcp.server', 'mcp.server.mcpserver', 'mcp.server.mcpserver.exceptions'):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    class Record:
        def __init__(self, **kwargs): self.__dict__.update(kwargs)
    for name in ('CallToolResult', 'ImageContent', 'TextContent', 'ToolAnnotations'):
        setattr(sys.modules['mcp.types'], name, Record)
    ToolError = type('ToolError', (Exception,), {})
    sys.modules['mcp.server.mcpserver.exceptions'].ToolError = ToolError
    module = load(package.__name__ + '.fashion_tools', ROOT / 'fashion_tools.py')
    class Surface:
        def __init__(self): self.tools = {}
        def tool(self, **kwargs):
            def register(fn): self.tools[fn.__name__] = fn; return fn
            return register
    surface = Surface(); module.register_tools(surface)
    return surface, package, ToolError


@pytest.mark.parametrize('tool,args,method', [
    ('search_fashion_products', ('wildberries', 'shirt'), 'search'),
    ('get_fashion_product', ('wildberries', '123'), 'card'),
    ('view_product_images', ('wildberries', '123'), 'card'),
])
@pytest.mark.parametrize('code', ['WB_SESSION_EXPIRED', 'WB_TOKEN_EXPIRED', 'SESSION_EXPIRED_OR_WRONG_CONTEXT'])
def test_each_business_tool_returns_session_failure(tool_surface, tool, args, method, code):
    surface, package, ToolError = tool_surface
    calls = []
    def fail(*args, **kwargs):
        calls.append(1)
        raise package.grocery.StoreError(code)
    setattr(package.fashion, method, fail)
    with pytest.raises(ToolError, match='^' + code + ':'):
        surface.tools[tool](*args)
    assert calls == [1]
    assert 'get_fashion_status' in surface.tools


def test_success_result_not_changed(tool_surface):
    surface, package, _ = tool_surface
    expected = {'items': [{'id': 'test'}], 'complete': False}
    package.fashion.search = lambda *a, **k: expected
    assert surface.tools['search_fashion_products']('wildberries', 'shirt') is expected
