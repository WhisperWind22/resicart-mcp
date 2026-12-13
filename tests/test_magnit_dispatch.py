"""Registered MCP routing; native catalogue must not reach generic page readers."""
import pytest
from ozon_mcp import addressed, magnit_native


class Capture:
    def __init__(self): self.tools = {}
    def tool(self, **kwargs):
        def register(fn): self.tools[fn.__name__] = fn; return fn
        return register


def test_native_magnit_dispatch_and_unsupported_parameters(monkeypatch):
    app=Capture();addressed.register_tools(app)
    monkeypatch.setattr(magnit_native,'enabled',lambda context:True)
    calls=[]
    monkeypatch.setattr(magnit_native,'search',lambda *a,**k:calls.append((a,k)) or {'source':'native'})
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('no generic fallback'))
    address='Санкт-Петербург, Тестовая улица, 10'
    assert app.tools['search_addressed_products']('magnit','молоко',available_only=False,delivery_address=address)=={'source':'native'}
    assert calls==[(('молоко','home',20),{'available_only':False,'delivery_address':address})]
    for params in ({'page':2},{'offset':1},{'delivery_max_minutes':30},{'lavka_format':'nearby'}):
        with pytest.raises(Exception,match='UNSUPPORTED_STORE_PARAMETERS'):
            app.tools['search_addressed_products']('magnit','молоко',**params)
    assert len(calls)==1


def test_native_magnit_check_dispatch(monkeypatch):
    app=Capture();addressed.register_tools(app)
    monkeypatch.setattr(magnit_native,'enabled',lambda context:True)
    monkeypatch.setattr(magnit_native,'check',lambda context:{'source':'native','context_id':context})
    monkeypatch.setattr(addressed.catalog,'query_catalog',lambda *a,**k:pytest.fail('no generic fallback'))
    assert app.tools['check_delivery_context']('magnit')=={'source':'native','context_id':'home'}
