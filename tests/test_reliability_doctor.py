import base64
import importlib.util
import io
import json
from pathlib import Path
import sys

import pytest

SCRIPT=Path(__file__).parents[1]/'scripts/localcart-doctor.py'
spec=importlib.util.spec_from_file_location('localcart_diagnostic_test',SCRIPT)
d=importlib.util.module_from_spec(spec);spec.loader.exec_module(d)


def fake(tmp_path, scenario):
    path=tmp_path/'fake_mcp.py'
    path.write_text('''import sys,json,time,os
scenario=sys.argv[1]
if scenario=='noise':
 print('private accidental log',flush=True);sys.exit(0)
if scenario=='hang': time.sleep(15)
if scenario=='closed': sys.exit(1)
for line in sys.stdin:
 q=json.loads(line)
 if 'id' not in q: continue
 method=q['method'];r={}
 if method=='initialize':
  r={'protocolVersion':'2025-06-18','capabilities':{'tools':{}},'serverInfo':{'name':'fixture','version':'1'}}
 elif method=='tools/list':
  names=['search_fashion_products','get_fashion_product','view_product_images']
  if scenario=='missing': names=names[:1]
  r={'tools':[{'name':x,'inputSchema':{'type':'object'}} for x in names]}
  if scenario=='cursor': r['nextCursor']='same'
 elif method=='tools/call':
  name=q['params']['name']
  if name=='get_fashion_status':
   raise AssertionError('Diagnostic status tool must not be called')
  if scenario=='expired':
   r={'isError':True,'content':[{'type':'text','text':'WB_SESSION_EXPIRED: refresh in extension'}]}
  elif scenario=='blocked':
   r={'isError':True,'content':[{'type':'text','text':'HTTP_ONLY_BLOCKED: raw SECRET_ACCOUNT_ADDRESS'}]}
  elif scenario=='unknown_error':
   r={'isError':True,'content':[{'type':'text','text':'SECRET_RAW_TOKEN'}]}
  else:r={'structuredContent':{'items':[]},'content':[{'type':'text','text':'SECRET_ITEM'}]}
 print(json.dumps({'jsonrpc':'2.0','id':q['id'],'result':r}),flush=True)
''')
    return [sys.executable,str(path),scenario]


def test_initialize_and_tools_without_any_live_call(tmp_path):
    r=d.diagnose(fake(tmp_path,'ok'),timeout=3)
    assert r['ok'] and r['tool_count']==3 and len(r['schema_sha256'])==64
    assert [s['stage'] for s in r['stages']]==['initialize','tools_list']
    assert not r['live_requested']


@pytest.mark.parametrize('scenario,error,stage',[
 ('noise','MCP_INVALID_STDOUT','initialize'),('closed','MCP_PROCESS_CLOSED','initialize'),
 ('hang','MCP_TIMEOUT','initialize'),('cursor','TOOLS_CURSOR_INVALID','tools_list'),
 ('expired','WB_SESSION_EXPIRED','search'),('blocked','HTTP_ONLY_BLOCKED','search'),
 ('unknown_error','MCP_TOOL_ERROR','search')])
def test_layered_errors_without_leaking_contents(tmp_path,scenario,error,stage):
    r=d.diagnose(fake(tmp_path,scenario),timeout=.3 if scenario=='hang' else 3,live=True)
    assert not r['ok'] and r['error']==error and r['failed_stage']==stage
    assert 'SECRET' not in json.dumps(r) and 'private accidental log' not in json.dumps(r)


def test_missing_tool_is_distinct_from_transport_error(tmp_path):
    r=d.diagnose(fake(tmp_path,'missing'),timeout=3,expected={'view_product_images'})
    assert r['error']=='TOOLS_MISSING' and r['missing_tools']==['view_product_images']


def test_url_is_not_an_image(tmp_path):
    pytest.importorskip('PIL', reason='vision extra is optional')
    r=d.diagnose(fake(tmp_path,'ok'),timeout=3,live=True,product='12345',images=True)
    assert r['error']=='IMAGE_CONTENT_MISSING' and r['failed_stage']=='image'


def test_actual_jpeg_decoding_not_base64_presence():
    Image = pytest.importorskip("PIL.Image")
    b=io.BytesIO();Image.new('RGB',(16,20)).save(b,format='JPEG')
    result={'content':[{'type':'image','mimeType':'image/jpeg','data':base64.b64encode(b.getvalue()).decode()}]}
    r=d.check_images(result)
    assert r['images_decoded']==1 and r['images'][0]['width']==16
    assert r['model_vision_verified'] is False
    result['content'][0]['data']=base64.b64encode(b'not a jpeg').decode()
    with pytest.raises(d.Failure,match='DECODE_FAILED'):d.check_images(result)


def test_no_shell_interpolation(tmp_path):
    r=d.diagnose([str(tmp_path/'missing; echo secret')],timeout=1)
    assert r['error']=='LOCAL_DIAGNOSTIC_FAILURE' and r['failed_stage']=='launch'


def test_live_search_does_not_need_diagnostic_tool(tmp_path):
    r=d.diagnose(fake(tmp_path,'ok'),timeout=3,live=True)
    assert r['ok'] and 'get_fashion_status' not in r['tools']
    assert [s['stage'] for s in r['stages']]==['initialize','tools_list','search']
