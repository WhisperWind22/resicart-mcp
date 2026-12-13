import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {captureLentaSession,captureLentaCatalog,createLentaPairer,LENTA_HEADERS,lentaSearchDriver,lentaErrorKind} from '../extensions/wb-session-capture/lenta-auto.mjs';
const URL='https://lenta.com/api-gateway/v1/catalog/items',UA='Fixture Chrome';
const head=()=>Object.fromEntries([...LENTA_HEADERS.map(k=>[k,['x-organization-id','x-device-brand','x-device-name'].includes(k)?'':k==='sessiontoken'?'SYNTHETIC_PRIVATE_TOKEN':'fixture']),['user-agent',UA]]);
const events=(time=Date.now())=>[
 ['Network.requestWillBeSent',{requestId:'r',wallTime:time/1000,request:{method:'POST',url:URL,postData:JSON.stringify({query:'хлеб',filters:{checkbox:[],multicheckbox:[],range:[]},sort:{type:'popular',order:'desc'},limit:40,offset:0}),headers:head()}}],
 ['Network.requestWillBeSentExtraInfo',{requestId:'r',headers:head()}],
 ['Network.responseReceived',{requestId:'r',response:{url:URL,status:200,mimeType:'application/json'}}],
 ['Network.loadingFinished',{requestId:'r',encodedDataLength:23}]
];
test('matched POST has original clock and only exact sixteen exported headers',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1});for(const e of events(t))p.feed(...e);
 const r=p.take();assert.equal(r.proof.captured_at,t/1000);assert.deepEqual(Object.keys(r.proof.headers),LENTA_HEADERS);
 assert.equal(r.proof.headers.sessiontoken,'SYNTHETIC_PRIVATE_TOKEN');assert.equal(r.userAgent,UA);assert.equal(p.take(),null);
});
test('unclassified ExtraInfo and foreign account/cart/SSO requests never read header values',()=>{
 const p=createLentaPairer();let reads=0;
 const early={requestId:'early'};Object.defineProperty(early,'headers',{get(){reads++;throw Error('PRIVATE');}});p.feed('Network.requestWillBeSentExtraInfo',early);
 for(const path of ['/api-gateway/v1/sessionGet','/api-gateway/v1/cartLookup','/account/','/analytics/']){
  const request={method:'POST',url:'https://lenta.com'+path};Object.defineProperty(request,'headers',{get(){reads++;throw Error('PRIVATE');}});
  p.feed('Network.requestWillBeSent',{requestId:path,wallTime:Date.now()/1000,request});
 }
 assert.equal(reads,0);assert.equal(p.take(),null);
});
test('excluded header values are never read even on an eligible catalog request',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);let reads=0;
 Object.defineProperty(e[0][1].request.headers,'authorization',{enumerable:true,get(){reads++;throw Error('PRIVATE');}});
 Object.defineProperty(e[1][1].headers,'cookie',{enumerable:true,get(){reads++;throw Error('PRIVATE');}});
 for(const row of e)p.feed(...row);assert.ok(p.take());assert.equal(reads,0);
});
for(const mutation of ['GET','query','external','redirect','cache','SW','prefetch','old','missing','duplicate','oversize','401','403','429','302','mime'])test(`unsafe source rejected: ${mutation}`,()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);
 if(mutation==='GET')e[0][1].request.method='GET';if(mutation==='query')e[0][1].request.url+='?x=1';
 if(mutation==='external')e[0][1].request.url=URL.replace('lenta.com','evil.test');if(mutation==='redirect')e[0][1].redirectResponse={};
 if(mutation==='cache')e[2][1].response.fromDiskCache=true;if(mutation==='SW')e[2][1].response.fromServiceWorker=true;if(mutation==='prefetch')e[2][1].response.fromPrefetchCache=true;
 if(mutation==='old')e[0][1].wallTime=(t-60001)/1000;
 if(mutation==='missing'){delete e[0][1].request.headers.sessiontoken;delete e[1][1].headers.sessiontoken;}
 if(mutation==='duplicate')e[1][1].headers.SessionToken='different';if(mutation==='oversize')e[3][1].encodedDataLength=7*1024*1024;
 if(/^\d+$/.test(mutation))e[2][1].response.status=Number(mutation);if(mutation==='mime')e[2][1].response.mimeType='text/html';
 for(const row of e)p.feed(...row);assert.equal(p.take(),null);
});
function event(){const rows=new Set();return {addListener:f=>rows.add(f),removeListener:f=>rows.delete(f),emit:(...a)=>{for(const f of rows)f(...a);},get size(){return rows.size;}};}
function browser({empty=false,status=200,body='{"items":[],"total":0}',incognito=false,attachDelay=0}={}){
 const calls=[],de=event(),dd=event(),tu=event(),tab={id:5,windowId:8,incognito,status:'complete',url:'https://lenta.com/'},owner={id:2,windowId:8,incognito};let jar='profile';
 const api={extension:{inIncognitoContext:incognito},runtime:{sendMessage:async q=>{calls.push(['message',q]);return {ok:true};}},
 tabs:{getCurrent:async()=>({...owner}),get:async()=>({...tab}),onUpdated:tu,reload:async()=>{calls.push(['reload']);tab.status='loading';tu.emit(5,{status:'loading'},{...tab});tab.status='complete';tu.emit(5,{status:'complete'},{...tab});}},
 scripting:{executeScript:async options=>{calls.push(['script',{target:options.target,funcName:options.func.name}]);const query=options.args?.[0]??'хлеб';tab.url='https://lenta.com/search/'+encodeURIComponent(query)+'/';queueMicrotask(()=>{if(empty)return;const e=events();const payload=JSON.parse(e[0][1].request.postData);payload.query=query;e[0][1].request.postData=JSON.stringify(payload);e[2][1].response.status=status;for(const row of e)de.emit({tabId:5},...row);});return [{frameId:0,result:'SEARCH_STARTED'}];}},
 cookies:{getAllCookieStores:async()=>[{id:jar,tabIds:[5]}],getAll:async()=>[{name:'catalog',value:'SYNTHETIC_COOKIE',domain:'lenta.com',path:'/',secure:true,httpOnly:true,hostOnly:true,sameSite:'lax',session:true,storeId:jar}]},
 debugger:{onEvent:de,onDetach:dd,attach:async()=>{calls.push(['attach']);if(attachDelay)await new Promise(r=>setTimeout(r,attachDelay));},detach:async()=>calls.push(['detach']),sendCommand:async(target,method)=>{calls.push([method]);return method==='Network.getResponseBody'?{body,base64Encoded:false}:{};}}};
 return {api,calls,de,dd,tu,tab,owner,setJar:x=>jar=x};
}
test('explicit profile catalog capture reloads once, binds same jar/UA and detaches',async()=>{
 const f=browser(),s=await captureLentaSession(f.api,5,{userAgent:UA,timeout:100});
 assert.equal(s.browser_source,'profile');assert.equal(s.incognito,false);assert.equal(s.scope,'catalog');assert.equal(s.lenta_catalog.headers.sessiontoken,'SYNTHETIC_PRIVATE_TOKEN');
 assert(s.captured_at>=s.lenta_catalog.captured_at);assert.equal(f.calls.filter(x=>x[0]==='reload').length,1);assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);
 assert.equal(f.de.size+f.dd.size+f.tu.size,0);assert(!JSON.stringify(f.calls).includes('SYNTHETIC'));assert(!JSON.stringify(f.calls).includes('Runtime.evaluate'));
 assert.deepEqual(f.calls.filter(x=>x[0]==='message').map(x=>x[1].operation),['localcart_lenta_watch','localcart_lenta_unwatch']);
});
for(const status of [401,403,429,302])test(`refusal ${status} stops without body/cookies`,async()=>{
 const f=browser({status});f.api.cookies.getAll=async()=>{throw Error('must not read cookies');};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),/LENTA_HTTP_BLOCKED/);assert(!f.calls.some(x=>x[0]==='Network.getResponseBody'));
});
for(const body of ['{}','not json','{"items":[],"total":-1}','x'.repeat(4*1024*1024+1)])test('invalid body never exports session',async()=>{
 const f=browser({body});await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),/LENTA_RESPONSE_INVALID/);assert.equal(f.de.size,0);
});
test('wire UA mismatch prevents export',async()=>{const f=browser();await assert.rejects(captureLentaSession(f.api,5,{userAgent:'Different',timeout:100}),/LENTA_HEADERS_NOT_EXPOSED/);});
test('cookie store switch during capture prevents export',async()=>{const f=browser(),send=f.api.debugger.sendCommand;f.api.debugger.sendCommand=async(...a)=>{const r=await send(...a);if(a[1]==='Network.getResponseBody')f.setJar('foreign');return r;};await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),/TAB_CHANGED/);});
test('timeout and late attach both clean up',async()=>{
 const f=browser({empty:true,attachDelay:20});await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:5}),/LENTA_CAPTURE_TIMEOUT/);await new Promise(r=>setTimeout(r,30));assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);assert.equal(f.de.size,0);
});
test('cancellation detaches and never dispatches import',async()=>{
 const f=browser({empty:true}),a=new AbortController(),p=captureLentaSession(f.api,5,{userAgent:UA,timeout:100,signal:a.signal});setTimeout(()=>a.abort(),5);await assert.rejects(p,/CANCELLED/);assert.equal(f.de.size,0);assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);
});

