import copy
import json
from pathlib import Path
import pytest
from ozon_mcp.accounts.core import AccountError
from test_account_offline_core import service
from test_account_core import history


def module():
    import importlib
    assert (Path(__file__).parents[1]/'src/ozon_mcp/accounts/history_io.py').exists(),'history IO missing'
    return importlib.import_module('ozon_mcp.accounts.history_io')


def test_full_export_roundtrip_more_than_100_rows(tmp_path):
    io=module();s,_=service(tmp_path)
    s.import_history([history(oid=str(i)) for i in range(245)],source='store_api')
    output=tmp_path/'export'/'history.json'
    result=io.export_file(s,output)
    assert result['exported']==245 and result['complete'] is False
    assert output.stat().st_mode&0o777==0o600
    document=json.loads(output.read_text());rows=io.import_document(document,'lavka')
    assert len(rows)==245 and all(set(r)==set(history()) for r in rows)
    target,_=service(tmp_path/'target');target.import_history(rows,source='operator_export')
    assert target.purchase_summary()['received_lines']==245
    with pytest.raises(AccountError,match='EXPORT_ALREADY_EXISTS'):io.export_file(s,output)


def test_export_cannot_leak_cookie_or_change_store(tmp_path):
    io=module();s,_=service(tmp_path);s.import_history([history()],source='operator_export')
    output=tmp_path/'e'/'history.json';io.export_file(s,output)
    d=json.loads(output.read_text())
    with pytest.raises(AccountError,match='HISTORY_STORE_MISMATCH'):io.import_document(d,'ozon')
    d['items'][0]['cookie']='private'
    with pytest.raises(AccountError):io.import_document(d,'lavka')
    assert 'generation' not in output.read_text() and 'session' not in output.read_text()


def test_no_partial_file_if_export_exceeds_cap(tmp_path):
    io=module();s,_=service(tmp_path);s.import_history([history()],source='operator_export')
    path=tmp_path/'export'/'small.json'
    with pytest.raises(AccountError,match='EXPORT_SIZE_LIMIT'):io.export_file(s,path,max_bytes=20)
    assert not path.exists() and not list(path.parent.iterdir())


def test_local_history_link_needs_tty(tmp_path,monkeypatch):
    from ozon_mcp.accounts import cli
    assert hasattr(cli,'carry_history_local'),'interactive history link missing'
    monkeypatch.setattr(cli.sys.stdin,'isatty',lambda:False)
    with pytest.raises(AccountError,match='INTERACTIVE_APPROVAL_REQUIRED'):cli.carry_history_local(None,'a'*64)


def test_reconcile_needs_tty_and_never_appears_as_mcp_tool(tmp_path,monkeypatch):
    from ozon_mcp.accounts import cli
    assert hasattr(cli,'resolve_local'),'local recovery missing'
    monkeypatch.setattr(cli.sys.stdin,'isatty',lambda:False)
    with pytest.raises(AccountError,match='INTERACTIVE_APPROVAL_REQUIRED'):cli.resolve_local(None,'cart','0'*32,'observed')


def test_summary_counts_orders_not_split_shipments(tmp_path):
    s,_=service(tmp_path);a=history();b={**a,'line_id':'second-shipment'}
    s.import_history([a,b],source='store_api')
    summary=s.purchase_summary()
    assert summary['received_lines']==2 and summary['products'][0]['purchase_count']==1
