import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {projectInitialHistory,createHistoryRecorder,sha256,SOURCE_URL} from '../extensions/wb-session-capture/browser-history.mjs';

const UID='1234567890',NONCE='12345678-1234-4234-8234-123456789abc';
const event=()=>{const listeners=new Set();return {addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f),
 emit:value=>{for(const f of [...listeners])f(value);},size:()=>listeners.size};};
function state(clock){return {queries:[{queryKey:['OrderHistoryList',{count:20}],state:{dataUpdatedAt:(clock-2)*1000,
 data:{pages:[{orders:[{deliveryInfo:{orderId:'order-1',address:'PRIVATE_ADDRESS'},calculation:{currencyCode:'RUB',
 items:[{productId:'item-1',name:'Молоко',count:2,imageUrl:'PRIVATE_IMAGE',cost:'123'}]}}],isEnd:false,orderTypes:[]}],pageParams:[null]}}}]};}
function project(cache=state(1000),{clock=1000,props={pageData:{passportInfo:{uid:UID},address:'PRIVATE_ADDRESS'}},
 origin=(clock-3)*1000,fallback=false,url=SOURCE_URL}={}){
 const window=fallback?{}:{__REACT_QUERY_STATE__:cache,__PAGE_PROPS__:props};
 const document={getElementById:id=>({textContent:JSON.stringify(id==='__react_query_state__-data'?cache:props)})};
 return JSON.parse(JSON.stringify(vm.runInNewContext(`(${projectInitialHistory.toString()})()`,
  {window,document,location:{href:url},performance:{timeOrigin:origin},Date:{now:()=>clock*1000},TextEncoder})));
}

test('fixed SSR projection takes one initial query and strips unrelated private fields',()=>{
 const result=project();assert.equal(result.uid,UID);assert.equal(result.source_updated_at_ms,998000);
 assert.equal(result.document_time_origin_ms,997000);assert.equal(result.captured_at,1000);
 assert.deepEqual(result.orders,[{orderId:'order-1',calculation:{currencyCode:'RUB',items:[{productId:'item-1',name:'Молоко',count:2}]}}]);
 assert.ok(!JSON.stringify(result).includes('PRIVATE_'));assert.equal(project(undefined,{fallback:true}).uid,UID);
});

test('ambiguous, paginated or differently keyed query state is not initial SSR evidence',()=>{
 for(const change of [s=>s.queries.push(structuredClone(s.queries[0])),
  s=>s.queries[0].queryKey[1].count=21,s=>s.queries[0].queryKey[1].olderThan='other',
  s=>s.queries[0].state.data.pages.push(structuredClone(s.queries[0].state.data.pages[0])),
  s=>s.queries[0].state.data.pageParams.push('older'),
  s=>s.queries[0].state.data.pages[0].orders=Array.from({length:21},()=>s.queries[0].state.data.pages[0].orders[0]),
  s=>s.queries[0].state.dataUpdatedAt='1000']){
  const cache=state(1000);change(cache);assert.equal(project(cache).error,'BROWSER_HISTORY_SSR_UNAVAILABLE');
 }
});

test('projection rejects wrong page, absent buyer and oversized cache',()=>{
 assert.equal(project(undefined,{url:'https://lavka.yandex.ru/'}).error,'BROWSER_HISTORY_PAGE_REQUIRED');
 assert.equal(project(undefined,{props:{pageData:{passportInfo:{}}}}).error,'BROWSER_HISTORY_IDENTITY_MISMATCH');
 const cache=state(1000);cache.extra='x'.repeat(2*1024*1024);assert.equal(project(cache).error,'BROWSER_HISTORY_SSR_UNAVAILABLE');
});