test('matched redirect away stops immediately without inspecting redirected credentials',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1});p.feed(...events(t)[0]);let reads=0;
 const request={method:'GET',url:'https://lenta.com/account/login/'};Object.defineProperty(request,'headers',{get(){reads++;throw Error('PRIVATE');}});
 p.feed('Network.requestWillBeSent',{requestId:'r',redirectResponse:{status:302},request});
 assert.equal(p.refusal,'LENTA_HTTP_BLOCKED');assert.equal(reads,0);assert.equal(p.take(),null);
});
test('lost initial tab callback is bounded before debugger attachment',async()=>{const f=browser();f.api.tabs.get=()=>new Promise(()=>{});await assert.rejects(captureLentaSession(f.api,5,{timeout:5,userAgent:UA}),/LENTA_CAPTURE_TIMEOUT/);assert.equal(f.calls.length,0);});
test('lost body callback times out and removes all observers',async()=>{const f=browser(),send=f.api.debugger.sendCommand;f.api.debugger.sendCommand=(...a)=>a[1]==='Network.getResponseBody'?new Promise(()=>{}):send(...a);await assert.rejects(captureLentaSession(f.api,5,{timeout:5,userAgent:UA}),/LENTA_CAPTURE_TIMEOUT/);assert.equal(f.de.size,0);assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);});
test('wrong tab source, account scope and nonhome context never attach',async()=>{for(const options of [{browserSource:'incognito'},{scope:'account'},{context:'other'}]){const f=browser();await assert.rejects(captureLentaSession(f.api,5,{timeout:20,userAgent:UA,...options}));assert.equal(f.calls.length,0);}});

