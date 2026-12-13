import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
const file=new URL('../extensions/wb-session-capture/timer-diagnostics.mjs',import.meta.url);
async function mod(){assert.ok(existsSync(file),'persistent timer journal is missing');return import(file);}
const id=n=>`11111111-1111-4111-8111-${String(n).padStart(12,'0')}`;
function fixture(){
 const data={};
 const storage=()=>({get:async keys=>keys===null?structuredClone(data):Object.fromEntries(
  (Array.isArray(keys)?keys:[keys]).map(k=>[k,structuredClone(data[k])])),
  set:async values=>Object.assign(data,structuredClone(values)),
  remove:async keys=>{for(const k of Array.isArray(keys)?keys:[keys])delete data[k];}});
 return {data,storage};
}
const event=(change={})=>({engine:'oneclick',event:'paused',trigger:'alarm',stage:'receipt',
 code:'UNKNOWN_RESULT',store:'ozon',scope:'catalog',browser_source:'profile',run_id:id(99),...change});

test('independent extension contexts do not overwrite concurrent timer events',async()=>{
 const m=await mod(),f=fixture();let next=0;
 await Promise.all(Array.from({length:40},(_,i)=>m.recordTimerEvent(f.storage(),event({run_id:id(i+100)}),
  {uuid:()=>id(++next),now:()=>1000})));
 const log=await m.loadTimerJournal(f.storage(),{now:()=>1000});
 assert.equal(log.events.length,40);assert.equal(new Set(log.events.map(e=>e.event_id)).size,40);
});
test('timer identity and timing survive while arbitrary values never enter storage',async()=>{
 const m=await mod(),f=fixture(),storage=f.storage();
 await m.recordTimerEvent(storage,event({scheduled_at:900,started_at:980,finished_at:1000,
  duration_ms:20,lag_ms:80,generation_id:id(2),request_id:id(3),url:'PRIVATE_URL',cookies:'PRIVATE_COOKIE',
  context:'PRIVATE_ACCOUNT',error:'PRIVATE_ERROR',code:'UNKNOWN_RESULT'}),{uuid:()=>id(1),now:()=>1000});
 const log=await m.loadTimerJournal(storage,{now:()=>1000});
 assert.equal(log.events[0].request_id,id(3));assert.equal(log.events[0].lag_ms,80);
 assert.equal(log.events[0].failure_group,'unknown_outcome');
 assert.ok(!JSON.stringify(f.data).includes('PRIVATE_'));
 await m.recordTimerEvent(storage,event({code:'PRIVATE_TOKEN'}),{uuid:()=>id(4),now:()=>1001});
 const latest=await m.loadTimerJournal(storage,{now:()=>1001});
 assert.equal(latest.events.at(-1).code,'UNCLASSIFIED');
 assert.ok(!JSON.stringify(latest).includes('PRIVATE_'));
});
test('retention is bounded, expiry and lost coverage are explicit',async()=>{
 const m=await mod(),f=fixture(),s=f.storage();
 for(let n=1;n<=6;n++)await m.recordTimerEvent(s,event(),{uuid:()=>id(n),now:()=>n*100,maxEvents:3,retentionMs:1000});
 let log=await m.loadTimerJournal(s,{now:()=>600,maxEvents:3,retentionMs:1000});
 assert.deepEqual(log.events.map(e=>e.timestamp),[400,500,600]);assert.equal(log.truncated,true);
 log=await m.loadTimerJournal(s,{now:()=>1700,maxEvents:3,retentionMs:1000});
 assert.equal(log.events.length,0);assert.equal(log.truncated,true);
});
test('summary counts a repeated terminal observation once per run and code',async()=>{
 const m=await mod(),f=fixture(),s=f.storage();let n=0;
 for(const e of [event(),event(),event({event:'started',code:'RUNNING',stage:'launch'}),
  event({run_id:id(98),code:'NEEDS_USER'})])
  await m.recordTimerEvent(s,e,{uuid:()=>id(++n),now:()=>1000+n});
 const log=await m.loadTimerJournal(s,{now:()=>1100});
 assert.equal(log.summary.incidents.find(e=>e.code==='UNKNOWN_RESULT').count,1);
 assert.equal(log.summary.incidents.find(e=>e.code==='NEEDS_USER').failure_group,'user_action');
 assert.equal(log.summary.runs_observed,2);
});
test('logging failure never changes the timer outcome',async()=>{
 const m=await mod();const s={set:async()=>{throw Error('quota');}};
 assert.equal(await m.recordTimerEvent(s,event()),null);
});
test('a known prewrite lock refusal is grouped as concurrency without changing its outcome',async()=>{
 const m=await mod(),f=fixture(),s=f.storage();
 await m.recordTimerEvent(s,event({code:'IMPORT_REJECTED',cause_code:'ADDRESS_STATE_LOCK_TIMEOUT'}),
  {uuid:()=>id(1),now:()=>1000});
 const log=await m.loadTimerJournal(s,{now:()=>1000});
 assert.equal(log.events[0].code,'IMPORT_REJECTED');
 assert.equal(log.events[0].cause_code,'ADDRESS_STATE_LOCK_TIMEOUT');
 assert.equal(log.summary.incidents[0].failure_group,'concurrency');
});
test('a stalled diagnostic storage call has a bounded wait',async()=>{
 const m=await mod(),start=performance.now();
 assert.equal(await m.recordTimerEvent({set:()=>new Promise(()=>{})},event()),null);
 assert.ok(performance.now()-start<1500);
});

test('degraded timer records the known WB destination refusal without reporting success',async()=>{
 const m=await mod(),f=fixture(),s=f.storage();
 await m.recordTimerEvent(s,event({event:'finished',code:'DEGRADED',cause_code:'WB_DESTINATION_CHANGED',scheduled_at:1801000}),{uuid:()=>id(1),now:()=>1000});
 const [row]=(await m.loadTimerJournal(s,{now:()=>1000})).events;
 assert.equal(row.code,'DEGRADED');assert.equal(row.cause_code,'WB_DESTINATION_CHANGED');
 assert.equal(row.failure_group,'delivery_context');assert.equal(row.scheduled_at,1801000);
});
