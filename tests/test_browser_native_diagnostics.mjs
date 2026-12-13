import {VERSION} from '../extensions/resicart-browser-mcp/schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const now=1800000000000,version='0.3.3';
const remembered={saved:true,enabled:true,can_forget:true,storage:'browser',code:null,retry_at:now+1000};
const summary=async status=>(await import('../extensions/resicart-browser-mcp/diagnostics.mjs')).diagnosticSummary(status,{version,now});

test('diagnostics copies only validated public fields from connection and store status',async()=>{
 const marker='synthetic-private-value-never-export';
 const status={active:true,code:'CONNECTED',runtimeKey:marker,tunnelId:marker,session:marker,url:marker,
  remembered:{...remembered,slot:marker,tunnelId:marker,secret:marker},
  stores_status:{stores:[{store:'ozon',tab_open:true,state:'READ',failure_stage:'dom_read',address:marker,url:marker,read_diagnostics:{raw:marker}}]}};
 const original=structuredClone(status),result=await summary(status);
 assert.deepEqual(result,{version,active:true,code:'CONNECTED',storage_mode:'local',autostart_enabled:true,retry_scheduled:true,
  stores:[{store:'ozon',tab_open:true,state:'READ',failure_stage:'dom_read'}]});
 assert.ok(!JSON.stringify(result).includes(marker));assert.deepEqual(status,original);
});

test('diagnostics distinguishes memory, selected vault, unknown and damaged storage',async()=>{
 for(const [state,mode]of [
  [{saved:false,enabled:false,can_forget:false,storage:null,code:null,retry_at:null},'memory'],
  [{...remembered,storage:'system',code:'VAULT_UNAVAILABLE'},'vault'],
  [{...remembered,saved:false,code:'BROWSER_KEY_NOT_FOUND'},'local'],
  [{...remembered,code:'SAVED_CONNECTION_INVALID'},null],
  [{saved:false,enabled:false,storage:null},null],
  [{...remembered,storage:'invented-backend'},null],
  [null,null]
 ])assert.equal((await summary({active:false,code:'STOPPED',remembered:state})).storage_mode,mode);
});

test('diagnostics preserves unknown flags and omits unrecognized states and identifiers',async()=>{
 const marker='synthetic-private-value-never-export';
 const result=await summary({active:marker,code:marker,remembered:{enabled:marker,retry_at:marker},stores_status:{stores:[
  {store:marker,state:marker,tab_open:marker,failure_stage:marker},
  {store:'ozon',state:marker,tab_open:marker,failure_stage:marker},
  {store:'ozon',state:'READY',tab_open:true},
 ]}});
 assert.deepEqual(result,{version,active:null,code:null,storage_mode:null,autostart_enabled:null,retry_scheduled:null,
  stores:[{store:'ozon',tab_open:null,state:null,failure_stage:null}]});
 assert.ok(!JSON.stringify(result).includes(marker));
 const {diagnosticSummary}=await import('../extensions/resicart-browser-mcp/diagnostics.mjs');
 assert.equal(diagnosticSummary(null,{version:marker,now}).version,null);
});

test('retry diagnostic is a bounded flag and never exposes a timestamp',async()=>{
 for(const [enabled,retry_at,expected]of [[true,now+1000,true],[true,now-1,false],[true,0,false],[false,now+1000,false],[true,null,false],
  [true,Infinity,null],[true,now+86400001,null],[true,-1,null],['true',now+1000,null]]){
  const result=await summary({remembered:{...remembered,enabled,retry_at}});
  assert.equal(result.retry_scheduled,expected);assert.ok(!('retry_at'in result));
 }
});

