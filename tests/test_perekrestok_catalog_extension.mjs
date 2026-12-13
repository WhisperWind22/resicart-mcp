import test from 'node:test';
import assert from 'node:assert/strict';
import {projectPerekrestok,perekrestokRequest,perekrestokImageURL,createPerekrestokPairer,perekrestokPage,capturePerekrestok,sendPerekrestok,readPerekrestokReceipt,PEREKRESTOK_SOURCE} from '../extensions/wb-session-capture/perekrestok-catalog.mjs';
const query='молоко',image='https://catalog-images.x5static.net/product/1801489-main/800x800.jpeg',requestURL=PEREKRESTOK_SOURCE+'?mode=delivery&include_restrict=true&q='+encodeURIComponent(query)+'&limit=12';
const uuid='11111111-1111-4111-8111-111111111111',captureID='22222222-2222-4222-8222-222222222222';
function data(n=1){return {products:Array.from({length:n},(_,i)=>({plu:4358516+i,name:'Молоко',prices:{regular:'154.99',discount:'139.99'},image_links:{normal:[image]},rating:{rating_average:4.96},stock_limit:'82.00',is_available:true,privateCustomer:'PRIVATE_CUSTOMER'})),search_query_id:'PRIVATE_SESSION'};}
const request=(extra={})=>({requestId:'1',wallTime:10,request:{url:requestURL,method:'GET',get headers(){throw Error('credentials read');},get postData(){throw Error('body read');}},...extra});
function paired(p){p.feed('Network.requestWillBeSent',request());p.feed('Network.responseReceived',{requestId:'1',response:{url:requestURL,status:200,mimeType:'application/json'}});p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:1000});}
const pairer=()=>createPerekrestokPairer({query,armedAt:9999,now:()=>11000});
test('public product projection uses PLU and decimal RUB, keeps original images, omits unobserved canonical URL/private fields',()=>{
 const d=data(13);d.products[0].image_links.normal=[image+'?updated_at=2025-12-29T12:20:44.643Z'];const p=projectPerekrestok(d,query);assert.equal(p.items.length,13);assert.equal(p.source_items,13);assert.equal(p.store_code,'B505');assert.deepEqual(p.items[0],{id:'4358516',name:'Молоко',url:null,price_rub:'139.99',images:d.products[0].image_links.normal});assert.ok(!/PRIVATE_|rating|stock|available/.test(JSON.stringify(p)));
 d.products[0].prices.discount=null;assert.equal(projectPerekrestok(d,query).items[0].price_rub,'154.99');
});
test('clamp100 validates all source rows, rejects duplicates/wrong types/unsafe media and prices',()=>{
 assert.equal(projectPerekrestok(data(101),query).items.length,100);
 for(const mutate of [d=>d.products[100].prices.regular=true,d=>d.products[100].plu=d.products[0].plu,d=>d.products[100].prices.discount='1.00x',d=>d.products[0].plu=0,d=>d.products[0].name='token\x00',d=>d.products[0].image_links.normal=[image+'?token=PRIVATE'],d=>d.products[0].image_links.normal=[image,image],d=>d.products[0].image_links.normal=[image.replace('800x800','320x320')]]){const d=data(101);mutate(d);assert.throws(()=>projectPerekrestok(d,query),/PEREKRESTOK_RESPONSE_INVALID/);}
 assert.throws(()=>projectPerekrestok(data(),query,'OTHER'),/PEREKRESTOK_RESPONSE_INVALID/);
});
test('GET scope binds exact store/query/observed filter set without reading headers',()=>{
 assert.equal(perekrestokRequest(requestURL,query),true);
 for(const u of [requestURL+'&q='+encodeURIComponent(query),requestURL+'&token=PRIVATE',requestURL.replace('B505','OTHER'),requestURL.replace('limit=12','limit=100'),requestURL.replace('mode=delivery','mode=pickup'),requestURL.replace('x5m.x5.ru','x5m.x5.ru.evil.test'),requestURL+'#fragment',requestURL.replace('https://','https://user:password@')])assert.equal(perekrestokRequest(u,query),false);
 assert.equal(perekrestokRequest(requestURL,'хлеб'),false);
});
test('image URL has no arbitrary domain/path/query or credentials',()=>{
 assert.equal(perekrestokImageURL(image),image);
 for(const u of [image.replace('x5static.net','x5static.net.evil.test'),image+'?updated_at=SECRET',image+'#secret',image.replace('https://','https://a:b@'),image.replace('main','icon'),image.replace('1801489','../account')])assert.throws(()=>perekrestokImageURL(u));
});
test('normal exact-query search page only',()=>{
 for(const origin of ['https://perekrestok.ru','https://www.perekrestok.ru'])assert.equal(perekrestokPage({url:origin+'/search?text='+encodeURIComponent(query),incognito:false},query),true);
 for(const origin of ['https://perekrestok.ru:8443','https://www.perekrestok.ru:8443','https://foo.perekrestok.ru','https://www.perekrestok.ru.evil.test','http://www.perekrestok.ru'])assert.equal(perekrestokPage({url:origin+'/search?text='+encodeURIComponent(query),incognito:false},query),false);
 for(const tab of [{url:'https://perekrestok.ru/search?text=молоко',incognito:true},{url:'https://perekrestok.ru/search?text=хлеб',incognito:false},{url:'https://perekrestok.ru/search?text=молоко&text=молоко',incognito:false},{url:'https://perekrestok.ru/account',incognito:false}])assert.equal(perekrestokPage(tab,query),false);
});
test('pair consumes once and retains request identity for in-flight validity',()=>{
 const p=pairer();paired(p);const row=p.take();assert.equal(row.id,'1');assert.equal(row.captured_at,10);assert.equal(p.valid(row),true);assert.equal(p.take(),null);p.feed('Network.loadingFailed',{requestId:'1'});assert.equal(p.valid(row),false);
});
test('same request ID replacement clears old completed pair before validating stale or unrelated new input',()=>{
 for(const replacement of [request({wallTime:1}),request({request:{url:'https://x5m.x5.ru/account',method:'GET',get headers(){throw Error('private');}}})]){const p=pairer();paired(p);p.feed('Network.requestWillBeSent',replacement);assert.equal(p.take(),null);}
 const p=pairer();paired(p);const row=p.take();p.feed('Network.requestWillBeSent',request());assert.equal(p.valid(row),false);
});
for(const field of ['fromDiskCache','fromServiceWorker','fromPrefetchCache'])test(`cache ${field} cannot become fresh`,()=>{
 const p=pairer();p.feed('Network.requestWillBeSent',request());p.feed('Network.responseReceived',{requestId:'1',response:{url:requestURL,status:200,mimeType:'application/json',[field]:true}});p.feed('Network.loadingFinished',{requestId:'1',encodedDataLength:100});assert.equal(p.take(),null);
});
test('unrelated request metadata is never read and stale/cached/redirected/HTML/refused responses stop',()=>{
 const p=pairer();p.feed('Network.requestWillBeSent',{requestId:'other',request:{url:'https://x5m.x5.ru/account',method:'GET',get headers(){throw Error('private');},get postData(){throw Error('private');}}});assert.equal(p.take(),null);
 for(const status of [302,401,403,429,500]){const p=pairer();p.feed('Network.requestWillBeSent',request());p.feed('Network.responseReceived',{requestId:'1',response:{url:requestURL,status,mimeType:'text/html'}});assert.equal(p.refusal,'PEREKRESTOK_HTTP_BLOCKED');assert.equal(p.take(),null);}
 const h=pairer();h.feed('Network.requestWillBeSent',request());h.feed('Network.responseReceived',{requestId:'1',response:{url:requestURL,status:200,mimeType:'text/html'}});assert.equal(h.refusal,'PEREKRESTOK_RESPONSE_INVALID');
 const stale=pairer();stale.feed('Network.requestWillBeSent',request({wallTime:1}));assert.equal(stale.take(),null);
 const redirect=pairer();redirect.feed('Network.requestWillBeSent',request({redirectResponse:{status:302}}));assert.equal(redirect.refusal,'PEREKRESTOK_HTTP_BLOCKED');
});
const emitter=()=>{const listeners=new Set();return {addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f),fire:(...a)=>{for(const f of listeners)f(...a);},count:()=>listeners.size};};
function fixture(){
 const onEvent=emitter(),onDetach=emitter(),onUpdated=emitter(),calls=[];
 const tab={id:5,windowId:2,incognito:false,url:'https://perekrestok.ru/search?text='+encodeURIComponent(query)};
 const f={tab,calls,onEvent,onDetach,onUpdated,onEnable:()=>{queueMicrotask(()=>{onEvent.fire({tabId:5},'Network.requestWillBeSent',request({wallTime:Date.now()/1000}));onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'1',response:{url:requestURL,status:200,mimeType:'application/json'}});onEvent.fire({tabId:5},'Network.loadingFinished',{requestId:'1',encodedDataLength:1000});});}};
 f.api={extension:{inIncognitoContext:false},tabs:{get:async()=>({...tab}),getCurrent:async()=>({id:99,windowId:2,incognito:false}),onUpdated,reload:async()=>{calls.push('reload');throw Error('programmatic merchant reload forbidden');}},debugger:{onEvent,onDetach,attach:async()=>{calls.push('attach');},detach:async()=>{calls.push('detach');},sendCommand:async(t,m)=>{calls.push(m);if(m==='Network.enable')f.onEnable();return m==='Network.getResponseBody'?{body:JSON.stringify(data()),base64Encoded:false}:{};}},runtime:{sendMessage:async q=>{calls.push(q.operation);return {ok:true};}}};return f;
}
test('arms only without programmatic reload, normal-profile public snapshot, original capture time and cleanup',async()=>{
 const f=fixture(),s=await capturePerekrestok(f.api,5,query);assert.equal(s.source_method,'GET');assert.equal(s.store_code,'B505');assert.equal(s.source_items,1);assert.equal(s.items[0].url,null);assert.equal(s.incognito,false);assert.equal(s.source_kind,'browser_network_projection');assert.equal(f.calls.filter(x=>x==='reload').length,0);assert.equal(f.calls.filter(x=>x==='detach').length,1);assert.equal(f.onEvent.count()+f.onDetach.count()+f.onUpdated.count(),0);assert.ok(f.calls.includes('localcart_perekrestok_unwatch'));
});
test('www normal-profile search captures using the same finite backend contract',async()=>{
 const f=fixture();f.tab.url='https://www.perekrestok.ru/search?text='+encodeURIComponent(query);const s=await capturePerekrestok(f.api,5,query);assert.equal(s.store,'perekrestok');assert.equal(s.store_code,'B505');assert.equal(f.calls.filter(x=>x==='reload').length,0);
});
test('HTTP refusal before body read stops without retry',async()=>{
 const f=fixture();f.onEnable=()=>{f.onEvent.fire({tabId:5},'Network.requestWillBeSent',request({wallTime:Date.now()/1000}));f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'1',response:{url:requestURL,status:403,mimeType:'text/html'}});};await assert.rejects(capturePerekrestok(f.api,5,query),/PEREKRESTOK_HTTP_BLOCKED/);assert.ok(!f.calls.includes('Network.getResponseBody'));assert.equal(f.calls.filter(x=>x==='reload').length,0);assert.ok(f.calls.includes('detach'));
});
for(const how of ['new request refused','same ID extra response refused','same ID replaced','memory cached'])test('in-flight body cannot publish after '+how,async()=>{
 const f=fixture(),send=f.api.debugger.sendCommand;let releaseBody;
 f.api.debugger.sendCommand=async(t,m,...args)=>m==='Network.getResponseBody'?new Promise(resolve=>{releaseBody=resolve;}):send(t,m,...args);
 const capture=capturePerekrestok(f.api,5,query),assertion=assert.rejects(capture,/PEREKRESTOK_(HTTP_BLOCKED|RESPONSE_INVALID)/);
 while(!releaseBody)await new Promise(r=>setTimeout(r,0));
 if(how==='new request refused'){f.onEvent.fire({tabId:5},'Network.requestWillBeSent',request({requestId:'2',wallTime:Date.now()/1000}));f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'2',response:{url:requestURL,status:403,mimeType:'text/html'}});}
 if(how==='same ID extra response refused')f.onEvent.fire({tabId:5},'Network.responseReceivedExtraInfo',{requestId:'1',statusCode:403});
 if(how==='same ID replaced')f.onEvent.fire({tabId:5},'Network.requestWillBeSent',request({wallTime:1}));
 if(how==='memory cached')f.onEvent.fire({tabId:5},'Network.requestServedFromCache',{requestId:'1'});
 releaseBody({body:JSON.stringify(data()),base64Encoded:false});await assertion;assert.equal(f.calls.filter(x=>x==='reload').length,0);assert.ok(f.calls.includes('detach'));assert.equal(f.onEvent.count(),0);
});
test('late attach cancellation and changed query after body clean up safely',async()=>{
 const f=fixture(),c=new AbortController();let attached;f.api.debugger.attach=()=>new Promise(r=>attached=r);const p=capturePerekrestok(f.api,5,query,{signal:c.signal});while(!attached)await new Promise(r=>setTimeout(r,0));c.abort();await assert.rejects(p,/CANCELLED/);attached();await new Promise(r=>setTimeout(r,0));assert.ok(f.calls.includes('detach'));assert.equal(f.onEvent.count(),0);
 const g=fixture(),send=g.api.debugger.sendCommand;g.api.debugger.sendCommand=async(t,m)=>{const r=await send(t,m);if(m==='Network.getResponseBody')g.tab.url='https://perekrestok.ru/search?text=хлеб';return r;};await assert.rejects(capturePerekrestok(g.api,5,query),/TAB_CHANGED/);
});
test('native loss is unknown; exact receipt cannot extend capture TTL or change identity',async()=>{
 const s={capture_id:captureID,captured_at:100,items:[{}]},api={runtime:{sendNativeMessage:async()=>{throw Error('lost');}}};await assert.rejects(sendPerekrestok(api,s,uuid),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 api.runtime.sendNativeMessage=async(host,q)=>({version:1,request_id:q.request_id,imported:true,store:'perekrestok',context_id:'home',live_verified:false,capture_id:captureID,captured_at:100,valid_until:700,items:1,snapshot_sha256:'a'.repeat(64)});assert.equal((await readPerekrestokReceipt(api,s)).valid_until,700);const call=api.runtime.sendNativeMessage;
 for(const changed of [{valid_until:701},{store:'samokat'},{capture_id:uuid},{context_id:'other'},{live_verified:true}]){api.runtime.sendNativeMessage=async(...a)=>({...await call(...a),...changed});await assert.rejects(readPerekrestokReceipt(api,s),/BROWSER_CATALOG_RECEIPT_UNCONFIRMED/);}
});

test('ready notification follows Network.enable and user action supplies the only merchant request',async()=>{
 const f=fixture();f.onEnable=()=>{};let ready=false;const promise=capturePerekrestok(f.api,5,query,{onReady:()=>{assert.ok(f.calls.includes('Network.enable'));ready=true;}});while(!ready)await new Promise(r=>setTimeout(r,0));assert.equal(f.calls.includes('reload'),false);assert.equal(f.calls.includes('Network.getResponseBody'),false);
 f.onEvent.fire({tabId:5},'Network.requestWillBeSent',request({wallTime:Date.now()/1000}));f.onEvent.fire({tabId:5},'Network.responseReceived',{requestId:'1',response:{url:requestURL,status:200,mimeType:'application/json'}});f.onEvent.fire({tabId:5},'Network.loadingFinished',{requestId:'1',encodedDataLength:1000});const snapshot=await promise;assert.equal(snapshot.items.length,1);assert.equal(f.calls.includes('reload'),false);
});
