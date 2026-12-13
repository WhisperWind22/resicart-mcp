import test from 'node:test';
import assert from 'node:assert/strict';
import {projectKuper,createKuperPairer,kuperPage} from '../extensions/wb-session-capture/kuper-catalog.mjs';
const uuid='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
const image=sku=>'https://imgproxy.kuper.ru/imgproxy/width-auto/'+Buffer.from(`s3://sb-obs-prod-content-images01/products/${sku}/original/1/2026-04-27%2017%3A17%3A13.113032%2B00%3A00/131513_1.jpg`).toString('base64url');
function data(){return {data:{stores:[uuid,other].map((id,i)=>({uuid:id,id:String(i+1),name:'PRIVATE_STORE_ADDRESS',location:'PRIVATE_LOCATION',retailer:{id:String(i+10),name:'Магазин',customer:'PRIVATE_CUSTOMER'}})),products:Object.fromEntries([uuid,other].map(id=>[id,[{id:'77',retailer_sku:'77',sku:'15294886',name:'Молоко',slug:'moloko',canonical_url:'https://sbermarket.ru/products/15294886-moloko',price:89.99,price_type:'per_item',image_urls:[image('15294886')],available:true,account:'PRIVATE_ACCOUNT'}]]))},meta:{session:'PRIVATE_TOKEN'}};}
test('projects observed per-store identity, rubles and images while discarding private fields',()=>{
 const rows=projectKuper(data());assert.equal(rows.length,2);assert.notEqual(rows[0].id,rows[1].id);
 assert.equal(rows[0].price_rub,'89.99');assert.equal(rows[0].id,uuid+':15294886');
 assert.equal(rows[0].available_observed,true);assert.ok(!JSON.stringify(rows).includes('PRIVATE_'));
});
test('observed jpeg extension preserves exact SKU media binding and rejects other formats',()=>{
 const asset=(sku,ext)=>'https://imgproxy.kuper.ru/imgproxy/width-auto/'+Buffer.from(`s3://sb-obs-prod-content-images01/products/${sku}/original/1/date/test_1.${ext}`).toString('base64url');
 const d=data(),url=asset('15294886','jpeg');d.data.products[uuid][0].image_urls=[url];
 assert.deepEqual(projectKuper(d)[0].images,[url]);
 for(const bad of [asset('999','jpeg'),asset('15294886','png')]){
  d.data.products[uuid][0].image_urls=[bad];assert.throws(()=>projectKuper(d),/KUPER_RESPONSE_INVALID/);
 }
});
test('rejects missing store joins, ID mismatch, duplicate global SKU in same store, and foreign image binding',()=>{
 for(const mutate of [d=>delete d.data.products[uuid],d=>d.data.products[uuid][0].id='78',d=>d.data.products[uuid].push({...d.data.products[uuid][0]}),d=>d.data.products[uuid][0].image_urls=[image('999')]]){
  const d=data();mutate(d);assert.throws(()=>projectKuper(d),/KUPER_RESPONSE_INVALID/);
 }
});
test('normal profile exact query page only; other contexts and filters are refused',()=>{
 assert.equal(kuperPage({url:'https://web.kuper.ru/multisearch?q=молоко',incognito:false},'молоко'),true);
 for(const tab of [{url:'https://web.kuper.ru/multisearch?q=молоко',incognito:true},{url:'https://web.kuper.ru/multisearch?q=хлеб',incognito:false},{url:'https://web.kuper.ru/multisearch?q=молоко&x=1',incognito:false},{url:'https://web.kuper.ru/account',incognito:false}])assert.equal(kuperPage(tab,'молоко'),false);
});
const route='https://web.kuper.ru/api/v3/mweb/multisearch-products?q='+encodeURIComponent('молоко')+'&lat=PRIVATE_LAT&lon=PRIVATE_LON';
function paired(p){p.feed('Network.requestWillBeSent',{requestId:'1',wallTime:10,request:{url:route,method:'GET',get headers(){throw Error('credentials read');}}});p.feed('Network.responseReceived',{requestId:'1',response:{url:route,status:200,mimeType:'application/json'}});p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:1000});}
test('matches exact request/query, original time, response and finish without reading credentials',()=>{
 const p=createKuperPairer({query:'молоко',armedAt:9999,now:()=>11000});paired(p);assert.deepEqual(p.take(),{id:'1',captured_at:10});assert.equal(p.take(),null);
});
test('a stale replacement request cannot reuse an older eligible pairing with the same request ID',()=>{
 const p=createKuperPairer({query:'молоко',armedAt:9999,now:()=>11000});
 p.feed('Network.requestWillBeSent',{requestId:'1',wallTime:10,request:{url:route,method:'GET'}});
 p.feed('Network.requestWillBeSent',{requestId:'1',wallTime:1,request:{url:route,method:'GET'}});
 p.feed('Network.responseReceived',{requestId:'1',response:{url:route,status:200,mimeType:'application/json'}});
 p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:100});
 assert.equal(p.take(),null);
});
test('unmatched account/early headers are never touched; stale, cached and redirected requests cannot produce a snapshot',()=>{
 const p=createKuperPairer({query:'молоко',armedAt:9999,now:()=>11000});
 p.feed('Network.requestWillBeSentExtraInfo',{requestId:'other',get headers(){throw Error('private');}});
 p.feed('Network.requestWillBeSent',{requestId:'other',request:{url:'https://web.kuper.ru/account',method:'GET',get headers(){throw Error('private');}}});assert.equal(p.take(),null);
 for(const change of [{wallTime:1},{redirectResponse:{}},{}]){
  const q=createKuperPairer({query:'молоко',armedAt:9999,now:()=>11000});q.feed('Network.requestWillBeSent',{requestId:'1',wallTime:10,request:{url:route,method:'GET'},...change});q.feed('Network.responseReceived',{requestId:'1',response:{url:route,status:200,mimeType:'application/json',fromDiskCache:true}});q.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:100});assert.equal(q.take(),null);
 }
});
test('first-party refusal stops capture with no fallback or second request',()=>{
 const p=createKuperPairer({query:'молоко',armedAt:9999,now:()=>11000});p.feed('Network.requestWillBeSent',{requestId:'1',wallTime:10,request:{url:route,method:'GET'}});p.feed('Network.responseReceived',{requestId:'1',response:{url:route,status:403,mimeType:'text/html'}});assert.equal(p.refusal,'KUPER_HTTP_BLOCKED');assert.equal(p.take(),null);
});
import {captureKuper,sendKuper,readKuperReceipt} from '../extensions/wb-session-capture/kuper-catalog.mjs';
const emitter=()=>{const listeners=new Set();return {addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f),fire:(...a)=>{for(const f of listeners)f(...a);},count:()=>listeners.size};};
function captureFixture(){
 const onEvent=emitter(),onDetach=emitter(),onUpdated=emitter(),calls=[];
 const tab={id:5,windowId:2,incognito:false,url:'https://web.kuper.ru/multisearch?q='+encodeURIComponent('молоко')};
 const api={extension:{inIncognitoContext:false},tabs:{get:async()=>({...tab}),getCurrent:async()=>({id:99,windowId:2,incognito:false}),onUpdated,
  reload:async()=>{calls.push('reload');queueMicrotask(()=>{onEvent.fire({tabId:5},'Network.requestWillBeSent',{requestId:'1',wallTime:Date.now()/1000,request:{url:route,method:'GET'}});onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'1',response:{url:route,status:200,mimeType:'application/json'}});onEvent.fire({tabId:5},'Network.loadingFinished',{requestId:'1',encodedDataLength:1000});});}},
  debugger:{onEvent,onDetach,attach:async()=>{calls.push('attach');},detach:async()=>{calls.push('detach');},sendCommand:async(t,m)=>{calls.push(m);return m==='Network.getResponseBody'?{body:JSON.stringify(data()),base64Encoded:false}:{};}},
  runtime:{sendMessage:async q=>{calls.push(q.operation);return {ok:true};}}};return {api,tab,calls,onEvent,onDetach,onUpdated};
}
test('real collector performs one normal reload, projects response and always removes observers/debugger',async()=>{
 const f=captureFixture(),s=await captureKuper(f.api,5,'молоко');assert.equal(s.version,2);assert.equal(s.items.length,2);assert.equal(s.incognito,false);assert.equal(s.source_kind,'browser_network_projection');
 assert.ok(!JSON.stringify(s).includes('PRIVATE_'));assert.equal(f.calls.filter(x=>x==='reload').length,1);assert.equal(f.calls.filter(x=>x==='detach').length,1);
 assert.equal(f.onEvent.count()+f.onDetach.count()+f.onUpdated.count(),0);assert.ok(f.calls.includes('localcart_kuper_unwatch'));
});
test('collector stops on a 403 before reading response body and never replays it',async()=>{
 const f=captureFixture();f.api.tabs.reload=async()=>{f.calls.push('reload');f.onEvent.fire({tabId:5},'Network.requestWillBeSent',{requestId:'1',wallTime:Date.now()/1000,request:{url:route,method:'GET'}});f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'1',response:{url:route,status:403,mimeType:'text/html'}});};
 await assert.rejects(captureKuper(f.api,5,'молоко'),/KUPER_HTTP_BLOCKED/);assert.ok(!f.calls.includes('Network.getResponseBody'));assert.equal(f.calls.filter(x=>x==='reload').length,1);assert.ok(f.calls.includes('detach'));
});
test('a refusal observed while a previous successful body is pending stops publication',async()=>{
 const f=captureFixture(),send=f.api.debugger.sendCommand;
 f.api.debugger.sendCommand=async(t,m,p)=>{
  if(m==='Network.getResponseBody'){
   f.onEvent.fire({tabId:5},'Network.requestWillBeSent',{requestId:'second',wallTime:Date.now()/1000,request:{url:route,method:'GET'}});
   f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'second',response:{url:route,status:403,mimeType:'text/html'}});
  }
  return send(t,m,p);
 };
 await assert.rejects(captureKuper(f.api,5,'молоко'),/KUPER_HTTP_BLOCKED/);
 assert.equal(f.calls.filter(x=>x==='reload').length,1);assert.ok(f.calls.includes('detach'));
 assert.equal(f.onEvent.count()+f.onDetach.count()+f.onUpdated.count(),0);
});
test('late debugger attach after cancelled capture is detached even before watchdog registration',async()=>{
 const f=captureFixture(),c=new AbortController();let attached;f.api.debugger.attach=()=>new Promise(r=>attached=r);
 const p=captureKuper(f.api,5,'молоко',{signal:c.signal});while(!attached)await new Promise(r=>setTimeout(r,0));c.abort();await assert.rejects(p,/CANCELLED/);attached();await new Promise(r=>setTimeout(r,0));assert.ok(f.calls.includes('detach'));assert.equal(f.onEvent.count(),0);
});
test('capture rechecks tab identity after body and rejects a changed account page',async()=>{
 const f=captureFixture(),send=f.api.debugger.sendCommand;f.api.debugger.sendCommand=async(t,m)=>{const r=await send(t,m);if(m==='Network.getResponseBody')f.tab.url='https://web.kuper.ru/account';return r;};
 await assert.rejects(captureKuper(f.api,5,'молоко'),/TAB_CHANGED/);assert.ok(f.calls.includes('detach'));
});
test('memory-cache event cannot renew an old response under a new request time',()=>{
 const p=createKuperPairer({query:'молоко',armedAt:9999,now:()=>11000});p.feed('Network.requestWillBeSent',{requestId:'1',wallTime:10,request:{url:route,method:'GET'}});p.feed('Network.requestServedFromCache',{requestId:'1'});p.feed('Network.responseReceived',{requestId:'1',response:{url:route,status:200,mimeType:'application/json'}});p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:100});assert.equal(p.take(),null);
});
