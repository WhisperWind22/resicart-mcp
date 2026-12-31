import test from 'node:test';
import assert from 'node:assert/strict';
import {startNativeBridge} from '../extensions/resicart-browser-mcp/native-port.mjs';
import {bridgeTools} from '../extensions/resicart-browser-mcp/bridge-tools.mjs';
import {VERSION} from '../extensions/resicart-browser-mcp/schema.mjs';

function event(){
 const listeners=new Set();
 return {addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn),
  emit:(...args)=>Promise.all([...listeners].map(fn=>fn(...args)))};
}
function fixture(){
 const ports=[],tabs=[],tabReads=[],calls=[];
 const api={extension:{inIncognitoContext:false},
  permissions:{contains:async()=>true,onRemoved:event()},
  storage:{get session(){assert.fail('Local bridge touched shared tab storage');}},
  tabs:{create:async options=>{const tab={...options,id:tabs.length+1,incognito:false,status:'complete'};tabs.push(tab);return tab;},
   get:async id=>{tabReads.push(id);return tabs[id-1];},
   update:async(id,options)=>Object.assign(tabs[id-1],options),
   remove:async id=>{tabs[id-1].closed=true;}},
  scripting:{executeScript:async request=>{calls.push(request);const {url}=tabs[request.target.tabId-1];
   return [{frameId:0,result:{page_url:url,items:[{url:'https://www.ozon.ru/product/fixture-123/',name:'Fixture shirt',price_text:'100 ₽'}]}}];}},
  runtime:{connectNative(host){
   assert.equal(host,'com.resicart.mcp_bridge');
   const port={onMessage:event(),onDisconnect:event(),sent:[],disconnected:false,
    postMessage(message){assert.equal(this.disconnected,false);this.sent.push(message);},
    disconnect(){this.disconnected=true;}};
   ports.push(port);return port;
  }}
 };
 function connect({ack=true}={}){
  const closed=[],ready=[],bridge=startNativeBridge(api,['ozon'],{origins:['https://www.ozon.ru/*']},
   {onReady:()=>ready.push(true),onClose:reason=>closed.push(reason)});
  const port=ports.at(-1);let sequence=0;
  if(ack)void port.onMessage.emit({type:'connected',version:VERSION});
  const send=(id,message)=>port.onMessage.emit({type:'request',id,message});
  async function rpc(method,params){
   const id=++sequence;await send(id,{jsonrpc:'2.0',id:`rpc-${id}`,method,params});
   const reply=port.sent.at(-1);
   assert.equal(reply.type,'response');assert.equal(reply.id,id);assert.equal(reply.response.id,`rpc-${id}`);
   return reply.response;
  }
  return {bridge,port,closed,ready,send,rpc,tool:(name,args)=>rpc('tools/call',{name,arguments:args})};
 }
 return {api,ports,tabs,tabReads,calls,connect};
}

test('native bridge waits for a matching stdio acknowledgement and closes on early traffic or timeout',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=fixture(),late=f.connect({ack:false});
 assert.deepEqual(late.ready,[]);
 await assert.rejects(late.bridge.open('ozon'),/STOPPED/);
 t.mock.timers.tick(5000);
 assert.deepEqual(late.closed,['BRIDGE_CONNECT_TIMEOUT']);
 await late.port.onMessage.emit({type:'connected',version:VERSION});
 assert.deepEqual(late.ready,[]);
 const early=f.connect({ack:false});
 await early.send(1,{jsonrpc:'2.0',id:1,method:'ping'});
 assert.deepEqual(early.closed,['BRIDGE_PROTOCOL_ERROR']);
 const mismatched=f.connect({ack:false});
 await mismatched.port.onMessage.emit({type:'connected',version:'0.0.0'});
 assert.deepEqual(mismatched.closed,['BRIDGE_PROTOCOL_ERROR']);
 const matched=f.connect();
 assert.deepEqual(matched.ready,[true]);
 t.mock.timers.tick(5000);
 assert.deepEqual((await matched.rpc('ping')).result,{});
 matched.bridge.close();
});

test('native bridge exposes tool discovery and safe reads, never shop writes or arbitrary methods',async()=>{
 const f=fixture(),c=f.connect();
 assert.deepEqual(c.port.sent,[{type:'ready',version:VERSION}]);
 assert.equal((await c.rpc('initialize',{protocolVersion:'2025-06-18'})).result.protocolVersion,'2025-06-18');
 assert.deepEqual((await c.rpc('ping')).result,{});
 assert.deepEqual((await c.rpc('tools/list')).result.tools,bridgeTools);
 assert.equal((await c.rpc('tools/list',{cursor:'extra'})).error.code,-32602);
 const resource=(await c.rpc('resources/list')).result.resources[0];
 assert.deepEqual((await c.rpc('resources/templates/list')).result.resourceTemplates,[]);
 assert.equal((await c.rpc('resources/read',{uri:resource.uri})).result.contents[0].uri,resource.uri);
 assert.equal((await c.rpc('resources/subscribe',{uri:resource.uri})).error.code,-32601);
 assert.equal((await c.rpc('open',{store:'ozon'})).error.code,-32601);
 for(const name of ['read_browser_cart','list_browser_order_variants','prepare_browser_order','propose_browser_cart_edit',
  'set_browser_delivery_address','find_lavka_address','set_lavka_format','search_grocery_products','apply_ozon_filter','unknown']){
  assert.equal((await c.tool(name,{store:'ozon'})).error.code,-32602,name);
 }
 const denied=await c.tool('search_browser_products',{store:'wildberries',query:'shirt'});
 assert.equal(denied.result.structuredContent.error,'STORE_NOT_CONNECTED');
 assert.deepEqual(f.tabs,[]);assert.deepEqual(f.calls,[]);
 assert.equal((await c.tool('localcart_echo',{text:'hello'})).result.structuredContent.text,'hello');
 c.bridge.close();
});

