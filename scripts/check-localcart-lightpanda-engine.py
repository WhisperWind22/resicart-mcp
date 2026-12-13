#!/usr/bin/env python3
"""Loopback-only regression for the pinned ResiCart Lightpanda engine patch.

Run as a non-root account: python check-localcart-lightpanda-engine.py /absolute/binary
No production cookies, merchant requests, Chrome or Playwright are used.
"""
import json,os,socket,subprocess,threading,time,sys,tempfile
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from curl_cffi.requests import Session
if len(sys.argv)!=2 or not os.path.isabs(sys.argv[1]):raise SystemExit('Expected an absolute Lightpanda binary path')
if os.geteuid()==0:raise SystemExit('Run the synthetic browser check as a non-root account')
home=tempfile.TemporaryDirectory(prefix='localcart-lp-engine-test-')
seen=[];paths=[]
class Handler(BaseHTTPRequestHandler):
 def do_GET(self):
  seen.append(self.headers.get('Cookie',''));paths.append(self.path)
  self.send_response(200);self.send_header('Content-Type','text/html');self.send_header('Set-Cookie','localcart_fixture=rotated; Path=/; HttpOnly; SameSite=Lax');
  if self.path=='/partitioned':self.send_header('Set-Cookie','partitioned_http_probe=must_not_escape; Secure; SameSite=None; Partitioned; Path=/')
  self.end_headers();self.wfile.write(b'<html><head><title>ResiCart partition fixture</title></head><body>fixture</body></html>' if self.path=='/partitioned' else b'<html><head><title>ResiCart fixture</title></head><body><p id="ok">fixture</p></body></html>')
 def log_message(self,*a):pass
