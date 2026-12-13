import test from 'node:test';
import assert from 'node:assert/strict';
import {AUTO_KEY,AUTO_STATUS,AUTO_TICKET,autoRetryKey,autoPageRetryKey,loadAutoPausedTargets,autoStatusKey,autoTicketKey,ALARM,PERIOD_MS,loadAutoRefresh,loadAutoStatus,setAutoRefresh,consumeAutoTicket,markAutoRunning,finishAutoRefresh,createAutoRefresh,registerAutoRefresh} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {CONNECTIONS,JOURNAL,connectionTargets} from '../extensions/wb-session-capture/oneclick.mjs';
import {PREFERENCES} from '../extensions/wb-session-capture/oneclick-config.mjs';
const job={store:'ozon',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false};
const uuid='12345678-1234-4234-8234-123456789abc';
function fixture({jobs=[job],source='profile',incognito=false,granted=true}={}){
 const values={[CONNECTIONS]:{version:1,jobs},[PREFERENCES]:{version:1,browserSource:source}},alarms=[],opened=[],listeners={};
 let time=100000;
 const event=name=>({addListener(fn){(listeners[name]??=[]).push(fn);},removeListener(){}});
 const api={storage:{local:{async get(key){return typeof key==='string'?{[key]:structuredClone(values[key])}:structuredClone(values);},async set(data){Object.assign(values,structuredClone(data));},async remove(key){for(const k of [key].flat())delete values[k];}},onChanged:event('storage')},extension:{inIncognitoContext:incognito,isAllowedIncognitoAccess(cb){cb(true);}},permissions:{async contains(){return granted;},request(){throw Error('must never prompt');}},alarms:{async create(name,data){alarms.push({name,...data});},async clear(){return true;},onAlarm:event('alarm')},runtime:{getURL:path=>`chrome-extension://test/${path}`,onStartup:event('startup'),onInstalled:event('installed')},windows:{async create(data){opened.push(data);return {id:1,tabs:[{id:1}]};}}};
 return {api,values,alarms,opened,listeners,now:()=>time,setTime:n=>time=n,jobs,source};
}
async function enable(f){await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});return createAutoRefresh(f.api,{now:f.now});}

test('a pre-dispatch store timeout schedules another cycle instead of expiring healthy stores',async()=>{
 const jobs=[job,{...job,store:'aliexpress'}],f=fixture({jobs}),c=await enable(f);
 f.setTime(f.now()+PERIOD_MS);await c.tick();
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});
 f.values[JOURNAL]={version:1,rows:jobs.map(j=>({...j,browser_source:'profile',run_id:uuid,updated_at:f.now(),code:j.store==='ozon'?'IMPORTED_UNVERIFIED':'TAB_TIMEOUT',imported:j.store==='ozon'}))};
 await finishAutoRefresh(f.api,token,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'RETRY_SCHEDULED');
 f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,2);
});

for(const fault of ['NEEDS_USER','UNKNOWN_RESULT','IMPORTED_NOT_READY','SENDING','stale','missing','wrong_source'])
test(`timeout cannot keep scheduling across ${fault}`,async()=>{
 const jobs=[job,{...job,store:'aliexpress'}],f=fixture({jobs}),c=await enable(f);
 f.setTime(f.now()+PERIOD_MS);await c.tick();
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});
 const rows=jobs.map(j=>({...j,browser_source:'profile',run_id:uuid,updated_at:f.now(),code:j.store==='ozon'?'IMPORTED_UNVERIFIED':'TAB_TIMEOUT',imported:j.store==='ozon'}));
 if(fault==='missing')rows.shift();
 else if(fault==='stale')rows[0].updated_at=f.now()-PERIOD_MS;
 else if(fault==='wrong_source')rows[0].browser_source='incognito';
 else {rows[0].code=fault;rows[0].imported=fault==='UNKNOWN_RESULT'?null:fault==='IMPORTED_NOT_READY';}
 f.values[JOURNAL]={version:1,rows};
 await finishAutoRefresh(f.api,token,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,1);
});

