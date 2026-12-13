import test from 'node:test';
import assert from 'node:assert/strict';
import {projectSamokat,samokatRequest,createSamokatPairer,samokatPage,captureSamokat,sendSamokat,readSamokatReceipt,SAMOKAT_SOURCE} from '../extensions/wb-session-capture/samokat-catalog.mjs';
const showcase='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222',query='молоко';
const uuid=i=>String(i).padStart(8,'0')+'-1111-4111-8111-111111111111';
const image='https://damcdn.samokat.ru/dam-storage-ext-env-prod/2026/05/'+other+'?resolution=480x480';
const body=()=>JSON.stringify({query,showcaseIds:[showcase]});
function data(n=1){return {result:[{showcaseId:showcase,queryCorrection:query,items:Array.from({length:n},(_,i)=>({id:uuid(i),type:'PRODUCT',name:'Молоко',slug:'moloko-'+i,quantity:10,prices:{current:8900},media:[{type:'IMAGE',url:image}],score:1999996,privateCustomer:'PRIVATE_CUSTOMER'}))}],meta:{session:'PRIVATE_TOKEN'}};}
const request=(extra={})=>({requestId:'1',wallTime:10,request:{url:SAMOKAT_SOURCE,method:'POST',postData:body(),get headers(){throw Error('credentials read');}},...extra});
function paired(p){p.feed('Network.requestWillBeSent',request());p.feed('Network.responseReceived',{requestId:'1',response:{url:SAMOKAT_SOURCE,status:200,mimeType:'application/json'}});p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:1000});}
test('projection preserves identity/minor units and reports deterministic truncation without private data or ranking',()=>{
 const p=projectSamokat(data(147),query,showcase);assert.equal(p.source_items,147);assert.equal(p.items.length,100);assert.equal(p.items[0].price_rub,'89.00');assert.equal(p.items[99].id,uuid(99));assert.equal(p.items[0].showcase_uuid,showcase);assert.equal(p.items[0].url,'https://samokat.ru/product/moloko-0');assert.ok(!/PRIVATE_|score|rating/.test(JSON.stringify(p)));
});
test('projection validates all rows including after truncation and never assumes a corrected query or foreign showcase',()=>{
 for(const mutate of [d=>d.result[0].items[146].prices.current=true,d=>d.result[0].items[146].id=uuid(0),d=>d.result[0].showcaseId=other,d=>d.result[0].queryCorrection='хлеб',d=>d.result.push({...d.result[0]}),d=>d.result[0].items[0].media[0].url=image.replace('480x480','1000x1000'),d=>d.result[0].items[0].media[0].private='secret',d=>d.result[0].items[0].quantity=-1,d=>d.result[0].items[0].prices.current=1.5,d=>d.result[0].items[0].slug='../account']){
  const d=data(147);mutate(d);assert.throws(()=>projectSamokat(d,query,showcase),/SAMOKAT_RESPONSE_INVALID/);
 }
});
test('POST body binds exact query/one showcase and rejects unknown, duplicate, oversized or malformed bodies',()=>{
 assert.equal(samokatRequest(body(),query),showcase);
 for(const raw of ['null','{}',JSON.stringify({query,showcaseIds:[showcase,other]}),JSON.stringify({query,showcaseIds:[showcase],token:'private'}),'\u007b"query":"хлеб","query":"молоко","showcaseIds":["'+showcase+'"]}',body().replace('молоко','хлеб'),' '.repeat(4097)])assert.equal(samokatRequest(raw,query),null);
});
test('only normal exact-query search page is accepted',()=>{
 assert.equal(samokatPage({url:'https://samokat.ru/search?value=молоко',incognito:false},query),true);
 for(const tab of [{url:'https://samokat.ru/search?value=молоко',incognito:true},{url:'https://samokat.ru/search?value=хлеб',incognito:false},{url:'https://samokat.ru/search?value=молоко&x=1',incognito:false},{url:'https://samokat.ru/account',incognito:false}])assert.equal(samokatPage(tab,query),false);
});
test('pairer binds original timestamp, POST body and response without reading credentials',()=>{
 const p=createSamokatPairer({query,armedAt:9999,now:()=>11000});paired(p);assert.deepEqual(p.take(),{id:'1',captured_at:10,showcase});assert.equal(p.take(),null);
});
test('unrelated account events are ignored without touching headers or body',()=>{
 const p=createSamokatPairer({query,armedAt:9999,now:()=>11000});p.feed('Network.requestWillBeSentExtraInfo',{requestId:'other',get headers(){throw Error('private');}});p.feed('Network.requestWillBeSent',{requestId:'other',request:{url:'https://api-web.samokat.ru/account',method:'POST',get postData(){throw Error('private');},get headers(){throw Error('private');}}});assert.equal(p.take(),null);
});
for(const field of ['fromDiskCache','fromServiceWorker','fromPrefetchCache'])test(`pairer rejects ${field}`,()=>{
 const p=createSamokatPairer({query,armedAt:9999,now:()=>11000});p.feed('Network.requestWillBeSent',request());p.feed('Network.responseReceived',{requestId:'1',response:{url:SAMOKAT_SOURCE,status:200,mimeType:'application/json',[field]:true}});p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:100});assert.equal(p.take(),null);
});
test('stale requests, redirects, memory cache and HTTP refusal cannot yield renewed snapshots',()=>{
 for(const mutate of [p=>p.feed('Network.requestWillBeSent',request({wallTime:1})),p=>p.feed('Network.requestServedFromCache',{requestId:'1'}),p=>p.feed('Network.requestWillBeSent',request({redirectResponse:{}})),p=>p.feed('Network.responseReceived',{requestId:'1',response:{url:SAMOKAT_SOURCE,status:403,mimeType:'text/html'}})]){
  const p=createSamokatPairer({query,armedAt:9999,now:()=>11000});p.feed('Network.requestWillBeSent',request());mutate(p);p.feed('Network.responseReceived',{requestId:'1',response:{url:SAMOKAT_SOURCE,status:200,mimeType:'application/json'}});p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:100});assert.equal(p.take(),null);
 }
 const p=createSamokatPairer({query,armedAt:9999,now:()=>11000});p.feed('Network.requestWillBeSent',request());p.feed('Network.responseReceived',{requestId:'1',response:{url:SAMOKAT_SOURCE,status:302,mimeType:'text/html'}});assert.equal(p.refusal,'SAMOKAT_HTTP_BLOCKED');
});
const emitter=()=>{const listeners=new Set();return {addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f),fire:(...a)=>{for(const f of listeners)f(...a);},count:()=>listeners.size};};
function fixture(){
 const onEvent=emitter(),onDetach=emitter(),onUpdated=emitter(),calls=[];
 const tab={id:5,windowId:2,incognito:false,url:'https://samokat.ru/search?value='+encodeURIComponent(query)};
 const api={extension:{inIncognitoContext:false},tabs:{get:async()=>({...tab}),getCurrent:async()=>({id:99,windowId:2,incognito:false}),onUpdated,reload:async()=>{calls.push('reload');queueMicrotask(()=>{onEvent.fire({tabId:5},'Network.requestWillBeSent',request({wallTime:Date.now()/1000}));onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'1',response:{url:SAMOKAT_SOURCE,status:200,mimeType:'application/json'}});onEvent.fire({tabId:5},'Network.loadingFinished',{requestId:'1',encodedDataLength:1000});});}},debugger:{onEvent,onDetach,attach:async()=>{calls.push('attach');},detach:async()=>{calls.push('detach');},sendCommand:async(t,m)=>{calls.push(m);return m==='Network.getResponseBody'?{body:JSON.stringify(data()),base64Encoded:false}:{};}},runtime:{sendMessage:async q=>{calls.push(q.operation);return {ok:true};}}};return {api,tab,calls,onEvent,onDetach,onUpdated};
}
test('collector performs one ordinary reload and guarantees observer/debugger cleanup',async()=>{
 const f=fixture(),s=await captureSamokat(f.api,5,query);assert.equal(s.source_method,'POST');assert.equal(s.source_items,1);assert.equal(s.items[0].price_rub,'89.00');assert.equal(s.incognito,false);assert.equal(s.source_kind,'browser_network_projection');assert.equal(f.calls.filter(x=>x==='reload').length,1);assert.equal(f.calls.filter(x=>x==='detach').length,1);assert.equal(f.onEvent.count()+f.onDetach.count()+f.onUpdated.count(),0);assert.ok(f.calls.includes('localcart_samokat_unwatch'));
});
test('refusal stops before response-body read and never repeats merchant request',async()=>{
 const f=fixture();f.api.tabs.reload=async()=>{f.calls.push('reload');f.onEvent.fire({tabId:5},'Network.requestWillBeSent',request({wallTime:Date.now()/1000}));f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'1',response:{url:SAMOKAT_SOURCE,status:403,mimeType:'text/html'}});};await assert.rejects(captureSamokat(f.api,5,query),/SAMOKAT_HTTP_BLOCKED/);assert.ok(!f.calls.includes('Network.getResponseBody'));assert.equal(f.calls.filter(x=>x==='reload').length,1);assert.ok(f.calls.includes('detach'));
});
test('later exact POST refusal stops an earlier success while its body is pending',async()=>{
 const f=fixture(),send=f.api.debugger.sendCommand;let releaseBody;
 f.api.debugger.sendCommand=async(t,m,...args)=>m==='Network.getResponseBody'?new Promise(resolve=>{releaseBody=resolve;}):send(t,m,...args);
 const capture=captureSamokat(f.api,5,query),assertion=assert.rejects(capture,/SAMOKAT_HTTP_BLOCKED/);
 while(!releaseBody)await new Promise(r=>setTimeout(r,0));
 f.onEvent.fire({tabId:5},'Network.requestWillBeSent',request({requestId:'2',wallTime:Date.now()/1000}));
 f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'2',response:{url:SAMOKAT_SOURCE,status:403,mimeType:'text/html'}});
 releaseBody({body:JSON.stringify(data()),base64Encoded:false});await assertion;
 assert.equal(f.calls.filter(x=>x==='reload').length,1);assert.ok(f.calls.includes('detach'));assert.equal(f.onEvent.count(),0);
});
test('cancelled late attach is detached and changed tab after body is rejected',async()=>{
 const f=fixture(),c=new AbortController();let attached;f.api.debugger.attach=()=>new Promise(r=>attached=r);const p=captureSamokat(f.api,5,query,{signal:c.signal});while(!attached)await new Promise(r=>setTimeout(r,0));c.abort();await assert.rejects(p,/CANCELLED/);attached();await new Promise(r=>setTimeout(r,0));assert.ok(f.calls.includes('detach'));assert.equal(f.onEvent.count(),0);
 const g=fixture(),send=g.api.debugger.sendCommand;g.api.debugger.sendCommand=async(t,m)=>{const r=await send(t,m);if(m==='Network.getResponseBody')g.tab.url='https://samokat.ru/account';return r;};await assert.rejects(captureSamokat(g.api,5,query),/TAB_CHANGED/);
});
test('native loss remains unknown and receipt has strict exact original identity/TTL',async()=>{
 const s={capture_id:other,captured_at:100,items:[{}]},request_id=showcase;const api={runtime:{sendNativeMessage:async()=>{throw Error('lost');}}};await assert.rejects(sendSamokat(api,s,request_id),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 api.runtime.sendNativeMessage=async(host,q)=>({version:1,request_id:q.request_id,imported:true,store:'samokat',context_id:'home',live_verified:false,capture_id:other,captured_at:100,valid_until:700,items:1,snapshot_sha256:'a'.repeat(64)});assert.equal((await readSamokatReceipt(api,{capture_id:other,captured_at:100})).valid_until,700);const call=api.runtime.sendNativeMessage;api.runtime.sendNativeMessage=async(...a)=>({...await call(...a),valid_until:701});await assert.rejects(readSamokatReceipt(api,{capture_id:other,captured_at:100}),/BROWSER_CATALOG_RECEIPT_UNCONFIRMED/);
});