test('canonical request event remains explicitly nonwire when optional wire fields are absent',()=>{
 for(const key of ['sessiontoken','user-agent']){
  const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);delete e[1][1].headers[key];
  for(const row of e)p.feed(...row);const result=p.take();assert.equal(result.proof.header_source,'request_event');assert.equal(result.proof.wire_verified,false);
 }
});

for(const kind of ['absent','cache','service_worker','prefetch'])test(`timeout evidence distinguishes ${kind} without reading credentials`,async()=>{
 const f=browser({empty:true}),driver=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{const result=await driver(options);if(kind==='absent')return result;const e=events();
  if(kind==='early_extra'){for(const i of [1,0,2,3])f.de.emit({tabId:5},...e[i]);}
  else {e[2][1].response[kind==='cache'?'fromDiskCache':kind==='service_worker'?'fromServiceWorker':'fromPrefetchCache']=true;for(const row of e)f.de.emit({tabId:5},...row);}
 return result;};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:10}),error=>{
  assert.equal(error.message,'LENTA_CAPTURE_TIMEOUT');const d=error.lenta_observation;assert.equal(d.phase,'observe');
  assert.equal(d.exact_posts,kind==='absent'?0:1);assert.equal(d.extra_early_matched,kind==='early_extra'?1:0);
  if(kind==='early_extra'){assert.equal(d.extra_unmatched,1);assert.equal(d.extra_matched,0);}
  if(['cache','service_worker','prefetch'].includes(kind))assert.equal(d[kind==='cache'?'cached':kind],1);
  assert.equal(d.paired,0);assert(!JSON.stringify(d).includes('SYNTHETIC'));assert(!JSON.stringify(d).includes('lenta.com'));return true;
 });
});
test('body callback timeout retains body phase and successful wire pairing counters',async()=>{
 const f=browser(),send=f.api.debugger.sendCommand;f.api.debugger.sendCommand=(...a)=>a[1]==='Network.getResponseBody'?new Promise(()=>{}):send(...a);
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:10}),e=>{assert.equal(e.lenta_observation.phase,'body');assert.equal(e.lenta_observation.paired,1);assert.equal(e.lenta_observation.response_ok,1);assert.equal(e.lenta_observation.extra_matched,1);return true;});
});
test('diagnostic observer exceptions cannot change capture eligibility',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1,observe:()=>{throw Error('PRIVATE');}});for(const row of events(t))p.feed(...row);assert.ok(p.take());
});

