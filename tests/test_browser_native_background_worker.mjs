import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {selected,safeCode} from '../extensions/resicart-browser-mcp/schema.mjs';
import {validateConfig} from '../extensions/resicart-browser-mcp/tunnel.mjs';
const root=new URL('../extensions/resicart-browser-mcp/',import.meta.url);
const config=()=>({tunnelId:'tunnel_'+'a'.repeat(32),apiKey:'test-local-key-not-real'});
async function fixture(){
 const sent=[],timers=new Map(),instances=[];let nextTimer=0;
 class Tunnel{
  constructor(c,mcp,o){this.config={...c};this.mcp=mcp;this.o=o;instances.push(this);}
  run(){this.o.onState({code:'CONNECTED'});return new Promise(r=>this.finish=r);}
  stop(){this.config.apiKey='';this.finish?.();}
 }
 const context=vm.createContext({Tunnel,validateConfig,selected,safeCode,postMessage:m=>sent.push(structuredClone(m)),onmessage:null,
  setInterval:f=>{const id=++nextTimer;timers.set(id,f);return id;},clearInterval:id=>timers.delete(id),Error,Map,Promise});
 vm.runInContext((await readFile(new URL('transport-worker.mjs',root),'utf8')).replace(/^import .*;\n/gm,''),context);
 const send=m=>context.onmessage({data:m});const control=(action,id=1,extra={})=>send({type:'control',action,id,...extra});
 return {context,sent,timers,instances,send,control};
}
test('worker keeps transport and key after start reply; only status metadata leaves it',async()=>{
 const f=await fixture();const c=config();f.control('start',1,{config:c,stores:['ozon'],session:'a'.repeat(36)});
 assert.equal(c.apiKey,'');assert.equal(f.instances.length,1);assert.equal(f.sent.at(-1).data.active,true);assert.equal(f.instances[0].config.apiKey,config().apiKey);
 assert.ok(!JSON.stringify(f.sent).includes(config().apiKey));f.control('status',2);assert.equal(f.sent.at(-1).data.code,'CONNECTED');
 f.control('start',3,{config:config(),stores:['ozon'],session:'b'.repeat(36)});assert.equal(f.sent.at(-1).ok,false);assert.equal(f.instances.length,1);
 for(const fn of f.timers.values())fn();assert.equal(f.sent.at(-1).request.action,'heartbeat');
 f.control('stop',4);assert.equal(f.instances[0].config.apiKey,'');assert.equal(f.sent.at(-1).data.active,false);assert.equal(f.timers.size,0);
});
test('MCP cancellation propagates once and late results are ignored',async()=>{
 const f=await fixture();f.control('start',1,{config:config(),stores:['ozon'],session:'a'.repeat(36)});
 const c=new AbortController(),p=f.instances[0].mcp.handle({jsonrpc:'2.0',method:'ping',id:2},{signal:c.signal,timeout:1000});
 const request=f.sent.at(-1).request;assert.equal(request.action,'handle');assert.equal(request.timeout,1000);assert.ok(request.expiresAt<=Date.now()+1000);assert.equal(request.session,'a'.repeat(36));
 c.abort();await assert.rejects(p,/STOPPED/);assert.equal(f.sent.at(-1).request.action,'cancel');
 f.send({type:'result',id:request.id,ok:true,data:'stale'});f.control('stop');
});
test('fatal tunnel end clears credential and sends only current session cleanup',async()=>{
 const f=await fixture();f.control('start',1,{config:config(),stores:['ozon'],session:'a'.repeat(36)});f.instances[0].finish();
 await new Promise(r=>setImmediate(r));assert.equal(f.instances[0].config.apiKey,'');assert.equal(f.sent.at(-1).request.action,'ended');assert.equal(f.sent.at(-1).request.session,'a'.repeat(36));
 f.control('status',2);assert.equal(f.sent.at(-1).data.active,false);assert.equal(f.timers.size,0);
});
test('offscreen rejects UI/content-script control of credential Worker',async()=>{
 let listener;const sent=[];class Worker{postMessage(m){sent.push(m);}terminate(){}}
 const chrome={runtime:{id:'fixture',getURL:p=>'chrome-extension://fixture/'+p,onMessage:{addListener:f=>listener=f},sendMessage:async()=>({ok:true})}};
 const context=vm.createContext({chrome,Worker,Map,Promise,Error,safeCode,setTimeout,clearTimeout});
 vm.runInContext((await readFile(new URL('offscreen.mjs',root),'utf8')).replace(/^import .*;\n/gm,''),context);
 for(const sender of [{id:'fixture',url:chrome.runtime.getURL('connect.html')},{id:'fixture',url:'https://www.ozon.ru/'},{id:'other',url:chrome.runtime.getURL('background.mjs')},{id:'fixture',url:chrome.runtime.getURL('background.mjs'),tab:{id:1}}]){
  let reply;listener({target:'localcart-host',action:'start'},sender,r=>reply=r);assert.equal(reply.ok,false);
 }
 assert.equal(sent.length,0);
});
