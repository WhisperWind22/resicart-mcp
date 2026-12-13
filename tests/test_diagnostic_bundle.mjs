import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';

const file = new URL('../extensions/wb-session-capture/diagnostic-bundle.mjs', import.meta.url);
const id = '11111111-1111-4111-8111-111111111111';
async function module(){assert.ok(existsSync(file), 'diagnostic bundle collector is missing');return import(file);}
const browser = {format:'localcart.oneclick.diagnostics',version:1,extension_version:'0.13.0',browser_source:'profile',events:[]};
const source = {status:'ok',events:[],truncated:false,invalid_records:0};
const reply = {version:1,operation:'collect_diagnostics',request_id:id,ok:true,code:'DIAGNOSTICS_COLLECTED',sources:{helper:source,server:source}};
const options = {loadBrowser:async()=>browser,sendNative:async()=>reply,uuid:()=>id,timeoutMs:20};

test('Dixy reasons and outcomes survive browser export and remain distinct in observations',async()=>{
 const {collectBundle}=await module();
 const base={component:'runtime_control',event:'control_result',store:'dixy',operation:'dixy_refresh_tick',ok:false};
 const rows=[
  {...base,timestamp_ms:1,code:'DIXY_CONTROL_BUSY',outcome:'deferred'},
  {...base,timestamp_ms:2,code:'DIXY_CONTROL_BUSY',outcome:'deferred'},
  {...base,timestamp_ms:3,code:'DIXY_REFRESH_UNFINISHED',outcome:'requires_action'},
  {...base,timestamp_ms:4,code:'FAILED'},
  {...base,timestamp_ms:5,code:'SUCCESS',outcome:'published',ok:true},
 ];
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,
  server:{...source,events:rows.map(row=>({...row,address:'PRIVATE_ADDRESS',error:'PRIVATE_EXCEPTION'}))}}})});
 assert.deepEqual(b.sources.server.events,rows);
 assert.deepEqual(b.analysis.server_observations,[
  {store:'dixy',component:'runtime_control',code:'DIXY_CONTROL_BUSY',outcome:'deferred',count:2,last_at:2},
  {store:'dixy',component:'runtime_control',code:'FAILED',count:1,last_at:4},
  {store:'dixy',component:'runtime_control',code:'DIXY_REFRESH_UNFINISHED',outcome:'requires_action',count:1,last_at:3},
 ]);
 assert.equal(b.analysis.basis,'retained_log_windows_not_current_health');
 assert.equal(b.live_verified,false);
 assert(!JSON.stringify(b).includes('PRIVATE_'));
});

test('Dixy policy, snapshot and transport error codes remain actionable after browser export',async()=>{
 const {collectBundle}=await module();
 const codes=['DIXY_REFRESH_POLICY_INVALID','DIXY_REFRESH_ADDRESS_NOT_APPROVED','DIXY_AUTO_SESSION_INVALID',
  'DIXY_REFRESH_REQUEST_ID_REQUIRED',
  'DIXY_REFRESH_OUTCOME_UNKNOWN','DIXY_REFRESH_FAILED','DIXY_AUTO_FAILED','HTTP_REQUEST_FAILED',
  'SESSION_CHANGED_RECONNECT_CONTEXT','RESPONSE_TOO_LARGE','INVALID_JSON'];
 const rows=codes.map((code,i)=>({timestamp_ms:i,component:'runtime_control',event:'control_result',
  store:'dixy',operation:'dixy_refresh_tick',code,outcome:'requires_action',ok:false}));
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,server:{...source,events:rows}}})});
 assert.deepEqual(b.sources.server.events,rows);
});

test('Dixy outcome rejects arbitrary values and unrelated operations at the browser boundary',async()=>{
 const {collectBundle}=await module();
 const base={timestamp_ms:1,component:'runtime_control',event:'control_result',store:'dixy',operation:'dixy_refresh_tick',code:'FAILED'};
 const rows=[...['PRIVATE_STATUS',['deferred'],{status:'deferred'},true,null].map(outcome=>({...base,outcome})),
  ...[{store:'ozon'},{component:'native'},{event:'native_result'},{operation:'reset_cooldown'}].map(x=>({...base,...x,outcome:'deferred'}))];
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,server:{...source,events:rows}}})});
 assert.equal(b.sources.server.events.length,rows.length);
 assert(b.sources.server.events.every(row=>!Object.hasOwn(row,'outcome')));
 assert(!JSON.stringify(b).includes('PRIVATE_'));
});