test('default is disabled and restore does not launch or request permission',async()=>{const f=fixture();assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);await createAutoRefresh(f.api,{now:f.now}).restore();assert.equal(f.opened.length,0);});
test('enable snapshots saved selection and restore preserves first deadline across worker wakes',async()=>{const f=fixture();const c=await enable(f);const expected=f.now()+PERIOD_MS;await c.restore();f.setTime(f.now()+1000);await c.restore();assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,expected);assert.equal(f.alarms.at(-1).when,expected);assert.equal(f.opened.length,0);assert.equal(JSON.stringify(f.values[AUTO_KEY]).includes('cookies'),false);});
test('first automatic queue starts with a buffer before recent hour-long snapshots expire',async()=>{
 const jobs=['ozon','wildberries','lavka','lamoda','aliexpress'].map(store=>({...job,store}));
 const f=fixture({jobs});f.setTime(10_000_000);const enabledAt=f.now(),ttl=60*60000;
 // The previous manual queue took five minutes, one store per minute.
 const capturedAt=jobs.map((_,i)=>enabledAt-(5-i)*60000);
 const controller=await enable(f);await controller.restore();
 const launch=f.alarms.at(-1).when;
 assert.equal(launch,enabledAt+30*60000);
 // Under the same bounded five-minute queue, each replacement arrives before
 // its predecessor expires; slower jobs, browser sleep and shorter tokens can differ.
 for(let i=0;i<jobs.length;i++)assert(launch+(i+1)*60000<capturedAt[i]+ttl);
 f.setTime(launch-1);await controller.tick();assert.equal(f.opened.length,0);
 f.setTime(launch);await controller.tick();assert.equal(f.opened.length,1);
});
test('late alarm catches up only once and creates unfocused window with one-use ticket',async()=>{const f=fixture();const c=await enable(f);f.setTime(f.now()+PERIOD_MS*3);await Promise.all([c.tick(),c.tick()]);assert.equal(f.opened.length,1);assert.equal(f.opened[0].focused,false);assert.equal(f.opened[0].incognito,false);assert.match(f.opened[0].url,/#auto-[a-f0-9-]{36}$/);assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,f.now()+PERIOD_MS);const nonce=f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce;const [a,b]=await Promise.all([consumeAutoTicket(f.api,nonce,f.jobs,f.source,{now:f.now()}),consumeAutoTicket(f.api,nonce,f.jobs,f.source,{now:f.now()})]);assert.equal([a,b].filter(Boolean).length,1);});
test('incognito split worker never registers or restores alarms',async()=>{const f=fixture({incognito:true});await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});f.alarms.length=0;const c=registerAutoRefresh(f.api,{now:f.now});await c.restore();await c.tick();assert.equal(f.opened.length,0);assert.equal(f.alarms.length,0);assert.deepEqual(f.listeners,{});});
test('ticket is refused in wrong browser context and expires',async()=>{const f=fixture({source:'incognito'});const c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();const nonce=f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce;assert.equal(await consumeAutoTicket(f.api,nonce,f.jobs,f.source,{now:f.now()}),false);f.api.extension.inIncognitoContext=true;assert.equal(await consumeAutoTicket(f.api,nonce,f.jobs,f.source,{now:f.now()+120001}),false);assert.equal(f.opened[0].incognito,true);});
test('raw active journal skips one interval, while needs-user pauses',async()=>{const f=fixture();const c=await enable(f);f.setTime(f.now()+PERIOD_MS);f.values[JOURNAL]={version:1,rows:[{store:'ozon',scope:'catalog',context:'home',browser_source:'profile',code:'SENDING',imported:false,run_id:uuid,tabId:1,updated_at:f.now()}]};await c.tick();assert.equal(f.opened.length,0);assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'SKIPPED_BUSY');f.values[JOURNAL].rows[0].code='NEEDS_USER';f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'NEEDS_USER');});
test('selected shared account includes legacy catalog destination conflict',async()=>{const f=fixture({jobs:[{...job,scope:'account',context:'me',accountConsent:true,sharedSession:true,catalogContext:'home'}]});const c=await enable(f);f.values['localcart.ozon.auto.normal.v1']={enabled:true,phase:'idle'};f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,0);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'LEGACY_AUTO_ENABLED');});
test('missing permission pauses without opening',async()=>{const f=fixture({granted:false});const c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,0);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'PERMISSION_DENIED');});
test('saved-selection changes invalidate opt-in',async()=>{const f=fixture();const c=await enable(f);f.values[PREFERENCES].browserSource='incognito';await c.restore();assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'CONFIG_CHANGED');});
test('disable while window launch awaits cannot be overwritten by completion',async()=>{const f=fixture();const c=await enable(f);let release,entered;const waiting=new Promise(resolve=>entered=resolve);f.api.windows.create=async data=>{f.opened.push(data);entered();await new Promise(resolve=>release=resolve);return {id:1};};f.setTime(f.now()+PERIOD_MS);const tick=c.tick();await waiting;await setAutoRefresh(f.api,false);release();await tick;assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'DISABLED');assert.equal(f.values[autoTicketKey(f.values[AUTO_KEY].generation)],undefined);});
test('stale unfinished launch pauses on wake and startup interruption pauses immediately',async()=>{const f=fixture();const c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();await c.restore();assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);await createAutoRefresh(f.api,{now:f.now}).restore({startup:true});assert.equal((await loadAutoStatus(f.api.storage.local)).code,'INTERRUPTED');const g=fixture();const d=await enable(g);g.setTime(g.now()+PERIOD_MS);await d.tick();g.setTime(g.now()+120001);await d.restore();assert.equal((await loadAutoRefresh(g.api.storage.local)).enabled,false);assert.equal(g.opened.length,1);});
test('finish guards generation and failure requires explicit reenable',async()=>{const f=fixture();const c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,f.jobs,f.source,{now:f.now()});assert.ok(token);assert.equal(await markAutoRunning(f.api,token,{now:f.now()}),true);await finishAutoRefresh(f.api,token,{code:'NEEDS_USER',success:false,now:f.now()});assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});const generation=f.values[AUTO_KEY].generation;assert.equal(await finishAutoRefresh(f.api,token,{success:true,now:f.now()}),false);assert.equal(f.values[AUTO_KEY].generation,generation);});
test('strict schemas reject secrets and enabling a different snapshot',async()=>{const f=fixture();f.values[AUTO_KEY]={version:1,enabled:true,cookies:'secret'};assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);await assert.rejects(setAutoRefresh(f.api,true,{jobs:[],browserSource:'profile',now:f.now()}));});

test('stale active phases pause instead of skipping indefinitely, including another browser source',async()=>{
 for(const [code,expected,imported] of [['SENDING','UNKNOWN_RESULT',false],['OPENING','INTERRUPTED',false],
  ['CAPTURING','INTERRUPTED',false],['UNKNOWN_RESULT','UNKNOWN_RESULT',null],['IMPORTED_NOT_READY','IMPORTED_NOT_READY',true]]){
  const f=fixture(),c=await enable(f);
  f.values[JOURNAL]={version:1,rows:[{store:'ozon',scope:'catalog',context:'home',browser_source:'incognito',code,imported,updated_at:f.now()}]};
  f.setTime(f.now()+PERIOD_MS);await c.tick();
  assert.equal(f.opened.length,0,code);assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false,code);
  assert.equal((await loadAutoStatus(f.api.storage.local)).code,expected,code);
 }
});

test('a running queue has a 45-minute lease and worker wakes neither restart nor shorten it',async()=>{
 const f=fixture(),c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,f.jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});const until=f.now()+45*60000;
 assert.equal((await loadAutoStatus(f.api.storage.local)).until,until);
 f.setTime(f.now()+16*60000);await c.restore();assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
 assert.equal(f.opened.length,1);assert.equal(f.alarms.at(-1).when,until);
 f.setTime(until+1);await c.restore();assert.equal((await loadAutoStatus(f.api.storage.local)).code,'INTERRUPTED');
});

test('a duplicate page losing the queue lock cannot finish the active runner',async()=>{
 const f=fixture(),c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,f.jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});const before=structuredClone(f.values[autoStatusKey(f.values[AUTO_KEY].generation)]);
 assert.equal(await finishAutoRefresh(f.api,token,{busy:true,success:false,now:f.now()}),false);
 assert.deepEqual(f.values[autoStatusKey(f.values[AUTO_KEY].generation)],before);
});

test('finishing preserves the cadence from launch without a late catch-up burst',async()=>{
 for(const elapsed of [5*60000,PERIOD_MS+60000]){
  const f=fixture(),c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();const deadline=f.now()+PERIOD_MS;
  const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,f.jobs,f.source,{now:f.now()});
  await markAutoRunning(f.api,token,{now:f.now()});f.setTime(f.now()+elapsed);
  assert.equal(await finishAutoRefresh(f.api,token,{success:true,now:f.now()}),true);
  assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,elapsed<PERIOD_MS?deadline:f.now()+PERIOD_MS);
 }
});