let instance=0;
async function withUI(run){
 const elements=new Map(),messages=[],intervals=[];let clipboard=null;
 const node=()=>({value:'',checked:false,disabled:false,hidden:false,textContent:'',append(){}});
 for(const id of ['copy-diagnostics','diagnostic-output','diagnostic-status'])elements.set(id,node());
 const names=['document','window','chrome','navigator','setInterval','clearInterval'];
 const saved=new Map(names.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 let status={active:false,code:'STOPPED',remembered:{saved:false,enabled:false,can_forget:false,storage:null,code:null,retry_at:null}};
 let pending=null;
 try{
  globalThis.document={getElementById:id=>{if(!elements.has(id)){const e=node();if(id==='connection-storage')e.value='browser';elements.set(id,e);}return elements.get(id);},createElement:node,createTextNode:node};
  globalThis.window={addEventListener(){}};
  globalThis.setInterval=fn=>{intervals.push(fn);return 1;};globalThis.clearInterval=()=>{};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async text=>{if(clipboard instanceof Error)throw clipboard;clipboard=text;}}}});
  globalThis.chrome={storage:{local:{get:async()=>({})}},permissions:{request:async()=>true},runtime:{sendMessage:async m=>{
   messages.push(structuredClone(m));
   if(pending&&m.action===pending.action){const current=pending;pending=null;return await current.promise;}
   if(m.action==='stop')status={...status,active:false,code:'STOPPED'};
   return {ok:true,version:VERSION,data:structuredClone(status)};
  }}};
  await import('../extensions/resicart-browser-mcp/connect.mjs?diagnostics-test='+ ++instance);
  messages.length=0;
  await run({elements,messages,intervals,setStatus:value=>status=value,getClipboard:()=>clipboard,denyClipboard:()=>clipboard=Error('synthetic-secret-error'),
   defer(action){let resolve;const promise=new Promise(r=>resolve=r);pending={action,promise};return data=>resolve({ok:true,version:VERSION,data});}});
 }finally{for(const [k,v]of saved)if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
}

test('copy button reads current status only and never updates the connection UI',async()=>{
 await withUI(async f=>{
  const button=f.elements.get('copy-diagnostics');assert.equal(typeof button.onclick,'function');
  f.setStatus({active:true,code:'CONNECTED',stores:['ozon'],tunnelId:'synthetic-private-tunnel',remembered});
  await button.onclick();
  assert.deepEqual(f.messages.map(m=>m.action),['status']);
  const copied=JSON.parse(f.getClipboard());assert.equal(copied.active,true);assert.ok(!f.getClipboard().includes('synthetic-private-tunnel'));
  assert.equal(f.elements.get('code').textContent,'STOPPED');assert.equal(f.elements.get('disconnect').disabled,true);
  assert.equal(f.elements.get('diagnostic-output').value,f.getClipboard());
 });
});

test('clipboard denial leaves only the safe summary available for manual copy',async()=>{
 await withUI(async f=>{
  assert.equal(typeof f.elements.get('copy-diagnostics').onclick,'function');f.denyClipboard();
  await f.elements.get('copy-diagnostics').onclick();
  assert.equal(JSON.parse(f.elements.get('diagnostic-output').value).code,'STOPPED');
  assert.equal(f.elements.get('diagnostic-output').hidden,false);
  assert.match(f.elements.get('diagnostic-status').textContent,/вручную/);
  assert.ok(!f.elements.get('diagnostic-status').textContent.includes('synthetic-secret-error'));
  assert.deepEqual(f.messages.map(m=>m.action),['status']);
 });
});

test('a diagnostic response arriving after Stop is discarded instead of copying stale active status',async()=>{
 await withUI(async f=>{
  assert.equal(typeof f.elements.get('copy-diagnostics').onclick,'function');
  const resolve=f.defer('status'),copy=f.elements.get('copy-diagnostics').onclick();
  await f.elements.get('disconnect').onclick();
  resolve({active:true,code:'CONNECTED',stores:['ozon'],remembered});await copy;
  assert.equal(f.getClipboard(),null);assert.equal(f.elements.get('code').textContent,'STOPPED');
  assert.equal(f.elements.get('copy-diagnostics').disabled,false);
 });
});

test('a polling response arriving after Stop does not restore active UI',async()=>{
 await withUI(async f=>{
  const resolve=f.defer('status'),refresh=f.intervals[0]();
  await f.elements.get('disconnect').onclick();
  resolve({active:true,code:'CONNECTED',stores:['ozon'],remembered});await refresh;
  assert.equal(f.elements.get('code').textContent,'STOPPED');assert.equal(f.elements.get('disconnect').disabled,true);
 });
});