async function fixture(t){
 let clock=1000,projection=project(),stored=null;
 const native=[],statuses=[],tab={id:7,windowId:3,incognito:true,url:SOURCE_URL};
 const fingerprint=await sha256(['lavka',UID]);
 const api={extension:{inIncognitoContext:true},devtools:{inspectedWindow:{tabId:7,
  eval:(expression,callback)=>{assert.equal(expression,`(${projectInitialHistory.toString()})()`);callback(structuredClone(projection),null);}},
  network:{onRequestFinished:event(),onNavigated:event()}},runtime:{sendMessage:async()=>({...tab}),
  sendNativeMessage:async(host,message)=>{
   assert.equal(host,'com.localcart.wb_session');native.push(structuredClone(message));
   if(message.operation==='history_browser_prepare')return {version:1,request_id:message.request_id,store:'lavka',account:message.account,
    nonce:NONCE,session_sha256:'a'.repeat(64),buyer_fingerprint:fingerprint,prepared_at:999.99,valid_until:1119.99,
    live_verified:false,authenticated_verified:false};
   if(message.operation==='history_browser_import'){
    const s=message.snapshot;stored={version:1,request_id:message.request_id,store:'lavka',account:s.account,
     capture_id:s.capture_id,snapshot_sha256:'b'.repeat(64),rows:s.rows.length,orders:s.orders,source:'browser_export',
     imported:true,live_verified:false,authenticated_verified:false,snapshot_version:2,source_kind:s.source_kind,
     captured_at:s.captured_at,source_updated_at_ms:s.source_updated_at_ms,document_time_origin_ms:s.document_time_origin_ms};
    return stored;
   }
   if(message.operation==='history_browser_receipt')return {...stored,request_id:message.request_id};
   assert.fail('unexpected native operation');
  }}};
 const recorder=createHistoryRecorder(api,{now:()=>clock,onStatus:s=>statuses.push(s)});t.after(()=>recorder.dispose());
 return {api,recorder,native,statuses,tab,getProjection:()=>projection,setProjection:value=>projection=value,setClock:value=>clock=value};
}

test('initial capture has distinct provenance and original source times without raw UID transfer',async t=>{
 const m=await fixture(t),result=await m.recorder.captureInitial();
 assert.equal(result.code,'IMPORTED');assert.equal(result.source_kind,'lavka_ssr_initial');
 assert.equal(result.rows,1);assert.equal(result.orders,1);
 assert.deepEqual(m.native.map(r=>r.operation),['history_browser_prepare','history_browser_import']);
 const s=m.native[1].snapshot;assert.equal(s.version,2);assert.equal(s.source_path,'/history');assert.equal(s.source_kind,'lavka_ssr_initial');
 assert.equal(s.source_updated_at_ms,998000);assert.equal(s.document_time_origin_ms,997000);assert.equal(s.captured_at,1000);
 assert.equal(s.buyer_fingerprint,await sha256(['lavka',UID]));assert.equal(s.rows[0].quantity,'2');
 assert.ok(!JSON.stringify(s).includes(UID));assert.ok(!JSON.stringify(s).includes('PRIVATE_'));
 assert.equal(m.api.devtools.network.onNavigated.size(),0);assert.equal(m.api.devtools.network.onRequestFinished.size(),0);
});

test('old source or old document cannot be renewed by fresh extraction or prepare',async t=>{
 for(const field of ['source_updated_at_ms','document_time_origin_ms']){
  const m=await fixture(t);m.getProjection()[field]=879000;
  await assert.rejects(m.recorder.captureInitial(),/BROWSER_HISTORY_SOURCE_EXPIRED/);
  assert.equal(m.native.length,1);
 }
});

test('future source and wrong buyer stop before native import',async t=>{
 const m=await fixture(t);m.getProjection().source_updated_at_ms=1031000;
 await assert.rejects(m.recorder.captureInitial(),/BROWSER_HISTORY_SOURCE_EXPIRED/);assert.equal(m.native.length,1);
 const other=await fixture(t);other.getProjection().uid='999999';
 await assert.rejects(other.recorder.captureInitial(),/BROWSER_HISTORY_IDENTITY_MISMATCH/);assert.equal(other.native.length,1);
});

test('navigation away and back during projection invalidates capture',async t=>{
 const m=await fixture(t);let deliver;
 m.api.devtools.inspectedWindow.eval=(expression,callback)=>{deliver=callback;};
 const pending=m.recorder.captureInitial();
 for(let i=0;i<1000&&!deliver;i++)await new Promise(resolve=>setImmediate(resolve));assert.ok(deliver);
 m.api.devtools.network.onNavigated.emit('https://lavka.yandex.ru/');m.api.devtools.network.onNavigated.emit(SOURCE_URL);
 deliver(m.getProjection(),null);await assert.rejects(pending,/TAB_CHANGED/);assert.equal(m.native.length,1);
});

