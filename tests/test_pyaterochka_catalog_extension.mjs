import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createX5Catalog,x5Profile} from '../extensions/wb-session-capture/x5-catalog.mjs';
import {PYATEROCHKA_SOURCE,projectPyaterochka,pyaterochkaPage,pyaterochkaRequest,createPyaterochkaPairer,capturePyaterochka,sendPyaterochka,readPyaterochkaReceipt} from '../extensions/wb-session-capture/pyaterochka-catalog.mjs';
import {perekrestokRequest} from '../extensions/wb-session-capture/perekrestok-catalog.mjs';
const query='молоко',url=PYATEROCHKA_SOURCE+'?mode=delivery&include_restrict=true&q='+encodeURIComponent(query)+'&limit=12';
const data=()=>JSON.parse(readFileSync(new URL('./fixtures/pyaterochka_search_public.json',import.meta.url)));
const event=(id='1',time=10)=>({requestId:id,wallTime:time,request:{url,method:'GET',get headers(){throw Error('credential access');},get postData(){throw Error('body access');}}});
const response=(id='1',status=200,extra={})=>({requestId:id,response:{url,status,mimeType:'application/json',...extra}});
function pair(p){p.feed('Network.requestWillBeSent',event());p.feed('Network.responseReceived',response());p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:1000});}
const emitter=()=>{const s=new Set();return {addListener:f=>s.add(f),removeListener:f=>s.delete(f),fire:(...a)=>{for(const f of s)f(...a);},count:()=>s.size};};
function fixture(){
 const onEvent=emitter(),onDetach=emitter(),onUpdated=emitter(),calls=[],tab={id:5,windowId:2,incognito:false,url:'https://5ka.ru/search/?text='+encodeURIComponent(query)};
 const f={calls,tab,onEvent,onDetach,onUpdated};
 f.search=()=>{onEvent.fire({tabId:5},'Network.requestWillBeSent',event('1',Date.now()/1000));onEvent.fire({tabId:5},'Network.responseReceived',response());onEvent.fire({tabId:5},'Network.loadingFinished',{requestId:'1',encodedDataLength:24679});};
 f.api={extension:{inIncognitoContext:false},tabs:{get:async()=>({...tab}),getCurrent:async()=>({id:99,windowId:2,incognito:false}),onUpdated,reload:async()=>{throw Error('forbidden merchant reload');}},debugger:{onEvent,onDetach,attach:async()=>calls.push('attach'),detach:async()=>calls.push('detach'),sendCommand:async(t,m)=>{calls.push(m);return m==='Network.getResponseBody'?{body:JSON.stringify(data()),base64Encoded:false}:{};}},runtime:{sendMessage:async q=>{calls.push(q.operation);return {ok:true};}}};return f;
}
test('two finite profiles preserve independent site, backend and store identity',()=>{
 assert.equal(PYATEROCHKA_SOURCE,'https://5d.5ka.ru/api/catalog/v3/stores/5413/search');assert.equal(pyaterochkaRequest(url,query),true);assert.equal(perekrestokRequest(url,query),false);
 const perek='https://x5m.x5.ru/tcx/api/catalog/v3/stores/B505/search?mode=delivery&include_restrict=true&q='+encodeURIComponent(query)+'&limit=12';assert.equal(pyaterochkaRequest(perek,query),false);
 for(const value of ['__proto__','constructor','samokat',{},null])assert.throws(()=>createX5Catalog(value),/X5_STORE_UNSUPPORTED/);
 assert.throws(()=>{x5Profile('pyaterochka').origins.push('https://evil.test');});assert.throws(()=>{x5Profile('pyaterochka').storeCode='B505';});
});
test('actual public fixture produces13 independent products/29 exact photographs and ordinary RUB prices',()=>{
 const raw=data(),p=projectPyaterochka(raw,query);assert.equal(p.store_code,'5413');assert.equal(p.source_items,13);assert.equal(p.items.length,13);assert.equal(p.items.reduce((n,r)=>n+r.images.length,0),29);
 assert.deepEqual(p.items.slice(0,4).map(r=>[r.id,r.price_rub]),[['3255206','99.99'],['4016081','69.99'],['2173823','79.99'],['2093081','94.99']]);assert.equal(raw.products[0].prices.cpd_promo_price,'89.99');assert.ok(p.items.every(r=>r.url===null));assert.deepEqual(p.items[0].images,raw.products[0].image_links.normal);assert.ok(!/cpd|PRIVATE/.test(JSON.stringify(p)));
});
test('all rows validated before local clamp; malformed or cross-store fields never project',()=>{
 const raw=data();while(raw.products.length<101)raw.products.push({...structuredClone(raw.products[0]),plu:1000000+raw.products.length});assert.equal(projectPyaterochka(raw,query).items.length,100);raw.products[100].prices.discount=true;assert.throws(()=>projectPyaterochka(raw,query),/PYATEROCHKA_RESPONSE_INVALID/);
 assert.throws(()=>projectPyaterochka(data(),query,'B505'),/PYATEROCHKA_RESPONSE_INVALID/);
 for(const mutate of [d=>d.products[0].plu=true,d=>d.products[1].plu=d.products[0].plu,d=>d.products[0].prices.regular='99',d=>d.products[0].image_links.normal[0]+='&token=PRIVATE']){const d=data();mutate(d);assert.throws(()=>projectPyaterochka(d,query),/PYATEROCHKA_RESPONSE_INVALID/);}
});
test('observed apex/slashed search path only; no alternate store, port, origin or query parameters',()=>{
 assert.equal(pyaterochkaPage({url:'https://5ka.ru/search/?text='+encodeURIComponent(query),incognito:false},query),true);
 for(const u of ['https://www.5ka.ru/search/?text=молоко','https://5ka.ru/search?text=молоко','https://5ka.ru:8443/search/?text=молоко','https://5ka.ru.evil.test/search/?text=молоко','https://5ka.ru/search/?text=молоко&text=молоко'])assert.equal(pyaterochkaPage({url:u,incognito:false},query),false);
 for(const u of [url+'&q='+encodeURIComponent(query),url+'&token=PRIVATE',url.replace('/5413/','/B505/'),url.replace('limit=12','limit=100'),url.replace('5d.5ka.ru','5d.5ka.ru.evil.test'),url.replace('mode=delivery','mode=pickup')])assert.equal(pyaterochkaRequest(u,query),false);
});
test('pair retains identity across body await and invalidates stale replacement/cache/HTTP refusal',()=>{
 for(const change of [p=>p.feed('Network.requestWillBeSent',event('1',1)),p=>p.feed('Network.requestServedFromCache',{requestId:'1'}),p=>p.feed('Network.responseReceivedExtraInfo',{requestId:'1',statusCode:403})]){const p=createPyaterochkaPairer({query,armedAt:9999,now:()=>11000});pair(p);const row=p.take();assert.equal(p.valid(row),true);change(p);assert.equal(p.valid(row),false);assert.equal(p.take(),null);}
 for(const field of ['fromDiskCache','fromServiceWorker','fromPrefetchCache']){const p=createPyaterochkaPairer({query,armedAt:9999,now:()=>11000});p.feed('Network.requestWillBeSent',event());p.feed('Network.responseReceived',response('1',200,{[field]:true}));p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:100});assert.equal(p.take(),null);}
});
test('arm-only capture requires fresh ordinary user events and cleans observers/lease without reload',async()=>{
 const f=fixture();let ready=false;const p=capturePyaterochka(f.api,5,query,{onReady:()=>{assert.ok(f.calls.includes('Network.enable'));ready=true;}});while(!ready)await new Promise(r=>setTimeout(r,0));assert.equal(f.calls.includes('Network.getResponseBody'),false);f.search();const s=await p;assert.equal(s.store,'pyaterochka');assert.equal(s.store_code,'5413');assert.equal(s.source_url,PYATEROCHKA_SOURCE);assert.equal(s.items.length,13);assert.ok(f.calls.includes('localcart_pyaterochka_watch'));assert.ok(f.calls.includes('localcart_pyaterochka_unwatch'));assert.equal(f.onEvent.count()+f.onDetach.count()+f.onUpdated.count(),0);
});
for(const status of [302,401,403,429])test(`ordinary response ${status} refuses without reading body or retry`,async()=>{
 const f=fixture();await assert.rejects(capturePyaterochka(f.api,5,query,{onReady:()=>{f.onEvent.fire({tabId:5},'Network.requestWillBeSent',event('1',Date.now()/1000));f.onEvent.fire({tabId:5},'Network.responseReceived',response('1',status));}}),/PYATEROCHKA_HTTP_BLOCKED/);assert.equal(f.calls.includes('Network.getResponseBody'),false);assert.equal(f.onEvent.count(),0);
});
test('refusal while body pending never publishes a previous success',async()=>{
 const f=fixture();let release;const send=f.api.debugger.sendCommand;f.api.debugger.sendCommand=async(t,m)=>m==='Network.getResponseBody'?new Promise(r=>release=r):send(t,m);
 const p=capturePyaterochka(f.api,5,query,{onReady:f.search}),check=assert.rejects(p,/PYATEROCHKA_HTTP_BLOCKED/);while(!release)await new Promise(r=>setTimeout(r,0));f.onEvent.fire({tabId:5},'Network.responseReceivedExtraInfo',{requestId:'1',statusCode:403});release({body:JSON.stringify(data()),base64Encoded:false});await check;assert.equal(f.onEvent.count(),0);
});
test('native import/receipt use independent operation names and exact original identity/TTL',async()=>{
 const id='11111111-1111-4111-8111-111111111111',s={capture_id:'22222222-2222-4222-8222-222222222222',captured_at:100,items:[{}]},calls=[];
 const api={runtime:{sendNativeMessage:async(host,q)=>{calls.push(q);return {version:1,request_id:q.request_id,imported:true,store:'pyaterochka',context_id:'home',live_verified:false,capture_id:s.capture_id,captured_at:100,valid_until:700,items:1,snapshot_sha256:'a'.repeat(64)};}}};
 await sendPyaterochka(api,s,id);await readPyaterochkaReceipt(api,s);assert.deepEqual(calls.map(q=>q.operation),['import_pyaterochka_browser_catalog','pyaterochka_browser_catalog_receipt']);assert.equal(calls[0].request_id,id);const send=api.runtime.sendNativeMessage;
 for(const changed of [{store:'perekrestok'},{valid_until:701},{live_verified:true}]){api.runtime.sendNativeMessage=async(...a)=>({...await send(...a),...changed});await assert.rejects(readPyaterochkaReceipt(api,s),/BROWSER_CATALOG_RECEIPT_UNCONFIRMED/);}
 api.runtime.sendNativeMessage=async()=>{throw Error('lost');};await assert.rejects(sendPyaterochka(api,s,id),/SESSION_SYNC_OUTCOME_UNKNOWN/);
});

