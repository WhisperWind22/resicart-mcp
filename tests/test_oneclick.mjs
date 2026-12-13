import test from 'node:test';
import assert from 'node:assert/strict';
const m=await import('../extensions/wb-session-capture/oneclick.mjs').catch(()=>({}));
test('one-click orchestrator is present',()=>assert.equal(typeof m.runConnections,'function'));
test('connections can be validated before opening any tabs',()=>assert.equal(typeof m.connections,'function'));
import {STORES,collect} from '../extensions/wb-session-capture/stores.mjs';
const job=(store='ozon',scope='catalog')=>({store,scope,context:scope==='catalog'?'home':'primary',accountConsent:scope==='account',ssoConsent:false});
function fixture({incognito=true}={}){
 let next=1;const tabs=new Map(),state={},sent=[],opened=[],closed=[];let beforeSend=()=>{};
 const api={extension:{inIncognitoContext:incognito},permissions:{contains:async()=>true},
  windows:{get:async id=>({id,incognito:api.extension.inIncognitoContext})},
  storage:{local:{get:async k=>({[k]:state[k]}),set:async values=>Object.assign(state,structuredClone(values))}},
  tabs:{create:async o=>{const t={...o,id:next++,incognito:api.extension.inIncognitoContext,status:'complete'};tabs.set(t.id,t);opened.push(t);return t;},
   get:async id=>{if(!tabs.has(id))throw Error('gone');return {...tabs.get(id)};},remove:async id=>{tabs.delete(id);closed.push(id);}},
  cookies:{getAllCookieStores:async()=>[{id:'private',tabIds:[...tabs.values()].filter(t=>t.incognito).map(t=>t.id)},
   {id:'profile',tabIds:[...tabs.values()].filter(t=>!t.incognito).map(t=>t.id)}],
   getAll:async d=>[{name:'fixture',value:d.storeId+'-fixture-secret',domain:d.domain,path:'/',storeId:d.storeId,secure:true,httpOnly:true,hostOnly:true,sameSite:'lax',session:true}]},
  runtime:{sendNativeMessage:async(host,r)=>{await beforeSend(r);sent.push(r);return r.operation==='import_wb'?
   {version:1,request_id:r.request_id,context_id:r.context_id,captured_at:r.snapshot.captured_at,imported:true,live_verified:false,reload_strategy:'new_reader_per_request',auth_context_valid:true}:
   {version:1,request_id:r.request_id,context_id:r.context_id,store:r.snapshot.store,scope:r.snapshot.scope,imported:true,live_verified:false,authenticated_verified:false,reload_strategy:'restart_required',address_verification_required:false};}}};
 return {api,state,tabs,sent,opened,closed,onSend:f=>beforeSend=f};
}
const options={windowId:8,lentaCapture:async(api,tabId,opts)=>({...await collect(api,'lenta',{...opts,tabId,userAgent:'Fixture'}),lenta_catalog:{version:1,captured_at:Date.now()/1000}}),wait:async()=> 'READY',wbCapture:async()=>({version:1,store:'wildberries',captured_at:Date.now()/1000,headers:{cookie:'fixture-secret'}})};
test('timer run links an uncertain native request without retrying or changing ownership',async()=>{
 const {loadTimerJournal}=await import('../extensions/wb-session-capture/timer-diagnostics.mjs');
 const f=fixture(),get=f.api.storage.local.get;
 f.api.storage.local.get=async key=>key===null?structuredClone(f.state):get(key);
 const run='11111111-1111-4111-8111-111111111111',generation='22222222-2222-4222-8222-222222222222';
 let requestId,calls=0;
 f.onSend(r=>{requestId=r.request_id;calls++;throw Error('PRIVATE_TRANSPORT_ERROR');});
 const rows=await m.runConnections(f.api,[job()],{...options,automatic:true,
  diagnosticContext:{run_id:run,generation_id:generation}});
 assert.equal(calls,1);assert.equal(rows[0].code,'UNKNOWN_RESULT');assert.equal(rows[0].imported,null);
 const log=await loadTimerJournal(f.api.storage.local);
 const dispatch=log.events.find(e=>e.stage==='dispatch'),result=log.events.find(e=>e.code==='UNKNOWN_RESULT');
 for(const e of [dispatch,result]){
  assert.equal(e.run_id,run);assert.equal(e.generation_id,generation);assert.equal(e.request_id,requestId);
 }
 assert.notEqual(rows[0].run_id,run); // Scheduler correlation never replaces queue ownership.
 assert.ok(!JSON.stringify(f.state).includes('PRIVATE_TRANSPORT_ERROR'));
});
test('all catalog stores use one sequential action, existing import contracts and metadata-only storage',async()=>{
 const f=fixture(),jobs=Object.keys(STORES).filter(s=>s!=='ozon_fresh').map(s=>job(s));
 const rows=await m.runConnections(f.api,jobs,options);
 assert.equal(rows.length,12);assert.equal(f.sent.length,12);assert.equal(f.opened.length,12);
 const timer=await import('../extensions/wb-session-capture/timer-diagnostics.mjs');
 const log=await timer.loadTimerJournal(f.api.storage.local);
 assert(log.events.filter(e=>e.code==='IMPORTED_UNVERIFIED').every(e=>e.stage==='finalize'));
 assert(log.events.filter(e=>e.code==='SENDING').every(e=>e.failure_group==='none'));
 assert.equal(f.closed.length,12);assert(rows.every(r=>r.imported&&!r.live_verified&&!r.authenticated_verified));
 assert(!JSON.stringify(f.state).includes('fixture-secret'));
 assert(f.opened.every(t=>t.active===false&&t.windowId===8));
});
for(const store of ['ozon','wildberries','lavka','lamoda'])test(`account consent preserved: ${store}`,async()=>{
 const f=fixture();await m.runConnections(f.api,[job(store,'account')],options);
 assert.equal(f.sent[0].snapshot.scope,'account');assert.equal(f.sent[0].snapshot.account_consent,true);
 assert.equal(f.sent[0].snapshot.context_id,'primary');
});
test('Ozon/Fresh same destination cannot overwrite each other',()=>assert.throws(()=>m.connections([job('ozon'),job('ozon_fresh')]),/DUPLICATE/));
for(const change of [{scope:'bad'},{context:'../x'},{accountConsent:true},{ssoConsent:true},{store:'evil'},{url:'https://evil.test'}])
 test(`reject invalid connection ${JSON.stringify(change)}`,()=>assert.throws(()=>m.connections([{...job(),...change}])));