test('missing browser-context identity cannot become the normal coordinator',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=undefined;
 await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});
 const c=registerAutoRefresh(f.api,{now:f.now});f.setTime(f.now()+PERIOD_MS);await c.restore();await c.tick();
 assert.equal(f.alarms.length,0);assert.equal(f.opened.length,0);assert.deepEqual(f.listeners,{});
});

test('startup event does not invalidate a fresh overdue launch made by initial worker restoration',async()=>{
 for(const event of ['startup','installed']){
  const f=fixture();await enable(f);f.setTime(f.now()+PERIOD_MS);
  const c=registerAutoRefresh(f.api,{now:f.now});
  await Promise.all([c.ready,f.listeners[event][0]()]);
  assert.equal(f.opened.length,1);assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
  assert.equal((await loadAutoStatus(f.api.storage.local)).code,'STARTING');
 }
});

function delayedWriter(f,predicate){
 let release,entered;
 const waiting=new Promise(resolve=>entered=resolve),base=f.api.storage.local;
 const storage={...base,async set(data){
  if(predicate(data)){entered();await new Promise(resolve=>release=resolve);}
  return base.set(data);
 }};
 return {api:{...f.api,storage:{...f.api.storage,local:storage}},waiting,release:()=>release()};
}

test('a late finalizer from another window cannot reenable explicit user opt-out',async()=>{
 const f=fixture(),c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();
 const generation=f.values[AUTO_KEY].generation;
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(generation)].nonce,f.jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});
 const runner=delayedWriter(f,data=>data[autoStatusKey(generation)]?.code==='SCHEDULED');
 const completion=finishAutoRefresh(runner.api,token,{success:true,now:f.now()});await runner.waiting;
 await setAutoRefresh(f.api,false,{now:f.now()});const intent=structuredClone(f.values[AUTO_KEY]);
 runner.release();await completion;
 assert.deepEqual(f.values[AUTO_KEY],intent);assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'DISABLED');
 f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,1);
});

test('a delayed scheduler reservation cannot undo opt-out or launch its obsolete ticket',async()=>{
 const f=fixture();await enable(f);f.setTime(f.now()+PERIOD_MS);const generation=f.values[AUTO_KEY].generation;
 const worker=delayedWriter(f,data=>data[autoStatusKey(generation)]?.code==='STARTING');
 const pending=createAutoRefresh(worker.api,{now:f.now}).tick();await worker.waiting;
 await setAutoRefresh(f.api,false,{now:f.now()});const intent=structuredClone(f.values[AUTO_KEY]);
 worker.release();await pending;
 assert.deepEqual(f.values[AUTO_KEY],intent);assert.equal(f.opened.length,0);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'DISABLED');
});

test('a late successful receipt cannot erase an interruption pause in the same generation',async()=>{
 const f=fixture(),c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();
 const generation=f.values[AUTO_KEY].generation;
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(generation)].nonce,f.jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});
 const runner=delayedWriter(f,data=>data[autoStatusKey(generation)]?.code==='SCHEDULED');
 const completion=finishAutoRefresh(runner.api,token,{success:true,now:f.now()});await runner.waiting;
 await createAutoRefresh(f.api,{now:f.now}).restore({startup:true});runner.release();await completion;
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'INTERRUPTED');
});

test('the normal worker restores alarms from user intent and runner events, then clears them on opt-out',async()=>{
 const f=fixture(),active=new Map(),events=[];
 f.api.alarms.create=async(name,value)=>active.set(name,value);
 f.api.alarms.clear=async name=>active.delete(name);
 const original=f.api.storage.local.set;
 f.api.storage.local.set=async data=>{
  const changes=Object.fromEntries(Object.entries(data).map(([key,newValue])=>[key,{oldValue:f.values[key],newValue}]));
  await original(data);
  for(const fn of f.listeners.storage??[]){const result=fn(changes,'local');if(result?.then)events.push(result);}
 };
 const settle=async()=>{for(let i=0;i<events.length;i++)await events[i];};
 const c=registerAutoRefresh(f.api,{now:f.now});await c.ready;
 await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});await settle();
 assert.equal(active.get(ALARM).when,f.now()+PERIOD_MS);
 f.setTime(f.now()+PERIOD_MS);await c.tick();await settle();
 const generation=f.values[AUTO_KEY].generation;
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(generation)].nonce,f.jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});await settle();
 assert.equal(active.get(ALARM).when,f.now()+45*60000);
 await finishAutoRefresh(f.api,token,{success:true,now:f.now()});await settle();
 assert.equal(active.get(ALARM).when,f.now()+PERIOD_MS);
 await setAutoRefresh(f.api,false,{now:f.now()});await settle();assert.equal(active.has(ALARM),false);
});

test('manual unknown import pauses the enabled schedule on the journal change without waiting for the alarm',async()=>{
 const f=fixture();
 await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});
 const worker=registerAutoRefresh(f.api,{now:f.now});await worker.ready;
 const row={store:'ozon',scope:'catalog',context:'home',browser_source:'profile',code:'UNKNOWN_RESULT',imported:null,run_id:uuid,tabId:1,updated_at:f.now()};
 f.values[JOURNAL]={version:1,rows:[row]};
 for(const listener of f.listeners.storage??[])listener({[JOURNAL]:{newValue:structuredClone(f.values[JOURNAL])}},'local');
 // The callback enqueues restore; add an ordered barrier without triggering another restore.
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'UNKNOWN_RESULT');
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.equal(f.opened.length,0);
});

test('journal events do not interrupt an already running automatic cycle',async()=>{
 const f=fixture();
 await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});
 const worker=registerAutoRefresh(f.api,{now:f.now});await worker.ready;
 f.setTime(f.now()+PERIOD_MS);await worker.tick();
 const generation=f.values[AUTO_KEY].generation;
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(generation)].nonce,f.jobs,f.source,{now:f.now()});
 assert.equal(await markAutoRunning(f.api,token,{now:f.now()}),true);
 f.values[JOURNAL]={version:1,rows:[{store:'ozon',scope:'catalog',context:'home',browser_source:'profile',code:'UNKNOWN_RESULT',imported:null,run_id:uuid,tabId:1,updated_at:f.now()}]};
 for(const listener of f.listeners.storage??[])listener({[JOURNAL]:{newValue:structuredClone(f.values[JOURNAL])}},'local');
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'RUNNING');
 assert.equal(f.opened.length,1);
});

