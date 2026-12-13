import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {createHistoryRecorder,parseJSON,decodeResponse,normalizeOrders,requestIdentity,sha256,SOURCE_URL,SOURCE_PATH} from '../extensions/wb-session-capture/browser-history.mjs';
const UUID='12345678-1234-4234-8234-123456789abc';

test('receipt can be looked up after panel reload using the saved capture code',async()=>{
 const source=(await readFile(new URL('../extensions/wb-session-capture/browser-history-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
 const controls=Object.fromEntries(['arm','account','status','receipt','capture'].map(key=>['#history-browser-'+key,{value:key==='account'?'primary':'',disabled:false}]));
 const calls=[];
 vm.runInNewContext(source,{chrome:{},document:{querySelector:key=>controls[key]},window:{addEventListener:()=>{}},
  createHistoryRecorder:()=>({receipt:async args=>{calls.push(args);return {code:'IMPORTED',capture_id:args.captureID,account:args.account,rows:1,orders:1};}})});
 assert.equal(controls['#history-browser-receipt'].disabled,true);
 controls['#history-browser-capture'].value=UUID;controls['#history-browser-capture'].oninput();
 assert.equal(controls['#history-browser-receipt'].disabled,false);
 await controls['#history-browser-receipt'].onclick();
 assert.equal(calls.length,1);assert.equal(calls[0].captureID,UUID);assert.equal(calls[0].account,'primary');
 assert.match(controls['#history-browser-status'].textContent,/Заказов: 1/);
});
const ENDPOINT='https://lavka.yandex.ru'+SOURCE_PATH;
const event=()=>{const set=new Set();return {addListener:f=>set.add(f),removeListener:f=>set.delete(f),emit:value=>{for(const f of [...set])f(value);},size:()=>set.size};};
async function fixture(t){
 let clock=Date.now()/1000;const fingerprint=await sha256(['lavka','1234567890']);
 const statuses=[],native=[],metadata=[],statusListeners=new Set();let getContents=0,receiptStored=null;
 const tab={id:7,windowId:3,incognito:true,url:SOURCE_URL};
 const api={extension:{inIncognitoContext:true},devtools:{inspectedWindow:{tabId:7},network:{onRequestFinished:event(),onNavigated:event()}},
  runtime:{sendMessage:async message=>{metadata.push(message);return {...tab};},sendNativeMessage:async(host,message)=>{
   native.push(structuredClone(message));
   if(message.operation==='history_browser_prepare')return {version:1,request_id:message.request_id,store:'lavka',account:message.account,
    nonce:UUID,session_sha256:'a'.repeat(64),buyer_fingerprint:fingerprint,prepared_at:clock-0.01,valid_until:clock+119.99,
    live_verified:false,authenticated_verified:false};
   if(message.operation==='history_browser_import')receiptStored={version:1,request_id:message.request_id,store:'lavka',account:message.snapshot.account,
    capture_id:message.snapshot.capture_id,snapshot_sha256:'b'.repeat(64),rows:message.snapshot.rows.length,orders:message.snapshot.orders,
    source:'browser_export',imported:true,live_verified:false,authenticated_verified:false};
   if(message.operation==='history_browser_receipt')return receiptStored?{...receiptStored,request_id:message.request_id}:{error:'BROWSER_HISTORY_RECEIPT_NOT_FOUND'};
   return receiptStored;
  }}};
 const recorder=createHistoryRecorder(api,{now:()=>clock,onStatus:s=>{
  statuses.push(s);for(const listener of statusListeners)listener(s);
 }});t.after(()=>recorder.dispose());
 const body={orders:[{orderId:'order-1',calculation:{currencyCode:'RUB',items:[
  {productId:'item-1',name:'Молоко',count:2,cost:'150.00',imageUrl:'https://unrelated.test/private'}]},
  address:'PRIVATE_ADDRESS',createdAt:'2026-11-03T00:00:00Z',status:'received'}],tabs:{private:'PRIVATE_ADDRESS'}};
 function entry({uid='1234567890',response=JSON.stringify(body),encoding='',started=clock+0.001,requestBody}={}){
  return {startedDateTime:new Date(started*1000).toISOString(),request:{method:'POST',url:ENDPOINT,
   headers:[{name:'Authorization',value:'SECRET_HEADER'}],postData:{mimeType:'application/json',text:JSON.stringify(requestBody??{
    range:{count:21},userIdentity:{yandexUid:uid,boundYandexUids:[]},includeServiceMetadata:false})}},
   response:{status:200,content:{mimeType:'application/json',size:response.length}},getContent:callback=>{getContents++;callback(response,encoding);}};
 }
 async function wait(code){
  const found=statuses.find(s=>s.code===code);if(found)return found;
  let listener,timer;
  try{return await new Promise((resolve,reject)=>{
   listener=status=>{if(status.code===code)resolve(status);};statusListeners.add(listener);
   timer=setTimeout(()=>reject(new assert.AssertionError({message:`missing fixed status ${code}; saw ${statuses.map(s=>s.code)}`})),1000);
  });}finally{clearTimeout(timer);statusListeners.delete(listener);}
 }
 return {api,recorder,statuses,native,metadata,tab,body,entry,wait,clock:()=>clock,setClock:n=>{clock=n;},getContents:()=>getContents};
}

test('explicit arm binds nonce, tab and buyer then imports normalized fresh history once',async t=>{
 const m=await fixture(t),armed=await m.recorder.arm();assert.equal(armed.code,'ARMED');
 m.api.devtools.network.onRequestFinished.emit(m.entry());const result=await m.wait('IMPORTED');
 assert.equal(result.orders,1);assert.equal(result.rows,1);
 const imports=m.native.filter(m=>m.operation==='history_browser_import');assert.equal(imports.length,1);
 const s=imports[0].snapshot;assert.equal(s.source_url,SOURCE_URL);assert.equal(s.source_path,SOURCE_PATH);
 assert.equal(s.nonce,UUID);assert.equal(s.session_sha256,'a'.repeat(64));
 assert.equal(s.rows[0].line_id,`0:${(await sha256('item-1')).slice(0,32)}`);
 assert.deepEqual(s.rows[0],{order_id:'order-1',line_id:s.rows[0].line_id,product_id:'item-1',title:'Молоко',quantity:'2',
  paid_minor:null,currency:'RUB',status:'unknown',occurred_at:null,date_kind:'unknown'});
 for(const forbidden of ['PRIVATE_ADDRESS','SECRET_HEADER','yandexUid','imageUrl','cost'])assert.ok(!JSON.stringify(imports).includes(forbidden));
 assert.ok(!JSON.stringify(imports).includes('1234567890'));
 assert.deepEqual(m.metadata[0],{operation:'lavka_history_tab',tabId:7});
 m.api.devtools.network.onRequestFinished.emit(m.entry());await new Promise(resolve=>setImmediate(resolve));assert.equal(imports.length,1);
});

test('request must start after arm and stay fresh before getContent',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry({started:m.clock()-1}));
 await m.wait('BROWSER_HISTORY_CAPTURE_EXPIRED');assert.equal(m.getContents(),0);assert.equal(m.native.length,1);
});

test('expired content callback never transmits a snapshot',async t=>{
 const m=await fixture(t);await m.recorder.arm();const e=m.entry();let deliver;
 e.getContent=cb=>{deliver=cb;};m.api.devtools.network.onRequestFinished.emit(e);
 for(let i=0;i<1000&&!deliver;i++)await new Promise(resolve=>setImmediate(resolve));assert.ok(deliver);
 m.setClock(m.clock()+121);deliver(JSON.stringify(m.body),'');await m.wait('BROWSER_HISTORY_CAPTURE_EXPIRED');
 assert.equal(m.native.length,1);
});

test('buyer fingerprint mismatch prevents reading response body',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry({uid:'999999'}));
 await m.wait('BROWSER_HISTORY_IDENTITY_MISMATCH');assert.equal(m.getContents(),0);assert.equal(m.native.length,1);
});

