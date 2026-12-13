import test from 'node:test';
import assert from 'node:assert/strict';
import {runConnections,CONNECTIONS,JOURNAL} from '../extensions/wb-session-capture/oneclick.mjs';
import {AUTO_KEY,PERIOD_MS,autoTicketKey,loadAutoRefresh,loadAutoStatus,setAutoRefresh,consumeAutoTicket,markAutoRunning,finishAutoRefresh,createAutoRefresh} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {PREFERENCES} from '../extensions/wb-session-capture/oneclick-config.mjs';

const job=store=>({store,scope:'catalog',context:'home',accountConsent:false,ssoConsent:false});
const legacyKey='localcart.ozon.auto.normal.v1';
const ackKey='localcart.oneclick.legacy-ack.v1.ozon_profile';
const unknown=()=>({version:1,session:'old-session',enabled:false,tab_id:4,window_id:8,phase:'unknown',
 code:'SESSION_SYNC_OUTCOME_UNKNOWN',next_at:null,captured_at:null,valid_until:null});
function fixture(){
 const values={[CONNECTIONS]:{version:1,jobs:[job('ozon')]},[PREFERENCES]:{version:1,browserSource:'profile'},[legacyKey]:unknown()};
 const alarms=[],tabs=new Map();let next=0;
 const storage={async get(k){return Object.fromEntries((Array.isArray(k)?k:[k]).map(key=>[key,structuredClone(values[key])]));},
  async set(v){Object.assign(values,structuredClone(v));},async remove(keys){for(const key of [keys].flat())delete values[key];}};
 const api={storage:{local:storage},extension:{inIncognitoContext:false},permissions:{contains:async()=>true},
  windows:{get:async id=>({id,incognito:false}),create:async()=>{throw Error('unexpected launch');}},
  alarms:{create:async(name,options)=>alarms.push({name,options}),clear:async()=>true},
  tabs:{create:async o=>{const tab={...o,id:++next,incognito:false};tabs.set(tab.id,tab);return tab;},
   get:async id=>tabs.get(id),remove:async()=>{}}};
 return {api,values,alarms};
}
const options={windowId:8,browserSource:'profile',wait:async()=> 'READY',
 collectSession:async()=>({}),sendSession:async()=>({imported:true,reload_strategy:'new_reader_per_request'})};
async function manual(f,store='ozon',extra={}){
 return runConnections(f.api,[job(store)],{...options,retryUncertain:true,...extra});
}
async function schedule(f){
 await setAutoRefresh(f.api,true,{jobs:[job('ozon')],browserSource:'profile',now:100000});
 await createAutoRefresh(f.api,{now:()=>100000}).restore();
 return (await loadAutoStatus(f.api.storage.local)).code;
}
async function automaticFixture(){
 const f=fixture();let time=Date.now();
 f.now=()=>time;f.setTime=value=>time=value;f.opened=[];
 f.api.runtime={getURL:path=>`chrome-extension://test/${path}`};
 f.api.windows.create=async data=>{f.opened.push(data);return {id:8};};
 await manual(f);
 await setAutoRefresh(f.api,true,{jobs:[job('ozon')],browserSource:'profile',now:f.now()});
 f.worker=createAutoRefresh(f.api,{now:f.now});await f.worker.restore();
 return f;
}
async function startAutomatic(f){
 f.setTime((await loadAutoRefresh(f.api.storage.local)).nextAt);
 assert.equal(await f.worker.tick(),true);
 const generation=f.values[AUTO_KEY].generation,t=f.values[autoTicketKey(generation)];
 assert.ok(t);assert.ok(f.opened.at(-1).url.endsWith('#auto-'+t.nonce));
 const token=await consumeAutoTicket(f.api,t.nonce,[job('ozon')],'profile',{now:f.now()});
 assert.ok(token);assert.equal(await markAutoRunning(f.api,token,{now:f.now()}),true);
 return token;
}