test('permission denial sends nothing',async()=>{
 const f=fixture();f.api.permissions.contains=async()=>false;
 await assert.rejects(m.runConnections(f.api,[job()],options),/PERMISSION_DENIED/);assert.equal(f.opened.length,0);
});
test('WB timeout persists bounded observation in diagnostics but never in journal',async()=>{
 const f=fixture(),counts=Object.fromEntries(['requests','exact_requests','unknown_catalog','extra','extra_matched','matched','request_rejected',
  'response_ok','response_unpaired','finished','cached','http_other','mime_other','invalid_event','stale',
  'no_wire_cookie','paired','evicted','evicted_matched','body_invalid'].map(k=>[k,0]));
 const error=Error('WB_CAPTURE_TIMEOUT');error.wb_observation={phase:'observe',...counts,requests:1,private:'PRIVATE_SECRET'};
 const rows=await m.runConnections(f.api,[job('wildberries')],{...options,wbCapture:async()=>{throw error;}});
 assert.equal(rows[0].code,'WB_CAPTURE_TIMEOUT');assert.equal(f.sent.length,0);
 const event=f.state['localcart.oneclick.diagnostics.v1'].events.find(e=>e.code==='WB_CAPTURE_TIMEOUT');
 assert.equal(event.wb_observation.requests,1);assert(!JSON.stringify(f.state).includes('PRIVATE_SECRET'));
 assert.equal(f.state[m.JOURNAL].rows[0].wb_observation,undefined);
});
test('normal browser cannot silently export private accounts',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=false;
 await assert.rejects(m.runConnections(f.api,[job('lavka','account')],options),/INCOGNITO/);assert.equal(f.sent.length,0);
});
test('CAPTCHA for one store does not block other stores; resume does not repeat success',async()=>{
 const f=fixture();const jobs=[job('ozon'),job('lavka')];
 let rows=await m.runConnections(f.api,jobs,{...options,wait:async(_a,_id,j)=>j.store==='ozon'?'NEEDS_USER':'READY'});
 assert.equal(f.sent.length,1);assert.equal(rows[0].code,'NEEDS_USER');const opened=f.opened.length;
 rows=await m.runConnections(f.api,jobs,{...options,resume:true});
 assert.equal(f.sent.length,2);assert.equal(f.opened.length,opened);assert(rows.every(r=>r.imported));
});
test('uncertainty is persisted before native send and cannot be retried',async()=>{
 const f=fixture();f.onSend(()=>{assert.equal(f.state[m.JOURNAL].rows[0].code,'SENDING');throw Error('secret bearer');});
 const a=await m.runConnections(f.api,[job()],options);assert.equal(a[0].code,'UNKNOWN_RESULT');assert.equal(a[0].imported,null);
 const opened=f.opened.length;await m.runConnections(f.api,[job()],options);assert.equal(f.opened.length,opened);
 assert(!JSON.stringify(f.state).includes('secret bearer'));
});
test('a dashboard crash while native import is in flight is not a clean failure',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:[{...job(),code:'SENDING'}]};
 const rows=await m.runConnections(f.api,[job()],options);assert.equal(rows[0].code,'UNKNOWN_RESULT');assert.equal(f.sent.length,0);
});
test('cancel after one import stops later stores, not the completed import',async()=>{
 const f=fixture(),c=new AbortController();f.onSend(()=>c.abort());
 const rows=await m.runConnections(f.api,[job('ozon'),job('lavka')],{...options,signal:c.signal});
 assert.equal(rows[0].code,'IMPORTED_UNVERIFIED');assert.equal(rows[1].code,'CANCELLED');assert.equal(f.sent.length,1);
});
test('wrong native receipt is never shown as successful',async()=>{
 const f=fixture();f.api.runtime.sendNativeMessage=async()=>({imported:true});
 assert.equal((await m.runConnections(f.api,[job()],options))[0].code,'UNKNOWN_RESULT');
});
for(const [imported,error,code] of [
 [false,'WB_NATIVE_INPUT_INVALID','IMPORT_REJECTED'],
 [false,'WB_DESTINATION_CHANGED','IMPORT_REJECTED'],
 [null,'WB_DESTINATION_CHANGED','UNKNOWN_RESULT'],
 [true,'WB_IMPORTED_CONTEXT_NOT_READY','IMPORTED_NOT_READY']
])test(`WB receipt preserves a confirmed outcome and safe diagnostic: ${code}`,async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,request)=>{
  const accepted=await send(host,request);
  return {version:1,request_id:accepted.request_id,context_id:accepted.context_id,
   captured_at:accepted.captured_at,imported,live_verified:false,error};
 };
 const jobs=[job('wildberries')],rows=await m.runConnections(f.api,jobs,options);
 assert.equal(rows[0].code,code);assert.equal(rows[0].imported,imported);
 assert.equal(rows[0].error_code,error);
 assert.equal(f.state[m.JOURNAL].rows[0].error_code,error);
 assert.equal(f.sent.length,1);
 assert.equal(m.canResume(code),true);
 if(imported!==false){
  await m.runConnections(f.api,jobs,options);
  await m.runConnections(f.api,jobs,{...options,resume:true});
  assert.equal(f.sent.length,1);
 }else{
  f.api.runtime.sendNativeMessage=send;
  const resumed=await m.runConnections(f.api,jobs,{...options,resume:true});
  assert.equal(resumed[0].code,'IMPORTED_UNVERIFIED');
  assert.equal(resumed[0].error_code,undefined);assert.equal(f.sent.length,2);
 }
});
test('an uncorrelated rejection remains unknown and cannot authorize a retry',async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,request)=>({...await send(host,request),
  request_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',imported:false,error:'WB_NATIVE_INPUT_INVALID'});
 const jobs=[job('wildberries')],row=(await m.runConnections(f.api,jobs,options))[0];
 assert.equal(row.code,'UNKNOWN_RESULT');assert.equal(row.imported,null);
 assert.equal(row.error_code,'WB_NATIVE_INVALID_RECEIPT');
 await m.runConnections(f.api,jobs,options);assert.equal(f.sent.length,1);
});
test('unknown uppercase native error values are not saved as diagnostics',async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,request)=>({...await send(host,request),
  imported:false,error:'PRIVATE_BEARER_VALUE'});
 const row=(await m.runConnections(f.api,[job('wildberries')],options))[0];
 assert.equal(row.code,'IMPORT_REJECTED');assert.equal(row.error_code,'NATIVE_IMPORT_REJECTED');
 assert(!JSON.stringify(f.state).includes('PRIVATE_BEARER_VALUE'));
 assert(!JSON.stringify(m.safeRow({...job(),code:'UNKNOWN_RESULT',error_code:'PRIVATE_BEARER_VALUE'})).includes('PRIVATE_BEARER_VALUE'));
});
for(const [imported,error,code] of [
 [false,'NATIVE_REQUEST_INVALID','IMPORT_REJECTED'],
 [null,'SESSION_SYNC_OUTCOME_UNKNOWN','UNKNOWN_RESULT'],
 [true,'SESSION_IMPORT_REJECTED','IMPORTED_NOT_READY']
])test(`cookie-store receipts use the same confirmed outcome contract: ${code}`,async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,request)=>({...await send(host,request),imported,error});
 const jobs=[job('lavka','account')],row=(await m.runConnections(f.api,jobs,options))[0];
 assert.equal(row.code,code);assert.equal(row.imported,imported);assert.equal(row.error_code,error);
 assert.equal(f.sent.length,1);
 if(imported!==false){await m.runConnections(f.api,jobs,options);assert.equal(f.sent.length,1);}
});
test('cookie-store rejection without a valid error receipt remains unknown',async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,request)=>({...await send(host,request),imported:false});
 const row=(await m.runConnections(f.api,[job()],options))[0];
 assert.equal(row.code,'UNKNOWN_RESULT');assert.equal(row.imported,null);
 assert.equal(row.error_code,'NATIVE_RECEIPT_INVALID');
});
for(const metadata of [{reload_strategy:'invalid'},{address_verification_required:'false'}])
test(`malformed cookie-store rejection metadata cannot authorize a retry: ${JSON.stringify(metadata)}`,async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,request)=>({...await send(host,request),
  imported:false,error:'SESSION_IMPORT_BUSY',...metadata});
 const jobs=[job()],row=(await m.runConnections(f.api,jobs,options))[0];
 assert.equal(row.code,'UNKNOWN_RESULT');assert.equal(row.imported,null);
 assert.equal(row.error_code,'NATIVE_RECEIPT_INVALID');
 await m.runConnections(f.api,jobs,{...options,resume:true});
 await m.runConnections(f.api,jobs,options);assert.equal(f.sent.length,1);
});
test('a confirmed rejection may omit success-only cookie-store metadata',async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,request)=>{
  const receipt={...await send(host,request),imported:false,error:'SESSION_IMPORT_BUSY'};
  delete receipt.reload_strategy;delete receipt.address_verification_required;
  return receipt;
 };
 const row=(await m.runConnections(f.api,[job()],options))[0];
 assert.equal(row.code,'IMPORT_REJECTED');assert.equal(row.imported,false);
 assert.equal(row.error_code,'SESSION_IMPORT_BUSY');
});
test('hang in native receiver produces uncertainty once, not retries',async()=>{
 const f=fixture();f.api.runtime.sendNativeMessage=()=>new Promise(()=>{});
 const rows=await m.runConnections(f.api,[job()],{...options,nativeTimeout:5});
 assert.equal(rows[0].code,'UNKNOWN_RESULT');assert.equal(f.opened.length,1);
});
test('leaving a store before capture never exports cookies from a redirected sign-in page',async()=>{
 const f=fixture();f.api.scripting={executeScript:()=>{throw Error('must not run');}};
 const t=await f.api.tabs.create({windowId:8,url:'https://passport.yandex.ru/auth'});
 assert.equal(await m.waitPage(f.api,t.id,job('lavka'),{timeout:20}),'NEEDS_USER');
});
test('wait checks actual page challenge, not merely a completed page load',async()=>{
 const f=fixture();f.api.scripting={executeScript:async()=>[{result:{challenge:true,login:false,ready:true}}]};
 const t=await f.api.tabs.create({windowId:8,url:'https://www.ozon.ru/'});
 assert.equal(await m.waitPage(f.api,t.id,job(),{timeout:20}),'NEEDS_USER');
});
test('a stalled automatic AliExpress navigation gets one checked reload before capture',async t=>{
 let now=0,reloads=0; t.mock.method(Date,'now',()=>now);
 const f=fixture({incognito:false}),tab=await f.api.tabs.create({windowId:8,url:'https://aliexpress.ru/'});
 f.tabs.get(tab.id).status='loading';
 f.api.scripting={executeScript:async details=>{
  if(!reloads)assert.equal(details.injectImmediately,true);
  return [{result:{challenge:false,login:false,ready:reloads>0}}];
 }};
 f.api.tabs.reload=async id=>{assert.equal(id,tab.id);reloads++;f.tabs.get(id).status='complete';};
 assert.equal(await m.waitPage(f.api,tab.id,job('aliexpress'),{browserSource:'profile',windowId:8,
  timeout:100,sleep:async()=>{now+=250;},retryNavigation:true}),'READY');
 assert.equal(reloads,1);assert.equal(f.sent.length,0);
});
for(const outcome of ['still_loading','challenge','login','redirect','cancel'])
test(`stalled AliExpress reload remains bounded and refuses ${outcome}`,async t=>{
 let now=0,reloads=0;t.mock.method(Date,'now',()=>now);
 const f=fixture({incognito:false}),tab=await f.api.tabs.create({windowId:8,url:'https://aliexpress.ru/'}),controller=new AbortController();
 f.tabs.get(tab.id).status='loading';
 f.api.scripting={executeScript:async()=>{
  if(outcome==='redirect')f.tabs.get(tab.id).url='https://example.com/';
  if(outcome==='cancel')controller.abort();
  return [{result:{challenge:outcome==='challenge',login:outcome==='login',ready:false}}];
 }};
 f.api.tabs.reload=async()=>{reloads++;};
 const pending=m.waitPage(f.api,tab.id,job('aliexpress'),{browserSource:'profile',windowId:8,signal:controller.signal,
  timeout:100,sleep:async()=>{now+=250;},retryNavigation:true});
 if(outcome==='redirect')await assert.rejects(pending,/TAB_CHANGED/);
 else if(outcome==='cancel')await assert.rejects(pending,/CANCELLED/);
 else assert.equal(await pending,outcome==='still_loading'?'TAB_TIMEOUT':'NEEDS_USER');
 assert.equal(reloads,outcome==='still_loading'?1:0);assert.equal(f.sent.length,0);
});
test('automatic navigation retry is requested only for AliExpress, never a manual queue',async()=>{
 for(const automatic of [false,true]){
  const f=fixture({incognito:false}),seen=[];
  await m.runConnections(f.api,[job('aliexpress'),job('ozon')],{...options,browserSource:'profile',automatic,
   wait:async(_api,_id,j,o)=>{seen.push([j.store,o.retryNavigation]);return 'READY';}});
  assert.deepEqual(seen,[['aliexpress',automatic],['ozon',false]]);
 }
});
test('automatic AliExpress timeout retires only its own unchanged root page',async()=>{
 for(const mode of ['automatic','manual','navigated']){
  const f=fixture({incognito:false});
  const rows=await m.runConnections(f.api,[job('aliexpress')],{...options,browserSource:'profile',automatic:mode!=='manual',
   wait:async(_api,id)=>{if(mode==='navigated')f.tabs.get(id).url='https://aliexpress.ru/account';return 'TAB_TIMEOUT';}});
  assert.equal(rows[0].code,'TAB_TIMEOUT');assert.equal(rows[0].imported,false);assert.equal(f.sent.length,0);
  assert.equal(f.closed.length,mode==='automatic'?1:0);
 }
});
test('permission set is restricted to connected shops; Yandex SSO is separate',()=>{
 const p=m.requestedPermissions([job()]);assert.equal(p.origins.length,1);assert(!p.origins.some(x=>x.includes('yandex')));
 for(const scope of ['catalog','account'])
  assert.deepEqual(m.requestedPermissions([job('lavka',scope)]).origins,['https://lavka.yandex.ru/*']);
});
test('raw server messages are never persisted',()=>assert(!JSON.stringify(m.safeRow({...job(),code:'SECRET',cookie:'RAW',error:'RAW'})).includes('RAW')));
test('pre-dispatch interruption can resume while an in-flight send remains uncertain',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:[{...job(),code:'CAPTURING',tabId:7}]};
 const rows=await m.loadJournal(f.api.storage.local);assert.equal(rows[0].code,'CANCELLED');assert(m.canResume(rows[0].code));
});
test('capture refuses a same-store address navigation during cookie read',async()=>{
 const f=fixture();const original=f.api.cookies.getAll;
 f.api.cookies.getAll=async details=>{const out=await original(details);for(const t of f.tabs.values())t.url='https://www.ozon.ru/?addressChanged=1';return out;};
 const rows=await m.runConnections(f.api,[job()],options);assert.equal(rows[0].code,'TAB_CHANGED');assert.equal(f.sent.length,0);
});
for(const store of ['ozon','wildberries','lavka','lamoda'])test(`current profile exports the selected account's cookie jar: ${store}`,async()=>{
 const f=fixture({incognito:false});
 const rows=await m.runConnections(f.api,[job(store,'account')],{...options,browserSource:'profile'});
 assert.equal(rows[0].code,'IMPORTED_UNVERIFIED');assert.equal(rows[0].browser_source,'profile');
 assert.equal(f.sent.length,1);
 const snapshot=f.sent[0].snapshot;
 assert.equal(snapshot.incognito,false);assert.equal(snapshot.browser_source,'profile');
 assert.equal(snapshot.account_consent,true);assert.equal(snapshot.yandex_sso_consent,false);
 assert(snapshot.cookies.every(c=>c.value==='profile-fixture-secret'));
 assert.equal(f.state[m.JOURNAL].rows[0].browser_source,'profile');
 assert(!JSON.stringify(f.state).includes('fixture-secret'));
});
test('current profile supports every catalog store and passes its source into WB capture',async()=>{
 const f=fixture({incognito:false}),jobs=Object.keys(STORES).filter(s=>s!=='ozon_fresh').map(s=>job(s));let captured=false;
 const rows=await m.runConnections(f.api,jobs,{...options,browserSource:'profile',wbCapture:async(api,id,opts)=>{
  assert.equal(api,f.api);assert.equal(opts.browserSource,'profile');assert.equal((await api.tabs.get(id)).incognito,false);
  captured=true;return options.wbCapture();
 }});
 assert(captured);assert.equal(f.sent.length,12);assert(rows.every(r=>r.imported&&r.browser_source==='profile'));
 assert(f.opened.every(t=>t.incognito===false));
});
test('explicit private mode exports a private snapshot, never normal-profile cookies',async()=>{
 const f=fixture();
 const rows=await m.runConnections(f.api,[job('lavka','account')],{...options,browserSource:'incognito'});
 assert.equal(rows[0].browser_source,'incognito');assert.equal(f.sent[0].snapshot.incognito,true);
 assert.equal(f.sent[0].snapshot.browser_source,'incognito');
 assert(f.sent[0].snapshot.cookies.every(c=>c.value==='private-fixture-secret'));
});
test('a private dashboard cannot silently use the current profile',async()=>{
 const f=fixture();
 await assert.rejects(m.runConnections(f.api,[job()],{...options,browserSource:'profile'}),/PROFILE_REQUIRED/);
 assert.equal(f.opened.length,0);assert.equal(f.sent.length,0);
});
test('the target window must match the chosen source before any tab is opened',async()=>{
 const f=fixture({incognito:false});f.api.windows.get=async id=>({id,incognito:true});
 await assert.rejects(m.runConnections(f.api,[job()],{...options,browserSource:'profile'}),/TAB_CHANGED/);
 assert.equal(f.opened.length,0);assert.equal(f.sent.length,0);
});
for(const source of [null,'auto','false',false])test(`unknown browser source cannot choose a cookie jar: ${String(source)}`,async()=>{
 const f=fixture({incognito:false});
 await assert.rejects(m.runConnections(f.api,[job()],{...options,browserSource:source}),/BROWSER_SOURCE_INVALID/);
 assert.equal(f.opened.length,0);assert.equal(f.sent.length,0);
});
test('a new tab in the wrong context is not inspected or exported',async()=>{
 const f=fixture({incognito:false}),create=f.api.tabs.create;
 f.api.tabs.create=async o=>({...await create(o),incognito:true});
 const row=(await m.runConnections(f.api,[job()],{...options,browserSource:'profile',wait:()=>{throw Error('must not inspect');}}))[0];
 assert.equal(row.code,'TAB_CHANGED');assert.equal(f.sent.length,0);
});
test('a window move during capture prevents native dispatch',async()=>{
 const f=fixture({incognito:false}),getAll=f.api.cookies.getAll;
 f.api.cookies.getAll=async q=>{const cookies=await getAll(q);for(const t of f.tabs.values())t.windowId=99;return cookies;};
 const row=(await m.runConnections(f.api,[job()],{...options,browserSource:'profile'}))[0];
 assert.equal(row.code,'TAB_CHANGED');assert.equal(f.sent.length,0);
});
test('navigation during the durable sending marker is detected before native dispatch',async()=>{
 const f=fixture({incognito:false}),set=f.api.storage.local.set;
 f.api.storage.local.set=async values=>{
  await set(values);
  if(values[m.JOURNAL]?.rows.some(r=>r.code==='SENDING'))for(const t of f.tabs.values())t.url='https://www.ozon.ru/?other-address';
 };
 const row=(await m.runConnections(f.api,[job()],{...options,browserSource:'profile'}))[0];
 assert.equal(row.code,'TAB_CHANGED');assert.equal(row.imported,false);assert.equal(f.sent.length,0);
});
test('stop during journal persistence cancels before the native request starts',async()=>{
 const f=fixture(),c=new AbortController(),set=f.api.storage.local.set;
 f.api.storage.local.set=async values=>{await set(values);if(values[m.JOURNAL]?.rows.some(r=>r.code==='SENDING'))c.abort();};
 const row=(await m.runConnections(f.api,[job()],{...options,signal:c.signal}))[0];
 assert.equal(row.code,'CANCELLED');assert.equal(row.imported,false);assert.equal(f.sent.length,0);
});
test('resume reuses only a tab captured from the same source',async()=>{
 const f=fixture({incognito:false});
 const existing=await f.api.tabs.create({windowId:8,url:'https://www.ozon.ru/'});
 f.state[m.JOURNAL]={version:1,rows:[{...job(),code:'NEEDS_USER',tabId:existing.id,browser_source:'incognito'}]};
 const rows=await m.runConnections(f.api,[job()],{...options,browserSource:'profile',resume:true});
 assert.equal(f.opened.length,2);assert.equal(rows[0].tabId,2);assert(f.tabs.has(existing.id));
 assert.equal(f.sent.length,1);
});
test('switching source cannot bypass an uncertain native import for the same server target',async()=>{
 const f=fixture();f.onSend(()=>{throw Error('transport disconnected');});
 const before=await m.runConnections(f.api,[job()],options);
 assert.equal(before[0].code,'UNKNOWN_RESULT');assert.equal(before[0].browser_source,'incognito');
 f.api.extension.inIncognitoContext=false;const count=f.opened.length;
 for(const resume of [false,true]){
  const rows=await m.runConnections(f.api,[job()],{...options,browserSource:'profile',resume});
  assert.equal(rows[0].code,'UNKNOWN_RESULT');assert.equal(rows[0].browser_source,'incognito');
 }
 assert.equal(f.opened.length,count);
});
test('legacy journal rows retain their private source',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:[{...job(),code:'NEEDS_USER',tabId:4}]};
 assert.equal((await m.loadJournal(f.api.storage.local))[0].browser_source,'incognito');
});
test('waitPage inspects a loaded profile page and rejects changes during inspection',async()=>{
 const f=fixture({incognito:false});
 f.api.scripting={executeScript:async()=>[{result:{challenge:false,login:false,ready:true}}]};
 const tab=await f.api.tabs.create({windowId:8,url:'https://www.ozon.ru/'});
 assert.equal(await m.waitPage(f.api,tab.id,job(),{browserSource:'profile',windowId:8}),'READY');
 f.api.scripting.executeScript=async()=>{f.tabs.get(tab.id).windowId=9;return [{result:{challenge:false,login:false,ready:true}}];};
 await assert.rejects(m.waitPage(f.api,tab.id,job(),{browserSource:'profile',windowId:8}),/TAB_CHANGED/);
});
test('native timeout and transport failure retain only safe diagnostic codes',async()=>{
 const a=fixture(),b=fixture();a.api.runtime.sendNativeMessage=()=>new Promise(()=>{});
 const timeout=(await m.runConnections(a.api,[job()],{...options,nativeTimeout:5}))[0];
 assert.equal(timeout.code,'UNKNOWN_RESULT');assert.equal(timeout.error_code,'NATIVE_TIMEOUT');
 b.api.runtime.sendNativeMessage=async()=>{throw Error('private cookie payload');};
 const failure=(await m.runConnections(b.api,[job()],options))[0];
 assert.equal(failure.code,'UNKNOWN_RESULT');assert.equal(failure.error_code,'NATIVE_HELPER_UNAVAILABLE');
 assert(!JSON.stringify(b.state).includes('private cookie payload'));
});
for(const [code,imported] of [['UNKNOWN_RESULT',null],['IMPORTED_NOT_READY',true],['SENDING',false]])
test(`removing a connection cannot erase its unresolved destination: ${code}`,async()=>{
 const f=fixture(),pending={...job('wildberries'),code,imported};
 f.state[m.JOURNAL]={version:1,rows:[pending]};
 await m.runConnections(f.api,[job()],options);
 const saved=await m.loadJournal(f.api.storage.local),wb=saved.find(r=>r.store==='wildberries');
 assert(wb);assert.equal(wb.code,code==='SENDING'?'UNKNOWN_RESULT':code);
 assert.equal(f.state[m.JOURNAL].rows.find(r=>r.store==='wildberries').code,code);
 const row=(await m.runConnections(f.api,[job('wildberries')],options))[0];
 assert.equal(row.code,wb.code);assert.equal(f.sent.length,1);assert.equal(f.opened.length,1);
});
test('switching account to catalog preserves uncertainty in the other server scope',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:[{...job('lavka','account'),code:'UNKNOWN_RESULT',imported:null}]};
 const catalog=await m.runConnections(f.api,[job('lavka')],options);
 assert.equal(catalog[0].code,'IMPORTED_UNVERIFIED');assert.equal(f.sent.length,1);
 const account=await m.runConnections(f.api,[job('lavka','account')],options);
 assert.equal(account[0].code,'UNKNOWN_RESULT');assert.equal(f.sent.length,1);
});
for(const [prior,next] of [['ozon_fresh','ozon'],['ozon','ozon_fresh']])
test(`Ozon Fresh and Ozon share the unresolved destination: ${prior} to ${next}`,async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:[{...job(prior),code:'UNKNOWN_RESULT',imported:null}]};
 assert.equal((await m.runConnections(f.api,[job(next)],options))[0].code,'UNKNOWN_RESULT');
 assert.equal(f.sent.length,0);assert.equal(f.opened.length,0);
});
const pendingRow=i=>({...job('lamoda'),context:'context_'+i,code:'UNKNOWN_RESULT',imported:null});
test('journal supports more than thirteen destinations without dropping pending outcomes',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:Array.from({length:20},(_,i)=>pendingRow(i))};
 await m.runConnections(f.api,[job()],options);
 const rows=await m.loadJournal(f.api.storage.local);
 assert.equal(rows.length,21);assert.equal(rows.filter(r=>r.code==='UNKNOWN_RESULT').length,20);
});
test('full unresolved journal blocks new destinations without modifying it',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:Array.from({length:m.MAX_JOURNAL_ROWS},(_,i)=>pendingRow(i))};
 const before=structuredClone(f.state);
 await assert.rejects(m.runConnections(f.api,[job()],options),/JOURNAL_FULL/);
 assert.deepEqual(f.state,before);assert.equal(f.opened.length,0);assert.equal(f.sent.length,0);
 const existing={...job('lamoda'),context:'context_0'};
 assert.equal((await m.runConnections(f.api,[existing],options))[0].code,'UNKNOWN_RESULT');
});
test('only completed unselected rows are pruned when making room in the journal',async()=>{
 const f=fixture(),pending=Array.from({length:98},(_,i)=>pendingRow(i));
 f.state[m.JOURNAL]={version:1,rows:[...pending,
  {...job('lamoda'),context:'old_success',code:'IMPORTED_UNVERIFIED',imported:true},
  {...job('lamoda'),context:'acknowledged',code:'CANCELLED',imported:false}]};
 await m.runConnections(f.api,[job()],options);
 const rows=await m.loadJournal(f.api.storage.local);
 assert.equal(rows.length,99);assert.equal(rows.filter(r=>r.code==='UNKNOWN_RESULT').length,98);
 assert(!rows.some(r=>['old_success','acknowledged'].includes(r.context)));
});
const corruptJournals=[null,{version:2,rows:[]},{version:1,rows:'bad'},
 {version:1,rows:[{...job(),code:'invented',imported:false}]},
 {version:1,rows:[{...job(),code:'CANCELLED',imported:null}]},
 {version:1,rows:[{...job(),context:'../other',code:'UNKNOWN_RESULT',imported:null}]},
 {version:1,rows:[{...job(),code:'UNKNOWN_RESULT',imported:null,browser_source:'auto'}]},
 {version:1,rows:[{...job(),code:'UNKNOWN_RESULT',imported:null,run_id:'invalid'}]},
 {version:1,rows:[{...job(),code:'UNKNOWN_RESULT',imported:null},{...job('ozon_fresh'),code:'UNKNOWN_RESULT',imported:null}]}];