test('confirmed WB SSH denial survives helper export',async()=>{
 const {collectBundle}=await module();
 const event={timestamp_ms:1,component:'native',event:'native_result',store:'wildberries',
  operation:'import_wb',code:'WB_SYNC_COMMAND_DENIED',imported:false,request_id:id};
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{
  helper:{...source,events:[event]},server:source}})});
 assert.equal(b.sources.helper.events[0].code,'WB_SYNC_COMMAND_DENIED');
 assert.equal(b.sources.helper.events[0].imported,false);
});

test('confirmed address-lock rejection survives helper and server export with its request ID',async()=>{
 const {collectBundle}=await module();
 const event={timestamp_ms:1,component:'native',event:'native_result',store:'ozon',
  operation:'import_store',code:'ADDRESS_STATE_LOCK_TIMEOUT',imported:false,request_id:id};
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{
  helper:{...source,events:[event]},server:{...source,events:[event]}}})});
 for(const key of ['helper','server']){
  assert.equal(b.sources[key].events[0].code,'ADDRESS_STATE_LOCK_TIMEOUT');
  assert.equal(b.sources[key].events[0].imported,false);
  assert.equal(b.sources[key].events[0].request_id,id);
 }
});

test('one read-only request collects all sources',async()=>{
 const {collectBundle}=await module();let requests=[];
 const b=await collectBundle({...options,sendNative:async r=>{requests.push(r);return reply;}});
 assert.deepEqual(requests,[{version:1,operation:'collect_diagnostics',request_id:id}]);
 assert.equal(b.complete,true);assert.deepEqual(Object.keys(b.sources),['extension','helper','server']);
});
test('missing helper retains extension diagnostics',async()=>{
 const {collectBundle}=await module();
 const b=await collectBundle({...options,sendNative:async()=>{throw Error('PRIVATE_TOKEN');}});
 assert.equal(b.complete,false);assert.equal(b.sources.extension.status,'ok');
 assert.equal(b.sources.helper.status,'unavailable');assert.ok(!JSON.stringify(b).includes('PRIVATE_TOKEN'));
});
test('old helper response is explicitly unsupported, not empty healthy server',async()=>{
 const {collectBundle}=await module();
 const b=await collectBundle({...options,sendNative:async()=>({imported:false,error:'WB_NATIVE_INVALID_REQUEST'})});
 assert.equal(b.sources.server.status,'unsupported');assert.equal(b.complete,false);
});
test('timeout finishes partial and never retries',async()=>{
 const {collectBundle}=await module();let calls=0;
 const b=await collectBundle({...options,sendNative:()=>{calls++;return new Promise(()=>{});},timeoutMs:5});
 assert.equal(b.sources.server.status,'timeout');assert.equal(calls,1);assert.equal(b.sources.extension.status,'ok');
});
test('wrong request id is not accepted',async()=>{
 const {collectBundle}=await module();
 const b=await collectBundle({...options,sendNative:async()=>({...reply,request_id:'other'})});
 assert.equal(b.sources.server.status,'invalid');assert.equal(b.complete,false);
});
test('successful native probe retains its operation and UUID instead of UNKNOWN',async()=>{
 const {collectBundle}=await module();
 const e={timestamp_ms:123,component:'native',event:'native_result',store:'lavka',
  code:'PROBE_OK',operation:'probe_store',ok:true,imported:null,request_id:id};
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:{...source,events:[e]},server:source}})});
 assert.equal(b.sources.helper.events[0].code,'PROBE_OK');
 assert.equal(b.sources.helper.events[0].operation,'probe_store');
 assert.equal(b.sources.helper.events[0].request_id,id);
});
test('timer journal and trustworthy incident counts survive the combined export',async()=>{
 const {collectBundle}=await module();const {safeTimerEvent}=await import('../extensions/wb-session-capture/timer-diagnostics.mjs');
 const now=Date.now(),e=safeTimerEvent({event_id:id,timestamp:now,engine:'oneclick',event:'paused',trigger:'alarm',
  stage:'receipt',code:'UNKNOWN_RESULT',store:'lavka',scope:'catalog',browser_source:'profile',run_id:id,
  cookies:'PRIVATE_COOKIE'});
 const b=await collectBundle({...options,loadBrowser:async()=>({...browser,timer_log:{events:[e],truncated:true,
  summary:{incidents:'PRIVATE_INVENTED_COUNTS'}}})});
 assert.equal(b.sources.extension.timer_log.events[0].run_id,id);
 assert.equal(b.sources.extension.timer_log.summary.incidents[0].count,1);
 assert.equal(b.complete,false);assert.ok(!JSON.stringify(b).includes('PRIVATE_'));
});
test('native and stored fields are filtered at export',async()=>{
 const {collectBundle}=await module();
 const row={timestamp_ms:123,component:'lavka_redirect',event:'redirect',store:'lavka',code:'FOLLOW',status:302,
   source:{scheme:'https',host:'lavka.yandex.ru',path:'/search',query_present:true,fragment_present:false,token:'PRIVATE'},
   target:{scheme:'https',host:'PRIVATE.example',path:'/PRIVATE',query:'PRIVATE'},cookies:'PRIVATE',error:'PRIVATE'};
 const b=await collectBundle({...options,sendNative:async()=>({...reply,cookies:'PRIVATE',sources:{helper:source,
    server:{...source,events:[row],stderr:'PRIVATE',metadata:{diagnostics_schema:1,python:'PRIVATE',hostname:'PRIVATE'}}}})});
 assert.equal(b.sources.server.events[0].target.host,'other');
 assert.equal(b.sources.server.events[0].target.path,'/:redacted');
 assert.ok(!JSON.stringify(b).includes('PRIVATE'));
});
test('bundled WB timeout observations retain bounded counters without private fields',async()=>{
 const {collectBundle}=await module();
 const counts={requests:3,exact_requests:1,unknown_catalog:0,extra:1,extra_matched:1,matched:1,request_rejected:0,
   response_ok:1,response_unpaired:0,finished:1,cached:0,http_other:0,mime_other:0,invalid_event:0,stale:0,
   no_wire_cookie:0,paired:1,evicted:0,evicted_matched:0,body_invalid:1};
 const observation={phase:'body',...counts,body_error:'WB_PRODUCTS_UNVERIFIED',route_kind:'legacy_search',mime_kind:'text'};
 const event={timestamp:123,store:'wildberries',scope:'catalog',browser_source:'profile',code:'WB_CAPTURE_TIMEOUT',
   stage:'RESULT',imported:false,wb_observation:{...observation,url:'PRIVATE_URL',cookie:'PRIVATE_COOKIE'}};
 const b=await collectBundle({...options,loadBrowser:async()=>({...browser,events:[event]})});
 assert.deepEqual(b.sources.extension.events[0].wb_observation,observation);
 assert.ok(!JSON.stringify(b).includes('PRIVATE'));
 for(const change of [{store:'ozon'},{scope:'account'},{code:'FAILED'},
   {wb_observation:{...observation,requests:10000}},
   {wb_observation:{...observation,extra:'PRIVATE_COUNTER'}},
   {wb_observation:{...observation,phase:'PRIVATE_PHASE'}}]){
  const invalid=await collectBundle({...options,loadBrowser:async()=>({...browser,events:[{...event,...change}]})});
  assert.equal(invalid.sources.extension.events[0].wb_observation,undefined);
  assert.ok(!JSON.stringify(invalid).includes('PRIVATE'));
 }
});
test('events stay bounded and truncation is visible',async()=>{
 const {collectBundle}=await module();
 const e={timestamp_ms:1,component:'store_gate',event:'cooldown_started',store:'lavka',code:'HTTP_429'};
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,server:{...source,events:Array(300).fill(e)}}})});
 assert.equal(b.sources.server.events.length,200);assert.equal(b.sources.server.truncated,true);assert.equal(b.complete,false);
});
test('browser metadata failure still collects native sources',async()=>{
 const {collectBundle}=await module();
 const b=await collectBundle({...options,loadBrowser:async()=>{throw Error('PRIVATE');}});
 assert.equal(b.sources.extension.status,'unavailable');assert.equal(b.sources.server.status,'ok');
 assert.ok(!JSON.stringify(b).includes('PRIVATE'));
});