const timerRows=f=>Object.values(f.values).flatMap(v=>v?.engine?[v]:v?.event?.engine?[v.event]:[]);
test('timer failure persists its launch stage and late alarm run correlation',async()=>{
 const f=fixture(),c=await enable(f);const planned=f.now()+PERIOD_MS;
 f.api.windows.create=async()=>{throw Error('secret-cookie=private');};
 f.setTime(planned+7300);await c.tick();
 const rows=timerRows(f),start=rows.find(r=>r.event==='started'),failure=rows.find(r=>r.event==='paused');
 assert.ok(start,'a due launch must have durable evidence');assert.equal(start.lag_ms,7300);
 assert.equal(start.scheduled_at,planned);assert.equal(start.trigger,'alarm');
 assert.equal(failure.stage,'launch');assert.equal(failure.code,'FAILED');
 assert.equal(failure.run_id,start.run_id);assert.equal(failure.generation_id,start.generation_id);
 assert.equal(JSON.stringify(rows).includes('secret-cookie'),false);
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});

async function rejectedLockCycle(f,c,{error='ADDRESS_STATE_LOCK_TIMEOUT',code='IMPORT_REJECTED',imported=false}={}){
 f.setTime((await loadAutoRefresh(f.api.storage.local)).nextAt);await c.tick();
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,f.jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});
 f.values[JOURNAL]={version:1,rows:f.jobs.map((j,i)=>({...j,browser_source:f.source,run_id:uuid,updated_at:f.now(),code:i===0?code:'IMPORTED_UNVERIFIED',imported:i===0?imported:true,...(i===0?{error_code:error}:{})}))};
 return token;
}
test('confirmed lock contention schedules two fresh cycles twenty seconds apart and persists its budget',async()=>{
 const f=fixture({jobs:[job,{...job,store:'lavka'}]});let c=await enable(f);
 const tokens=[];
 for(let i=0;i<3;i++){
  const token=await rejectedLockCycle(f,c);tokens.push(token.nonce);const ended=f.now();
  await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
  const state=await loadAutoRefresh(f.api.storage.local);
  assert.equal(state.enabled,i<2);
  if(i<2){assert.equal(state.nextAt,ended+20000);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'RETRY_SCHEDULED');c=createAutoRefresh(f.api,{now:f.now});await c.restore({startup:true});}
 }
 assert.equal(new Set(tokens).size,3);assert.equal(f.opened.length,3);
 const rows=timerRows(f);assert.equal(rows.filter(r=>r.code==='RETRY_SCHEDULED'&&r.cause_code==='ADDRESS_STATE_LOCK_TIMEOUT').length,2);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'IMPORT_REJECTED');
});
for(const error of ['SESSION_IMPORT_BUSY','HTTP_403','CHALLENGE_REQUIRED','NATIVE_TIMEOUT'])
test(`contention retry rejects other native code ${error}`,async()=>{
 const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c,{error});
 await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});
test('contention retry never accepts unknown, imported receipt, stale or foreign-source outcomes',async()=>{
 for(const mutate of [r=>{r.code='UNKNOWN_RESULT';r.imported=null;},r=>{r.code='IMPORTED_NOT_READY';r.imported=true;},r=>{r.code='SENDING';},r=>{r.updated_at-=1;},r=>{r.browser_source='incognito';},r=>{delete r.run_id;}]){
  const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c);mutate(f.values[JOURNAL].rows[0]);
  await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 }
});

for(const corrupt of ['missing','wrong_generation','count','extra'])
test(`contention budget ${corrupt} cannot grant automatic recovery`,async()=>{
 const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c),key=autoRetryKey(token.generation);
 if(corrupt==='missing')delete f.values[key];
 else if(corrupt==='wrong_generation')f.values[key].generation=uuid;
 else if(corrupt==='count')f.values[key].count=-1;
 else f.values[key].secret='private';
 await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});
test('contention budget survives success and old generation history is retained',async()=>{
 const f=fixture(),c=await enable(f);let token=await rejectedLockCycle(f,c);
 await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 const key=autoRetryKey(token.generation);assert.equal(f.values[key].count,1);
 token=await rejectedLockCycle(f,c,{code:'IMPORTED_UNVERIFIED',imported:true});
 await finishAutoRefresh(f.api,token,{success:true,code:'IMPORTED_UNVERIFIED',now:f.now()});
 assert.equal(f.values[key].count,1);
 token=await rejectedLockCycle(f,c);await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 assert.equal(f.values[key].count,2);
 await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});
 assert.equal(f.values[key].count,2);assert.equal(f.values[autoRetryKey(f.values[AUTO_KEY].generation)].count,0);
});
test('unselected unresolved row prevents contention recovery without altering that row',async()=>{
 const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c);
 const pending={...job,store:'lavka',browser_source:f.source,run_id:uuid,code:'UNKNOWN_RESULT',imported:null,updated_at:f.now()};
 f.values[JOURNAL].rows.push(pending);
 await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.deepEqual(f.values[JOURNAL].rows[1],pending);assert.equal(f.values[autoRetryKey(token.generation)].count,0);
});
test('journal change during contention validation refuses retry and leaves native uncertainty intact',async()=>{
 const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c),key=autoRetryKey(token.generation);
 const get=f.api.storage.local.get;let injected=false;
 f.api.storage.local.get=async k=>{if(k===key&&!injected){injected=true;Object.assign(f.values[JOURNAL].rows[0],{code:'UNKNOWN_RESULT',imported:null});}return get(k);};
 await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);assert.equal(f.values[key].count,0);
 assert.equal(f.values[JOURNAL].rows[0].code,'UNKNOWN_RESULT');
});