for(const [i,journal] of corruptJournals.entries())test(`a corrupt journal fails closed before opening tabs: case ${i+1}`,async()=>{
 const f=fixture();f.state[m.JOURNAL]=structuredClone(journal);
 await assert.rejects(m.runConnections(f.api,[job()],options),/JOURNAL_INVALID/);
 assert.deepEqual(f.state[m.JOURNAL],journal);assert.equal(f.opened.length,0);assert.equal(f.sent.length,0);
});
test('an over-limit stored journal is never interpreted as an empty history',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:Array.from({length:m.MAX_JOURNAL_ROWS+1},(_,i)=>pendingRow(i))};
 await assert.rejects(m.loadJournal(f.api.storage.local),/JOURNAL_FULL/);
 await assert.rejects(m.runConnections(f.api,[job()],options),/JOURNAL_FULL/);
 assert.equal(f.opened.length,0);assert.equal(f.state[m.JOURNAL].rows.length,m.MAX_JOURNAL_ROWS+1);
});
test('losing ownership of the durable sending marker stops the request before dispatch',async()=>{
 const f=fixture(),set=f.api.storage.local.set;
 const other=m.safeRow({...job(),code:'UNKNOWN_RESULT',imported:null,browser_source:'profile',run_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'});
 f.api.storage.local.set=async values=>{
  await set(values);
  if(values[m.JOURNAL]?.rows.some(r=>r.code==='SENDING'))await set({[m.JOURNAL]:{version:1,rows:[other]}});
 };
 const row=(await m.runConnections(f.api,[job()],options))[0];
 assert.equal(row.code,'UNKNOWN_RESULT');assert.equal(row.run_id,other.run_id);assert.equal(f.sent.length,0);
 assert.deepEqual(f.state[m.JOURNAL].rows,[other]);
});
test('a late successful receipt cannot overwrite another run unresolved outcome',async()=>{
 const f=fixture();
 const other=m.safeRow({...job(),code:'UNKNOWN_RESULT',imported:null,browser_source:'profile',run_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'});
 f.onSend(async()=>{await f.api.storage.local.set({[m.JOURNAL]:{version:1,rows:[other]}});});
 const row=(await m.runConnections(f.api,[job()],options))[0];
 assert.equal(f.sent.length,1);assert.equal(row.code,'UNKNOWN_RESULT');assert.deepEqual(f.state[m.JOURNAL].rows,[other]);
 const {loadDiagnostics}=await import('../extensions/wb-session-capture/oneclick-diagnostics.mjs');
 assert((await loadDiagnostics(f.api.storage.local)).some(e=>e.code==='IMPORTED_UNVERIFIED'&&e.imported===true));
});


for(const [code,imported] of [['UNKNOWN_RESULT',null],['IMPORTED_NOT_READY',true]])
for(const resume of [false,true]) test(`manual ${resume?'resume':'update'} starts a fresh capture after ${code} and retains the old outcome`,async()=>{
 const f=fixture(), prior={...job(),code,imported,updated_at:12345,browser_source:'incognito',error_code:'NATIVE_TIMEOUT'};
 f.state[m.JOURNAL]={version:1,rows:[prior]};
 const result=await m.runConnections(f.api,[job()],{...options,resume,retryUncertain:true});
 assert.equal(result[0].code,'IMPORTED_UNVERIFIED');assert.equal(f.sent.length,1);
 const events=f.state['localcart.oneclick.diagnostics.v1'].events;
 assert(events.some(e=>e.code===code&&e.imported===imported&&e.timestamp===12345));
 assert.equal(events.at(-1).code,'IMPORTED_UNVERIFIED');
});
test('manual update does not start while another window has a live native send',async()=>{
 const f=fixture();let release,started;
 const sent=new Promise(resolve=>started=resolve),held=new Promise(resolve=>release=resolve);
 f.onSend(async()=>{started();await held;});
 const first=m.runConnections(f.api,[job()],options);await sent;
 assert.equal(f.state[m.JOURNAL].rows[0].code,'SENDING');
 const second=await m.runConnections(f.api,[job()],{...options,retryUncertain:true});
 assert.equal(second[0].code,'UNKNOWN_RESULT');assert.equal(f.opened.length,1);
 assert.equal(f.state[m.JOURNAL].rows[0].code,'SENDING');
 release();await first;assert.equal(f.sent.length,1);
});
test('manual update keeps a raw SENDING marker from another browser source',async()=>{
 const f=fixture(),prior={...job(),code:'SENDING',imported:false,browser_source:'profile',updated_at:Date.now(),run_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
 f.state[m.JOURNAL]={version:1,rows:[prior]};
 const result=await m.runConnections(f.api,[job()],{...options,retryUncertain:true});
 assert.equal(result[0].code,'UNKNOWN_RESULT');assert.deepEqual(f.state[m.JOURNAL].rows,[prior]);
 assert.equal(f.opened.length,0);assert.equal(f.sent.length,0);
});
test('manual update preserves the prior uncertain journal if diagnostic persistence fails',async()=>{
 const f=fixture(),prior={...job(),code:'UNKNOWN_RESULT',imported:null,browser_source:'incognito',updated_at:12345};
 f.state[m.JOURNAL]={version:1,rows:[prior]};const set=f.api.storage.local.set;
 f.api.storage.local.set=async value=>{if(value['localcart.oneclick.diagnostics.v1'])throw Error('disk');return set(value);};
 await assert.rejects(m.runConnections(f.api,[job()],{...options,retryUncertain:true}),/JOURNAL_WRITE_FAILED/);
 assert.deepEqual(f.state[m.JOURNAL].rows,[prior]);assert.equal(f.sent.length,0);
});

test('manual retry of an old sending marker records uncertainty and captures a fresh session',async()=>{
 const f=fixture(),stamp=Date.now()-121000;
 const prior={...job(),code:'SENDING',imported:false,browser_source:'incognito',updated_at:stamp,run_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
 f.state[m.JOURNAL]={version:1,rows:[prior]};
 const rows=await m.runConnections(f.api,[job()],{...options,retryUncertain:true});
 assert.equal(rows[0].code,'IMPORTED_UNVERIFIED');assert.equal(f.sent.length,1);
 assert(f.state['localcart.oneclick.diagnostics.v1'].events.some(e=>e.code==='UNKNOWN_RESULT'&&e.imported===null&&e.timestamp===stamp));
});
test('automatic or default run cannot retry an old sending marker',async()=>{
 const f=fixture(),prior={...job(),code:'SENDING',imported:false,browser_source:'incognito',updated_at:Date.now()-121000};
 f.state[m.JOURNAL]={version:1,rows:[prior]};
 const rows=await m.runConnections(f.api,[job()],options);
 assert.equal(rows[0].code,'UNKNOWN_RESULT');assert.equal(f.sent.length,0);assert.deepEqual(f.state[m.JOURNAL].rows,[prior]);
});

test('a manually retried legacy sending marker without timestamp retains unknown evidence',async()=>{
 const f=fixture(),prior={...job(),code:'SENDING',imported:false,browser_source:'incognito'};
 f.state[m.JOURNAL]={version:1,rows:[prior]};
 const rows=await m.runConnections(f.api,[job()],{...options,retryUncertain:true});
 assert.equal(rows[0].code,'IMPORTED_UNVERIFIED');assert.equal(f.sent.length,1);
 assert(f.state['localcart.oneclick.diagnostics.v1'].events.some(e=>e.code==='UNKNOWN_RESULT'&&e.imported===null));
});
for(const code of ['OPENING','CHECKING','CAPTURING','IMPORTED_UNVERIFIED'])
test(`late result cannot overwrite the newer run's ${code}`,async()=>{
 const f=fixture();let release,started;const ready=new Promise(resolve=>started=resolve);
 const hold=new Promise(resolve=>release=resolve);f.onSend(async()=>{started();await hold;});
 const old=m.runConnections(f.api,[job()],options);await ready;
 const newer=m.safeRow({...job(),code,imported:code==='IMPORTED_UNVERIFIED',browser_source:'profile',run_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',updated_at:Date.now()});
 f.state[m.JOURNAL]={version:1,rows:[newer]};release();
 const result=await old;
 assert.deepEqual(f.state[m.JOURNAL].rows,[newer]);assert.equal(result[0].run_id,newer.run_id);
 assert(f.state['localcart.oneclick.diagnostics.v1'].events.some(e=>e.code==='IMPORTED_UNVERIFIED'));
});

for(const initial of [
 {status:'loading',pendingUrl:'https://www.ozon.ru/'},
 {status:'loading',url:'',pendingUrl:'https://www.ozon.ru/'},
 {status:'loading',url:'about:blank',pendingUrl:'https://www.ozon.ru/'},
 {status:'loading',url:'about:blank'},
 {status:'loading',url:'chrome://newtab/',pendingUrl:'https://www.ozon.ru/'}
])test(`waitPage waits for an uncommitted initial store navigation: ${JSON.stringify(initial)}`,async()=>{
 let reads=0,inspections=0,sleeps=0;
 const committed={id:7,windowId:8,incognito:false,status:'complete',url:'https://www.ozon.ru/'};
 const api={tabs:{get:async()=>++reads===1?{id:7,windowId:8,incognito:false,...initial}:committed},
  scripting:{executeScript:async()=>{inspections++;assert(reads>=2);return [{result:{challenge:false,login:false,ready:true}}];}}};
 assert.equal(await m.waitPage(api,7,job(),{browserSource:'profile',windowId:8,timeout:1000,sleep:async()=>sleeps++}),'READY');
 assert.equal(sleeps,1);assert.equal(inspections,1);
});
test('an initial blank navigation with an external pending target requires user action without inspection',async()=>{
 let inspections=0;const api={tabs:{get:async()=>({id:7,windowId:8,incognito:false,status:'loading',url:'about:blank',pendingUrl:'https://passport.yandex.ru/'})},
  scripting:{executeScript:async()=>{inspections++;}}};
 assert.equal(await m.waitPage(api,7,job(),{browserSource:'profile',windowId:8,timeout:100,sleep:async()=>{}}),'NEEDS_USER');
 assert.equal(inspections,0);
});
test('a real redirect after an initially blank store tab is never inspected',async()=>{
 let reads=0,inspections=0;const api={tabs:{get:async()=>++reads===1?
  {id:7,windowId:8,incognito:false,status:'loading',pendingUrl:'https://www.ozon.ru/'}:
  {id:7,windowId:8,incognito:false,status:'complete',url:'https://passport.yandex.ru/'}},
  scripting:{executeScript:async()=>{inspections++;}}};
 assert.equal(await m.waitPage(api,7,job(),{browserSource:'profile',windowId:8,timeout:100,sleep:async()=>{}}),'NEEDS_USER');
 assert.equal(inspections,0);
});
test('a permanently blank initial navigation times out without inspection or cookie capture',async()=>{
 let inspections=0;const api={tabs:{get:async()=>({id:7,windowId:8,incognito:false,status:'loading'})},
  scripting:{executeScript:async()=>{inspections++;}}};
 assert.equal(await m.waitPage(api,7,job(),{browserSource:'profile',windowId:8,timeout:5,sleep:async()=>{}}),'TAB_TIMEOUT');
 assert.equal(inspections,0);
});

test('the real queue completes when a newly created shop tab initially has only pendingUrl',async()=>{
 const f=fixture({incognito:false});const get=f.api.tabs.get;let reads=0;
 f.api.tabs.get=async id=>{const tab=await get(id);return ++reads===1?{id:tab.id,windowId:tab.windowId,incognito:false,status:'loading',pendingUrl:tab.url}:tab;};
 f.api.scripting={executeScript:async()=>[{result:{challenge:false,login:false,ready:true}}]};
 const rows=await m.runConnections(f.api,[job()],{windowId:8,browserSource:'profile'});
 assert.equal(rows[0].code,'IMPORTED_UNVERIFIED');assert.equal(f.sent.length,1);
});

test('explicit Lenta queue uses only its capture adapter and existing import_store receipt binding',async()=>{
 const f=fixture({incognito:false});let captures=0;
 const rows=await m.runConnections(f.api,[job('lenta')],{...options,browserSource:'profile',
  collectSession:async()=>{throw Error('ordinary cookie-only branch must not run');},
  lentaCapture:async(api,tabId,opts)=>{captures++;assert.equal(opts.browserSource,'profile');assert.equal(opts.context,'home');return options.lentaCapture(api,tabId,opts);}});
 assert.equal(captures,1);assert.equal(rows[0].code,'IMPORTED_UNVERIFIED');assert.equal(f.sent[0].operation,'import_store');assert.ok(f.sent[0].snapshot.lenta_catalog);
 assert(!JSON.stringify(f.state).includes('lenta_catalog'));
});
test('Lenta refusal stops before import, preserves explicit finite code and does not invoke generic fallback',async()=>{
 const f=fixture();let generic=0;
 const rows=await m.runConnections(f.api,[job('lenta')],{...options,collectSession:async()=>generic++,lentaCapture:async()=>{throw Error('LENTA_HTTP_BLOCKED');}});
 assert.equal(rows[0].code,'LENTA_HTTP_BLOCKED');assert.equal(generic,0);assert.equal(f.sent.length,0);
});

test('Lenta capture observations reach diagnostics without entering durable outcome ownership rows',async()=>{
 const {LENTA_COUNTS}=await import('../extensions/wb-session-capture/lenta-auto.mjs'),{loadDiagnostics}=await import('../extensions/wb-session-capture/oneclick-diagnostics.mjs');
 const f=fixture(),error=Error('LENTA_CAPTURE_TIMEOUT');error.lenta_observation={phase:'observe',...Object.fromEntries(LENTA_COUNTS.map(k=>[k,0])),exact_posts:1,extra_early_matched:1,private:'PRIVATE_TOKEN'};
 await m.runConnections(f.api,[job('lenta')],{...options,lentaCapture:async()=>{throw error;}});
 const events=await loadDiagnostics(f.api.storage.local);assert.equal(events.at(-1).lenta_observation.extra_early_matched,1);
 assert.equal(f.state[m.JOURNAL].rows[0].lenta_observation,undefined);assert.ok(!JSON.stringify(f.state).includes('PRIVATE_TOKEN'));
});

test('Ali interactive DOM needs a visible canonical first-party product card',()=>{
 const old={document:globalThis.document,location:globalThis.location,getComputedStyle:globalThis.getComputedStyle};
 const anchor=href=>({href,getBoundingClientRect:()=>({width:100,height:100})});
 let cards=[anchor('https://aliexpress.ru/item/0_1005010747978744.html')],challenge=false;
 globalThis.location={pathname:'/'};globalThis.getComputedStyle=()=>({visibility:'visible'});
 globalThis.document={readyState:'interactive',title:'AliExpress',querySelectorAll:selector=>selector.includes('captcha')?(challenge?[anchor('')]:[]):selector.includes('input')?[]:cards};
 try{
  assert.equal(m.inspectPage(true).ready,true);assert.equal(m.inspectPage().ready,false);
  cards=[anchor('https://aliexpress.ru/item/0_1005012412797465.html?fixture=value')];assert.equal(m.inspectPage(true).ready,true);
  for(const url of ['https://evil.example/item/0_1005010747978744.html','https://aliexpress.ru/item/1005010747978744.html','https://aliexpress.ru/item/0_12.html#fragment','https://evil@aliexpress.ru/item/0_12.html','http://aliexpress.ru/item/0_12.html']){
   cards=[anchor(url)];assert.equal(m.inspectPage(true).ready,false,url);
  }
  cards=[anchor('https://aliexpress.ru/item/0_1005010747978744.html')];
  globalThis.getComputedStyle=()=>({visibility:'hidden'});assert.equal(m.inspectPage(true).ready,false);
  globalThis.getComputedStyle=()=>({visibility:'visible'});globalThis.document.readyState='loading';assert.equal(m.inspectPage(true).ready,false);
  globalThis.document.readyState='interactive';challenge=true;assert.equal(m.inspectPage(true).challenge,true);
 }finally{for(const [key,value] of Object.entries(old))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
});
for(const mode of ['manual','automatic'])test(`stalled ${mode} Ali page can use observed interactive catalog without reload`,async t=>{
 let now=0,inspections=0,reloads=0;t.mock.method(Date,'now',()=>now);
 const f=fixture({incognito:false}),tab=await f.api.tabs.create({windowId:8,url:'https://aliexpress.ru/'});f.tabs.get(tab.id).status='loading';
 f.api.scripting={executeScript:async details=>{inspections++;assert.deepEqual(details.args,[true]);assert.equal(details.injectImmediately,true);return [{result:{challenge:false,login:false,ready:true}}];}};
 f.api.tabs.reload=async()=>{reloads++;};
 assert.equal(await m.waitPage(f.api,tab.id,job('aliexpress'),{browserSource:'profile',windowId:8,timeout:100,sleep:async()=>{now+=250;},retryNavigation:mode==='automatic'}),'READY');
 assert.equal(inspections,1);assert.equal(reloads,0);
});
for(const outcome of ['challenge','login','redirect','pending','empty'])test(`stalled Ali inspection refuses ${outcome} before capture`,async t=>{
 let now=0,reloads=0;t.mock.method(Date,'now',()=>now);
 const f=fixture({incognito:false}),tab=await f.api.tabs.create({windowId:8,url:'https://aliexpress.ru/'});f.tabs.get(tab.id).status='loading';
 if(outcome==='pending')f.tabs.get(tab.id).pendingUrl='https://evil.example/';
 f.api.scripting={executeScript:async()=>{if(outcome==='redirect')f.tabs.get(tab.id).url='https://evil.example/';return [{result:{challenge:outcome==='challenge',login:outcome==='login',ready:outcome!=='empty'}}];}};
 f.api.tabs.reload=async()=>{reloads++;};
 const result=m.waitPage(f.api,tab.id,job('aliexpress'),{browserSource:'profile',windowId:8,timeout:100,sleep:async()=>{now+=250;}});
 if(outcome==='redirect')await assert.rejects(result,/TAB_CHANGED/);
 else assert.equal(await result,outcome==='empty'?'TAB_TIMEOUT':'NEEDS_USER');
 assert.equal(reloads,0);assert.equal(f.sent.length,0);
});
test('a completed Ali tab with a pending foreign navigation is never inspected',async()=>{
 const f=fixture({incognito:false}),tab=await f.api.tabs.create({windowId:8,url:'https://aliexpress.ru/'});f.tabs.get(tab.id).pendingUrl='https://evil.example/';
 let inspections=0;f.api.scripting={executeScript:async()=>{inspections++;}};
 assert.equal(await m.waitPage(f.api,tab.id,job('aliexpress'),{browserSource:'profile',windowId:8,timeout:100}),'NEEDS_USER');assert.equal(inspections,0);
});
test('a foreign pending navigation appearing during Ali inspection blocks acceptance',async t=>{
 let now=0;t.mock.method(Date,'now',()=>now);const f=fixture({incognito:false}),tab=await f.api.tabs.create({windowId:8,url:'https://aliexpress.ru/'});f.tabs.get(tab.id).status='loading';
 f.api.scripting={executeScript:async()=>{f.tabs.get(tab.id).pendingUrl='https://evil.example/';return [{result:{challenge:false,login:false,ready:true}}];}};
 assert.equal(await m.waitPage(f.api,tab.id,job('aliexpress'),{browserSource:'profile',windowId:8,timeout:100,sleep:async()=>{now+=250;}}),'NEEDS_USER');
});
test('other completed stores keep the legacy serialized inspection without Ali arguments',async()=>{
 const f=fixture({incognito:false}),tab=await f.api.tabs.create({windowId:8,url:'https://www.ozon.ru/'});
 f.api.scripting={executeScript:async details=>{assert.equal(details.func,m.inspectPage);assert.equal('args' in details,false);assert.equal('injectImmediately' in details,false);return [{result:{challenge:false,login:false,ready:true}}];}};
 assert.equal(await m.waitPage(f.api,tab.id,job(),{browserSource:'profile',windowId:8,timeout:100}),'READY');
});
test('WB debugger refusal persists the fixed phase but no browser exception text',async()=>{
 const f=fixture(),counts=Object.fromEntries(['requests','exact_requests','unknown_catalog','extra','extra_matched','matched','request_rejected',
  'response_ok','response_unpaired','finished','cached','http_other','mime_other','invalid_event','stale','no_wire_cookie','paired','evicted','evicted_matched','body_invalid'].map(k=>[k,0]));
 const e=Error('WB_DEBUGGER_UNAVAILABLE');e.wb_observation={phase:'lease',reason:'lease_rejected',...counts,private:'PRIVATE_COOKIE'};
 const rows=await m.runConnections(f.api,[job('wildberries')],{...options,wbCapture:async()=>{throw e;}});
 assert.equal(rows[0].code,'WB_DEBUGGER_UNAVAILABLE');assert.equal(f.sent.length,0);
 const event=f.state['localcart.oneclick.diagnostics.v1'].events.find(x=>x.code==='WB_DEBUGGER_UNAVAILABLE');
 assert.equal(event.wb_observation.phase,'lease');assert.equal(event.wb_observation.reason,'lease_rejected');assert(!JSON.stringify(f.state).includes('PRIVATE_COOKIE'));
});

test('catalogue native live reload succeeds without requesting an MCP restart',async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,r)=>({...await send(host,r),reload_strategy:'native_live_reload'});
 const row=(await m.runConnections(f.api,[job()],options))[0];
 assert.equal(row.code,'IMPORTED_UNVERIFIED');assert.equal(row.imported,true);
 assert.equal(row.reload_required,false);assert.equal(f.sent.length,1);
});
for(const error of ['CATALOG_RELOAD_POLICY_INVALID','OZON_HISTORY_BUYER_MISMATCH'])
test('typed prewrite failure remains a known rejection '+error,async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,r)=>({...await send(host,r),imported:false,error});
 const row=(await m.runConnections(f.api,[job()],options))[0];
 assert.equal(row.code,'IMPORT_REJECTED');assert.equal(row.imported,false);assert.equal(row.error_code,error);
 assert.equal(f.sent.length,1);
});

test('unknown future live reload strategy retains uncertainty and never retries',async()=>{
 const f=fixture(),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(host,r)=>({...await send(host,r),reload_strategy:'native_live_reload_extra'});
 const jobs=[job()],row=(await m.runConnections(f.api,jobs,options))[0];
 assert.equal(row.code,'UNKNOWN_RESULT');assert.equal(row.imported,null);
 assert.equal(row.error_code,'NATIVE_RECEIPT_INVALID');
 await m.runConnections(f.api,jobs,{...options,resume:true});
 await m.runConnections(f.api,jobs,options);assert.equal(f.sent.length,1);
});