test('navigation away and back invalidates the capture before body transmission',async t=>{
 const m=await fixture(t);await m.recorder.arm();let callback;const e=m.entry();e.getContent=cb=>{callback=cb;};
 m.api.devtools.network.onRequestFinished.emit(e);
 for(let i=0;i<1000&&!callback;i++)await new Promise(resolve=>setImmediate(resolve));assert.ok(callback);
 m.api.devtools.network.onNavigated.emit('https://lavka.yandex.ru/');m.api.devtools.network.onNavigated.emit(SOURCE_URL);
 callback(JSON.stringify(m.body),'');await m.wait('TAB_CHANGED');assert.equal(m.native.length,1);
});

test('changed metadata after content prevents import even without navigation event',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.tab.windowId=4;
 m.api.devtools.network.onRequestFinished.emit(m.entry());await m.wait('TAB_CHANGED');assert.equal(m.native.length,1);
});

test('unrelated URLs are ignored and exact endpoint rejects non-JSON, failures or broad bodies',async t=>{
 const m=await fixture(t);await m.recorder.arm();const unrelated=m.entry();unrelated.request.url=ENDPOINT+'?account=1';
 m.api.devtools.network.onRequestFinished.emit(unrelated);assert.equal(m.getContents(),0);assert.equal(m.recorder.status().code,'ARMED');
 const wrong=m.entry();wrong.response.status=403;m.api.devtools.network.onRequestFinished.emit(wrong);
 await m.wait('BROWSER_HISTORY_REQUEST_INVALID');assert.equal(m.getContents(),0);
});