test('fresh same-source foreign journal cannot authorize another automatic runner retry',async()=>{
 const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c);
 f.values[JOURNAL].rows[0].run_id='11111111-1111-4111-8111-111111111111';
 await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.equal(f.values[autoRetryKey(token.generation)].count,0);
});
test('lock rejection without a bound observed queue run cannot authorize retry',async()=>{
 const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c);
 await finishAutoRefresh(f.api,token,{success:false,code:'IMPORT_REJECTED',now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.equal(f.values[autoRetryKey(token.generation)].count,0);
});

test('owned predispatch page timeout schedules a fresh recovery before the remaining snapshot expires',async()=>{
 const f=fixture({jobs:[job,{...job,store:'lavka'}]}),c=await enable(f),token=await rejectedLockCycle(f,c,{code:'TAB_TIMEOUT',imported:false});delete f.values[JOURNAL].rows[0].error_code;
 const finished=f.now(),remainingExpiry=finished+15*60000;
 await finishAutoRefresh(f.api,token,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'RETRY_SCHEDULED');
 assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,finished+20000);
 assert((await loadAutoRefresh(f.api.storage.local)).nextAt<remainingExpiry);
});
test('fresh foreign page-timeout journal cannot authorize this scheduler runner retry',async()=>{
 const f=fixture(),c=await enable(f),token=await rejectedLockCycle(f,c,{code:'TAB_TIMEOUT',imported:false});delete f.values[JOURNAL].rows[0].error_code;f.values[JOURNAL].rows[0].run_id='33333333-3333-4333-8333-333333333333';
 await finishAutoRefresh(f.api,token,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});

async function timedOutCycle(f,c){const t=await rejectedLockCycle(f,c,{code:'TAB_TIMEOUT',imported:false});delete f.values[JOURNAL].rows[0].error_code;return t;}
test('page recovery has a separate persistent maximum of two retries per explicit generation',async()=>{
 const f=fixture({jobs:[job,{...job,store:'lavka'}]});let c=await enable(f),generation;
 for(let i=0;i<3;i++){
  const t=await timedOutCycle(f,c);generation=t.generation;const finished=f.now();
  await finishAutoRefresh(f.api,t,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});
  assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,i<2);
  assert.equal(f.values[autoPageRetryKey(generation)].count,Math.min(i+1,2));assert.equal(f.values[autoRetryKey(generation)].count,0);
  if(i<2){assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,finished+20000);c=createAutoRefresh(f.api,{now:f.now});await c.restore({startup:true});}
 }
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'TAB_TIMEOUT');assert.equal(f.opened.length,3);
 assert.equal(timerRows(f).filter(r=>r.code==='RETRY_SCHEDULED'&&r.cause_code==='TAB_TIMEOUT').length,2);
});
for(const mutate of [f=>{delete f.values[autoPageRetryKey(f.values[AUTO_KEY].generation)];},f=>{f.values[autoPageRetryKey(f.values[AUTO_KEY].generation)].count=-1;},f=>{f.values[autoPageRetryKey(f.values[AUTO_KEY].generation)].generation=uuid;}])test('old or malformed generation cannot obtain a page-retry budget from restoration',async()=>{
 const f=fixture(),c=await enable(f),t=await timedOutCycle(f,c);mutate(f);
 await finishAutoRefresh(f.api,t,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});
test('page retry without an owned queue binding stays paused',async()=>{const f=fixture(),c=await enable(f),t=await timedOutCycle(f,c);await finishAutoRefresh(f.api,t,{success:false,code:'TAB_TIMEOUT',now:f.now()});assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);});
test('page retry does not accept an import rejection or any unresolved unselected destination',async()=>{
 for(const code of ['IMPORT_REJECTED','UNKNOWN_RESULT','SENDING']){
  const f=fixture({jobs:[job,{...job,store:'lavka'}]}),c=await enable(f),t=await timedOutCycle(f,c);
  if(code==='IMPORT_REJECTED')Object.assign(f.values[JOURNAL].rows[1],{code,imported:false,error_code:'ADDRESS_STATE_LOCK_TIMEOUT'});
  else f.values[JOURNAL].rows.push({...job,store:'aliexpress',browser_source:'profile',run_id:uuid,updated_at:f.now(),code,imported:code==='UNKNOWN_RESULT'?null:false});
  await finishAutoRefresh(f.api,t,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);assert.equal(f.values[autoPageRetryKey(t.generation)].count,0);
 }
});
test('success does not refill consumed page retries and explicit re-enable creates a new independent budget',async()=>{
 const f=fixture(),c=await enable(f),t=await timedOutCycle(f,c);await finishAutoRefresh(f.api,t,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});
 const key=autoPageRetryKey(t.generation),next=await rejectedLockCycle(f,c,{code:'IMPORTED_UNVERIFIED',imported:true});
 await finishAutoRefresh(f.api,next,{success:true,code:'IMPORTED_UNVERIFIED',queueRunId:uuid,now:f.now()});assert.equal(f.values[key].count,1);
 await setAutoRefresh(f.api,true,{jobs:f.jobs,browserSource:f.source,now:f.now()});assert.equal(f.values[key].count,1);assert.equal(f.values[autoPageRetryKey(f.values[AUTO_KEY].generation)].count,0);
});

test('page-retry validation cannot overwrite a changed unknown journal or consume budget',async()=>{
 const f=fixture(),c=await enable(f),t=await timedOutCycle(f,c),key=autoPageRetryKey(t.generation),get=f.api.storage.local.get;let changed=false;
 f.api.storage.local.get=async k=>{if(k===key&&!changed){changed=true;Object.assign(f.values[JOURNAL].rows[0],{code:'UNKNOWN_RESULT',imported:null});}return get(k);};
 await finishAutoRefresh(f.api,t,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});assert.equal(f.values[key].count,0);assert.equal(f.values[JOURNAL].rows[0].code,'UNKNOWN_RESULT');assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});
test('page budget increment and retry deadline are written in the same storage operation',async()=>{
 const f=fixture(),c=await enable(f),t=await timedOutCycle(f,c),key=autoPageRetryKey(t.generation),set=f.api.storage.local.set,writes=[];
 f.api.storage.local.set=async data=>{writes.push(structuredClone(data));return set(data);};
 await finishAutoRefresh(f.api,t,{success:false,code:'TAB_TIMEOUT',queueRunId:uuid,now:f.now()});
 const write=writes.find(row=>row[key]?.count===1);assert.ok(write);assert.equal(write[autoStatusKey(t.generation)].code,'RETRY_SCHEDULED');assert.equal(write[autoStatusKey(t.generation)].nextAt,f.now()+20000);
});