test('collection UI exports a partial file and lists unavailable sources',async()=>{
 const uiFile=new URL('../extensions/wb-session-capture/diagnostics-ui.mjs',import.meta.url);
 assert.ok(existsSync(uiFile),'diagnostic export page controller is missing');
 const {mountDiagnostics}=await import(uiFile);
 const elements=new Map();
 class Element{constructor(){this.children=[];this.hidden=false;this.disabled=false;this.clicked=0;}
   addEventListener(){} appendChild(e){this.children.push(e);} replaceChildren(){this.children=[];} click(){this.clicked++;}}
 const document={getElementById:id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);},createElement:()=>new Element()};
 let blob;
 const handle=mountDiagnostics({document,chrome:{},loadBrowser:options.loadBrowser,
   sendNative:async()=>{throw Error('PRIVATE');},safeBrowserError:()=>null,
   urlAPI:{createObjectURL:b=>{blob=b;return 'blob:fixture';},revokeObjectURL:()=>{}},uuid:()=>id});
 await handle.ready;
 const bundle=JSON.parse(await blob.text());
 assert.equal(bundle.complete,false);assert.equal(elements.get('download-bundle').clicked,1);
 assert.equal(elements.get('collect-status').textContent,'Собрано частично. Недоступные источники отмечены ниже.');
 assert.equal(elements.get('collect-again').disabled,false);
 assert.ok(!JSON.stringify(bundle).includes('PRIVATE'));
});