function driverFixture({path='/',count=1,disabled=false,ready='complete'}={}){
 const events=[],input={type:'text',disabled,readOnly:false,value:'',focus(){events.push('focus');},dispatchEvent(e){events.push({type:e.type,key:e.key,value:this.value});}};
 const window={};window.top=window;
 const ctx={window,location:{origin:'https://lenta.com',pathname:path,search:'',hash:''},document:{readyState:ready,querySelectorAll(selector){assert.equal(selector,'input[automation-id="header-search-input"]');return Array.from({length:count},()=>input);}},Event:class{constructor(type,options){Object.assign(this,{type},options);}},KeyboardEvent:class{constructor(type,options){Object.assign(this,{type},options);}}};
 return {events,ctx,run:()=>vm.runInNewContext('('+lentaSearchDriver.toString()+')()',ctx)};
}
test('fixed injected driver only focuses types and dispatches normal input/Enter in the main root document',()=>{
 const f=driverFixture();assert.equal(f.run(),'SEARCH_STARTED');assert.equal(f.events[1].value,'хлеб');assert.equal(f.events[1].type,'input');assert.equal(f.events[2].key,'Enter');
 const source=lentaSearchDriver.toString();assert(!/api-gateway|fetch\s*\(|XMLHttpRequest|eval\s*\(|localStorage|sessionStorage|cookie|chrome\./.test(source));
});
for(const opts of [{path:'/account/'},{count:0},{count:2},{disabled:true},{ready:'loading'}])test(`fixed driver rejects unready or foreign page ${JSON.stringify(opts)}`,()=>{const f=driverFixture(opts);assert.notEqual(f.run(),'SEARCH_STARTED');assert.equal(f.events.length,0);});
for(const mutate of [p=>{p.query='молоко';},p=>{p.offset=40;},p=>{p.limit=10;},p=>{p.filters.checkbox=[1];},p=>{p.sort.order='asc';},p=>{delete p.query;p.ids=[1];}])test('mismatched or nonsearch request cannot supply headers or session',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t),body=JSON.parse(e[0][1].request.postData);mutate(body);e[0][1].request.postData=JSON.stringify(body);let reads=0;
 Object.defineProperty(e[0][1].request,'headers',{get(){reads++;throw Error('PRIVATE');}});for(const row of e)p.feed(...row);assert.equal(p.take(),null);assert.equal(reads,0);
});
test('missing planned UI input produces a controlled fixed error before any snapshot',async()=>{
 const f=browser({empty:true});f.api.scripting.executeScript=async()=>[{frameId:0,result:'INPUT_UNAVAILABLE'}];
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:50}),/LENTA_SEARCH_INPUT_UNAVAILABLE/);assert.equal(f.de.size,0);
});
test('unplanned navigation after the UI driver never supplies a snapshot',async()=>{
 const f=browser(),execute=f.api.scripting.executeScript;f.api.scripting.executeScript=async options=>{const r=await execute(options);f.tab.url='https://lenta.com/search/'+encodeURIComponent('молоко')+'/';return r;};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),/TAB_CHANGED/);
});
test('planned search cannot return to root or another window',async()=>{
 for(const changed of ['root','window']){
  const f=browser(),execute=f.api.scripting.executeScript;
  f.api.scripting.executeScript=async options=>{const r=await execute(options);f.tu.emit(5,{url:f.tab.url},{...f.tab});if(changed==='root')f.tab.url='https://lenta.com/';else f.tab.windowId=99;f.tu.emit(5,{url:f.tab.url},{...f.tab});return r;};
  await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),/TAB_CHANGED/);
 }
});
test('injection target is the selected main frame and exposes no arguments or generic script text',async()=>{
 const f=browser(),execute=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{assert.deepEqual(Object.keys(options).sort(),['func','target']);assert.deepEqual(options.target,{tabId:5,frameIds:[0]});assert.equal(options.func,lentaSearchDriver);return execute(options);};
 await captureLentaSession(f.api,5,{userAgent:UA,timeout:100});
});