test('unknown target stays paused while independent healthy target refreshes',async()=>{
 const jobs=[job,{...job,store:'aliexpress'}],f=fixture({jobs}),c=await enable(f);
 f.setTime(f.now()+PERIOD_MS);await c.tick();
 const gen=f.values[AUTO_KEY].generation;
 const token=await consumeAutoTicket(f.api,f.values[autoTicketKey(gen)].nonce,jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});
 const unknown={...jobs[0],browser_source:'profile',run_id:uuid,updated_at:f.now(),code:'UNKNOWN_RESULT',imported:null};
 f.values[JOURNAL]={version:1,rows:[unknown,{...jobs[1],browser_source:'profile',run_id:uuid,updated_at:f.now(),code:'IMPORTED_UNVERIFIED',imported:true}]};
 assert.equal(await finishAutoRefresh(f.api,token,{success:false,code:'UNKNOWN_RESULT',queueRunId:uuid,now:f.now()}),true);
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
 f.setTime(f.now()+PERIOD_MS);await c.tick();
 assert.deepEqual(f.values[autoTicketKey(gen)].jobs,[jobs[1]]);
 assert.deepEqual(f.values[JOURNAL].rows[0],unknown);
});

test('paused subset cannot be widened or silently resumed after journal replacement',async()=>{
 const jobs=[job,{...job,store:'aliexpress'}],f=fixture({jobs}),c=await enable(f);
 f.setTime(f.now()+PERIOD_MS);await c.tick();const gen=f.values[AUTO_KEY].generation;
 let t=await consumeAutoTicket(f.api,f.values[autoTicketKey(gen)].nonce,jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,t,{now:f.now()});
 f.values[JOURNAL]={version:1,rows:jobs.map((j,i)=>({...j,browser_source:'profile',run_id:uuid,updated_at:f.now(),code:i?'IMPORTED_UNVERIFIED':'UNKNOWN_RESULT',imported:i?true:null}))};
 await finishAutoRefresh(f.api,t,{success:false,code:'UNKNOWN_RESULT',queueRunId:uuid,now:f.now()});
 f.values[JOURNAL]={version:1,rows:[]};f.setTime(f.now()+PERIOD_MS);await c.tick();
 const ticket=f.values[autoTicketKey(gen)];assert.deepEqual(ticket.jobs,[jobs[1]]);
 assert.equal(await consumeAutoTicket(f.api,ticket.nonce,[jobs[1]],f.source,{now:f.now()}),false);
 t=await consumeAutoTicket(f.api,ticket.nonce,jobs,f.source,{now:f.now()});assert.deepEqual(t.jobs,[jobs[1]]);
});

test('malformed target pause state fails closed',async()=>{
 const f=fixture(),c=await enable(f);const gen=f.values[AUTO_KEY].generation;
 f.values[`${autoStatusKey(gen)}.targets`]={version:1,generation:gen,paused:[99]};
 f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,0);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'CONFIG_INVALID');
});

test('all targets uncertain pause the entire generation',async()=>{
 const jobs=[job,{...job,store:'aliexpress'}],f=fixture({jobs}),c=await enable(f);
 f.setTime(f.now()+PERIOD_MS);await c.tick();const gen=f.values[AUTO_KEY].generation;
 const t=await consumeAutoTicket(f.api,f.values[autoTicketKey(gen)].nonce,jobs,f.source,{now:f.now()});await markAutoRunning(f.api,t,{now:f.now()});
 f.values[JOURNAL]={version:1,rows:jobs.map(j=>({...j,browser_source:'profile',run_id:uuid,updated_at:f.now(),code:'UNKNOWN_RESULT',imported:null}))};
 await finishAutoRefresh(f.api,t,{success:false,code:'UNKNOWN_RESULT',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});

test('preexisting unknown pauses its approved connection and lets healthy connection start',async()=>{
 const jobs=[job,{...job,store:'aliexpress'}],f=fixture({jobs});
 const unknown={...jobs[0],browser_source:'incognito',run_id:uuid,updated_at:f.now(),code:'UNKNOWN_RESULT',imported:null};
 f.values[JOURNAL]={version:1,rows:[unknown]};const c=await enable(f);
 f.setTime(f.now()+PERIOD_MS);await c.tick();const gen=f.values[AUTO_KEY].generation;
 assert.deepEqual(f.values[autoTicketKey(gen)].jobs,[jobs[1]]);
 assert.deepEqual(f.values[JOURNAL].rows,[unknown]);
});

function startupLocks({available=true,before}={}){
 return {async request(name,options,callback){
  assert.equal(name,'localcart-session-refresh');assert.deepEqual(options,{ifAvailable:true});
  await before?.();return callback(available?{}:null);
 }};
}
async function interruptedFixture({code='CHECKING',source='profile',blocked,preexistingPause=false}={}){
 const jobs=['ozon','wildberries','lavka','lamoda','aliexpress'].map(store=>({...job,store}));
 const f=fixture({jobs}),c=await enable(f);f.setTime(f.now()+PERIOD_MS);await c.tick();
 const generation=f.values[AUTO_KEY].generation,token=await consumeAutoTicket(f.api,f.values[autoTicketKey(generation)].nonce,jobs,'profile',{now:f.now()});
 await markAutoRunning(f.api,token,{now:f.now()});
 f.values[JOURNAL]={version:1,rows:jobs.map(j=>({...j,browser_source:j.store==='aliexpress'?source:'profile',run_id:uuid,updated_at:f.now(),
  code:j.store==='aliexpress'?code:'IMPORTED_UNVERIFIED',imported:j.store==='aliexpress'?(code==='UNKNOWN_RESULT'?null:code==='IMPORTED_NOT_READY'):true}))};
 if(blocked)f.values[JOURNAL].rows[0]={...f.values[JOURNAL].rows[0],code:blocked,imported:blocked==='UNKNOWN_RESULT'?null:blocked==='IMPORTED_NOT_READY'};
 const intent=structuredClone(f.values[AUTO_KEY]);
 if(preexistingPause)await createAutoRefresh(f.api,{now:f.now}).restore({startup:true});
 return {...f,generation,token,intent};
}

test('real Chrome startup recovers four confirmed imports and a pre-send AliExpress check',async()=>{
 const f=await interruptedFixture(),before=structuredClone(f.values[JOURNAL]);
 const controller=registerAutoRefresh(f.api,{now:f.now,locks:startupLocks()});
 await controller.ready;assert.equal((await loadAutoStatus(f.api.storage.local)).code,'RUNNING');
 await f.listeners.startup[0]();
 assert.deepEqual(f.values[AUTO_KEY],f.intent);
 assert.equal(f.values[JOURNAL].rows.at(-1).code,'CANCELLED');
 assert.deepEqual(f.values[JOURNAL].rows.slice(0,4),before.rows.slice(0,4));
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'STARTING');assert.equal(f.opened.length,2);
 assert.notEqual(f.values[autoTicketKey(f.generation)].nonce,f.token.nonce);
 assert.equal(await finishAutoRefresh(f.api,f.token,{success:true,now:f.now()}),false);
 const audits=Object.entries(f.values).filter(([k])=>k.startsWith(autoStatusKey(f.generation)+'.startup.'));
 assert.equal(audits.length,1);assert.equal(audits[0][1].cancelled[0].code,'CHECKING');
});

test('real startup can recover only its exact initial-restore INTERRUPTED marker',async()=>{
 const f=await interruptedFixture();f.setTime(f.now()+46*60000);
 const controller=registerAutoRefresh(f.api,{now:f.now,locks:startupLocks()});await controller.ready;
 const paused=structuredClone(f.values[`${autoStatusKey(f.generation)}.paused`]);assert.equal(paused.code,'INTERRUPTED');
 await f.listeners.startup[0]();assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
 assert.equal(f.values[`${autoStatusKey(f.generation)}.paused`],undefined);
 const audit=Object.entries(f.values).find(([k])=>k.startsWith(autoStatusKey(f.generation)+'.startup.'))[1];
 assert.deepEqual(audit.pause,paused);assert.equal(audit.interrupted.code,'RUNNING');
 const g=await interruptedFixture({preexistingPause:true}),old=structuredClone(g.values);
 const other=registerAutoRefresh(g.api,{now:g.now,locks:startupLocks()});await other.ready;await g.listeners.startup[0]();
 assert.deepEqual(g.values[JOURNAL],old[JOURNAL]);assert.equal((await loadAutoStatus(g.api.storage.local)).code,'INTERRUPTED');
});

for(const fault of ['busy','missing-locks','SENDING','UNKNOWN_RESULT','IMPORTED_NOT_READY','NEEDS_USER','cross-source','opt-out','legacy','missing-journal','missing-target'])
test(`cold startup preserves the ${fault} barrier`,async()=>{
 const f=await interruptedFixture({...(fault==='cross-source'?{source:'incognito'}:{}),
  ...(['SENDING','UNKNOWN_RESULT','IMPORTED_NOT_READY','NEEDS_USER'].includes(fault)?{code:fault}:{})});
 if(fault==='opt-out')await setAutoRefresh(f.api,false,{now:f.now()});
 if(fault==='legacy')f.values['localcart.ozon.auto.normal.v1']={enabled:true,phase:'idle'};
 if(fault==='missing-journal')delete f.values[JOURNAL];
 if(fault==='missing-target')f.values[JOURNAL].rows.pop();
 const before=structuredClone(f.values[JOURNAL]);
 const controller=registerAutoRefresh(f.api,{now:f.now,...(fault==='missing-locks'?{locks:null}:{locks:startupLocks({available:fault!=='busy'})})});
 await controller.ready;await f.listeners.startup[0]();
 assert.deepEqual(f.values[JOURNAL],before);assert.equal(f.opened.length,1);
 assert.equal(Object.keys(f.values).some(k=>k.startsWith(autoStatusKey(f.generation)+'.startup.')),false);
});

test('worker wake and extension install never recover a pre-send interrupted run',async()=>{
 const f=await interruptedFixture();f.setTime(f.now()+46*60000);
 const controller=registerAutoRefresh(f.api,{now:f.now,locks:startupLocks()});await controller.ready;
 await f.listeners.installed[0]();await controller.restore();
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'INTERRUPTED');
 assert.equal(f.values[JOURNAL].rows.at(-1).code,'CHECKING');assert.equal(f.opened.length,1);
});

