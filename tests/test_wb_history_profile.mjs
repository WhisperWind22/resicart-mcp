import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {createWBHistoryRecorder,requestIdentity,normalizePurchases,projectBuyer,sha256,snapshotDigest,ENDPOINT,SOURCE_URL} from '../extensions/wb-session-capture/wb-history.mjs';
const UUID='12345678-1234-4234-8234-123456789abc';
const event=()=>{const listeners=new Set();return {addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f),emit:v=>{for(const f of [...listeners])f(v);},size:()=>listeners.size};};
const jwt=payload=>'e30.'+Buffer.from(typeof payload==='string'?payload:JSON.stringify(payload)).toString('base64url')+'.c2ln';
const item=()=>({OrderId:'order-1',Rid:'rid-1',NmId:123,GoodsName:'Example',BrandName:'Unused',CurrencyCode:643,Status:32});
const body=items=>({data:{purchases:{data:{Items:items??[item()]}}}});
async function fixture(t){
 let clock=1793700000.25,uid='12345',origin=1793699000123.25,receiptStored=null;
 const fingerprint=await sha256(['wildberries',uid]),native=[],statuses=[],metadata=[],projections=[],statusListeners=new Set();
 const tab={id:7,windowId:3,incognito:false,url:SOURCE_URL};let contents=0;
 const api={extension:{inIncognitoContext:false},devtools:{network:{onNavigated:event(),onRequestFinished:event()},inspectedWindow:{tabId:7,
  eval:(source,callback)=>{projections.push(source);callback({uid,source_url:tab.url,document_time_origin_ms:origin});}}},
  runtime:{sendMessage:async message=>{metadata.push(message);return {...tab};},sendNativeMessage:async(host,q)=>{
   native.push(structuredClone(q));
   if(q.operation==='history_browser_bind')return {version:1,request_id:q.request_id,store:'wildberries',account:q.account,buyer_fingerprint:q.buyer_fingerprint,
    config_revision:'c'.repeat(64),bound:true,live_verified:false,authenticated_verified:false};
   if(q.operation==='history_browser_prepare')return {version:1,request_id:q.request_id,store:'wildberries',account:q.account,
    nonce:UUID,session_sha256:'a'.repeat(64),buyer_fingerprint:fingerprint,config_revision:'c'.repeat(64),prepared_at:clock+1.2,valid_until:clock+121.2,
    live_verified:false,authenticated_verified:false,snapshot_version:7,browser_source:'profile'};
   if(q.operation==='history_browser_import'){
    const s=q.snapshot;receiptStored={version:1,request_id:q.request_id,store:'wildberries',account:s.account,capture_id:s.capture_id,
     snapshot_sha256:await snapshotDigest(s),rows:s.rows.length,orders:s.orders,source:'browser_export',imported:true,live_verified:false,authenticated_verified:false,
     snapshot_version:s.version,browser_source:'profile',unknown_order_lines:s.unknown_order_lines,captured_at:s.captured_at,source_kind:s.source_kind,source_requested_at:s.source_requested_at,
     document_time_origin_ms:s.document_time_origin_ms,config_revision:s.config_revision};return receiptStored;
   }
   if(q.operation==='history_browser_receipt')return receiptStored?{...receiptStored,request_id:q.request_id}:{error:'BROWSER_HISTORY_RECEIPT_NOT_FOUND'};
  }}};
 const recorder=createWBHistoryRecorder(api,{now:()=>clock,onStatus:r=>{
  statuses.push(r);for(const listener of statusListeners)listener(r);
 }});t.after(()=>recorder.dispose());
 const entry=({user='12345',response=JSON.stringify(body()),started=clock+0.001,url=ENDPOINT+'?limit=100&status=0',status=200}={})=>({
  startedDateTime:new Date(started*1000).toISOString(),request:{method:'GET',url,headers:[{name:'Authorization',value:'Bearer '+jwt({user})}]},
  response:{status,content:{mimeType:'application/json',size:response.length}},getContent:callback=>{contents++;callback(response,'');}});
 async function wait(code,since=0){
  const found=statuses.slice(since).find(s=>s.code===code);if(found)return found;
  let listener,timer;
  try{return await new Promise((resolve,reject)=>{
   listener=status=>{if(status.code===code)resolve(status);};statusListeners.add(listener);
   timer=setTimeout(()=>reject(new assert.AssertionError({message:'Missing fixed status '+code+'; got '+statuses.slice(since).map(s=>s.code)})),1000);
  });}finally{clearTimeout(timer);statusListeners.delete(listener);}
 }
 return {api,recorder,native,statuses,tab,metadata,projections,entry,wait,contents:()=>contents,uid:value=>{uid=value;},origin:value=>{origin=value;},clock:()=>clock,setClock:value=>{clock=value;}};
}