test('frame removal after observed fresh reload remains classified without blind retry',async()=>{
 const f=browser({empty:true});f.tab.status='complete';
 f.api.scripting.executeScript=async()=>{throw Error('Frame with ID 0 was removed.');};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),e=>{
  assert.equal(e.message,'LENTA_DEBUGGER_UNAVAILABLE');assert.equal(e.lenta_observation.phase,'input');
  assert.equal(e.lenta_observation.error_kind,'frame_removed');assert.equal(e.lenta_observation.reload_phase,'complete');
  assert.equal(e.lenta_observation.reload_loading,1);assert.equal(e.lenta_observation.reload_complete,1);
  assert.equal(e.lenta_observation.input_attempts,1);assert.equal(e.lenta_observation.input_tab_status,'complete');return true;
 });
});

for(const [message,expected] of [['Frame with ID 0 was removed.','frame_removed'],['Execution context was destroyed.','context_destroyed'],['Cannot find context with specified id','context_destroyed'],['Cannot access contents of url "https://private.test/?token=PRIVATE". Extension manifest must request permission to access this host.','access_denied'],['PRIVATE_TOKEN from unexpected exception','other']])test(`fixed Chromium error category ${expected} never retains raw message`,()=>{assert.equal(lentaErrorKind(Error(message)),expected);});
test('observed reload loading then completion is distinct from old tab complete status',async()=>{
 const f=browser({empty:true}),reload=f.api.tabs.reload;f.tab.status='complete';
 f.api.tabs.reload=async()=>{await reload();};
 f.api.scripting.executeScript=async()=>{throw Error('Execution context was destroyed. PRIVATE');};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),e=>{const d=e.lenta_observation;assert.equal(d.reload_phase,'complete');assert.equal(d.reload_requested,1);assert.equal(d.reload_loading,1);assert.equal(d.reload_complete,1);assert.equal(d.error_kind,'context_destroyed');assert(!JSON.stringify(d).includes('PRIVATE'));return true;});
});

test('old complete status and stale complete event cannot arm UI before fresh root reload loading completes',async t=>{
 const started=1800000000000;t.mock.timers.enable({apis:['Date','setTimeout'],now:started});
 const f=browser({empty:true});f.tab.status='complete';let inputs=0;
 f.api.tabs.reload=async()=>{f.tu.emit(5,{status:'complete'},{...f.tab});t.mock.timers.setTime(started+10);};
 f.api.scripting.executeScript=async()=>{inputs++;throw Error('Frame with ID 0 was removed.');};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:10}),e=>{assert.equal(e.message,'LENTA_CAPTURE_TIMEOUT');assert.equal(e.lenta_observation.phase,'reload');return true;});
 assert.equal(inputs,0);
});

test('cancellation during reload keeps its outcome when no UI input was armed',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000});
 const f=browser({empty:true}),a=new AbortController();let inputs=0;
 f.api.tabs.reload=async()=>{a.abort();};
 f.api.scripting.executeScript=async()=>{inputs++;return [{frameId:0,result:'SEARCH_STARTED'}];};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:10,signal:a.signal}),e=>{assert.equal(e.message,'CANCELLED');assert.equal(e.lenta_observation.phase,'reload');return true;});
 assert.equal(inputs,0);assert.equal(f.de.size+f.dd.size+f.tu.size,0);
});

test('deadline reached during fresh tab lookup prevents a late UI input attempt',async t=>{
 const started=1800000000000;t.mock.timers.enable({apis:['Date','setTimeout'],now:started});
 const f=browser({empty:true}),get=f.api.tabs.get;let reads=0,inputs=0;
 f.api.tabs.get=async(...args)=>{const current=await get(...args);if(++reads===2)t.mock.timers.setTime(started+10);return current;};
 f.api.scripting.executeScript=async()=>{inputs++;throw Error('Unexpected late input');};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:10}),e=>{assert.equal(inputs,0);assert.equal(e.message,'LENTA_CAPTURE_TIMEOUT');return true;});
 assert.equal(f.de.size+f.dd.size+f.tu.size,0);
});