test('startup recovery revalidates changed journal, selection and opt-out after async probes',async()=>{
 for(const change of ['journal','selection','disable']){
  const f=await interruptedFixture();const base=f.api.permissions.contains;
  let changed=false;
  f.api.permissions.contains=async request=>{
   if(!changed){changed=true;
    if(change==='journal')f.values[JOURNAL].rows.at(-1).code='CAPTURING';
    if(change==='selection')f.values[PREFERENCES].browserSource='incognito';
    if(change==='disable')f.values[AUTO_KEY]={...f.values[AUTO_KEY],enabled:false,nextAt:null};
   }
   return base(request);
  };
  const controller=registerAutoRefresh(f.api,{now:f.now,locks:startupLocks()});await controller.ready;await f.listeners.startup[0]();
  assert.equal(f.opened.length,1,change);
  assert.equal(Object.keys(f.values).some(k=>k.startsWith(autoStatusKey(f.generation)+'.startup.')),false,change);
 }
});

const sharedJobs=['ozon','wildberries','lavka','lamoda'].map(store=>({...job,store,scope:'account',context:'primary',accountConsent:true,sharedSession:true,catalogContext:'home'}));
async function destinationRejectedCycle(f,c){
 f.setTime((await loadAutoRefresh(f.api.storage.local)).nextAt);await c.tick();
 const t=await consumeAutoTicket(f.api,f.values[autoTicketKey(f.values[AUTO_KEY].generation)].nonce,f.jobs,f.source,{now:f.now()});
 await markAutoRunning(f.api,t,{now:f.now()});
 f.values[JOURNAL]={version:1,rows:f.jobs.flatMap(connectionTargets).map(j=>({...j,browser_source:'profile',run_id:uuid,updated_at:f.now(),
  ...(j.store==='wildberries'&&j.scope==='catalog'?{code:'IMPORT_REJECTED',imported:false,error_code:'WB_DESTINATION_CHANGED'}:{code:'IMPORTED_UNVERIFIED',imported:true})}))};
 return t;
}
test('known WB catalog prewrite rejection preserves every shared job on the normal cadence',async()=>{
 const f=fixture({jobs:sharedJobs}),c=await enable(f),t=await destinationRejectedCycle(f,c),before=structuredClone(f.values[JOURNAL]),intent=structuredClone(f.values[AUTO_KEY]);
 const deadline=(await loadAutoStatus(f.api.storage.local)).nextAt;f.setTime(f.now()+5*60000);
 assert.equal(await finishAutoRefresh(f.api,t,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()}),true);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'DEGRADED');
 assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,deadline);
 assert.deepEqual(f.values[JOURNAL],before);assert.deepEqual(f.values[AUTO_KEY],intent);
 assert.deepEqual(await loadAutoPausedTargets(f.api.storage.local),[]);
 assert.equal(f.values[autoRetryKey(t.generation)].count,0);assert.equal(f.values[autoPageRetryKey(t.generation)].count,0);
 await c.restore();assert.equal(f.alarms.at(-1).when,deadline);assert.equal(f.opened.length,1);
 f.setTime(deadline);await c.tick();assert.equal(f.opened.length,2);
 assert.deepEqual(f.values[autoTicketKey(t.generation)].jobs,sharedJobs);
});