test('popup and dashboard expose collection without new permissions',async()=>{
 const {readFileSync}=await import('node:fs');
 for(const file of ['popup.html','connect.html']){
  const html=readFileSync(new URL('../extensions/wb-session-capture/'+file,import.meta.url),'utf8');
  assert.match(html,/id="collect-all-diagnostics"/);assert.match(html,/diagnostics-launch\.mjs/);
 }
 const m=JSON.parse(readFileSync(new URL('../extensions/wb-session-capture/manifest.json',import.meta.url)));
 assert.deepEqual(m.permissions,['storage','nativeMessaging','activeTab','alarms','debugger']);
});

test('bundle preserves the stored catalogue timer reason instead of discarding its event',async()=>{
 const {collectBundle}=await module();
 const timer={timestamp:123,store:'wildberries',scope:'catalog',browser_source:'incognito',
  code:'CATALOG_AUTO_RESULT',stage:'RESULT',catalog_phase:'freshness',
  catalog_result:'BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED',imported:false,
  page:'PRIVATE_PAGE',cookies:'PRIVATE_COOKIE',origin:'PRIVATE_CLOCK'};
 const b=await collectBundle({...options,loadBrowser:async()=>({...browser,events:[timer]})});
 assert.equal(b.sources.extension.status,'ok');assert.equal(b.sources.extension.events.length,1);
 assert.equal(b.sources.extension.events[0].catalog_phase,'freshness');
 assert.equal(b.sources.extension.events[0].catalog_result,'BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED');
 assert.equal(JSON.stringify(b).includes('PRIVATE_'),false);
});

test('bundle retains known server refusal schema and operation while dropping wire secrets',async()=>{
 const {collectBundle}=await module();
 const fields={timestamp_ms:123,code:'HTTP_498',store:'wildberries',status:498,method:'GET',
  body_bytes:512,elapsed_ms:205,ua_major:145,body_kind:'html',content_kind:'html',
  auth_context_present:false,location_present:null,ok:false,
  source_params:['text','url','PRIVATE_VALUE'],target_params:['page'],changed_params:['text'],outer_changed_params:[],
  source:{scheme:'https',host:'www.ozon.ru',path:'/api/composer-api.bx/page/json',query_present:true},
  headers:{authorization:'PRIVATE_TOKEN'},body:'PRIVATE_BODY',query:'PRIVATE_QUERY'};
 const rows=[{...fields,component:'fashion_http',event:'response_refused',operation:'search'},
  {...fields,store:'magnit',component:'addressed_http',event:'http_response',operation:'point'},
  {...fields,store:'magnit',component:'addressed_http',event:'http_response',operation:'store'},
  {...fields,store:'dixy',component:'runtime_control',event:'control_result',operation:'dixy_refresh_tick'}];
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,server:{...source,events:rows}}})});
 assert.equal(b.sources.server.status,'ok');assert.equal(b.sources.server.events.length,4);
 assert.deepEqual(b.sources.server.events.map(e=>e.operation),['search','point','store','dixy_refresh_tick']);
 const out=b.sources.server.events[0];
 assert.equal(out.body_bytes,512);assert.equal(out.elapsed_ms,205);assert.equal(out.ua_major,145);
 assert.equal(out.body_kind,'html');assert.equal(out.content_kind,'html');
 assert.equal(out.auth_context_present,false);assert.equal(out.location_present,null);
 assert.deepEqual(out.source_params,['other','text','url']);
 assert.equal(out.source.host,'www.ozon.ru');assert.equal(out.source.path,'/api/composer-api.bx/page/json');
 assert.equal(JSON.stringify(b).includes('PRIVATE_'),false);
});