test('UI input waits for the fresh root completion before its only attempt',async()=>{
 const f=browser(),reload=f.api.tabs.reload,execute=f.api.scripting.executeScript;let completed=false,attempts=0;
 f.api.tabs.reload=async()=>{f.tab.status='loading';f.tu.emit(5,{status:'loading'},{...f.tab});setTimeout(()=>{f.tab.status='complete';completed=true;f.tu.emit(5,{status:'complete'},{...f.tab});},5);};
 f.api.scripting.executeScript=async options=>{assert.equal(completed,true);attempts++;return execute(options);};
 await captureLentaSession(f.api,5,{userAgent:UA,timeout:100});assert.equal(attempts,1);
});
test('foreign-tab loading completion never unlocks a pending root reload',async()=>{
 const f=browser({empty:true});let inputs=0;f.api.tabs.reload=async()=>{f.tu.emit(99,{status:'loading'},{...f.tab,id:99});f.tu.emit(99,{status:'complete'},{...f.tab,id:99});};
 f.api.scripting.executeScript=async()=>{inputs++;return [{frameId:0,result:'SEARCH_STARTED'}];};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:10}),/LENTA_CAPTURE_TIMEOUT/);assert.equal(inputs,0);
});

test('optional refined response headers corroborate canonical nonwire request-event provenance',()=>{
 const t=Date.now(),counts={},p=createLentaPairer({now:()=>t,armedAt:t-1,observe:k=>counts[k]=(counts[k]??0)+1}),e=events(t);
 e[2][1].response.requestHeaders=head();for(const i of [1,0,2,3])p.feed(...e[i]);
 const r=p.take();assert.equal(r.proof.header_source,'request_event');assert.equal(r.proof.wire_verified,false);assert.equal(r.proof.headers.sessiontoken,'SYNTHETIC_PRIVATE_TOKEN');assert.equal(counts.extra_early_matched,1);assert.equal(counts.response_wire_headers,1);
});
test('incomplete canonical headers are never completed by combining partial wire sources',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);
 delete e[0][1].request.headers.sessiontoken;e[1][1].headers={sessiontoken:'SYNTHETIC_PRIVATE_TOKEN'};e[2][1].response.requestHeaders=head();delete e[2][1].response.requestHeaders.sessiontoken;
 for(const row of e)p.feed(...row);assert.equal(p.take(),null);assert.equal(p.refusal,'LENTA_HEADERS_NOT_EXPOSED');
});
for(const key of ['sessiontoken','user-agent','deviceid'])test(`conflicting wire source ${key} is rejected`,()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);e[2][1].response.requestHeaders={...head(),[key]:'different'};
 for(const row of e)p.feed(...row);assert.equal(p.take(),null);assert.equal(p.refusal,'LENTA_HEADERS_NOT_EXPOSED');
});
for(const kind of ['nonroute','cache','SW','prefetch','403','mime'])test(`response headers are not read for ineligible ${kind}`,()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);let reads=0;
 Object.defineProperty(e[2][1].response,'requestHeaders',{get(){reads++;throw Error('PRIVATE');}});
 if(kind==='nonroute')e[0][1].request.url='https://lenta.com/api-gateway/v1/cartLookup';
 if(kind==='cache')e[2][1].response.fromDiskCache=true;if(kind==='SW')e[2][1].response.fromServiceWorker=true;if(kind==='prefetch')e[2][1].response.fromPrefetchCache=true;
 if(kind==='403')e[2][1].response.status=403;if(kind==='mime')e[2][1].response.mimeType='text/html';
 for(const row of e)p.feed(...row);assert.equal(p.take(),null);assert.equal(reads,0);
});
test('excluded Cookie and Authorization values are not read from refined response request headers',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t),wire=head();let reads=0;
 for(const name of ['Cookie','Authorization'])Object.defineProperty(wire,name,{enumerable:true,get(){reads++;throw Error('PRIVATE');}});
 e[2][1].response.requestHeaders=wire;for(const i of [0,2,3])p.feed(...e[i]);assert.equal(p.take()?.proof.header_source,'request_event');assert.equal(reads,0);
});
test('canonical request event remains sole source with optional partial wire corroboration',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);e[2][1].response.requestHeaders={'user-agent':UA};for(const row of e)p.feed(...row);assert.equal(p.take()?.proof.header_source,'request_event');
});
test('body failure exports explicit request-event nonwire provenance without any credential data',async()=>{
 const f=browser({empty:true,body:'invalid'}),driver=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{const result=await driver(options),e=events();e[2][1].response.requestHeaders=head();for(const i of [1,0,2,3])f.de.emit({tabId:5},...e[i]);return result;};
 await assert.rejects(captureLentaSession(f.api,5,{userAgent:UA,timeout:100}),e=>{assert.equal(e.lenta_observation.header_source,'request_event');assert.equal(e.lenta_observation.wire_verified,false);assert.equal(e.lenta_observation.response_wire_headers,1);assert(!JSON.stringify(e.lenta_observation).includes('SYNTHETIC'));return true;});
});