test('fixed request contract rejects SSO identities, mutations, duplicate keys and unsafe numeric UID',()=>{
 for(const userIdentity of [{yandexUid:'123',boundYandexUids:['456']},{yandexUid:9007199254740992,boundYandexUids:[]}]){
  const e={request:{method:'POST',url:ENDPOINT,postData:{mimeType:'application/json',text:JSON.stringify({range:{count:2},userIdentity,includeServiceMetadata:false})}},
   response:{status:200,content:{mimeType:'application/json'}}};assert.throws(()=>requestIdentity(e),/BROWSER_HISTORY_REQUEST_INVALID/);
 }
 assert.throws(()=>parseJSON('{"orders":[],"orders":[]}'),/BROWSER_HISTORY_RESPONSE_INVALID/);
 assert.throws(()=>parseJSON('{"orders":[{"orderId":"one","orderId":"two"}]}'),/BROWSER_HISTORY_RESPONSE_INVALID/);
});

test('base64 is bounded, canonical and strict UTF-8',()=>{
 const value='{"orders":[]}';assert.equal(decodeResponse(btoa(value),'base64'),value);
 for(const value of ['Zh==','***=','abc','/w=='])assert.throws(()=>decodeResponse(value,'base64'),/BROWSER_HISTORY_RESPONSE_INVALID/);
 assert.throws(()=>decodeResponse('x','gzip'),/BROWSER_HISTORY_RESPONSE_INVALID/);
 assert.throws(()=>parseJSON('1e999'),/BROWSER_HISTORY_RESPONSE_INVALID/);
});

test('normalization preserves uncertainty, rejects duplicate identities and bounds all rows',async()=>{
 const order={orderId:'one',calculation:{currencyCode:'RUB',items:[{productId:'two',name:'Example',count:true}]}};
 assert.equal((await normalizeOrders({orders:[order]},21)).rows[0].quantity,null);
 await assert.rejects(normalizeOrders({orders:[order,order]},21),/BROWSER_HISTORY_RESPONSE_INVALID/);
 await assert.rejects(normalizeOrders({orders:[{...order,calculation:{currencyCode:'USD',items:order.calculation.items}}]},21),/BROWSER_HISTORY_RESPONSE_INVALID/);
 await assert.rejects(normalizeOrders({orders:[{...order,calculation:{currencyCode:'RUB',items:[]}}]},21),/BROWSER_HISTORY_RESPONSE_INVALID/);
 assert.deepEqual(await normalizeOrders({orders:[]},21),{orders:0,rows:[]});
});

test('observed product namespace colon is preserved and hashed without relaxing order IDs',async()=>{
 const productId='namespace_01:product-0123456789abcdef0123456';
 const order={orderId:'order-1',calculation:{currencyCode:'RUB',items:[{productId,name:'Продукт',count:2}]}};
 const result=await normalizeOrders({orders:[order]},20);
 assert.equal(result.rows.length,1);assert.equal(result.rows[0].product_id,productId);
 assert.equal(result.rows[0].line_id,`0:${(await sha256(productId)).slice(0,32)}`);
 await assert.rejects(normalizeOrders({orders:[{...order,orderId:'namespace:order'}]},20),/BROWSER_HISTORY_RESPONSE_INVALID/);
 for(const invalid of ['namespace:',':product','one:two:three','https://example.test/product','one/two','one\\two','one:two?token=x','a'.repeat(129)]){
  await assert.rejects(normalizeOrders({orders:[{...order,calculation:{currencyCode:'RUB',items:[{productId:invalid,name:'Продукт',count:2}]}}]},20),/BROWSER_HISTORY_RESPONSE_INVALID/);
 }
});