test('manual receipt permits scheduling for the exact pre-observed legacy unknown without changing it',async()=>{
 const f=fixture(),prior=structuredClone(f.values[legacyKey]);
 assert.equal((await manual(f))[0].code,'IMPORTED_UNVERIFIED');
 assert.deepEqual(f.values[legacyKey],prior);
 assert.equal(await schedule(f),'SCHEDULED');assert.equal(f.alarms.length,1);
 assert.equal(f.values[legacyKey].phase,'unknown');
});
test('automatic or another destination receipt never acknowledges the legacy unknown',async()=>{
 for(const mode of ['automatic','other']){
  const f=fixture();
  if(mode==='automatic')await runConnections(f.api,[job('ozon')],{...options,retryUncertain:false,automatic:true});
  else await manual(f,'lavka');
  assert.equal(await schedule(f),'UNKNOWN_RESULT',mode);
 }
});
test('a changed legacy marker during the manual request cannot be acknowledged',async()=>{
 const f=fixture();let release,start;
 const entered=new Promise(resolve=>start=resolve),wait=new Promise(resolve=>release=resolve);
 const pending=manual(f,'ozon',{sendSession:async()=>{start();await wait;return {imported:true};}});
 await entered;f.values[legacyKey].session='new-session';release();await pending;
 assert.equal(await schedule(f),'UNKNOWN_RESULT');
});
test('a later changed legacy marker, receipt, enabled or inflight state invalidates acknowledgement',async()=>{
 for(const change of ['legacy','receipt','enabled','inflight']){
  const f=fixture();await manual(f);
  if(change==='legacy')f.values[legacyKey].session='another-session';
  if(change==='receipt')f.values[JOURNAL].rows[0].run_id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  if(change==='enabled')f.values[legacyKey].enabled=true;
  if(change==='inflight')f.values[legacyKey].phase='inflight';
  assert.equal(await schedule(f),['enabled','inflight'].includes(change)?'LEGACY_AUTO_ENABLED':'UNKNOWN_RESULT',change);
 }
});
test('manual opt-out remains authoritative after acknowledged legacy state',async()=>{
 const f=fixture();await manual(f);assert.equal(await schedule(f),'SCHEDULED');
 await setAutoRefresh(f.api,false,{now:100000});const before=structuredClone(f.values[AUTO_KEY]);
 await createAutoRefresh(f.api,{now:()=>100000}).restore();
 assert.deepEqual(f.values[AUTO_KEY],before);assert.equal((await loadAutoStatus(f.api.storage.local)).code,'DISABLED');
});

test('two complete automatic cycles extend the exact receipt chain and preserve its manual origin',async()=>{
 const f=await automaticFixture(),legacy=structuredClone(f.values[legacyKey]),manualAck=structuredClone(f.values[ackKey]);
 let previous=manualAck;
 for(let cycle=1;cycle<=2;cycle++){
  const token=await startAutomatic(f);
  const rows=await runConnections(f.api,[job('ozon')],{...options,automatic:true,retryUncertain:false});
  assert.equal(rows.length,1);assert.ok(rows.every(row=>row.code==='IMPORTED_UNVERIFIED'&&row.imported===true));
  const ack=f.values[ackKey];
  assert.notEqual(ack.run_id,previous.run_id,`cycle ${cycle} must advance its receipt`);
  assert.ok(f.values[JOURNAL].rows.some(row=>row.run_id===ack.run_id&&row.updated_at===ack.updated_at));
  assert.equal(ack.manual_run_id,manualAck.manual_run_id);assert.equal(ack.manual_updated_at,manualAck.manual_updated_at);
  assert.equal(ack.legacy_hash,manualAck.legacy_hash);assert.deepEqual(f.values[legacyKey],legacy);
  assert.equal(await finishAutoRefresh(f.api,token,{success:true,now:f.now()}),true);
  await f.worker.restore();
  assert.equal((await loadAutoStatus(f.api.storage.local)).code,'SCHEDULED');
  assert.equal((await loadAutoRefresh(f.api.storage.local)).nextAt,f.now()+PERIOD_MS);
  assert.equal(f.opened.length,cycle);previous=structuredClone(ack);
 }
 // The chain is still usable after the second receipt, rather than merely
 // reporting a successful second transfer and pausing on its next preflight.
 const third=await startAutomatic(f);assert.ok(third);assert.equal(f.opened.length,3);
});

test('a new legacy unknown during automatic import blocks the next launch without rewriting history',async()=>{
 const f=await automaticFixture(),token=await startAutomatic(f),prior=structuredClone(f.values[ackKey]);
 let release,entered;const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
 const running=runConnections(f.api,[job('ozon')],{...options,automatic:true,sendSession:async()=>{entered();await held;return {imported:true};}});
 await started;f.values[legacyKey].session='new-legacy-session';const marker=structuredClone(f.values[legacyKey]);release();
 assert.ok((await running).every(row=>row.code==='IMPORTED_UNVERIFIED'));
 assert.deepEqual(f.values[ackKey],prior);assert.deepEqual(f.values[legacyKey],marker);
 assert.equal(await finishAutoRefresh(f.api,token,{success:true,now:f.now()}),true);
 await f.worker.restore();assert.equal((await loadAutoStatus(f.api.storage.local)).code,'UNKNOWN_RESULT');
 f.setTime(f.now()+PERIOD_MS);await f.worker.tick();assert.equal(f.opened.length,1);
});