test('a start response arriving after Stop does not restore active UI',async()=>{
 await withUI(async f=>{
  f.elements.get('tunnel-id').value='tunnel_'+'a'.repeat(32);f.elements.get('runtime-key').value='synthetic-local-runtime-key';f.elements.get('consent').checked=true;
  const resolve=f.defer('start'),start=f.elements.get('connect').onclick();
  await Promise.resolve();await Promise.resolve();
  assert.ok(f.messages.some(m=>m.action==='start'));
  await f.elements.get('disconnect').onclick();
  resolve({active:true,code:'CONNECTED',stores:['ozon'],remembered});await start;
  assert.equal(f.elements.get('code').textContent,'STOPPED');assert.equal(f.elements.get('disconnect').disabled,true);
 });
});

test('polling and copying are paused while Stop is in flight, including a repeated Stop click',async()=>{
 await withUI(async f=>{
  const resolveStop=f.defer('stop'),stop=f.elements.get('disconnect').onclick();
  await f.intervals[0]();await f.elements.get('copy-diagnostics').onclick();await f.elements.get('disconnect').onclick();
  assert.deepEqual(f.messages.map(m=>m.action),['stop']);assert.equal(f.getClipboard(),null);
  assert.equal(f.elements.get('disconnect').disabled,true);
  resolveStop({active:false,code:'STOPPED',remembered:{saved:false,enabled:false,can_forget:false,storage:null,code:null,retry_at:null}});
  await stop;assert.equal(f.elements.get('code').textContent,'STOPPED');assert.equal(f.elements.get('copy-diagnostics').disabled,false);
 });
});

test('review reference and cursor failure stages survive safe diagnostic copying',async()=>{
 for(const failure_stage of ['review_reference','review_cursor','reviews_ready','reviews_reveal']){
  const result=await summary({stores_status:{stores:[{store:'ozon',tab_open:true,state:'REVIEW_REFERENCE_EXPIRED',failure_stage}]}});
  assert.equal(result.stores[0].failure_stage,failure_stage);
 }
});

test('search continuation refusal stages survive safe diagnostic copying',async()=>{
 for(const failure_stage of ['search_cursor','search_navigation']){
  const result=await summary({stores_status:{stores:[{store:'ozon',tab_open:true,state:'SEARCH_CURSOR_EXPIRED',failure_stage}]}});
  assert.equal(result.stores[0].failure_stage,failure_stage);
  assert.equal(result.stores[0].state,'SEARCH_CURSOR_EXPIRED');
 }
});

test('transport summary exposes only bounded counters and fixed stage vocabulary',async()=>{
 const marker='synthetic-private-transport-marker';
 const transport_diagnostics={schema_version:1,polls_started:12,polls_ok:11,polls_empty:10,commands_received:1,dispatcher_started:1,dispatcher_completed:0,dispatcher_failed:1,responses_attempted:1,responses_confirmed:0,responses_gone:0,
  last_stage:'poll',last_failure_stage:'dispatch',last_error:'BROWSER_REQUEST_FAILED',last_response:'network',last_command:'tools_call',request_id:marker,apiKey:marker,url:marker};
 const original=structuredClone(transport_diagnostics),r=await summary({transport_diagnostics});
 assert.equal(r.transport_diagnostics.commands_received,1);assert.equal(r.transport_diagnostics.last_failure_stage,'dispatch');
 assert.ok(!JSON.stringify(r).includes(marker));assert.deepEqual(transport_diagnostics,original);
 r.transport_diagnostics.commands_received=99;assert.equal(transport_diagnostics.commands_received,1);
 const invalid=await summary({transport_diagnostics:{...transport_diagnostics,polls_started:-1,polls_ok:1000000,polls_empty:Infinity,last_stage:marker,last_error:marker,last_response:marker,last_command:marker}});
 for(const key of ['polls_started','polls_ok','polls_empty','last_stage','last_error','last_response','last_command'])assert.equal(invalid.transport_diagnostics[key],null);
 assert.equal((await summary({transport_diagnostics:{schema_version:2,apiKey:marker}})).transport_diagnostics,null);
});
