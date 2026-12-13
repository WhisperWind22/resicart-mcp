import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {Tunnel,validateConfig} from '../extensions/resicart-browser-mcp/tunnel.mjs';
import {selected,safeCode} from '../extensions/resicart-browser-mcp/schema.mjs';

const root=new URL('../extensions/resicart-browser-mcp/',import.meta.url);
const TUNNEL='tunnel_'+'a'.repeat(32),KEY='browserMcpCommandJournal',DAY=86400000;
const config=()=>({tunnelId:TUNNEL,apiKey:'test-local-key-not-real'});
const command=(request_id='opaque request / 日本語')=>({request_id,shard_token:'test-opaque-shard',command_type:'jsonrpc',channel:'main',
 jsonrpc:{jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'read_browser_catalog',arguments:{store:'ozon'}}}});
const result={jsonrpc:'2.0',id:7,result:{content:[],isError:false}};
const tick=()=>new Promise(r=>setImmediate(r));
async function journal(api,options){const {CommandJournal}=await import('../extensions/resicart-browser-mcp/command-journal.mjs');return new CommandJournal(api,options);}
function storage(initial={}){
 let value=structuredClone(initial);const changes=[];
 const local={get:async key=>Object.hasOwn(value,key)?{[key]:structuredClone(value[key])}:{},
  set:async update=>{changes.push(structuredClone(update));value={...value,...structuredClone(update)};}};
 return {api:{storage:{local}},local,changes,snapshot:()=>structuredClone(value)};
}
async function worker(){
 const sent=[],instances=[],timers=new Set();
 class Transport{
  constructor(c,mcp,options){this.config={...c};this.mcp=mcp;this.options=options;instances.push(this);}
  run(){this.options.onState({code:'CONNECTED'});return new Promise(r=>this.finish=r);}
  stop(){this.config.apiKey='';this.finish?.();}
 }
 const context=vm.createContext({Tunnel:Transport,validateConfig,selected,safeCode,postMessage:m=>sent.push(structuredClone(m)),onmessage:null,
  setInterval:f=>{timers.add(f);return f;},clearInterval:f=>timers.delete(f),Error,Map,Promise});
 vm.runInContext((await readFile(new URL('transport-worker.mjs',root),'utf8')).replace(/^import .*;\n/gm,''),context);
 const send=m=>context.onmessage({data:m});const control=(action,extra={})=>send({type:'control',action,id:1,...extra});
 const start=session=>control('start',{config:config(),stores:['ozon'],session});
 return {sent,instances,timers,send,control,start};
}

