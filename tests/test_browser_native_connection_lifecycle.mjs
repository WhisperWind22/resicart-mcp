import {VERSION} from '../extensions/resicart-browser-mcp/schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Connection} from '../extensions/resicart-browser-mcp/connection.mjs';
const config=()=>({tunnelId:'tunnel_'+'a'.repeat(32),apiKey:'test-local-key-not-real'});
class Adapter{
 constructor(api,stores){this.stores=stores;this.closed=false;this.busy=false;}
 close(){this.closed=true;}
 async status(){return {stores:this.stores.map(store=>({store,state:'READY'}))};}
 async open(id){if(!this.stores.includes(id))throw Error('STORE_NOT_CONNECTED');return 7;}
 async resume(){}
}
function fixture(Protocol=class{async handle(m,{signal}){return {message:m,aborted:signal.aborted};}}){
 let exists=false,host={active:false,code:'STOPPED'},creates=0,starts=0;const saved=[];
 const api={runtime:{id:'fixture',getURL:p=>'chrome-extension://fixture/'+p,getContexts:async()=>exists?[{}]:[],sendMessage:async m=>{
  if(m.action==='start'){starts++;host={active:true,code:'CONNECTED',stores:m.stores,tunnelId:m.config.tunnelId,session:m.session};}
  if(m.action==='stop')host={active:false,code:'STOPPED'};
  return {ok:true,version:VERSION,data:structuredClone(host)};
 }},offscreen:{closeDocument:async()=>{exists=false;host={active:false,code:'STOPPED'};},createDocument:async o=>{assert.deepEqual(o.reasons,['WORKERS']);exists=true;creates++;}},storage:{local:{set:async d=>saved.push(d)}}};
 const c=new Connection(api,{Adapter,Protocol}),sender={id:'fixture',url:api.runtime.getURL('connect.html')};
 const control=(action,data={})=>c.receive({target:'localcart-control',action,...data},sender);
 const incoming=(action,data={})=>c.receive({target:'localcart-adapter',action,session:c.session,expiresAt:Date.now()+1000,...data},{id:'fixture',url:api.runtime.getURL('offscreen.html')});
 return {c,api,control,incoming,sender,saved,get creates(){return creates;},get starts(){return starts;}};
}
const start=f=>f.control('start',{config:config(),stores:['ozon'],consent:true});
test('connection outlives settings page and a new UI reads status without a key',async()=>{
 const f=fixture();await start(f);const a=f.c.browser;
 const result=await f.control('status');assert.equal(result.active,true);assert.equal(result.code,'CONNECTED');assert.equal(f.c.browser,a);
 assert.ok(!JSON.stringify(result).includes(config().apiKey));assert.ok(!JSON.stringify(f.saved).includes(config().apiKey));
 await start(f);assert.equal(f.starts,1);assert.equal(f.creates,1);
 await f.control('open',{stores:['lamoda'],store:'ozon'});assert.equal(f.c.browser,a);
 await f.control('stop');assert.equal(a.closed,true);assert.equal((await f.control('status')).active,false);
});
test('concurrent starts share one host; stop during creation never reconnects',async()=>{
 const f=fixture();let release;f.api.offscreen.createDocument=()=>new Promise(r=>release=r);
 const p=start(f);await new Promise(r=>setImmediate(r));await assert.rejects(start(f),/BROWSER_REQUEST_FAILED/);
 await f.control('stop');release();await assert.rejects(p,/STOPPED/);assert.equal(f.starts,0);
});
test('shop scripts and other extensions cannot control host or adapter',async()=>{
 const f=fixture();for(const sender of [{id:'other',url:f.sender.url},{...f.sender,url:'https://www.ozon.ru/'},{...f.sender,tab:{incognito:true}}])await assert.rejects(f.c.receive({target:'localcart-control',action:'status'},sender),/INVALID_ARGUMENTS/);
 await assert.rejects(f.c.receive({target:'localcart-adapter',action:'heartbeat'},f.sender),/INVALID_ARGUMENTS/);
 await assert.rejects(f.control('start',{config:config(),stores:['ozon'],consent:false}),/INVALID_ARGUMENTS/);assert.equal(f.starts,0);
});
test('local product preview cannot reach account actions or borrow an active tunnel',async()=>{
 const f=fixture();
 const local=method=>f.control('test',{stores:['ozon'],method,args:{store:'ozon'}});
 for(const method of ['set_browser_delivery_address','read_browser_cart','prepare_browser_order','set_lavka_format']){
  await assert.rejects(local(method),/INVALID_ARGUMENTS/);
 }
 await start(f);
 for(const method of ['get_browser_product','view_browser_product_image']){
  await assert.rejects(local(method),/BROWSER_REQUEST_FAILED/);
 }
});
test('disconnect aborts pending work; stale responses and cancellations cannot reach new connection',async()=>{
 let aborted=false;const f=fixture(class{async handle(m,{signal}){await new Promise(r=>signal.addEventListener('abort',()=>{aborted=true;r();},{once:true}));throw Error('STOPPED');}});
 await start(f);const session=f.c.session;const p=f.incoming('handle',{id:1,message:{},timeout:1000});
 await f.control('stop');await assert.rejects(p,/STOPPED/);assert.equal(aborted,true);await start(f);
 await assert.rejects(f.incoming('ended',{session}),/STOPPED/);assert.equal((await f.control('status')).active,true);
 await f.incoming('cancel',{id:2});await assert.rejects(f.incoming('handle',{id:2,message:{},timeout:1000}),/STOPPED/);
});
test('expired or oversized request deadline is rejected before execution',async()=>{
 const f=fixture();await start(f);for(const timeout of [0,-1,60001,Infinity])await assert.rejects(f.incoming('handle',{id:1,message:{},timeout}),/INVALID_ARGUMENTS/);
});
test('settings close never sends stop and only wipes its transient key',async()=>{
 const elements=new Map(),listeners=new Map(),messages=[];let timer;
 const element=()=>({value:'',checked:false,disabled:false,append(){}});
 const globals=['document','window','chrome','setInterval','clearInterval'];const saved=new Map(globals.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 try{
  globalThis.document={getElementById:id=>{if(!elements.has(id))elements.set(id,element());return elements.get(id);},createElement:element,createTextNode:()=>({})};
  globalThis.window={addEventListener:(type,fn)=>{if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).push(fn);}};
  globalThis.setInterval=fn=>{timer=fn;return 1;};globalThis.clearInterval=()=>{};
  globalThis.chrome={storage:{local:{get:async()=>({})}},runtime:{sendMessage:async m=>{messages.push(m);return {ok:true,version:VERSION,data:{active:true,code:'CONNECTED',stores:['ozon'],tunnelId:config().tunnelId}};}}};
  await import('../extensions/resicart-browser-mcp/connect.mjs');assert.ok(timer);assert.equal(elements.get('connect').disabled,true);
  elements.get('runtime-key').value=config().apiKey;for(const fn of listeners.get('pagehide'))fn();
  assert.equal(elements.get('runtime-key').value,'');assert.equal(listeners.has('beforeunload'),false);assert.deepEqual(messages.map(m=>m.action),['status']);
  await elements.get('disconnect').onclick();assert.equal(messages.at(-1).action,'stop');
 }finally{for(const [k,v]of saved)if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
});

test('fatal Worker failure closes its dead host and permits a fresh connection',async()=>{
 const f=fixture();await start(f);await f.incoming('ended',{fatal:true});assert.equal(f.c.browser.closed,true);
 await start(f);assert.equal(f.creates,2);assert.equal(f.starts,2);assert.equal((await f.control('status')).active,true);
});
test('IPC delay cannot turn an expired short request into a fresh browser operation',async()=>{
 const f=fixture();await start(f);await assert.rejects(f.incoming('handle',{id:1,message:{},timeout:1000,expiresAt:Date.now()-1}),/STOPPED/);assert.equal(f.c.requests.size,0);
});
test('service worker restart reattaches only to current host without replaying a command',async()=>{
 const f=fixture();await start(f);const session=f.c.session;
 const restored=new Connection(f.api,{Adapter,Protocol:class{async handle(m){return m;}}});
 const sender={id:'fixture',url:f.api.runtime.getURL('offscreen.html')};
 await assert.rejects(restored.receive({target:'localcart-adapter',action:'heartbeat',session:'stale'},sender),/STOPPED/);assert.equal(restored.browser,null);
 await restored.receive({target:'localcart-adapter',action:'heartbeat',session},sender);assert.equal(restored.session,session);assert.deepEqual(restored.browser.stores,['ozon']);assert.equal(f.starts,1);
 const r=await restored.receive({target:'localcart-adapter',action:'handle',session,id:1,message:{id:2},timeout:1000,expiresAt:Date.now()+1000},sender);assert.equal(r.id,2);
});

test('status during shutdown cannot reattach the cancelled adapter or session',async()=>{
 const f=fixture();await start(f);const adapter=f.c.browser,send=f.api.runtime.sendMessage;let release,entered;
 const blocked=new Promise(r=>release=r),seen=new Promise(r=>entered=r);
 f.api.runtime.sendMessage=async m=>{if(m.action==='stop'){entered();await blocked;}return send(m);};
 const stop=f.control('stop');await seen;
 await assert.rejects(f.control('status'),/STOPPED/);
 await assert.rejects(f.control('stop'),/BROWSER_REQUEST_FAILED/);
 await assert.rejects(f.control('open',{stores:['ozon'],store:'ozon'}),/STOPPED/);
 assert.equal(f.c.session,null);assert.equal(f.c.browser,adapter);assert.equal(adapter.closed,true);
 release();assert.equal((await stop).active,false);
 assert.equal(f.c.session,null);assert.equal(f.c.browser,adapter);assert.equal(adapter.closed,true);
});

test('a host status captured during shutdown is rejected if delivered after shutdown completes',async()=>{
 const f=fixture();await start(f);const adapter=f.c.browser,send=f.api.runtime.sendMessage;
 let stopEntered,releaseStop,statusEntered,releaseStatus;
 const stopping=new Promise(r=>stopEntered=r),stopGate=new Promise(r=>releaseStop=r);
 const reading=new Promise(r=>statusEntered=r),statusGate=new Promise(r=>releaseStatus=r);
 let captureStatus=true;
 f.api.runtime.sendMessage=async m=>{
  if(m.action==='stop'){stopEntered();await stopGate;return send(m);}
  const result=await send(m);
  if(m.action==='status'&&captureStatus){captureStatus=false;statusEntered();await statusGate;}
  return result;
 };
 const stop=f.control('stop');await stopping;
 const status=f.control('status');const rejected=assert.rejects(status,/STOPPED/);await reading;
 releaseStop();await stop;releaseStatus();await rejected;
 assert.equal(f.c.session,null);assert.equal(f.c.browser,adapter);assert.equal(adapter.closed,true);
});


test('mixed UI version cannot start the current controller; status and Stop remain available',async()=>{
 const f=fixture();
 await assert.rejects(f.c.receive({target:'localcart-control',action:'start',uiVersion:'0.2.2',config:config(),stores:['ozon'],consent:true},f.sender),/EXTENSION_RELOAD_REQUIRED/);
 assert.equal(f.starts,0);
 await f.c.receive({target:'localcart-control',action:'status',uiVersion:'0.2.2'},f.sender);
 await f.c.receive({target:'localcart-control',action:'stop',uiVersion:'0.2.2'},f.sender);
 assert.equal(f.starts,0);
});
test('controller listener stamps replies with its loaded version',async()=>{
 const f=fixture();let listener;
 f.api.runtime.onMessage={addListener:fn=>listener=fn};f.c.listen();
 const reply=await new Promise(resolve=>listener({target:'localcart-control',action:'status'},f.sender,resolve));
 assert.equal(reply.ok,true);assert.equal(reply.version,VERSION);
});