test('manual tab and product reads stay isolated across settings connections',async()=>{
 const f=fixture(),first=f.connect();
 await first.bridge.open('ozon');
 const read=await first.tool('read_browser_catalog',{store:'ozon'});
 assert.equal(read.result.structuredContent.items[0].name,'Fixture shirt');
 assert.equal(f.calls[0].target.tabId,1);
 const url=read.result.structuredContent.items[0].url;
 first.bridge.close();
 await Promise.resolve();
 assert.equal(f.tabs[0].closed,true);
 const second=f.connect();
 assert.equal((await second.tool('browser_store_status',{})).result.structuredContent.stores[0].tab_open,false);
 assert.equal((await second.tool('get_browser_product',{store:'ozon',url})).result.structuredContent.error,'PRODUCT_REFERENCE_EXPIRED');
 const priorReads=f.tabReads.length;
 await second.bridge.open('ozon');
 await second.tool('read_browser_catalog',{store:'ozon'});
 assert.equal(f.calls[1].target.tabId,2);
 assert.ok(f.tabReads.slice(priorReads).every(id=>id===2));
 second.bridge.close();
});

test('disconnect leaves tabs pinned, being navigated or taken over by the user alone',async()=>{
 const f=fixture();
 for(const changed of [{pinned:true},{pendingUrl:'https://www.ozon.ru/cart'},{url:'https://www.ozon.ru/cart'},{url:'https://example.test/'}]){
  const c=f.connect();await c.bridge.open('ozon');
  const tab=f.tabs.at(-1);Object.assign(tab,changed);
  c.bridge.close();await Promise.resolve();
  assert.equal(tab.closed,undefined);
 }
});

test('a revoked grant aborts pending work before it can touch a tab or reply',async()=>{
 const f=fixture(),c=f.connect();let grant;
 f.api.permissions.contains=()=>new Promise(resolve=>{grant=resolve;});
 const reading=c.send(1,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_browser_products',arguments:{store:'ozon',query:'shirt'}}});
 await f.api.permissions.onRemoved.emit({origins:['https://www.ozon.ru/*']});
 assert.deepEqual(c.closed,['BRIDGE_PERMISSION_REQUIRED']);
 grant(true);await reading;
 assert.deepEqual(f.tabs,[]);assert.deepEqual(f.calls,[]);
 assert.deepEqual(c.port.sent,[{type:'ready',version:VERSION}]);
 const newConnection=f.connect();
 assert.deepEqual((await newConnection.rpc('ping')).result,{});
 newConnection.bridge.close();
});

test('native framing rejects replays, concurrent work and oversized UTF-8 requests without retrying',async()=>{
 const f=fixture(),ping={jsonrpc:'2.0',id:1,method:'ping'};
 const replay=f.connect();await replay.send(1,ping);await replay.send(1,ping);
 assert.deepEqual(replay.closed,['BRIDGE_PROTOCOL_ERROR']);assert.equal(replay.port.sent.length,2);
 const big=f.connect();await big.send(1,{...ping,params:{padding:'я'.repeat(256*1024)}});
 assert.deepEqual(big.closed,['BRIDGE_PROTOCOL_ERROR']);assert.equal(big.port.sent.length,1);
 const concurrent=f.connect();const first=concurrent.send(1,ping);await concurrent.send(2,ping);await first;
 assert.deepEqual(concurrent.closed,['BRIDGE_PROTOCOL_ERROR']);assert.equal(concurrent.port.sent.length,1);
 assert.equal(f.ports.length,3);
});

test('timeout fences late requests even when native permissions eventually resolve',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=fixture(),c=f.connect();let grant;
 f.api.permissions.contains=()=>new Promise(resolve=>{grant=resolve;});
 const reading=c.send(1,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_browser_products',arguments:{store:'ozon',query:'shirt'}}});
 t.mock.timers.tick(60000);
 assert.equal(c.port.disconnected,true);assert.deepEqual(c.closed,['BRIDGE_TIMEOUT']);
 grant(true);await reading;
 assert.deepEqual(f.tabs,[]);assert.equal(c.port.sent.length,1);
});