test('unknown import reply cannot resend; separate receipt lookup reconciles the same capture',async t=>{
 const m=await fixture(t),send=m.api.runtime.sendNativeMessage;
 m.api.runtime.sendNativeMessage=async(h,r)=>{const result=await send(h,r);if(r.operation==='history_browser_import')throw Error('SECRET');return result;};
 const armed=await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry());
 const unknown=await m.wait('SESSION_SYNC_OUTCOME_UNKNOWN');assert.equal(unknown.capture_id,armed.capture_id);
 await assert.rejects(m.recorder.arm(),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal(m.native.filter(x=>x.operation==='history_browser_import').length,1);
 const confirmed=await m.recorder.receipt({account:'primary',captureID:armed.capture_id});assert.equal(confirmed.code,'IMPORTED');
 assert.equal(m.native.filter(x=>x.operation==='history_browser_receipt').length,1);assert.ok(!JSON.stringify(m.statuses).includes('SECRET'));
});

test('normal context and wrong history page never prepare an import',async t=>{
 const m=await fixture(t);m.api.extension.inIncognitoContext=false;await assert.rejects(m.recorder.arm(),/INCOGNITO_REQUIRED/);
 assert.equal(m.native.length,0);m.api.extension.inIncognitoContext=true;m.tab.url=SOURCE_URL+'?page=2';
 await assert.rejects(m.recorder.arm(),/BROWSER_HISTORY_PAGE_REQUIRED/);assert.equal(m.native.length,0);
});

test('expiry rechecked after final metadata before native dispatch',async t=>{
 const m=await fixture(t),meta=m.api.runtime.sendMessage;await m.recorder.arm();
 m.api.runtime.sendMessage=async request=>{const result=await meta(request);m.setClock(m.clock()+121);return result;};
 m.api.devtools.network.onRequestFinished.emit(m.entry());await m.wait('BROWSER_HISTORY_CAPTURE_EXPIRED');assert.equal(m.native.length,1);
});

test('concurrent network events produce one import and first-party data only',async t=>{
 const m=await fixture(t);await m.recorder.arm();
 m.api.devtools.network.onRequestFinished.emit(m.entry());m.api.devtools.network.onRequestFinished.emit(m.entry());
 await m.wait('IMPORTED');assert.equal(m.getContents(),1);assert.equal(m.native.filter(x=>x.operation==='history_browser_import').length,1);
 assert.equal(m.api.devtools.network.onRequestFinished.size(),0);assert.equal(m.api.devtools.network.onNavigated.size(),0);
});

test('duplicate response keys or oversized response metadata refuse without native import',async t=>{
 const m=await fixture(t);await m.recorder.arm();
 m.api.devtools.network.onRequestFinished.emit(m.entry({response:'{"orders":[],"orders":[]}'}));
 await m.wait('BROWSER_HISTORY_RESPONSE_INVALID');assert.equal(m.native.length,1);
 await m.recorder.arm();const e=m.entry();e.response.content.size=3*1024*1024;
 m.api.devtools.network.onRequestFinished.emit(e);await new Promise(resolve=>setImmediate(resolve));
 assert.equal(m.recorder.status().code,'BROWSER_HISTORY_RESPONSE_INVALID');assert.equal(m.getContents(),1);
});

test('a cancelled old callback cannot overwrite a newly armed capture',async t=>{
 const m=await fixture(t);const first=await m.recorder.arm();let callback;
 const e=m.entry();e.getContent=cb=>{callback=cb;};m.api.devtools.network.onRequestFinished.emit(e);
 for(let i=0;i<1000&&!callback;i++)await new Promise(resolve=>setImmediate(resolve));assert.ok(callback);
 const second=await m.recorder.arm();assert.notEqual(second.capture_id,first.capture_id);
 callback(JSON.stringify(m.body),'');await new Promise(resolve=>setImmediate(resolve));
 assert.equal(m.statuses.at(-1).capture_id,second.capture_id);assert.equal(m.statuses.at(-1).code,'ARMED');
 assert.equal(m.native.filter(x=>x.operation==='history_browser_import').length,0);
});