test('shared browser projector keeps legacy stage normalization and rejects arbitrary timer reasons',async()=>{
 const {collectBundle}=await module();
 const base={timestamp:123,store:'wildberries',scope:'catalog',browser_source:'incognito',imported:false};
 const events=[{...base,code:'OPENING',stage:'PRIVATE_STAGE',error_code:'PRIVATE_ERROR'},
  {...base,code:'CATALOG_AUTO_RESULT',catalog_phase:'freshness',catalog_result:'PRIVATE_REASON'},
  {...base,code:'CATALOG_AUTO_RESULT',catalog_phase:'PRIVATE_PHASE',catalog_result:'BROWSER_CATALOG_CLOCK_INVALID'},
  {...base,code:'CATALOG_AUTO_RESULT',catalog_phase:'freshness',catalog_result:'BROWSER_CATALOG_CLOCK_INVALID'}];
 const b=await collectBundle({...options,loadBrowser:async()=>({...browser,events}),safeBrowserError:x=>x});
 assert.equal(b.sources.extension.status,'partial');assert.equal(b.sources.extension.invalid_records,2);
 assert.equal(b.sources.extension.events.length,2);assert.equal(b.sources.extension.events[0].stage,'OPENING');
 assert.equal(b.sources.extension.events[0].error_code,undefined);
 assert.equal(b.sources.extension.events[1].catalog_result,'BROWSER_CATALOG_CLOCK_INVALID');
 assert.equal(JSON.stringify(b).includes('PRIVATE_'),false);
});

test('server projector enforces Python schema numeric bounds, kinds and parameter-name-only lists',async()=>{
 const {collectBundle}=await module();
 const base={timestamp_ms:123,store:'magnit',component:'addressed_http',event:'http_response',code:'HTTP_200'};
 const good={...base,body_bytes:4*1024*1024,elapsed_ms:120000,ua_major:999,
  body_kind:'empty',content_kind:'json',auth_context_present:null,location_present:true,
  source_params:['__rr','text','text'],target_params:['PRIVATE_VALUE'],changed_params:['brand'],outer_changed_params:['url']};
 const bad={...base,body_bytes:4*1024*1024+1,elapsed_ms:120001,ua_major:1000,
  body_kind:'PRIVATE_KIND',content_kind:'PRIVATE_KIND',auth_context_present:'PRIVATE_BOOL',location_present:1,
  source_params:Array(33).fill('text'),target_params:'PRIVATE_QUERY',operation:'PRIVATE_OPERATION',code:'PRIVATE_CODE'};
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,server:{...source,events:[good,bad]}}})});
 const [a,z]=b.sources.server.events;
 for(const key of ['body_bytes','elapsed_ms','ua_major','body_kind','content_kind','auth_context_present','location_present'])assert.equal(a[key],good[key]);
 assert.deepEqual(a.source_params,['__rr','text']);assert.deepEqual(a.target_params,['other']);
 for(const key of ['body_bytes','elapsed_ms','ua_major','auth_context_present','location_present','source_params','target_params'])assert.equal(z[key],undefined);
 assert.equal(z.body_kind,'other');assert.equal(z.content_kind,'other');
 assert.equal(z.operation,'unknown');assert.equal(z.code,'UNKNOWN');
 assert.equal(JSON.stringify(b).includes('PRIVATE_'),false);
});

test('all supported native catalogue receipt operations survive export',async()=>{
 const {collectBundle}=await module();
 const ops=['browser_catalog_receipt','import_wb_browser_catalog','wb_browser_catalog_receipt',
  'import_kuper_browser_catalog','kuper_browser_catalog_receipt','import_samokat_browser_catalog','samokat_browser_catalog_receipt'];
 const events=ops.map(operation=>({timestamp_ms:123,store:'wildberries',component:'native',event:'native_result',operation,code:'SUCCESS'}));
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:{...source,events},server:source}})});
 assert.deepEqual(b.sources.helper.events.map(e=>e.operation),ops);
});