const profile={account:'primary',browserSource:'profile'};
test('v7 explicit normal profile bind/arm/import/receipt never exports JWT or UID',async t=>{
 const f=await fixture(t);assert.equal((await f.recorder.bind(profile)).code,'BOUND');assert.equal((await f.recorder.arm(profile)).code,'ARMED');f.api.devtools.network.onRequestFinished.emit(f.entry());await f.wait('IMPORTED');
 const q=f.native.find(x=>x.operation==='history_browser_prepare'),s=f.native.find(x=>x.operation==='history_browser_import').snapshot;
 assert.equal(q.snapshot_version,7);assert.equal(q.browser_source,'profile');assert.equal(s.version,7);assert.equal(s.incognito,false);assert.equal(s.browser_source,'profile');assert.equal(s.source_kind,'wb_purchases');assert.equal(s.unknown_order_lines,0);
 assert(f.metadata.every(m=>m.operation==='wb_history_profile_tab'));for(const x of ['Bearer','Authorization','"12345"'])assert(!JSON.stringify(f.native).includes(x));
 const r=await f.recorder.receipt({...profile,captureID:s.capture_id});assert.equal(r.snapshot_version,7);assert.equal(r.browser_source,'profile');assert.equal(r.snapshot_sha256,await snapshotDigest(s));
});
test('WB normal profile never implicitly opts in',async t=>{const f=await fixture(t);for(const method of ['bind','arm','receipt'])await assert.rejects(f.recorder[method]({captureID:UUID}),/INCOGNITO_REQUIRED/);assert.equal(f.native.length,0);});
for(const change of [r=>r.snapshot_version=4,r=>delete r.browser_source,r=>r.browser_source='incognito',r=>r.config_revision='bad'])test('v7 strict prepare source/version/config agreement',async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(...a)=>{const r=await send(...a);change(r);return r;};await assert.rejects(f.recorder.arm(profile),/BROWSER_HISTORY_PREPARE_FAILED/);assert.equal(f.native.length,1);});
for(const [name,change,code]of [
 ['prearmed source',f=>f.entry({started:f.clock()-0.001}),'BROWSER_HISTORY_CAPTURE_EXPIRED'],
 ['wrong JWT buyer',f=>f.entry({user:'999'}),'BROWSER_HISTORY_IDENTITY_MISMATCH'],
 ['extra endpoint query',f=>f.entry({url:ENDPOINT+'?cookie=x'}),'BROWSER_HISTORY_REQUEST_INVALID'],
 ['HTTP403',f=>f.entry({status:403}),'BROWSER_HISTORY_REQUEST_INVALID'],
])test('v7 '+name+' never imports',async t=>{const f=await fixture(t);await f.recorder.arm(profile);f.api.devtools.network.onRequestFinished.emit(change(f));await f.wait(code);assert.notEqual(f.recorder.status().code,'IMPORTED');assert.equal(f.native.length,1);});
test('v7 navigation while delayed response body waits prevents import',async t=>{
 const f=await fixture(t);await f.recorder.arm(profile);let cb,timer;const e=f.entry();
 const requested=new Promise((resolve,reject)=>{
  timer=setTimeout(()=>reject(new assert.AssertionError({message:'Missing getContent invocation'})),1000);
  e.getContent=callback=>{cb=callback;resolve();};
 });
 try{f.api.devtools.network.onRequestFinished.emit(e);await requested;}finally{clearTimeout(timer);}assert(cb);
 f.api.devtools.network.onNavigated.emit(SOURCE_URL);const afterNavigation=f.statuses.length;
 // Navigation reports its own refusal immediately. Wait for the pending capture
 // to consume the delayed body and report its refusal before asserting no import.
 cb(JSON.stringify(body()),'');await f.wait('TAB_CHANGED',afterNavigation);assert.equal(f.native.length,1);
});
test('v7 unknown import fences new arm and exact receipt reconciles original digest',async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,q)=>{const r=await send(h,q);if(q.operation==='history_browser_import')throw Error('lost');return r;};await f.recorder.arm(profile);f.api.devtools.network.onRequestFinished.emit(f.entry());const r=await f.wait('SESSION_SYNC_OUTCOME_UNKNOWN');await assert.rejects(f.recorder.arm(profile),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal((await f.recorder.receipt({...profile,captureID:r.capture_id})).code,'IMPORTED');assert.equal(f.native.filter(x=>x.operation==='history_browser_import').length,1);});
for(const offset of [30,30.01])test(`v7 prepare server-ahead offset ${offset} is bounded`,async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,q)=>{const r=await send(h,q);if(q.operation==='history_browser_prepare'){r.prepared_at=f.clock()+offset;r.valid_until=r.prepared_at+120;}return r;};if(offset>30){await assert.rejects(f.recorder.arm(profile),/PREPARE_FAILED/);assert.equal(f.native.length,1);}else{await f.recorder.arm(profile);f.api.devtools.network.onRequestFinished.emit(f.entry());await f.wait('IMPORTED');}});
for(const phase of ['duringContent','finalBuyer'])test('v7 buyer flip '+phase+' prevents dispatch',async t=>{const f=await fixture(t);await f.recorder.arm(profile);const e=f.entry();if(phase==='duringContent'){const read=e.getContent;e.getContent=cb=>{f.uid('999');read(cb);};}else{const evaluate=f.api.devtools.inspectedWindow.eval;let n=0;f.api.devtools.inspectedWindow.eval=(s,cb)=>{if(++n===3)f.uid('999');evaluate(s,cb);};}f.api.devtools.network.onRequestFinished.emit(e);await f.wait('BROWSER_HISTORY_IDENTITY_MISMATCH');assert.equal(f.native.length,1);});
for(const [field,value,code]of [['id',99,'BROWSER_HISTORY_PAGE_REQUIRED'],['windowId',99,'TAB_CHANGED'],['incognito',true,'BROWSER_HISTORY_PAGE_REQUIRED'],['url',SOURCE_URL+'?private=x','BROWSER_HISTORY_PAGE_REQUIRED']])test('v7 metadata changed '+field+' never imports',async t=>{const f=await fixture(t);await f.recorder.arm(profile);f.tab[field]=value;f.api.devtools.network.onRequestFinished.emit(f.entry());await f.wait(code);assert.notEqual(f.recorder.status().code,'IMPORTED');assert.equal(f.native.length,1);});
for(const kind of ['age','nonce'])test('v7 final '+kind+' expires during body read before dispatch',async t=>{const f=await fixture(t);await f.recorder.arm(profile);const e=f.entry(),read=e.getContent;e.getContent=cb=>{f.setClock(f.clock()+(kind==='age'?120.001:122));read(cb);};f.api.devtools.network.onRequestFinished.emit(e);await f.wait('BROWSER_HISTORY_CAPTURE_EXPIRED');assert.equal(f.native.length,1);});
test('v7 unknown OrderId remains null with exact unknown_order_lines receipt',async t=>{const f=await fixture(t);await f.recorder.arm(profile);f.api.devtools.network.onRequestFinished.emit(f.entry({response:JSON.stringify(body([{...item(),OrderId:''}]))}));const r=await f.wait('IMPORTED');assert.equal(r.orders,0);assert.equal(r.unknown_order_lines,1);const s=f.native[1].snapshot;assert.equal(s.rows[0].order_id,null);assert.equal(s.version,7);});
for(const change of [r=>r.snapshot_version=4,r=>delete r.browser_source,r=>r.browser_source='incognito',r=>r.source_requested_at+=1])test('v7 mismatched import receipt remains UNKNOWN',async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,q)=>{const r=await send(h,q);if(q.operation==='history_browser_import')change(r);return r;};await f.recorder.arm(profile);f.api.devtools.network.onRequestFinished.emit(f.entry());await f.wait('SESSION_SYNC_OUTCOME_UNKNOWN');await assert.rejects(f.recorder.arm(profile),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal(f.native.filter(q=>q.operation==='history_browser_import').length,1);});
test('v7 receipt lookup rejects both downgraded legacy and incognito caller mode',async t=>{const f=await fixture(t);await f.recorder.arm(profile);f.api.devtools.network.onRequestFinished.emit(f.entry());const r=await f.wait('IMPORTED'),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,q)=>{const x=await send(h,q);if(q.operation==='history_browser_receipt'){delete x.browser_source;x.snapshot_version=4;}return x;};await assert.rejects(f.recorder.receipt({...profile,captureID:r.capture_id}),/SESSION_SYNC_OUTCOME_UNKNOWN/);f.api.runtime.sendNativeMessage=send;f.api.extension.inIncognitoContext=true;await assert.rejects(f.recorder.receipt({captureID:r.capture_id}),/SESSION_SYNC_OUTCOME_UNKNOWN/);});
test('v7 exact profile metadata broker preserves legacy Incognito separation',async()=>{const src=await readFile(new URL('../extensions/wb-session-capture/catalog-background.mjs',import.meta.url),'utf8');let listen;let tab={id:7,windowId:3,incognito:false,url:SOURCE_URL};const chrome={extension:{inIncognitoContext:false},runtime:{id:'own',onMessage:{addListener:f=>listen=f}},tabs:{get:async()=>({...tab})}};vm.runInNewContext(src.slice(src.indexOf('chrome.runtime.onMessage.addListener')),{chrome,URL});const call=(q,s={id:'own'})=>new Promise(resolve=>{if(listen(q,s,resolve)!==true)resolve(null);});assert.equal((await call({operation:'wb_history_profile_tab',tabId:7})).incognito,false);assert((await call({operation:'wb_history_tab',tabId:7})).error);assert.equal(await call({operation:'wb_history_profile_tab',tabId:7},{id:'foreign'}),null);assert((await call({operation:'wb_history_profile_tab',tabId:7,extra:true})).error);for(const url of [SOURCE_URL+'?q=x',SOURCE_URL+'#x',SOURCE_URL.replace('https:','http:'),SOURCE_URL.replace('wildberries.ru','evil.test')]){tab.url=url;assert((await call({operation:'wb_history_profile_tab',tabId:7})).error);}tab.url=SOURCE_URL;tab.incognito=true;assert((await call({operation:'wb_history_profile_tab',tabId:7})).error);});
test('v7 UI uses explicit normal profile for bind arm and receipt, never auto-arms',async()=>{const src=(await readFile(new URL('../extensions/wb-session-capture/wb-history-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');const el=Object.fromEntries(['bind','arm','account','capture','receipt','status'].map(k=>['#wb-history-'+k,{value:k==='account'?'primary':'',disabled:false,textContent:''}]));const calls=[];const record=method=>async args=>{calls.push({method,...args});return {code:method==='bind'?'BOUND':method==='arm'?'ARMED':'IMPORTED',capture_id:UUID};};vm.runInNewContext(src,{chrome:{extension:{inIncognitoContext:false}},document:{querySelector:id=>el[id]},window:{addEventListener:()=>{}},createWBHistoryRecorder:()=>({bind:record('bind'),arm:record('arm'),receipt:record('receipt'),status:()=>({})})});assert.equal(calls.length,0);assert.match(el['#wb-history-arm'].textContent,/текущего профиля/);await el['#wb-history-bind'].onclick();await el['#wb-history-arm'].onclick();await el['#wb-history-receipt'].onclick();assert.deepEqual(calls.map(x=>x.method),['bind','arm','receipt']);assert(calls.every(x=>x.browserSource==='profile'&&x.account==='primary'));});
