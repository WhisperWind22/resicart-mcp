import test from 'node:test';
import assert from 'node:assert/strict';
import {createCatalogWorker,WORKER_KEY,ALARM,catalogTab,registerCatalogWorker,RECOVERY_INTERVAL,MAX_RECOVERY} from '../extensions/wb-session-capture/browser-catalog-worker.mjs';
import {capture,projectCatalog} from '../extensions/wb-session-capture/browser-catalog.mjs';
import {loadTimerJournal} from '../extensions/wb-session-capture/timer-diagnostics.mjs';
import {createCatalogAuto,INTERVAL} from '../extensions/wb-session-capture/browser-catalog-auto.mjs';
function fixture(){
 let now=1000000,clock=0,origin=1,reloads=0,sends=0,captures=0,challenge=false,unknown=false,guardBlocked=false,lookups=0;
 const saved={},alarms=new Map(),tabs=new Map([
  [7,{id:7,windowId:2,incognito:false,url:'https://www.lamoda.ru/catalogsearch/result/?q=test'}],
  [8,{id:8,windowId:2,incognito:false,url:'https://www.wildberries.ru/catalog/0/search.aspx?search=test'}]
 ]);
 const api={extension:{inIncognitoContext:false},storage:{local:{get:async k=>k===null?structuredClone(saved):({[k]:structuredClone(saved[k])}),set:async values=>{Object.assign(saved,structuredClone(values));},remove:async k=>{delete saved[k];}}},
  tabs:{get:async id=>{if(!tabs.has(id))throw Error('missing');return {...tabs.get(id)};},reload:async()=>{reloads++;origin++;}},
  alarms:{create:async(name,opts)=>alarms.set(name,opts),clear:async name=>alarms.delete(name)},permissions:{contains:async()=>true},
  scripting:{executeScript:async()=>[{frameId:0,result:{origin,age:0,ready:'complete'}}]}};
 const opts={now:()=>now,take:async(_,options)=>{captures++;if(challenge)throw Error('CHALLENGE_REQUIRED');return {query:'test',capture_id:crypto.randomUUID(),captured_at:now/1000,items:[{}]};},
  controller:(api,options)=>createCatalogAuto(api,{...options,guardCheck:async()=>{lookups++;if(guardBlocked)throw Error('BROWSER_CATALOG_FENCE_PENDING');},clock:()=>clock,wait:async ms=>{clock+=ms;},
   schedule:()=>{throw Error('worker must use alarms');},deliver:async(_,snapshot)=>{sends++;if(unknown)throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');return {items:1,capture_id:snapshot.capture_id};},lookup:async(_,pending)=>({capture_id:pending.capture_id,items:1})})};
 return {api,opts,saved,tabs,alarms,worker:()=>createCatalogWorker(api,opts),advance:ms=>{now+=ms;},challenge:()=>{challenge=true;},unknown:()=>{unknown=true;},guardBlock:()=>{guardBlocked=true;},guardClear:()=>{guardBlocked=false;},stats:()=>({reloads,sends,captures,lookups})};
}
test('normal catalogue survives panel/worker lifetime; status and early alarms never reload',async()=>{
 const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);
 assert.equal(f.stats().sends,1);assert.equal(f.stats().reloads,1);
 assert.equal(f.saved[WORKER_KEY+'lamoda'].nextAt,1000000+INTERVAL);
 const reopened=f.worker();await reopened.restore();await reopened.status('lamoda');await reopened.tick('lamoda');
 assert.equal(f.stats().reloads,1);assert(f.alarms.has(ALARM+'lamoda'));
 f.advance(INTERVAL);await reopened.tick('lamoda');
 assert.equal(f.stats().reloads,2);assert.equal(f.stats().sends,2);
 assert(!JSON.stringify(f.saved[WORKER_KEY+'lamoda']).includes('https:'));
});
test('normal worker sends no cross-profile or changed query/window catalogue',async()=>{
 for(const change of [{incognito:true},{windowId:3},{url:'https://www.lamoda.ru/catalogsearch/result/?q=other'}]){
  const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);
  Object.assign(f.tabs.get(7),change);f.advance(INTERVAL);await worker.tick('lamoda');
  assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);assert.equal((await worker.status('lamoda')).active,false);
 }
});
test('challenge pauses only its target and another store remains scheduled',async()=>{
 const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);await worker.enable('wildberries','home',8);
 f.challenge();f.advance(INTERVAL);await worker.tick('lamoda');
 assert.equal((await worker.status('lamoda')).active,false);assert.equal((await worker.status('wildberries')).active,true);
 assert.equal(f.stats().sends,2);
});
test('unknown import survives recreation and only receipt reconciliation releases it',async()=>{
 const f=fixture();f.unknown();let worker=f.worker();await worker.enable('lamoda','home',7);
 assert.equal((await worker.status('lamoda')).unknown,true);assert.equal(f.stats().sends,1);
 worker=f.worker();await worker.restore();await worker.enable('lamoda','home',7);f.advance(INTERVAL);await worker.tick('lamoda');
 assert.equal(f.stats().sends,1);assert.equal(f.stats().reloads,1);
 await worker.reconcile('lamoda');assert.equal((await worker.status('lamoda')).unknown,false);
 assert.equal((await worker.status('lamoda')).active,true);assert.equal(f.stats().sends,1);
});
test('interrupted running cycle pauses after worker restart without a reload or resend',async()=>{
 const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);
 f.saved[WORKER_KEY+'lamoda'].phase='running';f.saved[WORKER_KEY+'lamoda'].nextAt=null;
 const pending='lamodaCatalogAutoPending:7';f.saved[pending]={store:'lamoda',context:'home',capture_id:crypto.randomUUID(),captured_at:1000};
 const reopened=f.worker();await reopened.restore();f.guardBlock();f.advance(RECOVERY_INTERVAL);await reopened.tick('lamoda');
 assert.equal((await reopened.status('lamoda')).unknown,true);assert.equal((await reopened.status('lamoda')).active,false);
 assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
});
test('explicit disable persists across worker restart',async()=>{
 const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);await worker.disable('lamoda');
 const reopened=f.worker();await reopened.restore();f.advance(INTERVAL);await reopened.tick('lamoda');
 assert.equal(f.stats().reloads,1);assert.equal((await reopened.status('lamoda')).active,false);assert(!f.alarms.has(ALARM+'lamoda'));
});
test('normal worker rejects incognito context and missing scripting consent before reload',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=true;
 await assert.rejects(()=>f.worker().enable('lamoda','home',7));assert.equal(f.stats().reloads,0);
 f.api.extension.inIncognitoContext=false;f.api.permissions.contains=async()=>false;
 await assert.rejects(()=>f.worker().enable('lamoda','home',7),/PERMISSION_DENIED/);assert.equal(f.stats().reloads,0);
});
test('concurrent enable and due alarms dispatch once',async()=>{
 const f=fixture(),worker=f.worker();await Promise.all([worker.enable('lamoda','home',7),worker.enable('lamoda','home',7)]);
 assert.equal(f.stats().sends,1);f.advance(INTERVAL);await Promise.all([worker.tick('lamoda'),worker.tick('lamoda')]);assert.equal(f.stats().sends,2);
});
test('stop during preflight cannot later enable or reload',async()=>{
 const f=fixture(),worker=f.worker();let release;
 f.api.permissions.contains=()=>new Promise(resolve=>{release=resolve;});
 const start=worker.enable('lamoda','home',7);while(!release)await new Promise(resolve=>setImmediate(resolve));
 await worker.disable('lamoda');release(true);await start;assert.equal(f.stats().reloads,0);assert.equal((await worker.status('lamoda')).active,false);
});
test('stop cancels late run admission without blocking a later explicit enable',async()=>{
 const f=fixture(),worker=f.worker(),original=f.api.storage.local.get;
 let release,entered;
 const waiting=new Promise(resolve=>{entered=resolve;});
 f.api.storage.local.get=async key=>{
  const value=await original(key);
  if(!release&&key===WORKER_KEY+'lamoda'&&value[key]?.phase==='running')
   await new Promise(resolve=>{release=resolve;entered();});
  return value;
 };
 const start=worker.enable('lamoda','home',7);await waiting;
 await worker.disable('lamoda');release();await start;
 assert.equal(f.stats().reloads,0);assert.equal(f.stats().sends,0);
 assert.equal((await worker.status('lamoda')).enabled,false);
 assert.equal((await worker.status('lamoda')).active,false);
 assert(!f.alarms.has(ALARM+'lamoda'));
 await worker.enable('lamoda','home',7);
 assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
 assert.equal((await worker.status('lamoda')).active,true);
});
test('stop during reload tab validation prevents navigation and permits a later explicit enable',async()=>{
 const f=fixture(),controller=f.opts.controller,readTab=f.api.tabs.get;
 let validatingReload=false,release,entered;
 const waiting=new Promise(resolve=>{entered=resolve;});
 f.opts.controller=(api,options)=>controller(api,{...options,reloadPage:async()=>{
  validatingReload=true;return options.reloadPage();
 }});
 f.api.tabs.get=async id=>{
  const value=await readTab(id);
  if(validatingReload&&!release)
   await new Promise(resolve=>{release=resolve;entered();});
  return value;
 };
 const worker=f.worker(),start=worker.enable('lamoda','home',7);await waiting;
 await worker.disable('lamoda');release();await start;
 assert.equal(f.stats().reloads,0);assert.equal(f.stats().sends,0);
 const stopped=await worker.status('lamoda');
 assert.equal(stopped.enabled,false);assert.equal(stopped.active,false);assert.equal(stopped.unknown,false);
 assert(!f.alarms.has(ALARM+'lamoda'));
 await worker.enable('lamoda','home',7);
 assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
 assert.equal((await worker.status('lamoda')).active,true);
});
test('fixed tab admission rejects credentials, filters, fragments and unsupported paths',()=>{
 for(const url of ['https://user:pass@www.lamoda.ru/catalogsearch/result/?q=test','https://www.lamoda.ru/catalogsearch/result/?q=test&bad=1','https://www.lamoda.ru/catalogsearch/result/?q=test#x','https://www.lamoda.ru/'])
  assert.throws(()=>catalogTab({id:7,windowId:2,incognito:false,url},'lamoda'));
});
test('worker uses fixed executeScript functions and capture validation without DevTools',async()=>{
 const f=fixture(),functions=[];f.opts.take=capture;
 f.api.scripting.executeScript=async options=>{
  functions.push(options.func);assert.equal(options.target.tabId,7);assert.equal(options.world,'ISOLATED');assert(!('code' in options));
  return [{frameId:0,result:options.func===projectCatalog?{query:'test',source_url:'https://www.lamoda.ru/catalogsearch/result/?q=test',browser_login_observed:false,items:[{id:'MP002XM12345',name:'Example',url:'https://www.lamoda.ru/p/mp002xm12345/',price_rub:null}]}:{origin:functions.length===1?1:2,age:0,ready:'complete'}}];
 };
 await f.worker().enable('lamoda','home',7);
 assert.equal(f.stats().sends,1);assert(functions.includes(projectCatalog));assert(functions.every(fn=>fn===projectCatalog||fn.name==='documentStamp'));
});
test('native uncertainty preflight prevents merchant reload in worker',async()=>{
 const f=fixture();
 // Replace only the injected offline guard, retaining the actual controller.
 f.opts.controller=(api,options)=>createCatalogAuto(api,{...options,guardCheck:async()=>{throw Error('BROWSER_CATALOG_FENCE_PENDING');}});
 await f.worker().enable('lamoda','home',7);
 assert.equal(f.stats().reloads,0);assert.equal(f.stats().sends,0);assert.equal(f.saved[WORKER_KEY+'lamoda'].unknown,true);
});
test('background removal cancels only the bound normal tab; Incognito registers nothing',async()=>{
 const f=fixture();let removed,alarm,message;
 f.api.runtime={id:'extension',onMessage:{addListener:fn=>{message=fn;}}};
 f.api.tabs.onRemoved={addListener:fn=>{removed=fn;}};f.api.alarms.onAlarm={addListener:fn=>{alarm=fn;}};
 // Seed a completed schedule with the test controller, then register the real worker.
 await f.worker().enable('lamoda','home',7);const worker=registerCatalogWorker(f.api);
 removed(99);await new Promise(resolve=>setImmediate(resolve));assert.equal((await worker.status('lamoda')).active,true);
 removed(7);await new Promise(resolve=>setImmediate(resolve));assert.equal((await worker.status('lamoda')).active,false);
 assert.equal(typeof alarm,'function');assert.equal(typeof message,'function');
 let response;message({operation:'catalog_worker_status',store:'lamoda'},{id:'foreign'},r=>{response=r;});assert.equal(response,undefined);
 f.api.extension.inIncognitoContext=true;assert.equal(registerCatalogWorker(f.api),undefined);
});
test('lost success ACK automatically reconciles read-only then schedules a fresh future capture',async()=>{
 const f=fixture();f.unknown();const worker=f.worker();await worker.enable('lamoda','home',7);
 const initial=f.stats();assert.equal((await worker.status('lamoda')).enabled,true);
 const reopened=f.worker();await reopened.restore();await reopened.status('lamoda');await reopened.tick('lamoda');
 assert.deepEqual(f.stats(),initial);
 f.advance(RECOVERY_INTERVAL);await reopened.tick('lamoda');
 assert.equal(f.stats().lookups,initial.lookups+1);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
 const status=await reopened.status('lamoda');assert.equal(status.unknown,false);assert.equal(status.active,true);
 assert.equal(status.nextAt,1000000+RECOVERY_INTERVAL+INTERVAL);
 f.advance(INTERVAL-1);await reopened.tick('lamoda');assert.equal(f.stats().reloads,1);
 f.advance(1);await reopened.tick('lamoda');assert.equal(f.stats().reloads,2);assert.equal(f.stats().sends,2);
});
test('unconfirmed receipt makes exactly three bounded read-only attempts then retains UNKNOWN',async()=>{
 const f=fixture();f.unknown();let worker=f.worker();await worker.enable('lamoda','home',7);f.guardBlock();
 const before=f.stats().lookups;
 for(let i=0;i<MAX_RECOVERY;i++){
  worker=f.worker();await worker.restore();f.advance(RECOVERY_INTERVAL);await worker.tick('lamoda');
 }
 assert.equal(f.stats().lookups,before+MAX_RECOVERY);assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1);
 assert.equal((await worker.status('lamoda')).unknown,true);assert.equal((await worker.status('lamoda')).active,false);
 assert.equal(f.saved[WORKER_KEY+'lamoda'].phase,'paused');assert.equal(f.saved[WORKER_KEY+'lamoda'].nextAt,null);
 f.advance(10*INTERVAL);await worker.restore();await worker.tick('lamoda');assert.equal(f.stats().lookups,before+MAX_RECOVERY);
});
test('disable while receipt lookup is pending cannot restore enabled intent',async()=>{
 const f=fixture();f.unknown();let worker=f.worker();await worker.enable('lamoda','home',7);
 let release;f.opts.controller=(api,options)=>createCatalogAuto(api,{...options,guardCheck:()=>new Promise(resolve=>{release=resolve;})});
 worker=f.worker();f.advance(RECOVERY_INTERVAL);const lookup=worker.tick('lamoda');
 while(!release)await new Promise(resolve=>setImmediate(resolve));
 await worker.disable('lamoda');release();await lookup;
 const status=await worker.status('lamoda');assert.equal(status.enabled,false);assert.equal(status.active,false);assert.equal(status.unknown,true);
 assert.equal(f.saved[WORKER_KEY+'lamoda'].nextAt,null);f.advance(INTERVAL);await worker.tick('lamoda');assert.equal(f.stats().reloads,1);
});
test('disable retains UNKNOWN when native uncertainty settles before its metadata read',async()=>{
 const f=fixture();let clock=0,failDelivery,readEntered,releaseRead;
 f.opts.controller=(api,options)=>createCatalogAuto(api,{...options,guardCheck:async()=>{},clock:()=>clock,
  wait:async ms=>{clock+=ms;},deliver:()=>new Promise((_,reject)=>{failDelivery=()=>reject(Error('SESSION_SYNC_OUTCOME_UNKNOWN'));})});
 const worker=f.worker(),start=worker.enable('lamoda','home',7);
 while(!failDelivery)await new Promise(resolve=>setImmediate(resolve));
 const original=f.api.storage.local.get,waiting=new Promise(resolve=>{readEntered=resolve;});
 f.api.storage.local.get=async key=>{
  const value=await original(key);
  if(key===WORKER_KEY+'lamoda'&&!releaseRead)
   await new Promise(resolve=>{releaseRead=resolve;readEntered();});
  return value;
 };
 const stop=worker.disable('lamoda');await waiting;
 failDelivery();await start;releaseRead();await stop;
 const reopened=f.worker();await reopened.restore();
 assert.equal((await reopened.status('lamoda')).unknown,true);
 assert.equal((await reopened.status('lamoda')).enabled,false);
 assert.equal((await reopened.status('lamoda')).active,false);
 assert(!f.alarms.has(ALARM+'lamoda'));
});
test('restart during lookup preserves attempt budget and rechecks only after twenty seconds',async()=>{
 const f=fixture();f.unknown();let worker=f.worker();await worker.enable('lamoda','home',7);f.guardBlock();
 const record=f.saved[WORKER_KEY+'lamoda'];record.phase='reconciling';record.attempts=1;record.nextAt=null;
 worker=f.worker();await worker.restore();const before=f.stats();await worker.status('lamoda');await worker.tick('lamoda');assert.deepEqual(f.stats(),before);
 assert.equal(f.saved[WORKER_KEY+'lamoda'].attempts,1);f.advance(RECOVERY_INTERVAL);await worker.tick('lamoda');
 assert.equal(f.saved[WORKER_KEY+'lamoda'].attempts,2);assert.equal(f.stats().reloads,1);
});
test('challenge and changed tab never gain automatic recovery intent',async()=>{
 for(const changed of [false,true]){
  const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);
  if(changed)f.tabs.get(7).url='https://www.lamoda.ru/catalogsearch/result/?q=other';else f.challenge();
  f.advance(INTERVAL);await worker.tick('lamoda');const before=f.stats();
  assert.equal((await worker.status('lamoda')).enabled,false);
  f.advance(INTERVAL);await worker.restore();await worker.tick('lamoda');assert.deepEqual(f.stats(),before);
 }
});
test('strict durable state rejects unknown fields, invalid UUID/enums/clocks and negative identifiers',async()=>{
 for(const mutate of [r=>{r.extra=true;},r=>{r.binding.url='https://evil.test/';},r=>{r.generation='bad';},r=>{r.phase='surprise';},r=>{r.nextAt=-1;},r=>{r.binding.id=-1;},r=>{r.attempts=4;}]){
  const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);mutate(f.saved[WORKER_KEY+'lamoda']);
  await assert.rejects(()=>worker.status('lamoda'),/BROWSER_CATALOG_CAPTURE_FAILED/);
 }
 const f=fixture();f.opts.now=()=>-1;await assert.rejects(()=>f.worker().enable('lamoda','home',7),/BROWSER_CATALOG_CLOCK_INVALID/);assert.equal(f.stats().reloads,0);
});
test('persisted worker generation logs initial user intent and later actual alarm trigger',async()=>{
 const f=fixture();await f.worker().enable('lamoda','home',7);
 const generation=f.saved[WORKER_KEY+'lamoda'].generation;
 const initial=(await loadTimerJournal(f.api.storage.local)).events.filter(e=>e.event==='started');
 assert.equal(initial.length,1);assert.equal(initial[0].trigger,'user');
 f.advance(INTERVAL);await f.worker().tick('lamoda');
 const {events:log}=await loadTimerJournal(f.api.storage.local);
 const starts=log.filter(e=>e.engine==='browser_catalog'&&e.event==='started');
 assert.equal(starts.length,2);assert.deepEqual(starts.map(e=>e.trigger).sort(),['alarm','user']);
 assert.equal(starts.find(e=>e.run_id!==initial[0].run_id).trigger,'alarm');
 assert(starts.every(e=>e.generation_id===generation));assert.equal(new Set(starts.map(e=>e.run_id)).size,2);
 assert.equal(log.filter(e=>e.event==='enabled').length,1);
});
test('normal Chrome replacement context is observed without another reload or premature pause',async()=>{
 for(const failure of ['reject','empty-result']){
  const f=fixture(),original=f.api.scripting.executeScript;let reads=0;
  f.api.scripting.executeScript=async options=>{
   if(++reads===2){
    if(failure==='reject')throw Error('Frame with ID 0 was removed.');
    return [{frameId:0}];
   }
   return original(options);
  };
  const worker=f.worker();await worker.enable('lamoda','home',7);
  assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,1,failure);
  assert.equal((await worker.status('lamoda')).active,true);
 }
});
test('unavailable replacement context times out without importing or another reload',async()=>{
 const f=fixture(),original=f.api.scripting.executeScript;let reads=0;
 f.api.scripting.executeScript=async options=>++reads===1?original(options):Promise.reject(Error('Frame with ID 0 was removed.'));
 const worker=f.worker();await worker.enable('lamoda','home',7);
 assert.equal(f.stats().reloads,1);assert.equal(f.stats().sends,0);
 const state=await worker.status('lamoda');assert.equal(state.active,false);assert.equal(state.unknown,false);
 assert.match(state.message,/BROWSER_CATALOG_RELOAD_TIMEOUT/);
 const log=await loadTimerJournal(f.api.storage.local);
 assert(log.events.some(e=>e.event==='skipped'&&e.stage==='navigation'&&e.code==='BROWSER_CATALOG_CAPTURE_FAILED'));
 assert(!JSON.stringify(log).includes('Frame with ID'));
});