test('acknowledgement write failure retains confirmed imports and stops subsequent automatic launches',async()=>{
 const f=await automaticFixture(),token=await startAutomatic(f),prior=structuredClone(f.values[ackKey]);
 const original=f.api.storage.local.set;
 f.api.storage.local.set=async data=>{if(Object.hasOwn(data,ackKey))throw Error('storage unavailable');return original(data);};
 const rows=await runConnections(f.api,[job('ozon')],{...options,automatic:true});
 assert.ok(rows.every(row=>row.code==='IMPORTED_UNVERIFIED'&&row.imported===true));
 assert.deepEqual(f.values[ackKey],prior);
 assert.equal(await finishAutoRefresh(f.api,token,{success:true,now:f.now()}),true);
 await f.worker.restore();assert.equal((await loadAutoStatus(f.api.storage.local)).code,'UNKNOWN_RESULT');
 assert.equal(f.opened.length,1);
});

test('a successful automatic receipt after explicit disable cannot restart the schedule',async()=>{
 const f=await automaticFixture(),token=await startAutomatic(f);
 let release,entered;const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
 const running=runConnections(f.api,[job('ozon')],{...options,automatic:true,sendSession:async()=>{entered();await held;return {imported:true};}});
 await started;await setAutoRefresh(f.api,false,{now:f.now()});const intent=structuredClone(f.values[AUTO_KEY]);release();
 assert.ok((await running).every(row=>row.code==='IMPORTED_UNVERIFIED'));
 assert.equal(await finishAutoRefresh(f.api,token,{success:true,now:f.now()}),false);
 assert.deepEqual(f.values[AUTO_KEY],intent);await f.worker.restore();
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'DISABLED');
 f.setTime(f.now()+PERIOD_MS);await f.worker.tick();assert.equal(f.opened.length,1);
});

test('a manual refresh with acknowledged legacy state preserves the enabled schedule',async()=>{
 const f=await automaticFixture();
 let release,entered;const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
 const running=manual(f,'ozon',{sendSession:async()=>{entered();await held;return {imported:true};}});
 await started;
 // A real journal storage event wakes the normal worker while a manual
 // refresh owns SENDING. Its still-live request is not a new unknown outcome.
 await f.worker.restore();release();await running;await f.worker.restore();
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'SCHEDULED');
});

test('the final manual receipt event cannot pause before its acknowledgement is published',async()=>{
 const f=await automaticFixture(),original=f.api.storage.local.set;let receiptEvents=0;
 f.api.storage.local.set=async data=>{
  await original(data);
  if(data[JOURNAL]?.rows.some(row=>row.code==='IMPORTED_UNVERIFIED')){
   receiptEvents++;await f.worker.restore();
  }
 };
 assert.ok((await manual(f)).every(row=>row.code==='IMPORTED_UNVERIFIED'));
 assert.equal(receiptEvents,1);await f.worker.restore();
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
 assert.equal((await loadAutoStatus(f.api.storage.local)).code,'SCHEDULED');
});

test('a conflicting unknown arriving during acknowledgement preparation retains journal ownership',async()=>{
 const f=await automaticFixture(),original=f.api.storage.local.get,prior=structuredClone(f.values[ackKey]);
 let inject=false,foreign;
 f.api.storage.local.get=async key=>{
  const result=await original(key);
  if(inject&&key===legacyKey){
   inject=false;
   foreign={...f.values[JOURNAL].rows[0],run_id:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',code:'UNKNOWN_RESULT',imported:null};
   f.values[JOURNAL]={version:1,rows:[structuredClone(foreign)]};
  }
  return result;
 };
 const rows=await manual(f,'ozon',{sendSession:async()=>{inject=true;return {imported:true};}});
 assert.ok(foreign);assert.equal(rows[0].code,'UNKNOWN_RESULT');
 assert.deepEqual(f.values[JOURNAL].rows,[foreign]);assert.deepEqual(f.values[ackKey],prior);
});

test('journal-only fallback after acknowledgement storage failure rechecks a conflicting unknown',async()=>{
 const f=await automaticFixture(),original=f.api.storage.local.set,prior=structuredClone(f.values[ackKey]);let foreign;
 f.api.storage.local.set=async data=>{
  if(Object.hasOwn(data,ackKey)){
   foreign={...f.values[JOURNAL].rows[0],run_id:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',code:'UNKNOWN_RESULT',imported:null};
   f.values[JOURNAL]={version:1,rows:[structuredClone(foreign)]};
   throw Error('storage unavailable');
  }
  return original(data);
 };
 const rows=await manual(f);
 assert.ok(foreign);assert.equal(rows[0].code,'UNKNOWN_RESULT');
 assert.deepEqual(f.values[JOURNAL].rows,[foreign]);assert.deepEqual(f.values[ackKey],prior);
});