for(const fault of ['missing','stale','future','foreign-run','foreign-source','wrong-store','wrong-scope','different-code','UNKNOWN_RESULT','SENDING','IMPORTED_NOT_READY','NEEDS_USER','unselected-unknown','unselected-sending','missing-queue-binding'])
test(`WB degraded scheduling refuses ${fault} evidence`,async()=>{
 const f=fixture({jobs:sharedJobs}),c=await enable(f),t=await destinationRejectedCycle(f,c),rows=f.values[JOURNAL].rows,r=rows.find(r=>r.code==='IMPORT_REJECTED');
 if(fault==='missing')rows.pop();
 if(fault==='stale')r.updated_at=f.now()-1;
 if(fault==='future')r.updated_at=f.now()+1;
 if(fault==='foreign-run')r.run_id='11111111-1111-4111-8111-111111111111';
 if(fault==='foreign-source')r.browser_source='incognito';
 if(fault==='wrong-store'){rows[1].code=r.code;rows[1].imported=false;rows[1].error_code=r.error_code;r.code='IMPORTED_UNVERIFIED';r.imported=true;}
 if(fault==='wrong-scope'){const account=rows.find(r=>r.store==='wildberries'&&r.scope==='account');Object.assign(account,{code:r.code,imported:false,error_code:r.error_code});r.code='IMPORTED_UNVERIFIED';r.imported=true;}
 if(fault==='different-code')r.error_code='SESSION_IMPORT_BUSY';
 if(['UNKNOWN_RESULT','SENDING','IMPORTED_NOT_READY','NEEDS_USER'].includes(fault))Object.assign(rows[0],{code:fault,imported:fault==='UNKNOWN_RESULT'?null:fault==='IMPORTED_NOT_READY'});
 if(fault.startsWith('unselected-'))rows.push({...job,store:'aliexpress',browser_source:'profile',run_id:uuid,updated_at:f.now(),code:fault==='unselected-unknown'?'UNKNOWN_RESULT':'SENDING',imported:fault==='unselected-unknown'?null:false});
 const before=structuredClone(f.values[JOURNAL]);
 await finishAutoRefresh(f.api,t,{success:false,code:'IMPORT_REJECTED',queueRunId:fault==='missing-queue-binding'?null:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.deepEqual(f.values[JOURNAL],before);
 f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,1);
});

test('WB degradation does not create catch-up bursts after a long queue',async()=>{
 const f=fixture({jobs:sharedJobs}),c=await enable(f),t=await destinationRejectedCycle(f,c);
 f.setTime(f.now()+PERIOD_MS+60000);
 await finishAutoRefresh(f.api,t,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,f.now()+PERIOD_MS);
});

test('WB degradation refuses journal changes during asynchronous ownership validation',async()=>{
 const f=fixture({jobs:sharedJobs}),c=await enable(f),t=await destinationRejectedCycle(f,c),get=f.api.storage.local.get;let journalReads=0;
 f.api.storage.local.get=async k=>{
  if(k===JOURNAL&&++journalReads===3)Object.assign(f.values[JOURNAL].rows[0],{code:'UNKNOWN_RESULT',imported:null});
  return get(k);
 };
 await finishAutoRefresh(f.api,t,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.equal(f.values[JOURNAL].rows[0].code,'UNKNOWN_RESULT');
});

test('late degraded receipt cannot undo opt-out or a sticky same-generation pause',async()=>{
 for(const action of ['disable','pause']){
  const f=fixture({jobs:sharedJobs}),c=await enable(f),t=await destinationRejectedCycle(f,c);
  const runner=delayedWriter(f,data=>data[autoStatusKey(t.generation)]?.code==='DEGRADED');
  const completion=finishAutoRefresh(runner.api,t,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});await runner.waiting;
  if(action==='disable')await setAutoRefresh(f.api,false,{now:f.now()});
  else await createAutoRefresh(f.api,{now:f.now}).restore({startup:true});
  runner.release();await completion;
  assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
  assert.equal((await loadAutoStatus(f.api.storage.local)).code,action==='disable'?'DISABLED':'INTERRUPTED');
  f.setTime(f.now()+PERIOD_MS);await c.tick();assert.equal(f.opened.length,1);
 }
});

test('old global IMPORT_REJECTED pause is never blindly cleared by restore',async()=>{
 const f=fixture({jobs:sharedJobs}),c=await enable(f),t=await destinationRejectedCycle(f,c);
 const paused={version:1,generation:t.generation,code:'IMPORT_REJECTED',nextAt:null,lastAt:f.now(),nonce:null,until:null};
 Object.assign(f.values,{[autoStatusKey(t.generation)]:paused,[`${autoStatusKey(t.generation)}.paused`]:paused});
 const before=structuredClone(f.values[JOURNAL]);
 f.setTime(f.now()+PERIOD_MS);await c.restore();await c.tick();
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.deepEqual(f.values[JOURNAL],before);assert.equal(f.opened.length,1);
});

test('repeated known destination refusals use fresh normal cycles and a later success clears degradation',async()=>{
 const f=fixture({jobs:sharedJobs}),c=await enable(f);let previous=null;
 for(let i=0;i<3;i++){
  const t=await destinationRejectedCycle(f,c);
  assert.notEqual(t.nonce,previous);previous=t.nonce;
  await finishAutoRefresh(f.api,t,{success:false,code:'IMPORT_REJECTED',queueRunId:uuid,now:f.now()});
  assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,f.now()+PERIOD_MS);
  assert.equal((await loadAutoStatus(f.api.storage.local)).code,'DEGRADED');
 }
 const t=await destinationRejectedCycle(f,c),r=f.values[JOURNAL].rows.find(r=>r.code==='IMPORT_REJECTED');
 Object.assign(r,{code:'IMPORTED_UNVERIFIED',imported:true});delete r.error_code;
 await finishAutoRefresh(f.api,t,{success:true,code:'IMPORTED_UNVERIFIED',queueRunId:uuid,now:f.now()});
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'SCHEDULED');
 assert.deepEqual(await loadAutoPausedTargets(f.api.storage.local),[]);
});