test('tunnel forwards the opaque request ID without changing same-instance response caching',async()=>{
 const options=[],posts=[];const t=new Tunnel(config(),{handle:async(m,o)=>{options.push(o);return result;}},{fetcher:async(u,o)=>{posts.push(o.body);return Response.json({});}});
 try{await t.process(command(),performance.now());await t.process(command(),performance.now());
  assert.equal(options.length,1);assert.equal(options[0].requestId,'opaque request / 日本語');assert.equal(posts.length,2);assert.equal(posts[0],posts[1]);
 }finally{t.stop();}
});
test('tunnel HTTP 409 poll conflict is terminal without retrying',async()=>{
 let polls=0,waits=0;const states=[];
 const t=new Tunnel(config(),{handle:async()=>assert.fail('conflicting poll cannot dispatch')},{fetcher:async()=>{polls++;return new Response('private conflict body',{status:409});},sleep:async()=>waits++,onState:s=>states.push(s)});
 await t.run();assert.equal(polls,1);assert.equal(waits,0);assert.equal(states.at(-1).code,'TUNNEL_CONFLICT');assert.ok(!JSON.stringify(states).includes('private'));
});
test('tunnel HTTP 409 response conflict stops further commands without retrying',async()=>{
 let calls=0,posts=0,waits=0;const states=[];
 const t=new Tunnel(config(),{handle:async()=>{calls++;return result;}},{fetcher:async()=>{posts++;return new Response('private conflict body',{status:409});},sleep:async()=>waits++,onState:s=>states.push(s)});
 try{await t.process(command(),performance.now());await t.process(command('next'),performance.now());
  assert.equal(calls,1);assert.equal(posts,1);assert.equal(waits,0);assert.equal(states.at(-1).code,'TUNNEL_CONFLICT');
 }finally{t.stop();}
});
test('worker forwards replay identity and emits connected once for each actual transport',async()=>{
 const f=await worker();f.start('a'.repeat(36));const first=f.instances[0];
 first.options.onState({code:'CONNECTED'});first.options.onState({code:'TUNNEL_NETWORK_ERROR'});first.options.onState({code:'CONNECTED'});
 const p=first.mcp.handle(command().jsonrpc,{signal:new AbortController().signal,timeout:1000,requestId:command().request_id});
 const dispatched=f.sent.at(-1).request;assert.equal(dispatched.requestId,command().request_id);
 f.send({type:'result',id:dispatched.id,ok:true,data:result});await p;
 assert.equal(f.sent.filter(m=>m.request?.action==='connected').length,1);
 f.control('stop');f.start('b'.repeat(36));first.options.onState({code:'TUNNEL_AUTH_REQUIRED'});
 f.control('status');assert.equal(f.sent.at(-1).data.code,'CONNECTED');
 assert.deepEqual(f.sent.filter(m=>m.request?.action==='connected').map(m=>m.request.session),['a'.repeat(36),'b'.repeat(36)]);
 f.control('stop');
});
test('worker sends final safe terminal code with the current session before clearing',async()=>{
 const f=await worker();f.start('a'.repeat(36));f.instances[0].options.onState({code:'TUNNEL_AUTH_REQUIRED'});f.instances[0].finish();await tick();
 assert.deepEqual(f.sent.at(-1).request,{action:'ended',code:'TUNNEL_AUTH_REQUIRED',session:'a'.repeat(36)});
 assert.equal(f.instances[0].config.apiKey,'');assert.equal(f.timers.size,0);f.control('status');assert.equal(f.sent.at(-1).data.active,false);
 f.start('b'.repeat(36));f.instances[1].options.onState({code:'cookie=private-value'});f.instances[1].finish();await tick();
 assert.equal(f.sent.at(-1).request.code,'BROWSER_REQUEST_FAILED');assert.ok(!JSON.stringify(f.sent).includes('private-value'));
});