test('missing bound tab after worker restore retains a fixed reason before native preflight',async()=>{
 const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);
 const generation=f.saved[WORKER_KEY+'lamoda'].generation,before=f.stats();
 f.tabs.delete(7);f.api.tabs.get=async()=>{throw Error('PRIVATE_CHROME_ERROR https://private.invalid/?token=PRIVATE_TOKEN');};
 const reopened=f.worker();await reopened.restore();f.advance(INTERVAL);await reopened.tick('lamoda');
 const state=await reopened.status('lamoda');
 assert.equal(state.message,'TAB_UNAVAILABLE');assert.equal(state.enabled,false);assert.equal(state.active,false);assert.equal(state.unknown,false);
 assert.equal(f.saved[WORKER_KEY+'lamoda'].generation,generation);assert.equal(state.nextAt,null);
 assert.deepEqual(f.stats(),before);
 const events=(await loadTimerJournal(f.api.storage.local)).events;
 assert(events.some(e=>e.event==='paused'&&e.stage==='tab'&&e.trigger==='alarm'&&e.code==='TAB_UNAVAILABLE'&&e.generation_id===generation));
 assert(!JSON.stringify(f.saved).includes('PRIVATE_'));
});

test('changed bound tab metadata is logged without adopting its window or query',async()=>{
 for(const change of [{windowId:99},{url:'https://www.lamoda.ru/catalogsearch/result/?q=PRIVATE_QUERY'}]){
  const f=fixture(),worker=f.worker();await worker.enable('lamoda','home',7);const before=f.stats();
  Object.assign(f.tabs.get(7),change);f.advance(INTERVAL);await f.worker().tick('lamoda');
  assert.equal((await worker.status('lamoda')).message,'TAB_CHANGED');assert.deepEqual(f.stats(),before);
  assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.windowId,2);assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.query,'test');
  assert((await loadTimerJournal(f.api.storage.local)).events.some(e=>e.event==='paused'&&e.stage==='tab'&&e.code==='TAB_CHANGED'));
  assert(!JSON.stringify(f.saved).includes('PRIVATE_QUERY'));
 }
});