test('fresh observed Pyaterochka store code is bound to the request and snapshot',async()=>{
 const observed=url.replace('/5413/','/38ZD/');
 assert.equal(pyaterochkaRequest(observed,query),true);
 const f=fixture();
 f.search=()=>{
  const request=event('changed',Date.now()/1000);request.request.url=observed;
  f.onEvent.fire({tabId:5},'Network.requestWillBeSent',request);
  f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'changed',response:{url:observed,status:200,mimeType:'application/json'}});
  f.onEvent.fire({tabId:5},'Network.loadingFinished',{requestId:'changed',encodedDataLength:1000});
 };
 const snapshot=await capturePyaterochka(f.api,5,query,{onReady:f.search,timeout:100});
 assert.equal(snapshot.store_code,'38ZD');
 assert.equal(snapshot.source_url,'https://5d.5ka.ru/api/catalog/v3/stores/38ZD/search');
 assert.equal(snapshot.items.length,13);
});

test('dynamic store requests retain narrow brand/code/query and response identity',()=>{
 const observed=url.replace('/5413/','/38ZD/');
 for(const value of ['38zd','38Z','38ZD5','38_Z','B505','%33%38ZD'])
  assert.equal(pyaterochkaRequest(url.replace('/5413/','/'+value+'/'),query),false);
 assert.equal(perekrestokRequest(observed,query),false);
 for(const fault of ['old','cache','foreign-response','foreign-origin']){
  const p=createPyaterochkaPairer({query,armedAt:9999,now:()=>11000});
  p.feed('Network.requestWillBeSent',{requestId:'changed',wallTime:fault==='old'?1:10,
   request:{url:fault==='foreign-origin'?observed.replace('5d.5ka.ru','x5m.x5.ru'):observed,method:'GET'}});
  p.feed('Network.responseReceived',{requestId:'changed',response:{url:fault==='foreign-response'?url:observed,status:200,mimeType:'application/json',fromDiskCache:fault==='cache'}});
  p.feed('Network.loadingFinished',{requestId:'changed',encodedDataLength:1000});
  assert.equal(p.take(),null,fault);
 }
});