test('changed tab metadata or expired source after projection prevents transfer',async t=>{
 const m=await fixture(t);
 m.api.devtools.inspectedWindow.eval=(expression,callback)=>{m.tab.windowId++;callback(m.getProjection(),null);};
 await assert.rejects(m.recorder.captureInitial(),/TAB_CHANGED/);assert.equal(m.native.length,1);
 const old=await fixture(t),metadata=old.api.runtime.sendMessage;let calls=0;
 old.api.runtime.sendMessage=async request=>{const result=await metadata(request);if(++calls===3)old.setClock(1118);return result;};
 await assert.rejects(old.recorder.captureInitial(),/BROWSER_HISTORY_SOURCE_EXPIRED/);assert.equal(old.native.length,1);
});

test('oversized or ambiguous projected rows fail before import',async t=>{
 const m=await fixture(t);m.getProjection().orders.push(structuredClone(m.getProjection().orders[0]));
 await assert.rejects(m.recorder.captureInitial(),/BROWSER_HISTORY_RESPONSE_INVALID/);assert.equal(m.native.length,1);
 const big=await fixture(t);big.getProjection().orders[0].calculation.items[0].name='x'.repeat(2*1024*1024);
 await assert.rejects(big.recorder.captureInitial(),/BROWSER_HISTORY_SSR_UNAVAILABLE/);assert.equal(big.native.length,1);
});

test('unexpected private fields in a projection are rejected rather than forwarded',async t=>{
 const m=await fixture(t);m.getProjection().headers={Authorization:'PRIVATE_HEADER'};
 await assert.rejects(m.recorder.captureInitial(),/BROWSER_HISTORY_SSR_UNAVAILABLE/);
 assert.equal(m.native.length,1);assert.ok(!JSON.stringify(m.native).includes('PRIVATE_HEADER'));
});

test('unknown initial import is fenced and read-only receipt returns original provenance',async t=>{
 const m=await fixture(t),native=m.api.runtime.sendNativeMessage;
 m.api.runtime.sendNativeMessage=async(h,r)=>{const result=await native(h,r);if(r.operation==='history_browser_import')throw Error('private');return result;};
 await assert.rejects(m.recorder.captureInitial(),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 const captureID=m.recorder.status().capture_id;
 await assert.rejects(m.recorder.captureInitial(),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 await assert.rejects(m.recorder.arm(),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 assert.equal(m.native.filter(r=>r.operation==='history_browser_import').length,1);
 m.setClock(2000);const found=await m.recorder.receipt({captureID});
 assert.equal(found.code,'IMPORTED');assert.equal(found.source_updated_at_ms,998000);assert.equal(found.document_time_origin_ms,997000);
});

test('SSR button remains separate and unknown result disables both capture modes',async()=>{
 const html=await readFile(new URL('../extensions/wb-session-capture/batch.html',import.meta.url),'utf8');
 assert.match(html,/id="history-browser-initial"/);assert.match(html,/id="history-browser-arm"/);
 const source=(await readFile(new URL('../extensions/wb-session-capture/browser-history-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
 const controls=Object.fromEntries(['arm','account','status','receipt','capture','initial'].map(key=>['#history-browser-'+key,{value:key==='account'?'primary':'',disabled:false}]));
 let events,calls=0;
 vm.runInNewContext(source,{chrome:{},document:{querySelector:key=>controls[key]},window:{addEventListener:()=>{}},
  createHistoryRecorder:(api,{onStatus})=>{events=onStatus;return {captureInitial:async()=>{calls++;return {code:'IMPORTED',source_kind:'lavka_ssr_initial',rows:1,orders:1};}};}});
 await controls['#history-browser-initial'].onclick();assert.equal(calls,1);
 assert.match(controls['#history-browser-status'].textContent,/начальные заказы/);
 events({code:'SESSION_SYNC_OUTCOME_UNKNOWN'});assert.equal(controls['#history-browser-initial'].disabled,true);assert.equal(controls['#history-browser-arm'].disabled,true);
});