test('malformed or missing catalogue URLs produce the same typed tab mismatch',()=>{
 for(const url of [undefined,'','PRIVATE_INVALID_URL','https://www.lamoda.ru:bad/catalogsearch/result/?q=test'])
  assert.throws(()=>catalogTab({id:7,windowId:2,incognito:false,url},'lamoda'),/^Error: TAB_CHANGED$/);
});
function restartFixture(){
 const f=fixture(),memory={};
 f.api.storage.session={get:async k=>({[k]:structuredClone(memory[k])}),set:async v=>Object.assign(memory,structuredClone(v))};
 f.api.tabs.query=async()=>[...f.tabs.values()].map(t=>({...t}));
 return {...f,memory};
}
test('explicit v2 enable rebinds one exact restored catalogue only after trusted browser startup',async()=>{
 const f=restartFixture(),worker=f.worker();await worker.enable('lamoda','home',7);
 const before=structuredClone(f.saved[WORKER_KEY+'lamoda']);assert.equal(before.version,2);
 f.tabs.set(17,{...f.tabs.get(7),id:17,windowId:22});f.tabs.delete(7);
 const reopened=f.worker();await reopened.restore();assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.id,7);
 await reopened.startup();const after=f.saved[WORKER_KEY+'lamoda'];
 assert.equal(after.binding.id,17);assert.equal(after.binding.windowId,22);
 assert.equal(after.generation,before.generation);assert.equal(after.nextAt,before.nextAt);assert.equal(after.binding.context,'home');
 assert.equal(f.stats().sends,1);f.advance(INTERVAL);await reopened.tick('lamoda');assert.equal(f.stats().sends,2);
});
test('catalogue startup never adopts legacy, disabled, UNKNOWN, interrupted or pending bindings',async()=>{
 for(const kind of ['legacy','disabled','unknown','running','pending','replacement-pending']){
  const f=restartFixture(),worker=f.worker();await worker.enable('lamoda','home',7);
  const r=f.saved[WORKER_KEY+'lamoda'];
  if(kind==='legacy'){r.version=1;delete r.recovery;}
  if(kind==='disabled'){await worker.disable('lamoda');}
  if(kind==='unknown'){r.unknown=true;r.active=false;r.phase='recovery';}
  if(kind==='running'){r.phase='running';r.nextAt=null;}
  if(kind==='replacement-pending')f.saved['lamodaCatalogAutoPending:17']={capture_id:crypto.randomUUID()};
  if(kind==='pending')f.saved['lamodaCatalogAutoPending:7']={capture_id:crypto.randomUUID()};
  f.tabs.set(17,{...f.tabs.get(7),id:17});f.tabs.delete(7);
  await f.worker().startup();assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.id,7,kind);assert.equal(f.stats().sends,1);
 }
});
test('startup catalogue recovery rejects ambiguous, other-query, incognito and forbidden targets',async()=>{
 for(const kind of ['ambiguous','query','incognito','permission','url']){
  const f=restartFixture(),worker=f.worker();await worker.enable('lamoda','home',7);
  const replacement={...f.tabs.get(7),id:17};f.tabs.delete(7);
  if(kind==='query')replacement.url+='different';
  if(kind==='incognito')replacement.incognito=true;
  if(kind==='url')replacement.url+='&unexpected=1';
  f.tabs.set(17,replacement);if(kind==='ambiguous')f.tabs.set(18,{...replacement,id:18});
  if(kind==='permission')f.api.permissions.contains=async()=>false;
  await f.worker().startup();assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.id,7,kind);assert.equal(f.stats().sends,1);
 }
});
test('same-session tab closure, query change and window change never gain URL recovery',async()=>{
 for(const kind of ['closed','query','window']){
  const f=restartFixture();await f.worker().enable('lamoda','home',7);await f.worker().startup();
  const replacement={...f.tabs.get(7),id:17};
  if(kind==='closed')f.tabs.delete(7);
  if(kind==='query')f.tabs.get(7).url+='changed';
  if(kind==='window')f.tabs.get(7).windowId=88;
  f.tabs.set(17,replacement);await f.worker().restore();
  assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.id,7,kind);
 }
});
test('disable racing startup query cannot revive catalogue or replace its binding',async()=>{
 const f=restartFixture(),worker=f.worker();await worker.enable('lamoda','home',7);
 f.tabs.set(17,{...f.tabs.get(7),id:17});f.tabs.delete(7);let release;
 f.api.tabs.query=()=>new Promise(resolve=>{release=resolve;});
 const startup=worker.startup();while(!release)await new Promise(resolve=>setImmediate(resolve));
 await worker.disable('lamoda');release([...f.tabs.values()]);await startup;
 assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.id,7);assert.equal((await worker.status('lamoda')).enabled,false);
});
test('malformed v2 restart witness is rejected rather than used as a navigation target',async()=>{
 for(const mutate of [r=>r.recovery.epoch='bad',r=>r.recovery.url='https://evil.test/',r=>r.recovery.url='https://www.lamoda.ru/catalogsearch/result/?q=other',r=>r.recovery.extra=true]){
  const f=restartFixture();await f.worker().enable('lamoda','home',7);mutate(f.saved[WORKER_KEY+'lamoda']);
  await assert.rejects(()=>f.worker().status('lamoda'));assert.equal(f.stats().sends,1);
 }
});
test('disable queues durable opt-out after an older startup metadata write and survives recreation',async()=>{
 const f=restartFixture(),worker=f.worker();await worker.enable('lamoda','home',7);
 const before=structuredClone(f.saved[WORKER_KEY+'lamoda']),original=f.api.storage.local.set;
 let release,entered,disabled=false;
 const waiting=new Promise(resolve=>{entered=resolve;});
 f.api.storage.local.set=async values=>{
  const row=values[WORKER_KEY+'lamoda'];
  if(!release&&row?.generation===before.generation&&row.recovery?.epoch!==before.recovery.epoch)
   await new Promise(resolve=>{release=resolve;entered();});
  return original(values);
 };
 const startup=worker.startup();await waiting;
 const stop=worker.disable('lamoda').then(()=>{disabled=true;});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(disabled,false);
 release();await Promise.all([startup,stop]);
 const reopened=f.worker();await reopened.restore();f.advance(INTERVAL);await reopened.tick('lamoda');
 assert.equal((await reopened.status('lamoda')).enabled,false);assert.equal(f.stats().sends,1);
 assert(!f.alarms.has(ALARM+'lamoda'));
});
test('disable during the first enable write persists opt-out before a worker restart',async()=>{
 const f=restartFixture(),worker=f.worker(),original=f.api.storage.local.set;
 let release,entered;
 const waiting=new Promise(resolve=>{entered=resolve;});
 f.api.storage.local.set=async values=>{
  if(!release&&values[WORKER_KEY+'lamoda'])
   await new Promise(resolve=>{release=resolve;entered();});
  return original(values);
 };
 const start=worker.enable('lamoda','home',7);await waiting;
 const stop=worker.disable('lamoda');
 await new Promise(resolve=>setImmediate(resolve));release();
 await Promise.all([start,stop]);
 const reopened=f.worker();await reopened.restore();f.advance(INTERVAL);await reopened.tick('lamoda');
 assert.equal(f.stats().reloads,0);assert.equal(f.stats().sends,0);
 assert.equal((await reopened.status('lamoda')).enabled,false);
 assert.equal((await reopened.status('lamoda')).active,false);
 assert(!f.alarms.has(ALARM+'lamoda'));
});
test('initial session initialization finishes before a concurrently requested trusted startup witness',async()=>{
 const f=restartFixture(),worker=f.worker();await worker.enable('lamoda','home',7);
 f.tabs.set(17,{...f.tabs.get(7),id:17});f.tabs.delete(7);
 for(const key of Object.keys(f.memory))delete f.memory[key];
 const original=f.api.storage.session.set;let release,entered,trueEntered=false;
 const waiting=new Promise(resolve=>{entered=resolve;});
 f.api.storage.session.set=async values=>{
  const value=Object.values(values)[0];
  if(!value.startup)await new Promise(resolve=>{release=resolve;entered();});
  else trueEntered=true;
  return original(values);
 };
 const initial=worker.restore();await waiting;const startup=worker.startup();
 await new Promise(resolve=>setImmediate(resolve));assert.equal(trueEntered,false);
 release();await Promise.all([initial,startup]);
 assert.equal(f.saved[WORKER_KEY+'lamoda'].binding.id,17);
 assert.equal(Object.values(f.memory)[0].startup,true);assert.equal(f.stats().sends,1);
});