test('journal saves only digest metadata and survives recreation from stored state alone',async()=>{
 const f=storage(),clock=()=>1700000000000,j=await journal(f.api,{clock}),id=command().request_id;
 await j.claim(TUNNEL,id);
 const saved=f.snapshot()[KEY];assert.deepEqual(saved,{version:1,entries:[{digest:createHash('sha256').update(TUNNEL+'\0'+id).digest('hex'),claimedAt:1700000000000}]});
 assert.ok(!JSON.stringify(f.snapshot()).includes(TUNNEL));assert.ok(!JSON.stringify(f.snapshot()).includes(id));
 const restarted=storage(f.snapshot()),next=await journal(restarted.api,{clock});
 await assert.rejects(next.claim(TUNNEL,id),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
 await next.claim('tunnel_'+'b'.repeat(32),id);assert.equal(restarted.snapshot()[KEY].entries.length,2);
});
test('journal does not allow work before the durable write finishes',async()=>{
 const f=storage(),write=f.local.set;let started,release;const began=new Promise(r=>started=r),gate=new Promise(r=>release=r);let executed=false;
 f.local.set=async update=>{started();await gate;await write(update);};
 const j=await journal(f.api,{clock:()=>1700000000000}),pending=j.claim(TUNNEL,'blocked-write').then(()=>{executed=true;});
 await began;assert.equal(executed,false);assert.equal(f.snapshot()[KEY],undefined);release();await pending;assert.equal(executed,true);
});
test('journal serializes concurrent claims across instances without losing tombstones',async()=>{
 const f=storage(),options={clock:()=>1700000000000},a=await journal(f.api,options),b=await journal(f.api,options);
 const claims=await Promise.allSettled([a.claim(TUNNEL,'same'),b.claim(TUNNEL,'same')]);
 assert.equal(claims.filter(r=>r.status==='fulfilled').length,1);assert.equal(claims.find(r=>r.status==='rejected').reason.message,'TUNNEL_REQUEST_ALREADY_SEEN');
 await Promise.all(Array.from({length:12},(_,i)=>(i%2?a:b).claim(TUNNEL,'different-'+i)));
 for(let i=0;i<12;i++)await assert.rejects(a.claim(TUNNEL,'different-'+i),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
 assert.equal(f.snapshot()[KEY].entries.length,13);
});
test('journal fails closed on read or write failure with fixed error text',async()=>{
 for(const method of ['get','set']){
  const f=storage();f.local[method]=async()=>{throw Error('credential=private-value');};
  const j=await journal(f.api,{clock:()=>1700000000000});await assert.rejects(j.claim(TUNNEL,'failed'),{message:'TUNNEL_REPLAY_GUARD_FAILED'});
 }
 const f=storage(),write=f.local.set;f.local.set=async update=>{await write(update);throw Error('uncertain completion');};
 const j=await journal(f.api,{clock:()=>1700000000000});await assert.rejects(j.claim(TUNNEL,'uncertain'),{message:'TUNNEL_REPLAY_GUARD_FAILED'});
 f.local.set=write;await assert.rejects((await journal(f.api,{clock:()=>1700000000000})).claim(TUNNEL,'uncertain'),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
 await j.claim(TUNNEL,'after-failure');
});
function seededEntries(count,claimedAt){
 return Array.from({length:count},(_,i)=>({digest:createHash('sha256').update(TUNNEL+'\0request-'+i).digest('hex'),claimedAt}));
}
test('journal expands an existing 256-entry window without discarding or renewing its claims',async()=>{
 const now=1700000000000,original=seededEntries(256,now-1000),f=storage({[KEY]:{version:1,entries:original}}),j=await journal(f.api,{clock:()=>now});
 await j.claim(TUNNEL,'after-capacity-upgrade');
 const saved=f.snapshot()[KEY];assert.equal(saved.version,1);assert.equal(saved.entries.length,257);assert.deepEqual(saved.entries.slice(0,256),original);
 await assert.rejects((await journal(storage(f.snapshot()).api,{clock:()=>now})).claim(TUNNEL,'request-0'),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
 await assert.rejects(j.claim(TUNNEL,'after-capacity-upgrade'),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
});
test('journal refuses a full 4096-entry window without evicting an unexpired request',async()=>{
 const now=1700000000000,original={version:1,entries:seededEntries(4096,now)},f=storage({[KEY]:original}),j=await journal(f.api,{clock:()=>now});
 await assert.rejects(j.claim(TUNNEL,'overflow'),{message:'TUNNEL_REPLAY_GUARD_FULL'});assert.deepEqual(f.snapshot()[KEY],original);assert.equal(f.changes.length,0);
 await assert.rejects(j.claim(TUNNEL,'request-0'),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
});
test('journal accepts its final bounded slot and then refuses capacity without losing claims',async()=>{
 const now=1700000000000,original=seededEntries(4095,now),f=storage({[KEY]:{version:1,entries:original}}),j=await journal(f.api,{clock:()=>now});
 await j.claim(TUNNEL,'last-slot');assert.equal(f.snapshot()[KEY].entries.length,4096);assert.deepEqual(f.snapshot()[KEY].entries.slice(0,4095),original);
 await assert.rejects(j.claim(TUNNEL,'next-slot'),{message:'TUNNEL_REPLAY_GUARD_FULL'});assert.equal(f.changes.length,1);
});
test('journal rejects oversized unique records rather than resetting or truncating them',async()=>{
 const now=1700000000000,original={version:1,entries:seededEntries(4097,now)},f=storage({[KEY]:original}),j=await journal(f.api,{clock:()=>now});
 await assert.rejects(j.claim(TUNNEL,'fresh'),{message:'TUNNEL_PROTOCOL_ERROR'});assert.deepEqual(f.snapshot()[KEY],original);assert.equal(f.changes.length,0);
});
test('capacity upgrade preserves fixed expiry and prunes only expired claims',async()=>{
 let now=1700000000000;const original=seededEntries(256,now-DAY+1);original[0].claimedAt=now-DAY;
 const f=storage({[KEY]:{version:1,entries:original}}),j=await journal(f.api,{clock:()=>now});
 await j.claim(TUNNEL,'upgrade-first');assert.deepEqual(f.snapshot()[KEY].entries.slice(0,255),original.slice(1));assert.equal(f.snapshot()[KEY].entries.length,256);
 now++;await j.claim(TUNNEL,'upgrade-second');assert.equal(f.snapshot()[KEY].entries.length,2);
 await assert.rejects(j.claim(TUNNEL,'upgrade-first'),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
});
test('capacity upgrade remains fail-closed when storage cannot persist its next claim',async()=>{
 const now=1700000000000,original={version:1,entries:seededEntries(256,now)},f=storage({[KEY]:original});
 f.local.set=async()=>{throw Error('private storage failure');};
 await assert.rejects((await journal(f.api,{clock:()=>now})).claim(TUNNEL,'fresh'),{message:'TUNNEL_REPLAY_GUARD_FAILED'});
 assert.deepEqual(f.snapshot()[KEY],original);assert.equal(f.changes.length,0);
});
test('journal expiry is a fixed 24 hours and a duplicate never extends it',async()=>{
 const f=storage();let now=1700000000000;const j=await journal(f.api,{clock:()=>now});await j.claim(TUNNEL,'expires');
 now+=DAY-1;await assert.rejects(j.claim(TUNNEL,'expires'),{message:'TUNNEL_REQUEST_ALREADY_SEEN'});
 now++;await j.claim(TUNNEL,'expires');assert.equal(f.snapshot()[KEY].entries.length,1);assert.equal(f.snapshot()[KEY].entries[0].claimedAt,now);
});
test('journal rejects malformed IDs before any storage access',async()=>{
 const f=storage();f.local.get=async()=>assert.fail('malformed identity reached storage');const j=await journal(f.api,{clock:()=>1700000000000});
 for(const [t,id] of [[null,'r'],['tunnel_bad','r'],[TUNNEL,null],[TUNNEL,''],[TUNNEL,'x'.repeat(1025)],[TUNNEL,'bad\nvalue'],[TUNNEL,'\ud800']])
  await assert.rejects(j.claim(t,id),{message:'TUNNEL_PROTOCOL_ERROR'});
});
test('journal rejects corrupt records and future timestamps without resetting storage',async()=>{
 const at=1700000000000,entry={digest:'a'.repeat(64),claimedAt:at};
 const corrupt=[null,[],{}, {version:2,entries:[]},{version:1,entries:[],payload:'private'}, {version:1,entries:'bad'},
  {version:1,entries:[{...entry,digest:'invalid'}]}, {version:1,entries:[{...entry,claimedAt:at+1}]},
  {version:1,entries:[{...entry,claimedAt:-1}]},{version:1,entries:[{...entry,claimedAt:1.5}]},
  {version:1,entries:[{...entry,claimedAt:NaN}]},{version:1,entries:[{...entry,requestId:'raw'}]},
  {version:1,entries:[entry,entry]},{version:1,entries:Array.from({length:257},()=>entry)}];
 for(const value of corrupt){const f=storage({[KEY]:value}),j=await journal(f.api,{clock:()=>at});
  await assert.rejects(j.claim(TUNNEL,'fresh'),{message:'TUNNEL_PROTOCOL_ERROR'});assert.deepEqual(f.snapshot()[KEY],value);assert.equal(f.changes.length,0);
 }
 for(const clock of [()=>NaN,()=>Infinity,()=>-1,()=>1.5])await assert.rejects((await journal(storage().api,{clock})).claim(TUNNEL,'fresh'),{message:'TUNNEL_PROTOCOL_ERROR'});
});
test('restart replay cannot redispatch work and an expired command cannot claim it',async()=>{
 const f=storage(),posts=[];let calls=0;
 async function transport(api){const j=await journal(api,{clock:()=>1700000000000});return new Tunnel(config(),{handle:async(message,options)=>{
  try{await j.claim(TUNNEL,options.requestId);}catch(e){return {jsonrpc:'2.0',id:message.id,result:{isError:true,content:[{type:'text',text:e.message}]}};}
  calls++;return result;
 }},{fetcher:async(u,o)=>{posts.push(JSON.parse(o.body));return Response.json({});}});}
 const first=await transport(f.api);try{await first.process(command(),performance.now());await first.process(command(),performance.now());assert.equal(calls,1);assert.deepEqual(posts[0],posts[1]);}finally{first.stop();}
 const restarted=storage(f.snapshot()),second=await transport(restarted.api);try{await second.process(command(),performance.now());assert.equal(calls,1);assert.equal(posts.at(-1).resp_json.result.content[0].text,'TUNNEL_REQUEST_ALREADY_SEEN');
  await second.process({...command('expired'),response_timeout:'0s'},performance.now());assert.equal(calls,1);assert.equal(restarted.snapshot()[KEY].entries.length,1);
 }finally{second.stop();}
});
