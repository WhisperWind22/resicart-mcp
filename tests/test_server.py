import anyio
from ozon_mcp import server

TOOLS = {"search_products", "get_search_filters", "get_product", "get_reviews", "compare_products",
         "get_ozon_delivery_selection", "search_vkusvill_catalog", "get_vkusvill_product"}


def _tools():
    return {t.name: t for t in anyio.run(server.mcp.list_tools)}


def test_tools_are_registered_read_only():
    tools = _tools()
    assert set(tools) == TOOLS | {"set_ozon_courier_address"}
    assert tools["set_ozon_courier_address"].annotations.read_only_hint is False
    for name in TOOLS:
        tool = tools[name]
        assert tool.annotations.read_only_hint is True
        assert tool.description


def test_search_options_are_enumerated():
    props = _tools()["search_products"].input_schema["properties"]
    assert set(props["sort"]["enum"]) == {"popular", "price_asc", "price_desc", "rating", "newest", "discount"}
    assert {"page", "price_min", "price_max", "limit", "auto_category"} <= set(props)
    assert {"filters", "lactose_free", "sugar_free", "rating_min"} <= set(props)
    assert props["lactose_free"]["default"] is False
    assert props["sugar_free"]["default"] is False


def test_address_selection_can_restore_saved_target_without_retyping():
    tool = _tools()["set_ozon_courier_address"]
    assert "address" not in tool.input_schema.get("required", [])
    assert tool.input_schema["properties"]["address"]["default"] is None


def test_restore_uses_saved_override_then_server_default(monkeypatch):
    from types import SimpleNamespace
    from ozon_mcp import address_switch, courier_keeper
    monkeypatch.setattr(courier_keeper, 'policy', lambda state: None)
    monkeypatch.setattr(courier_keeper, 'configure', lambda *args, **kwargs: False)
    monkeypatch.setenv('OZON_EXPECT_ADDRESS', 'Тестовая улица, 10')
    monkeypatch.setattr(server, 'client', lambda: 'fake-client')
    monkeypatch.setattr(address_switch, 'switch', lambda client, address, state: {'address': address})
    monkeypatch.setattr(server.address_state, 'current', lambda: SimpleNamespace(document=None))
    assert server.set_ozon_courier_address.__wrapped__()['address'] == 'Тестовая улица, 10'
    monkeypatch.setattr(server.address_state, 'current', lambda: SimpleNamespace(document={'address': 'Другая улица, 20'}))
    assert server.set_ozon_courier_address.__wrapped__()['address'] == 'Другая улица, 20'
    assert server.set_ozon_courier_address.__wrapped__('Новая улица, 30')['address'] == 'Новая улица, 30'


def test_keeper_off_is_local_even_when_address_mutation_is_pending(monkeypatch):
    from types import SimpleNamespace
    from ozon_mcp import courier_keeper
    state = SimpleNamespace(document={'status': 'pending'})
    monkeypatch.setattr(server.address_state, 'current', lambda: state)
    monkeypatch.setattr(courier_keeper, 'policy', lambda _: {'enabled': True, 'address': 'Тестовая улица, 10'})
    changes = []
    monkeypatch.setattr(courier_keeper, 'configure', lambda *args: changes.append(args))
    monkeypatch.setattr(server, 'client', lambda: (_ for _ in ()).throw(AssertionError('no HTTP client on disable')))
    result = server.set_ozon_courier_address.__wrapped__(keep_after_refresh=False)
    assert result['keep_after_refresh'] is False and result['scope'] == 'local_keeper_policy_only'
    assert changes == [(state, 'Тестовая улица, 10', False)]
    assert state.document['status'] == 'pending'


def test_keeper_persists_verified_full_address_for_street_only_input(monkeypatch):
    from types import SimpleNamespace
    from ozon_mcp import courier_keeper, address_switch
    state = SimpleNamespace(document=None)
    full = 'Россия, Санкт-Петербург, Тестовая улица, 10'
    monkeypatch.setattr(server.address_state, 'current', lambda: state)
    monkeypatch.setattr(server, 'client', lambda: 'fixture-client')
    monkeypatch.setattr(courier_keeper, 'policy', lambda _: None)
    monkeypatch.setattr(address_switch, 'switch', lambda *args: {'address': full})
    stored = []
    monkeypatch.setattr(courier_keeper, 'configure', lambda *args, **kwargs: stored.append(args) or True)
    server.set_ozon_courier_address.__wrapped__('Тестовая улица, 10', keep_after_refresh=True)
    assert stored == [(state, full, True)]


def test_public_keeper_off_skips_cookie_validation_wrapper(monkeypatch):
    from ozon_mcp import courier_keeper
    monkeypatch.setattr(server, 'ozon_operation', lambda **kw: (_ for _ in ()).throw(AssertionError('must not read cookies')))
    monkeypatch.setattr(courier_keeper, 'disable', lambda: {'keep_after_refresh': False})
    result = server.set_ozon_courier_address(keep_after_refresh=False)
    assert result.structured_content['keep_after_refresh'] is False


def test_street_only_restore_honors_existing_pinned_entry_and_hides_id(monkeypatch):
    from types import SimpleNamespace
    from ozon_mcp import courier_keeper, address_switch
    monkeypatch.setenv('OZON_EXPECT_CITY', 'Санкт-Петербург')
    full = 'Санкт-Петербург, Тестовая улица, 10'
    state = SimpleNamespace(document=None)
    monkeypatch.setattr(server.address_state, 'current', lambda: state)
    monkeypatch.setattr(server, 'client', lambda: 'fixture-client')
    monkeypatch.setattr(courier_keeper, 'policy', lambda _: {'enabled': True, 'address': full, 'entry_id': 'fixture-entry'})
    calls = []
    def switch(*args, **kwargs):
        calls.append(kwargs)
        return {'address': full, '_selected_address_book_id': 'fixture-entry'}
    monkeypatch.setattr(address_switch, 'switch', switch)
    monkeypatch.setattr(courier_keeper, 'configure', lambda *args, **kwargs: True)
    result = server.set_ozon_courier_address.__wrapped__('Тестовая улица, 10')
    assert calls == [{'address_book_id': 'fixture-entry'}]
    assert '_selected_address_book_id' not in result


def test_filter_discovery_schema_is_bounded():
    props = _tools()["get_search_filters"].input_schema["properties"]
    assert {"query", "auto_category", "expand", "option_query"} <= set(props)
    assert props["expand"]["anyOf"][0]["maxItems"] == 2


def test_review_options_are_enumerated():
    props = _tools()["get_reviews"].input_schema["properties"]
    assert set(props["sort"]["enum"]) == {"helpful", "worst", "best"}
    assert set(props["scope"]["enum"]) == {"sku", "line"}


def test_product_accepts_sku_or_url():
    assert server._sku("1837133915") == 1837133915
    assert server._sku("https://www.ozon.ru/product/fiskars-x18-1069103-1837133915/?at=1") == 1837133915


def test_anticipated_errors_reach_the_agent():
    import pytest
    from mcp.server.mcpserver.exceptions import ToolError

    with pytest.raises(ToolError, match="Not an Ozon SKU"):
        server.get_product(product="not a sku")