test('full diagnostic bundle retains sanitized Lenta capture-stage evidence',async()=>{
 const {LENTA_COUNTS}=await import('../extensions/wb-session-capture/lenta-auto.mjs'),{collectBundle}=await module();
 const event={timestamp:1,store:'lenta',scope:'catalog',browser_source:'profile',stage:'RESULT',code:'LENTA_CAPTURE_TIMEOUT',imported:false,
  lenta_observation:{phase:'observe',...Object.fromEntries(LENTA_COUNTS.map(k=>[k,0])),exact_posts:1,extra_early_matched:1,error_kind:'frame_removed',reload_phase:'requested',reload_loading:0,input_attempts:1,headers:{sessiontoken:'PRIVATE_TOKEN'}}};
 const b=await collectBundle({...options,loadBrowser:async()=>({...browser,events:[event]})});
 assert.equal(b.sources.extension.events[0].lenta_observation.extra_early_matched,1);assert.equal(b.sources.extension.events[0].lenta_observation.error_kind,'frame_removed');assert.equal(b.sources.extension.events[0].lenta_observation.reload_phase,'requested');assert.ok(!JSON.stringify(b).includes('PRIVATE_TOKEN'));
});
test('Ali parser diagnostic enums survive export while injected values are discarded',async()=>{
 const {collectBundle}=await module();
 const e={timestamp_ms:123,component:'fashion_http',event:'response_refused',store:'aliexpress',code:'INVALID_PRODUCT',operation:'search',hop:4,
  ali_stage:'url',ali_value_type:'str',ali_route_shape:'ali_other_path',url:'PRIVATE'};
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,server:{...source,events:[e,{...e,ali_stage:'PRIVATE',ali_value_type:'PRIVATE',ali_route_shape:'PRIVATE'}]}}})});
 const [valid,invalid]=b.sources.server.events;
 assert.equal(valid.code,'INVALID_PRODUCT');assert.equal(valid.ali_stage,'url');assert.equal(valid.ali_value_type,'str');assert.equal(valid.ali_route_shape,'ali_other_path');
 assert(!JSON.stringify([valid,invalid]).includes('PRIVATE'));
});
test('guard metadata survives export without treating prepared and clear as failures',async()=>{
 const {collectBundle}=await module();const rows=['GUARD_PREPARED','FENCE_CLEAR','BROWSER_CATALOG_FENCE_PENDING'].map((code,i)=>({
  timestamp_ms:i+1,component:'native',event:'native_result',store:'wildberries',operation:['catalog_guard_reserve','catalog_guard_reconcile','catalog_guard_import'][i],code,imported:false,ticket:'PRIVATE_TICKET'}));
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,server:{...source,events:rows}}})});
 assert.deepEqual(b.sources.server.events.map(e=>e.code),rows.map(e=>e.code));
 assert.deepEqual(b.sources.server.events.map(e=>e.operation),rows.map(e=>e.operation));
 assert.equal(b.analysis.server_observations.length,1);assert.equal(b.analysis.server_observations[0].code,'BROWSER_CATALOG_FENCE_PENDING');
 assert(!JSON.stringify(b).includes('PRIVATE_TICKET'));
});

test('Ozon identity-loss reasons survive export without broadening accepted error text',async()=>{
 const {collectBundle}=await module();
 const rows=['ozon_http','account_http'].map((component,i)=>({timestamp_ms:i+1,component,
  event:'response_refused',store:'ozon',operation:'search',code:'SESSION_IDENTITY_CHANGED'}));
 const b=await collectBundle({...options,sendNative:async()=>({...reply,sources:{helper:source,
  server:{...source,events:[...rows.map(row=>({...row,user_id:'PRIVATE_ID',cookies:'PRIVATE_COOKIES'})),
   {...rows[0],timestamp_ms:3,code:'PRIVATE_SESSION_IDENTITY_CHANGED_TOKEN'}]}}})});
 assert.deepEqual(b.sources.server.events.slice(0,2),rows);
 assert.equal(b.sources.server.events[2].code,'UNKNOWN');
 assert.equal(b.analysis.server_observations.filter(e=>e.code==='SESSION_IDENTITY_CHANGED').length,2);
 assert.equal(JSON.stringify(b).includes('PRIVATE_'),false);
});