test('early ExtraInfo plus absent optional response wire headers accepts complete request event only as explicit nonwire v2',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);for(const i of [1,0,2,3])p.feed(...e[i]);
 const r=p.take();assert.ok(r);assert.equal(r.proof.version,2);assert.equal(r.proof.header_source,'request_event');assert.equal(r.proof.wire_verified,false);assert.equal(r.proof.headers.sessiontoken,'SYNTHETIC_PRIVATE_TOKEN');
});
test('incomplete canonical request headers cannot be completed from full wire sources',()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);delete e[0][1].request.headers.sessiontoken;e[2][1].response.requestHeaders=head();
 for(const row of e)p.feed(...row);assert.equal(p.take(),null);assert.equal(p.refusal,'LENTA_HEADERS_NOT_EXPOSED');
});

for(const key of [...LENTA_HEADERS,'user-agent'])test(`missing canonical request ${key} cannot be supplied by complete wire maps`,()=>{
 const t=Date.now(),p=createLentaPairer({now:()=>t,armedAt:t-1}),e=events(t);delete e[0][1].request.headers[key];e[2][1].response.requestHeaders=head();for(const row of e)p.feed(...row);assert.equal(p.take(),null);assert.equal(p.refusal,'LENTA_HEADERS_NOT_EXPOSED');
});
test('complete normal UI capture with unread early ExtraInfo exports only explicit nonwire v2 proof',async()=>{
 const f=browser({empty:true}),driver=f.api.scripting.executeScript;let earlyReads=0;
 f.api.scripting.executeScript=async options=>{const result=await driver(options),e=events(),early={requestId:'r'};Object.defineProperty(early,'headers',{get(){earlyReads++;throw Error('PRIVATE');}});f.de.emit({tabId:5},'Network.requestWillBeSentExtraInfo',early);for(const i of [0,2,3])f.de.emit({tabId:5},...e[i]);return result;};
 const snapshot=await captureLentaSession(f.api,5,{userAgent:UA,timeout:100});assert.equal(snapshot.lenta_catalog.version,2);assert.equal(snapshot.lenta_catalog.header_source,'request_event');assert.equal(snapshot.lenta_catalog.wire_verified,false);assert.equal(earlyReads,0);assert.equal(snapshot.user_agent,UA);
});

const publicBody=()=>({items:[{id:345136,name:'Хлеб',slug:'hleb',storeId:377,prices:{price:8499,priceRegular:8999,cost:8499,costRegular:8999,isLoyaltyCardPrice:false,isPromoactionPrice:true,isQuantPrice:false,isSubscriptionPrice:false},images:[{id:345136,position:1,medium:'https://cdn.api.lenta.com/resample/webp/500x500/photo/345136/0123456789abcdef.png'}]}],total:116});
test('public catalogue mode never reads cookies or request/refined header getters',async()=>{
 const f=browser({body:JSON.stringify(publicBody())});let reads=0;
 Object.defineProperty(f.api,'cookies',{get(){reads++;throw Error('PRIVATE');}});
 const script=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{const r=await script(options);return r;};
 const emit=f.de.emit;
 f.de.emit=(source,method,p)=>{
  if(method==='Network.requestWillBeSent')Object.defineProperty(p.request,'headers',{get(){reads++;throw Error('PRIVATE');}});
  if(method==='Network.requestWillBeSentExtraInfo')Object.defineProperty(p,'headers',{get(){reads++;throw Error('PRIVATE');}});
  if(method==='Network.responseReceived')Object.defineProperty(p.response,'requestHeaders',{get(){reads++;throw Error('PRIVATE');}});
  emit(source,method,p);
 };
 const value=await captureLentaCatalog(f.api,5,{timeout:100});
 assert.equal(reads,0);assert.equal(value.store,'lenta');assert.equal(value.source_method,'POST');assert.equal(value.query,'хлеб');
 assert.equal(value.items.length,1);assert.equal(value.reported_total,116);assert.equal(value.items[0].prices.isPromoactionPrice,true);
 assert(!('cookies'in value));assert(!('headers'in value));assert(!('lenta_catalog'in value));assert.equal(f.de.size+f.dd.size+f.tu.size,0);
});

