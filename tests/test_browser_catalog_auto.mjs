import test from 'node:test';
import assert from 'node:assert/strict';
import {createCatalogAuto,INTERVAL} from '../extensions/wb-session-capture/browser-catalog-auto.mjs';
import {loadTimerJournal} from '../extensions/wb-session-capture/timer-diagnostics.mjs';
import {loadDiagnostics} from '../extensions/wb-session-capture/oneclick-diagnostics.mjs';
function fixture(){
 let now=0,origin=1,ready='complete',reloads=0,sends=0,queued=[],events=[];
 const tab={id:7,windowId:2,incognito:true,url:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
 const saved={};
 const api={storage:{local:{get:async key=>key===null?structuredClone(saved):({[key]:saved[key]}),set:async values=>Object.assign(saved,values),remove:async key=>{delete saved[key];}}},extension:{inIncognitoContext:true},runtime:{sendMessage:async()=>({...tab})},
 devtools:{inspectedWindow:{tabId:7,eval:(_,cb)=>cb({origin,ready,age:0}),reload:()=>{reloads++;origin++;}}}};
 const custody=new Map();let deliverImpl=async()=>{sends++;return {items:1,capture_id:'capture'};};
 const options={guardCheck:async(_,target)=>{const key=target.store+'/'+target.context,r=custody.get(key);if(r&&!r.confirmed)throw Error('BROWSER_CATALOG_FENCE_PENDING');if(r)custody.delete(key);},clock:()=>now,wait:async ms=>{now+=ms;},schedule:(fn,ms)=>{queued.push({fn,ms});return fn;},
 cancel:fn=>{queued=queued.filter(t=>t.fn!==fn);},
 take:async()=>({store:'lamoda',context_id:'home',query:'test',capture_id:'capture',items:[{}]}),onState:s=>events.push(s)};
 Object.defineProperty(options,'deliver',{enumerable:true,get(){return async(...args)=>{const snap=args[1],key=(snap.store??'lamoda')+'/'+(snap.context_id??'home');custody.set(key,{confirmed:false});const result=await deliverImpl(...args);custody.set(key,{confirmed:true});return result;};},set(fn){deliverImpl=fn;}});
 return {api,options,tab,custody,stats:()=>({reloads,sends,queued,events}),advance:ms=>{now+=ms;},setOrigin:v=>{origin=v;}};
}
test('timer reloads before capture and schedules five minutes only after receipt',async()=>{
 const f=fixture(),a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
 assert.equal(f.stats().queued[0].ms,INTERVAL);assert.equal(INTERVAL,300000);
 await f.stats().queued.shift().fn();assert.equal(f.stats().sends,2);assert.equal(f.stats().reloads,2);
 a.stop();assert.equal(f.stats().queued.length,0);
});
test('unchanged document cannot renew the snapshot even after timeout',async()=>{
 const f=fixture();f.api.devtools.inspectedWindow.reload=()=>{};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
 assert(f.stats().events.some(e=>e.message?.includes('RELOAD_TIMEOUT')));
});
test('challenge stops without sending or retrying',async()=>{
 const f=fixture();f.options.take=async()=>{throw Error('CHALLENGE_REQUIRED');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(f.stats().sends,0);assert.equal(f.stats().reloads,1);assert.equal(f.stats().queued.length,0);
 assert.equal(a.state().active,false);
 const log=await loadDiagnostics(f.api.storage.local);
 assert.equal(log.at(-1).catalog_result,'CHALLENGE_REQUIRED');
 assert.equal(log.at(-1).catalog_phase,'capture');
 assert.equal(log.at(-1).imported,false);
});
test('unknown timer errors survive panel recreation only as fixed diagnostic codes',async()=>{
 const f=fixture();f.options.deliver=async()=>{throw Error('PRIVATE_COOKIE token=secret');};
 await createCatalogAuto(f.api,f.options).start('home');
 const log=await loadDiagnostics(f.api.storage.local);
 assert.equal(log.at(-1).catalog_result,'BROWSER_CATALOG_REFRESH_FAILED');
 assert.equal(log.at(-1).catalog_phase,'dispatch');assert.equal(log.at(-1).imported,null);
 assert.equal(JSON.stringify(log).includes('PRIVATE_COOKIE'),false);
 assert.equal(JSON.stringify(log).includes('secret'),false);
 const reopened=createCatalogAuto(f.api,f.options);await reopened.start('home');
 assert.equal(reopened.state().unknown,true);
});
test('new query or window stops before reloading; no adoption of another tab',async()=>{
 for(const field of ['url','windowId']){
 const f=fixture(),a=createCatalogAuto(f.api,f.options);await a.start('home');
 f.tab[field]=field==='url'?'https://www.lamoda.ru/catalogsearch/result/?q=other':3;
 await f.stats().queued.shift().fn();assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);assert.equal(a.state().active,false);
 }
});
test('lost receipt fences restart and all future sends',async()=>{
 const f=fixture();let attempts=0;f.options.deliver=async()=>{attempts++;throw Error('lost');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');await a.start('home');
 assert.equal(attempts,1);assert.equal(a.state().unknown,true);assert.equal(a.state().active,false);
 assert.equal(f.stats().queued.length,0);
});
test('stop during reload prevents dispatch and duplicate start cannot race',async()=>{
 const f=fixture();let unblock;f.options.wait=()=>new Promise(r=>{unblock=r;});
 const a=createCatalogAuto(f.api,f.options),running=a.start('home');
 for(let i=0;i<100&&!unblock;i++)await Promise.resolve();
 assert.equal(typeof unblock,'function');await a.start('home');a.stop();unblock();await running;
 assert.equal(f.stats().sends,0);assert.equal(f.stats().reloads,1);
});
test('concurrent starts bind once; stop while selecting cannot later enable',async()=>{
 for(const stop of [false,true]){
 const f=fixture();let resolve,reads=0;f.api.runtime.sendMessage=()=>{reads++;return new Promise(r=>{resolve=r;});};
 const a=createCatalogAuto(f.api,f.options),first=a.start('home');await a.start('other');
 await Promise.resolve();await Promise.resolve();
 if(stop)a.stop();resolve({...f.tab});
 // Later reads from the refresh cycle must no longer wait on the selection fixture.
 f.api.runtime.sendMessage=async()=>({...f.tab});await first;
 assert.equal(reads,1);assert.equal(f.stats().sends,stop?0:1);assert.equal(a.state().active,!stop);
 }
});
test('unknown dispatch remains fenced after panel recreation',async()=>{
 const f=fixture();let sends=0;f.options.deliver=async()=>{sends++;throw Error('lost');};
 await createCatalogAuto(f.api,f.options).start('home');
 const reopened=createCatalogAuto(f.api,f.options);await reopened.start('home');
 assert.equal(reopened.state().unknown,true);assert.equal(sends,1);assert.equal(f.stats().reloads,1);
});
test('suspension or another navigation during capture cannot freshen old DOM',async()=>{
 for(const stale of [true,false]){
 const f=fixture();let origin=2;f.options.take=async()=>{
 f.api.devtools.inspectedWindow.eval=(_,cb)=>cb({origin:stale?2:++origin,ready:'complete',age:stale?120000:0});
 return {query:'test',capture_id:'unused'};
 };
 const a=createCatalogAuto(f.api,f.options);await a.start('home');assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
 }
});
test('missing native callback times out, stops and retains durable pending ID',async()=>{
 const f=fixture();f.options.deliver=()=>new Promise(()=>{});f.options.nativeTimeout=1;
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(a.state().active,false);assert.equal(a.state().busy,false);assert.equal(a.state().unknown,true);
 assert(f.stats().events.some(e=>e.message?.includes('NATIVE_TIMEOUT')));
 const reopened=createCatalogAuto(f.api,f.options);await reopened.start('home');assert.equal(reopened.state().unknown,true);
 assert.equal(f.stats().reloads,1);
});
test('receipt reconciliation clears exact confirmed custody without resending or renewing',async()=>{
 const f=fixture();let deliveries=0;f.options.deliver=async()=>{deliveries++;throw Error('lost');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');f.custody.set('lamoda/home',{confirmed:true});
 const reopened=createCatalogAuto(f.api,f.options);await reopened.reconcile('home');assert.equal(reopened.state().unknown,false);
 assert.equal(deliveries,1);assert.equal(f.stats().reloads,1);assert.equal(f.stats().queued.length,0);
});
test('unconfirmed receipt retains durable UNKNOWN and never permits a retry',async()=>{
 const f=fixture();f.options.deliver=async()=>{throw Error('lost');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');await a.reconcile();await a.start('home');
 assert.equal(a.state().unknown,true);assert.equal(f.stats().reloads,1);
});
test('WB timer binds search query and stores its UNKNOWN independently from Lamoda',async()=>{
 const f=fixture();f.tab.url='https://www.wildberries.ru/catalog/0/search.aspx?search=test';
 await f.api.storage.local.set({'lamodaCatalogAutoPending:7':{capture_id:'foreign',context:'home'}});
 f.api.runtime.sendMessage=async m=>{assert.equal(m.operation,'wb_catalog_tab');return {...f.tab};};
 f.options.take=async(_,o)=>{assert.equal(o.store,'wildberries');return {store:'wildberries',context_id:'home',query:'test',capture_id:'wb',captured_at:1000};};
 f.options.deliver=async()=>{throw Error('lost');};
 const a=createCatalogAuto(f.api,{...f.options,store:'wildberries'});await a.start('home');
 assert.equal(a.state().unknown,true);
 assert.equal(f.custody.has('wildberries/home'),true);
 assert.equal((await f.api.storage.local.get('lamodaCatalogAutoPending:7'))['lamodaCatalogAutoPending:7'].capture_id,'foreign');
});
test('destroyed evaluation context during reload waits for replacement without another reload',async()=>{
 const f=fixture();let reloading=false,failed=false;
 f.api.devtools.inspectedWindow.reload=()=>{reloading=true;};
 f.api.devtools.inspectedWindow.eval=(_,cb)=>{
 if(reloading&&!failed){failed=true;cb(undefined,{isException:true});return;}
 cb({origin:reloading?2:1,ready:'complete',age:0});
 };
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(failed,true);assert.equal(a.state().active,true);assert.equal(f.stats().sends,1);
 assert.equal(f.stats().queued.length,1);
});
test('persistent lost context stops after original reload budget with no dispatch',async()=>{
 const f=fixture();let reloads=0;
 f.api.devtools.inspectedWindow.reload=()=>{reloads++;};
 f.api.devtools.inspectedWindow.eval=(_,cb)=>reloads?cb(undefined,{isException:true}):cb({origin:1,ready:'complete',age:0});
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(reloads,1);assert.equal(a.state().active,false);assert.equal(f.stats().sends,0);
 assert(f.stats().events.some(e=>e.message?.includes('RELOAD_TIMEOUT')));
});
test('React grid may mount after document completes; only DOM reads repeat',async()=>{
 const f=fixture();let reads=0;
 f.options.take=async()=>{
 reads++;if(reads<3)throw Error(reads===1?'BROWSER_CATALOG_LAYOUT_UNSUPPORTED':'BROWSER_CATALOG_PRODUCTS_MISSING');
 return {query:'test',capture_id:'fresh'};
 };
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(reads,3);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);assert.equal(a.state().active,true);
});
test('permanently absent grid stops within original budget without import or another reload',async()=>{
 const f=fixture();let reads=0;f.options.take=async()=>{reads++;throw Error('BROWSER_CATALOG_LAYOUT_UNSUPPORTED');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert(reads>1&&reads<31);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
});

test('freshness errors distinguish document change, excessive age and invalid clocks',async()=>{
 for(const [stamp,code] of [
  [{origin:3,ready:'complete',age:0},'BROWSER_CATALOG_DOCUMENT_CHANGED'],
  [{origin:2,ready:'complete',age:60001},'BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED'],
  [{origin:2,ready:'complete',age:-1},'BROWSER_CATALOG_CLOCK_INVALID'],
  [{origin:2,ready:'complete',age:NaN},'BROWSER_CATALOG_CLOCK_INVALID'],
  [{origin:NaN,ready:'complete',age:0},'BROWSER_CATALOG_CLOCK_INVALID']
 ]){
  const f=fixture();let changedOrigin=2;f.options.take=async()=>{
   f.api.devtools.inspectedWindow.eval=(_,cb)=>cb(stamp.origin===3?{...stamp,origin:++changedOrigin}:stamp);
   return {query:'test',capture_id:'not-sent'};
  };
  const a=createCatalogAuto(f.api,f.options);await a.start('home');
  assert.equal(a.state().active,false);assert.equal(a.state().unknown,false);
  assert.equal(f.stats().sends,0);assert.equal(f.stats().reloads,1);assert.equal(f.stats().queued.length,0);
  const log=await loadDiagnostics(f.api.storage.local);
  assert.equal(log.at(-1).catalog_result,code);assert.equal(log.at(-1).catalog_phase,code==='BROWSER_CATALOG_DOCUMENT_CHANGED'?'navigation':'freshness');
  assert.equal(log.at(-1).imported,false);
 }
});

test('document age exactly sixty seconds retains the existing boundary',async()=>{
 const f=fixture();f.options.take=async()=>{
  f.api.devtools.inspectedWindow.eval=(_,cb)=>cb({origin:2,ready:'complete',age:60000});
  return {query:'test',capture_id:'fresh'};
 };
 await createCatalogAuto(f.api,f.options).start('home');assert.equal(f.stats().sends,1);
});

test('late final tab or freshness callback cannot dispatch after the original thirty second budget',async()=>{
 for(const stage of ['tab','stamp']){
  const f=fixture();f.options.take=async()=>{
   if(stage==='stamp')f.api.devtools.inspectedWindow.eval=(_,cb)=>{
    f.advance(31000);cb({origin:2,ready:'complete',age:1000});
   };
   else f.api.runtime.sendMessage=async()=>{f.advance(31000);return {...f.tab};};
   return {query:'test',capture_id:'not-sent'};
  };
  const a=createCatalogAuto(f.api,f.options);await a.start('home');
  assert.equal(f.stats().sends,0);assert.equal(f.stats().reloads,1);assert.equal(f.stats().queued.length,0);
  assert.equal(a.state().active,false);assert.equal(a.state().unknown,false);
  assert.equal((await loadDiagnostics(f.api.storage.local)).at(-1).catalog_result,'BROWSER_CATALOG_RELOAD_TIMEOUT');
 }
});

test('stop while guard preflight is unresolved prevents reload and dispatch',async()=>{
 const f=fixture();let release;f.options.guardCheck=()=>new Promise(resolve=>{release=resolve;});
 const a=createCatalogAuto(f.api,f.options),run=a.start('home');
 for(let i=0;i<100&&!release;i++)await Promise.resolve();assert.equal(typeof release,'function');
 a.stop();release();await run;assert.equal(f.stats().reloads,0);assert.equal(f.stats().sends,0);
});

test('catalog timer journals late cycle and changed tab under one run without query text',async()=>{
 const f=fixture(),a=createCatalogAuto(f.api,f.options);await a.start('home');
 f.tab.windowId=8;f.advance(INTERVAL+9000);await f.stats().queued.shift().fn();
 const {events}=await loadTimerJournal(f.api.storage.local);
 const failure=events.find(r=>r.code==='TAB_CHANGED');assert.ok(failure);
 const start=events.find(r=>r.run_id===failure.run_id&&r.event==='started');
 assert.equal(start.lag_ms,9000);assert.equal(start.trigger,'alarm');assert.equal(failure.stage,'tab');
 assert.equal(failure.generation_id,start.generation_id);assert.equal(JSON.stringify(events).includes('q=test'),false);
 assert.equal(a.state().active,false);assert.equal(f.stats().sends,1);
});

test('unknown dispatch records original fixed failure and distinct durable unknown under one run',async()=>{
 const f=fixture();const captureID='12345678-1234-4234-8234-123456789abc';
 f.options.take=async()=>({query:'test',capture_id:captureID,items:[{}]});
 f.options.deliver=async()=>{throw Error('COOKIE_SECRET');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 const {events}=await loadTimerJournal(f.api.storage.local);
 const cause=events.find(r=>r.code==='BROWSER_CATALOG_REFRESH_FAILED');
 const unknown=events.find(r=>r.code==='SESSION_SYNC_OUTCOME_UNKNOWN');
 assert.ok(cause);assert.ok(unknown);assert.equal(unknown.run_id,cause.run_id);
 assert.equal(unknown.capture_id,captureID);assert.equal(unknown.stage,'dispatch');
 assert.equal(unknown.failure_group,'unknown_outcome');assert.equal(a.state().unknown,true);
 assert.equal(JSON.stringify(events).includes('COOKIE_SECRET'),false);
 const reopened=createCatalogAuto(f.api,f.options);await reopened.start('home');
 assert.equal(reopened.state().unknown,true);assert.equal(f.stats().reloads,1);
});

test('normal-profile timer keeps profile identity through later cycles and reports the real source',async()=>{
 for(const store of ['lamoda','wildberries']){
  const f=fixture();f.api.extension.inIncognitoContext=false;f.tab.incognito=false;
  if(store==='wildberries')f.tab.url='https://www.wildberries.ru/catalog/0/search.aspx?search=test';
  const a=createCatalogAuto(f.api,{...f.options,store});await a.start('home');
  assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
  const diagnostics=await loadDiagnostics(f.api.storage.local);
  assert.equal(diagnostics.at(-1).browser_source,'profile');
  const journal=await loadTimerJournal(f.api.storage.local);
  assert(journal.events.length>0);assert(journal.events.every(e=>e.browser_source==='profile'));
  f.tab.incognito=true;await f.stats().queued.shift().fn();
  assert.equal(a.state().active,false);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
 }
});
test('timer refuses mismatched or unknown browser profiles before reloading',async()=>{
 for(const source of [false,undefined,'false']){
  const f=fixture();f.api.extension.inIncognitoContext=source;
  const a=createCatalogAuto(f.api,f.options);
  if(source===false)await assert.rejects(a.start('home'),/BROWSER_CATALOG_SEARCH_PAGE_REQUIRED/);
  else await assert.rejects(a.start('home'),/BROWSER_CATALOG_DEVTOOLS_REQUIRED/);
  assert.equal(f.stats().reloads,0);assert.equal(f.stats().sends,0);
 }
});

test('normal timer stops on profile replacement during capture without dispatch',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=false;f.tab.incognito=false;
 f.options.take=async()=>{f.tab.incognito=true;return {query:'test',capture_id:'not-sent'};};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(a.state().active,false);assert.equal(a.state().unknown,false);
 assert.equal(f.stats().sends,0);assert.equal(f.stats().reloads,1);
});

for(const store of ['lamoda','wildberries'])test(`${store} recaptures a replacement document without another reload or dispatching old DOM`,async()=>{
 const f=fixture();if(store==='wildberries')f.tab.url='https://www.wildberries.ru/catalog/0/search.aspx?search=test';
 let reads=0,reloads=0,origin=2,delivered=[];
 f.api.devtools.inspectedWindow.eval=(_,cb)=>cb({origin:reads?origin:1,ready:'complete',age:100});
 f.api.devtools.inspectedWindow.reload=()=>{reloads++;reads=1;};
 f.options.take=async()=>{reads++;if(reads===2){origin=3;return {query:'test',capture_id:'old'};}return {query:'test',capture_id:'new'};};
 f.options.deliver=async(_,s)=>{delivered.push(s.capture_id);return {capture_id:s.capture_id,items:1};};
 const a=createCatalogAuto(f.api,{...f.options,store});await a.start('home');
 assert.equal(a.state().active,true);assert.deepEqual(delivered,['new']);assert.equal(reads,3);assert.equal(reloads,1);
 const events=(await loadTimerJournal(f.api.storage.local)).events;
 assert(events.some(e=>e.stage==='freshness'&&e.code==='BROWSER_CATALOG_DOCUMENT_CHANGED'));
});
test('replacement document challenge is never sent',async()=>{
 const f=fixture();let reads=0,origin=1;f.api.devtools.inspectedWindow.reload=()=>{origin=2;};
 f.api.devtools.inspectedWindow.eval=(_,cb)=>cb({origin,ready:'complete',age:0});
 f.options.take=async()=>{if(!reads++){origin=3;return {query:'test',capture_id:'old'};}throw Error('CHALLENGE_REQUIRED');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');assert.equal(reads,2);assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
});
test('return to the pre-reload document never authorizes a recapture',async()=>{
 const f=fixture();let origin=1,reads=0;f.api.devtools.inspectedWindow.reload=()=>{origin=2;};
 f.api.devtools.inspectedWindow.eval=(_,cb)=>cb({origin,ready:'complete',age:0});
 f.options.take=async()=>{reads++;origin=1;return {query:'test',capture_id:'old'};};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(reads,1);assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
});
test('query switch during replacement-document wait stops without sending',async()=>{
 const f=fixture();let origin=1,reads=0;f.api.devtools.inspectedWindow.reload=()=>{origin=2;};
 f.api.devtools.inspectedWindow.eval=(_,cb)=>cb({origin,ready:'complete',age:0});
 f.options.take=async()=>{reads++;origin=3;f.tab.url='https://www.lamoda.ru/catalogsearch/result/?q=other';return {query:'test',capture_id:'old'};};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(reads,1);assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
});
test('unknown auto import blocks another tab for the same store and context',async()=>{
 const f=fixture();let sends=0;f.options.deliver=async()=>{sends++;throw Error('lost');};
 const first=createCatalogAuto(f.api,f.options);await first.start('home');assert.equal(first.state().unknown,true);
 const secondApi={...f.api,devtools:{inspectedWindow:{...f.api.devtools.inspectedWindow,tabId:8}}};
 secondApi.runtime={sendMessage:async()=>({...f.tab,id:8})};
 const second=createCatalogAuto(secondApi,{...f.options,deliver:async()=>{sends++;return {items:1,capture_id:'new'};}});
 await second.start('home');assert.equal(sends,1,'unresolved same-target import must fence other tabs');
});
test('injected telemetry generation and trigger reject invalid values before page actions',async()=>{
 for(const metadata of [{generationId:'bad'},{generationId:null},{generationId:7},{eventTrigger:'arbitrary'}]){
  const f=fixture(),a=createCatalogAuto(f.api,f.options);
  await assert.rejects(()=>a.start('home',metadata),/BROWSER_CATALOG_CAPTURE_FAILED/);
  assert.equal(f.stats().reloads,0);assert.equal(f.stats().sends,0);
 }
});

test('Lamoda waits for an automatic check past one minute without another reload',async()=>{
 const f=fixture();let reads=0;
 f.options.take=async()=>{
  if(reads++<60)throw Error('BROWSER_CATALOG_CHECK_PENDING');
  return {store:'lamoda',context_id:'home',query:'test',capture_id:'fresh',items:[{}]};
 };
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(reads,61);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
 assert.equal(a.state().active,true);assert.equal(f.stats().queued.length,1);a.stop();
});
test('automatic check is bounded and cannot send a challenge as catalog',async()=>{
 const f=fixture();let reads=0;
 f.options.take=async()=>{reads++;throw Error('BROWSER_CATALOG_CHECK_PENDING');};
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert(reads>=60&&reads<=90);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,0);
 assert.equal(a.state().active,false);assert.equal(a.state().unknown,false);
 assert.equal((await loadDiagnostics(f.api.storage.local)).at(-1).catalog_result,'BROWSER_CATALOG_CHECK_PENDING');
});
test('stop and query change during an automatic check prevent dispatch',async()=>{
 for(const change of [false,true]){
  const f=fixture();let a,reads=0;
  f.options.take=async()=>{reads++;if(change)f.tab.url='https://www.lamoda.ru/catalogsearch/result/?q=other';else a.stop();throw Error('BROWSER_CATALOG_CHECK_PENDING');};
  a=createCatalogAuto(f.api,f.options);await a.start('home');
  assert.equal(reads,1);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
 }
});
test('automatic wait keeps document age and store boundaries',async()=>{
 for(const wb of [false,true]){
  const f=fixture();let reads=0;
  if(wb){f.options.store='wildberries';f.tab.url='https://www.wildberries.ru/catalog/0/search.aspx?search=test';}
  f.options.take=async()=>{
   if(wb||reads++<60)throw Error('BROWSER_CATALOG_CHECK_PENDING');
   f.api.devtools.inspectedWindow.eval=(_,cb)=>cb({origin:2,ready:'complete',age:61000});
   return {query:'test',capture_id:'old'};
  };
  const a=createCatalogAuto(f.api,f.options);await a.start('home');
  assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,0);assert.equal(a.state().active,false);
  assert.equal((await loadDiagnostics(f.api.storage.local)).at(-1).catalog_result,
   wb?'BROWSER_CATALOG_CHECK_PENDING':'BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED');
 }
});
test('a late callback after the extended check budget never dispatches',async()=>{
 const f=fixture();let reads=0;
 f.options.take=async()=>{
  if(!reads++)throw Error('BROWSER_CATALOG_CHECK_PENDING');
  f.advance(90001);return {query:'test',capture_id:'late'};
 };
 const a=createCatalogAuto(f.api,f.options);await a.start('home');
 assert.equal(f.stats().sends,0);assert.equal(a.state().unknown,false);assert.equal(a.state().active,false);
});