http=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
with socket.socket() as sock:sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
env={'PATH':'/usr/bin:/bin','HOME':home.name,'LIGHTPANDA_DISABLE_TELEMETRY':'true','LIGHTPANDA_DISABLE_CORE_DUMP':'1'}
p=subprocess.Popen([sys.argv[1],'serve','--host','127.0.0.1','--port',str(port),'--disable-metrics'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env=env)
ws=None;client=Session(trust_env=False);seq=0;events=[]
try:
 for _ in range(30):
  try:ws=client.ws_connect('ws://127.0.0.1:'+str(port)+'/',timeout=3);break
  except Exception:
   if p.poll() is not None:raise RuntimeError('BROWSER_START_FAILED')
   time.sleep(.1)
 assert ws is not None
 def call(method,params=None,session=None):
  global seq
  seq+=1;payload={'id':seq,'method':method,'params':params or {}}
  if session:payload['sessionId']=session
  ws.send_json(payload)
  for _ in range(500):
   r=ws.recv_json()
   if r.get('method'):events.append(r)
   if r.get('id')==seq:
    if r.get('error'):raise RuntimeError(method+': '+json.dumps(r['error']))
    return r.get('result',{})
  raise RuntimeError('RESPONSE_LIMIT')
 context=call('Target.createBrowserContext')['browserContextId']
 target=call('Target.createTarget',{'url':'about:blank','browserContextId':context})['targetId']
 session=call('Target.attachToTarget',{'targetId':target,'flatten':True})['sessionId']
 call('Storage.setCookies',{'browserContextId':context,'cookies':[{'name':'localcart_fixture','value':'seeded','domain':'localhost','path':'/','httpOnly':True,'secure':False,'sameSite':'Lax'}]},session)
 initial=call('Storage.getCookies',{'browserContextId':context},session)['cookies'];assert any(c['name']=='localcart_fixture' and c['value']=='seeded' for c in initial)
 call('Network.enable',{},session)
 call('Page.navigate',{'url':'http://localhost:'+str(http.server_port)+'/'},session)
 for _ in range(30):
  result=call('Runtime.evaluate',{'expression':'document.title','returnByValue':True},session)
  if result.get('result',{}).get('value')=='ResiCart fixture':break
  time.sleep(.1)
 else:raise RuntimeError('NAVIGATION_NOT_COMPLETED')
 final=call('Storage.getCookies',{'browserContextId':context},session)['cookies'];assert any(c['name']=='localcart_fixture' and c['value']=='rotated' and c['httpOnly'] for c in final)
 assert any('localcart_fixture=seeded' in x for x in seen)
 captures=[e['params']['request']['headers'] for e in events if e.get('method')=='Network.requestWillBeSent' and e.get('params',{}).get('request',{}).get('url','').startswith('http://localhost:')]
 assert captures,'MISSING_CDP_REQUEST'
 actual=seen[0];recorded=next((v for k,v in captures[0].items() if k.lower()=='cookie'),None)
 assert recorded==actual,'CDP_COOKIE_HEADER_TRUNCATED'
 call('Runtime.evaluate',{'expression':"document.cookie='partitioned_probe=must_not_escape; Secure; SameSite=None; Partitioned; Path=/'",'returnByValue':True},session)
 after_js=call('Storage.getCookies',{'browserContextId':context},session)['cookies']
 assert not any(c['name']=='partitioned_probe' for c in after_js),'PARTITIONED_JS_SCOPE_DROPPED'
 result=call('Runtime.evaluate',{'expression':"(async()=>{try{await cookieStore.set({name:'partitioned_store_probe',value:'must_not_escape',partitioned:true,sameSite:'none'});return 'accepted'}catch(e){return 'rejected'}})()",'returnByValue':True,'awaitPromise':True},session)
 assert result.get('result',{}).get('value')=='rejected','PARTITIONED_COOKIESTORE_SCOPE_DROPPED'
 after_store=call('Storage.getCookies',{'browserContextId':context},session)['cookies']
 assert not any(c['name']=='partitioned_store_probe' for c in after_store),'PARTITIONED_COOKIESTORE_MUTATED_JAR'
 try:
  call('Storage.setCookies',{'browserContextId':context,'cookies':[{'name':'partitioned_cdp_probe','value':'must_not_escape','domain':'localhost','path':'/','secure':True,'partitionKey':{'topLevelSite':'https://localhost','hasCrossSiteAncestor':False}}]},session)
 except RuntimeError:pass
 else:raise AssertionError('PARTITIONED_CDP_SCOPE_DROPPED')
 call('Runtime.evaluate',{'expression':"document.cookie='ordinary_js_probe=updated; Path=/'",'returnByValue':True},session)
 ordinary=call('Storage.getCookies',{'browserContextId':context},session)['cookies']
 assert any(c['name']=='ordinary_js_probe' and c['value']=='updated' for c in ordinary),'ORDINARY_JS_COOKIE_BROKEN'
 result=call('Runtime.evaluate',{'expression':"(async()=>{try{await cookieStore.delete({name:'ordinary_js_probe',partitioned:true});return 'accepted'}catch(e){return 'rejected'}})()",'returnByValue':True,'awaitPromise':True},session)
 assert result.get('result',{}).get('value')=='rejected','PARTITIONED_COOKIESTORE_DELETE_NOT_REFUSED'
 preserved=call('Storage.getCookies',{'browserContextId':context},session)['cookies']
 assert any(c['name']=='ordinary_js_probe' and c['value']=='updated' for c in preserved),'PARTITIONED_DELETE_MUTATED_UNPARTITIONED'
 call('Page.navigate',{'url':'http://localhost:'+str(http.server_port)+'/partitioned'},session)
 for _ in range(20):
  head=call('Runtime.evaluate',{'expression':'document.title','returnByValue':True},session)
  if head.get('result',{}).get('value')=='ResiCart partition fixture':break
  time.sleep(.1)
 else:raise RuntimeError('PARTITION_NAVIGATION_NOT_COMPLETED')
 after_http=call('Storage.getCookies',{'browserContextId':context},session)['cookies']
 assert not any(c['name']=='partitioned_http_probe' for c in after_http),'PARTITIONED_HTTP_SCOPE_DROPPED'
 call('Target.disposeBrowserContext',{'browserContextId':context})
 print(json.dumps({'engine':'Lightpanda custom engine regression','driver':'direct CDP via existing curl_cffi; no Playwright','loopback_only':True,'cookie_seed':'PASS','cookie_http_rotation':'PASS','javascript_dom':'PASS','context_disposal':'PASS','cdp_request_cookie_exact':'PASS','partitioned_js_cookie_refused':'PASS','partitioned_cookie_store_refused':'PASS','partitioned_cdp_seed_refused':'PASS','ordinary_js_cookie':'PASS','partitioned_http_cookie_refused':'PASS','partitioned_delete_preserves_unpartitioned':'PASS'}))
finally:
 if ws:
  try:ws.close()
  except Exception:pass
 client.close();p.terminate()
 try:p.wait(timeout=3)
 except subprocess.TimeoutExpired:p.kill();p.wait(timeout=3)
 http.shutdown();http.server_close();thread.join(timeout=3)
 home.cleanup()
 print(json.dumps({'child_reaped':p.poll() is not None,'http_stopped':not thread.is_alive()}))