test('public nonbread query binds ordinary DOM args, fresh POST and exact final path without credentials',async()=>{
 const f=browser({body:JSON.stringify(publicBody())});Object.defineProperty(f.api,'cookies',{get(){throw Error('PRIVATE');}});
 const execute=f.api.scripting.executeScript;f.api.scripting.executeScript=async options=>{assert.deepEqual(options.args,['молоко']);return execute(options);};
 const value=await captureLentaCatalog(f.api,5,{query:'молоко',timeout:100});assert.equal(value.query,'молоко');
 assert.equal(new globalThis.URL(f.tab.url).pathname,'/search/'+encodeURIComponent('молоко')+'/');
});
test('header capture remains fixed to bread and never accepts public-query override',async()=>{
 const f=browser();await assert.rejects(captureLentaSession(f.api,5,{query:'молоко',timeout:100}),/LENTA_HEADERS_NOT_EXPOSED/);assert.equal(f.calls.length,0);
});
test('public query mismatch in request body cannot produce a snapshot',async()=>{
 const f=browser({body:JSON.stringify(publicBody())}),emit=f.de.emit;
 f.de.emit=(source,method,p)=>{if(method==='Network.requestWillBeSent'){const body=JSON.parse(p.request.postData);body.query='хлеб';p.request.postData=JSON.stringify(body);}emit(source,method,p);};
 await assert.rejects(captureLentaCatalog(f.api,5,{query:'молоко',timeout:10}),/LENTA_CAPTURE_TIMEOUT/);
});

for(const late of ['replacement_query','replacement_get','extra403','cache','redirect'])test(`public body pending cannot survive late ${late}`,async()=>{
 const f=browser({body:JSON.stringify(publicBody())}),send=f.api.debugger.sendCommand;let release;
 f.api.debugger.sendCommand=async(...args)=>args[1]==='Network.getResponseBody'?new Promise(resolve=>{release=()=>resolve({body:JSON.stringify(publicBody()),base64Encoded:false});}):send(...args);
 const capture=captureLentaCatalog(f.api,5,{timeout:1000});
 while(!release)await new Promise(resolve=>setImmediate(resolve));
 if(late.startsWith('replacement')||late==='redirect'){
  const changed=events()[0][1];if(late==='replacement_query')changed.request.postData=changed.request.postData.replace('хлеб','молоко');
  if(late==='replacement_get')changed.request.method='GET';if(late==='redirect')changed.redirectResponse={status:302};
  f.de.emit({tabId:5},'Network.requestWillBeSent',changed);
 }else f.de.emit({tabId:5},late==='cache'?'Network.requestServedFromCache':'Network.responseReceivedExtraInfo',{requestId:'r',statusCode:403});
 release();await assert.rejects(capture,/LENTA_RESPONSE_INVALID|LENTA_HTTP_BLOCKED/);
});
test('public body must remain bound across final tab lookup',async()=>{
 const f=browser({body:JSON.stringify(publicBody())}),get=f.api.tabs.get,send=f.api.debugger.sendCommand;let bodyRead=false;
 f.api.debugger.sendCommand=async(...args)=>{const r=await send(...args);if(args[1]==='Network.getResponseBody')bodyRead=true;return r;};
 f.api.tabs.get=async(...args)=>{if(bodyRead)f.de.emit({tabId:5},'Network.requestServedFromCache',{requestId:'r'});return get(...args);};
 await assert.rejects(captureLentaCatalog(f.api,5,{timeout:100}),/LENTA_RESPONSE_INVALID/);
});
test('legacy header body also rejects a replaced request identity before cookie collection',async()=>{
 const f=browser({body:JSON.stringify(publicBody())}),send=f.api.debugger.sendCommand;let release,reads=0;
 f.api.cookies.getAll=async()=>{reads++;throw Error('PRIVATE');};
 f.api.debugger.sendCommand=async(...args)=>args[1]==='Network.getResponseBody'?new Promise(resolve=>{release=()=>resolve({body:JSON.stringify(publicBody()),base64Encoded:false});}):send(...args);
 const capture=captureLentaSession(f.api,5,{userAgent:UA,timeout:1000});while(!release)await new Promise(resolve=>setImmediate(resolve));
 const changed=events()[0][1];changed.request.postData=changed.request.postData.replace('хлеб','молоко');f.de.emit({tabId:5},'Network.requestWillBeSent',changed);release();
 await assert.rejects(capture,/LENTA_RESPONSE_INVALID/);assert.equal(reads,0);
});
