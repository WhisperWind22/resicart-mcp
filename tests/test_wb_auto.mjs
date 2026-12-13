import test from 'node:test';
import assert from 'node:assert/strict';
const m=await import('../extensions/wb-session-capture/wb-auto.mjs').catch(()=>({}));
test('a bounded WB observer works without opening DevTools',()=>assert.equal(typeof m.captureWB,'function'));
test('request/header pairing is independently testable',()=>assert.equal(typeof m.createPairer,'function'));
const t=Date.now();
const url='https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search?search=test&dest=-1';
const header={deviceid:'fixture-device','x-userid':'1','x-spa-version':'1.2.3','user-agent':'Fixture Chrome',Cookie:'fixture=SECRET'};
function events(){return [
 ['Network.requestWillBeSent',{requestId:'r1',wallTime:t/1000,request:{method:'GET',url,headers:{...header,Cookie:undefined}}}],
 ['Network.requestWillBeSentExtraInfo',{requestId:'r1',headers:header}],
 ['Network.responseReceived',{requestId:'r1',response:{url,status:200,mimeType:'text/plain'}}],
 ['Network.loadingFinished',{requestId:'r1',encodedDataLength:22}]
].map(([method,p])=>[method,JSON.parse(JSON.stringify(p))]);}
test('extra wire headers may precede base event and are paired by request id',()=>{
 const p=m.createPairer({now:()=>t,armedAt:t-1});const e=events();for(const i of [1,0,3,2])p.feed(...e[i]);
 const r=p.take();assert.equal(r.id,'r1');assert(r.entry.request.headers.some(h=>h.name==='cookie'&&h.value==='fixture=SECRET'));assert.equal(p.take(),null);
});
test('unrelated early extra-info events do not evict an identified WB catalog request',()=>{
 const p=m.createPairer({now:()=>t,armedAt:t-1}),e=events();
 p.feed(...e[0]);
 for(let i=0;i<20;i++)p.feed('Network.requestWillBeSentExtraInfo',{requestId:`other-${i}`,headers:{}});
 for(const i of [1,2,3])p.feed(...e[i]);
 assert.equal(p.take()?.id,'r1');
});
for(const mutation of ['redirect','external','post','cached','serviceworker','stale','duplicate-cookie','too-large','no-wire-cookie'])test(`reject unsafe request: ${mutation}`,()=>{
 const e=events();
 if(mutation==='redirect')e[0][1].redirectResponse={url:'https://evil.test'};
 if(mutation==='external')e[0][1].request.url='https://evil.test/x';
 if(mutation==='post')e[0][1].request.method='POST';
 if(mutation==='cached')e[2][1].response.fromDiskCache=true;
 if(mutation==='serviceworker')e[2][1].response.fromServiceWorker=true;
 if(mutation==='stale')e[0][1].wallTime=(t-61000)/1000;
 if(mutation==='duplicate-cookie')e[1][1].headers={...header,cookie:'other'};
 if(mutation==='too-large')e[3][1].encodedDataLength=9*1024*1024;
 if(mutation==='no-wire-cookie'){e[1][1].headers={...header};delete e[1][1].headers.Cookie;}
 const p=m.createPairer({now:()=>t,armedAt:t-1});for(const x of e)p.feed(...x);assert.equal(p.take(),null);
});
function event(){const handlers=new Set();return {addListener:f=>handlers.add(f),removeListener:f=>handlers.delete(f),emit:(...x)=>{for(const f of handlers)f(...x);},get size(){return handlers.size;}};}
function browser({blocked=false,empty=false,attachDelay=0,unrelated=false,incognito=true}={}){
 const calls=[],messages=[],de=event(),dd=event(),tu=event();const tab={id:5,incognito,windowId:8,url:'https://www.wildberries.ru/'},owner={id:2,windowId:8,incognito};
 const api={extension:{inIncognitoContext:incognito},runtime:{sendMessage:async q=>{messages.push(q);return {ok:true};}},tabs:{getCurrent:async()=>({...owner}),onUpdated:tu,get:async()=>({...tab}),update:async(id,opts)=>{
  calls.push(['navigate',opts]);tab.url=opts.url;
  queueMicrotask(()=>{if(empty)return;const e=events();e[0][1].wallTime=Date.now()/1000;
   if(blocked)e[2][1].response.status=498;
   for(const [method,p]of e)de.emit({tabId:unrelated?99:5},method,p);});return {...tab};}},
 debugger:{onEvent:de,onDetach:dd,attach:async()=>{if(attachDelay)await new Promise(r=>setTimeout(r,attachDelay));calls.push(['attach']);},
 detach:async()=>{calls.push(['detach']);},sendCommand:async(target,method,params)=>{
  calls.push([method,params]);if(method==='Network.getResponseBody')return {body:'{"products":[]}',base64Encoded:false};return {};}}};
 return {api,calls,messages,de,dd,tu,tab,owner};
}
test('successful automatic capture detaches and never uses eval/fetch or request replay',async()=>{
 const f=browser();const s=await m.captureWB(f.api,5,{timeout:200});assert.equal(s.dest,'-1');assert.equal(s.headers.cookie,'fixture=SECRET');
 assert.equal(f.calls.filter(x=>x[0]==='navigate').length,1);assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);
 assert.equal(f.de.size+f.dd.size+f.tu.size,0);assert(!JSON.stringify(f.calls).includes('Runtime.evaluate'));
});
test('HTTP 498 is not labelled expired token',async()=>{
 const f=browser({blocked:true});await assert.rejects(m.captureWB(f.api,5,{timeout:200}),/WB_HTTP_BLOCKED/);
 assert.equal(f.calls.filter(x=>x[0]==='Network.getResponseBody').length,0);assert.equal(f.de.size,0);
});
for(const opts of [{empty:true},{unrelated:true}])test(`timeout cleans attachment ${JSON.stringify(opts)}`,async()=>{
 const f=browser(opts);await assert.rejects(m.captureWB(f.api,5,{timeout:10}),/WB_CAPTURE_TIMEOUT/);
 assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);assert.equal(f.de.size,0);
});
test('timeout reports exact request without wire headers using counters only',async()=>{
 const f=browser({empty:true}),update=f.api.tabs.update;
 f.api.tabs.update=async(...args)=>{const out=await update(...args);queueMicrotask(()=>{
  const e=events();e[0][1].wallTime=Date.now()/1000;
  for(const i of [0,2,3])f.de.emit({tabId:5},...e[i]);
 });return out;};
 await assert.rejects(m.captureWB(f.api,5,{timeout:30}),error=>{
  assert.equal(error.message,'WB_CAPTURE_TIMEOUT');const d=error.wb_observation;
  assert.equal(d.phase,'observe');assert.equal(d.requests,1);assert.equal(d.exact_requests,1);
  assert.equal(d.matched,1);assert.equal(d.response_ok,1);assert.equal(d.finished,1);
  assert.equal(d.extra,0);assert.equal(d.paired,0);
  assert(!JSON.stringify(d).includes('SECRET'));assert(!JSON.stringify(d).includes('wildberries.ru'));
  return true;
 });
});
test('timeout distinguishes an unrecognised catalog version without retaining the URL',async()=>{
 const f=browser({empty:true}),update=f.api.tabs.update;
 f.api.tabs.update=async(...args)=>{const out=await update(...args);queueMicrotask(()=>{
  const p=events()[0][1];p.wallTime=Date.now()/1000;p.request.url=url.replace('/v18/','/v19/')+'&token=PRIVATE_TOKEN';
  f.de.emit({tabId:5},'Network.requestWillBeSent',p);
 });return out;};
 await assert.rejects(m.captureWB(f.api,5,{timeout:30}),error=>{
  assert.equal(error.wb_observation.unknown_catalog,1);assert.equal(error.wb_observation.exact_requests,0);
  assert(!JSON.stringify(error.wb_observation).includes('PRIVATE_TOKEN'));return true;
 });
});
test('timeout records an unusable body code without response content',async()=>{
 const f=browser(),send=f.api.debugger.sendCommand;
 f.api.debugger.sendCommand=async(...args)=>args[1]==='Network.getResponseBody'?{body:'{"private":"PRIVATE_BODY"}',base64Encoded:false}:send(...args);
 await assert.rejects(m.captureWB(f.api,5,{timeout:30}),error=>{
  assert.equal(error.wb_observation.paired,1);assert.equal(error.wb_observation.body_invalid,1);
  assert.equal(error.wb_observation.body_error,'WB_PRODUCTS_UNVERIFIED');
  assert(!JSON.stringify(error.wb_observation).includes('PRIVATE_BODY'));return true;
 });
});
for(const [path,kind] of [
 ['/__internal/card/cards/v4/detail','legacy_card']
])test(`legacy ${kind} text response records the rejected route category and MIME`,async()=>{
 const f=browser({empty:true}),update=f.api.tabs.update;
 f.api.tabs.update=async(...args)=>{const out=await update(...args);queueMicrotask(()=>{
  const e=events(),legacy='https://www.wildberries.ru'+path+'?dest=-1&private=PRIVATE_QUERY';
  e[0][1].wallTime=Date.now()/1000;e[0][1].request.url=legacy;e[2][1].response.url=legacy;
  for(const event of e)f.de.emit({tabId:5},...event);
 });return out;};
 await assert.rejects(m.captureWB(f.api,5,{timeout:100}),error=>{
  assert.equal(error.message,'WB_CAPTURE_TIMEOUT');const d=error.wb_observation;
  assert.equal(d.paired,1);assert.equal(d.body_error,'WB_REQUEST_NOT_ELIGIBLE');
  assert.equal(d.route_kind,kind);assert.equal(d.mime_kind,'text');
  assert(!JSON.stringify(d).includes('PRIVATE_QUERY'));return true;
 });
});
test('observed legacy search text response captures only after JSON products validation',async()=>{
 const f=browser({empty:true}),update=f.api.tabs.update;
 f.api.tabs.update=async(...args)=>{const out=await update(...args);queueMicrotask(()=>{
  const e=events(),legacy='https://www.wildberries.ru/__internal/search/exactmatch/ru/common/v18/search?dest=-1';
  e[0][1].wallTime=Date.now()/1000;e[0][1].request.url=legacy;e[2][1].response.url=legacy;
  e[1][1].headers.authorization='Bearer fixture-not-real-123456789';
  for(const event of e)f.de.emit({tabId:5},...event);
 });return out;};
 const snapshot=await m.captureWB(f.api,5,{timeout:100});
 assert.equal(snapshot.source_path,'/__internal/search/exactmatch/ru/common/v18/search');
 assert.equal(snapshot.content_type,'application/json');
});
test('a timeout while attaching identifies that stage',async()=>{
 const f=browser({attachDelay:30,empty:true});
 await assert.rejects(m.captureWB(f.api,5,{timeout:5}),error=>error.wb_observation.phase==='attach');
 await new Promise(r=>setTimeout(r,40));
});
test('late attach is detached even after timeout',async()=>{
 const f=browser({attachDelay:30,empty:true});await assert.rejects(m.captureWB(f.api,5,{timeout:5}),/WB_CAPTURE_TIMEOUT/);
 await new Promise(r=>setTimeout(r,40));assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);
});
test('cancellation before start never attaches',async()=>{
 const f=browser(),c=new AbortController();c.abort();await assert.rejects(m.captureWB(f.api,5,{signal:c.signal}),/CANCELLED/);assert.equal(f.calls.length,0);
});
test('normal user profile cannot be attached by private-capture path',async()=>{
 const f=browser();f.api.tabs.get=async()=>({id:5,windowId:8,incognito:false,url:'https://www.wildberries.ru/'});
 await assert.rejects(m.captureWB(f.api,5),/TAB_CHANGED/);assert.equal(f.calls.length,0);
});
test('explicit profile capture attaches only to its matching owner and includes the source in its lease',async()=>{
 const f=browser({incognito:false});
 const snapshot=await m.captureWB(f.api,5,{browserSource:'profile',timeout:200});
 assert.equal(snapshot.headers.cookie,'fixture=SECRET');
 assert.equal(f.messages[0].operation,'localcart_wb_watch');assert.equal(f.messages[0].browserSource,'profile');
 assert.equal(f.messages[0].ownerTabId,2);assert.equal(f.messages[0].tabId,5);
 assert.equal(f.messages[1].operation,'localcart_wb_unwatch');assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);
 assert.equal(f.de.size+f.dd.size+f.tu.size,0);
});
for(const kind of ['source','window','self'])test(`profile capture rejects a mismatched dashboard owner: ${kind}`,async()=>{
 const f=browser({incognito:false});
 if(kind==='source')f.owner.incognito=true;
 if(kind==='window')f.owner.windowId=9;
 if(kind==='self')f.owner.id=5;
 await assert.rejects(m.captureWB(f.api,5,{browserSource:'profile',timeout:200}),/TAB_CHANGED/);
 assert.equal(f.calls.length,0);assert.equal(f.messages.length,0);assert.equal(f.de.size+f.dd.size+f.tu.size,0);
});
test('profile capture cannot run inside the private extension context',async()=>{
 const f=browser();
 await assert.rejects(m.captureWB(f.api,5,{browserSource:'profile'}),/PROFILE_REQUIRED/);
 assert.equal(f.calls.length,0);assert.equal(f.messages.length,0);
});
for(const change of [{incognito:true},{windowId:9}])test(`moving the target while reading its response cancels profile capture: ${JSON.stringify(change)}`,async()=>{
 const f=browser({incognito:false}),send=f.api.debugger.sendCommand;
 f.api.debugger.sendCommand=async(...args)=>{const result=await send(...args);if(args[1]==='Network.getResponseBody')Object.assign(f.tab,change);return result;};
 await assert.rejects(m.captureWB(f.api,5,{browserSource:'profile',timeout:200}),/TAB_CHANGED/);
 assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);assert.equal(f.de.size+f.dd.size+f.tu.size,0);
});
test('a profile navigation to account pages stops the catalog observer and detaches',async()=>{
 const f=browser({incognito:false,empty:true}),navigate=f.api.tabs.update;
 f.api.tabs.update=async(...args)=>{const result=await navigate(...args);queueMicrotask(()=>f.tu.emit(5,{url:'https://www.wildberries.ru/lk/basket'},{...f.tab,url:'https://www.wildberries.ru/lk/basket'}));return result;};
 await assert.rejects(m.captureWB(f.api,5,{browserSource:'profile',timeout:200}),/NEEDS_USER/);
 assert.equal(f.calls.filter(x=>x[0]==='detach').length,1);assert.equal(f.de.size+f.dd.size+f.tu.size,0);
});
for(const [failure,phase,reason] of [
 ['missing','attach','api_missing'],['lease_denied','lease','lease_rejected'],['lease_transport','lease','lease_transport_error'],
 ['attach','attach','attach_failed'],['enable','network_enable','network_enable_failed'],['navigate','navigation','navigation_failed']
])test(`debugger failure retains safe phase and fixed reason: ${failure}`,async()=>{
 const f=browser({incognito:false});
 if(failure==='missing')delete f.api.debugger.attach;
 if(failure==='lease_denied')f.api.runtime.sendMessage=async()=>({ok:false});
 if(failure==='lease_transport')f.api.runtime.sendMessage=async()=>{throw Error('PRIVATE_COOKIE');};
 if(failure==='attach')f.api.debugger.attach=async()=>{throw Error('PRIVATE_COOKIE');};
 if(failure==='enable')f.api.debugger.sendCommand=async()=>{throw Error('PRIVATE_COOKIE');};
 if(failure==='navigate')f.api.tabs.update=async()=>{throw Error('PRIVATE_COOKIE');};
 await assert.rejects(m.captureWB(f.api,5,{browserSource:'profile',timeout:100}),error=>{
  assert.equal(error.message,'WB_DEBUGGER_UNAVAILABLE');assert.equal(error.wb_observation.phase,phase);assert.equal(error.wb_observation.reason,reason);
  assert(!JSON.stringify(error.wb_observation).includes('PRIVATE_COOKIE'));return true;
 });
});
test('safe lease rejection category survives capture without retaining response payload',async()=>{
 const f=browser({incognito:false});f.api.runtime.sendMessage=async()=>({ok:false,reason:'sender_url',url:'PRIVATE_URL'});
 await assert.rejects(m.captureWB(f.api,5,{browserSource:'profile',timeout:100}),error=>{
  assert.equal(error.wb_observation.reason,'lease_rejected');assert.equal(error.wb_observation.lease_reason,'sender_url');
  assert(!JSON.stringify(error.wb_observation).includes('PRIVATE_URL'));return true;
 });
});
