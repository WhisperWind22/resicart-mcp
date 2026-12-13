import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import {createHistoryRecorder,sha256,SOURCE_URL,projectInitialHistory} from '../extensions/wb-session-capture/browser-history.mjs';
const NONCE='12345678-1234-4234-8234-123456789abc',UID='1234567890';
const event=()=>{const set=new Set();return {addListener:f=>set.add(f),removeListener:f=>set.delete(f),emit:()=>{for(const f of set)f();},size:()=>set.size};};
async function fixture(t){
 let clock=1000,stored=null,projection={uid:UID,orders:[{orderId:'order-1',calculation:{currencyCode:'RUB',items:[{productId:'item-1',name:'Молоко',count:2}]}}],
  source_url:SOURCE_URL,captured_at:1000,source_updated_at_ms:998000,document_time_origin_ms:997000};
 const native=[],metadata=[],tab={id:7,windowId:3,incognito:false,url:SOURCE_URL},fingerprint=await sha256(['lavka',UID]);
 const api={extension:{inIncognitoContext:false},devtools:{network:{onNavigated:event(),onRequestFinished:event()},inspectedWindow:{tabId:7,
  eval:(expression,callback)=>{assert.equal(expression,`(${projectInitialHistory.toString()})()`);callback(structuredClone(projection),null);}}},runtime:{
  sendMessage:async m=>{metadata.push(m);return {...tab};},sendNativeMessage:async(host,m)=>{
   assert.equal(host,'com.localcart.wb_session');native.push(structuredClone(m));
   if(m.operation==='history_browser_prepare')return {version:1,request_id:m.request_id,store:'lavka',account:m.account,nonce:NONCE,
    session_sha256:'a'.repeat(64),buyer_fingerprint:fingerprint,prepared_at:999.99,valid_until:1119.99,live_verified:false,authenticated_verified:false,
    snapshot_version:5,browser_source:'profile'};
   if(m.operation==='history_browser_import'){
    const s=m.snapshot;stored={version:1,request_id:m.request_id,store:'lavka',account:s.account,capture_id:s.capture_id,snapshot_sha256:'b'.repeat(64),
     rows:s.rows.length,orders:s.orders,source:'browser_export',imported:true,live_verified:false,authenticated_verified:false,
     snapshot_version:5,browser_source:'profile',source_kind:s.source_kind,captured_at:s.captured_at,
     source_updated_at_ms:s.source_updated_at_ms,document_time_origin_ms:s.document_time_origin_ms};return stored;
   }
   if(m.operation==='history_browser_receipt')return {...stored,request_id:m.request_id};
   assert.fail('unexpected operation');
  }}};
 const recorder=createHistoryRecorder(api,{now:()=>clock});t.after(()=>recorder.dispose());
 return {api,recorder,native,metadata,tab,getProjection:()=>projection,setProjection:p=>projection=p,setClock:n=>clock=n};
}
const profile={account:'primary',browserSource:'profile'};
test('explicit profile SSR capture uses v5 prepare and snapshot provenance without raw UID',async t=>{
 const f=await fixture(t),r=await f.recorder.captureInitial(profile);assert.equal(r.code,'IMPORTED');assert.equal(r.snapshot_version,5);assert.equal(r.browser_source,'profile');
 assert.deepEqual(f.native.map(x=>x.operation),['history_browser_prepare','history_browser_import']);
 assert.deepEqual(f.native[0],{version:1,operation:'history_browser_prepare',request_id:f.native[0].request_id,store:'lavka',account:'primary',snapshot_version:5,browser_source:'profile'});
 const s=f.native[1].snapshot;assert.equal(s.version,5);assert.equal(s.incognito,false);assert.equal(s.browser_source,'profile');assert.equal(s.source_path,'/history');
 assert.equal(s.captured_at,1000);assert.equal(s.source_updated_at_ms,998000);assert.equal(s.document_time_origin_ms,997000);
 assert.equal(s.nonce,NONCE);assert.equal(s.session_sha256,'a'.repeat(64));assert.equal(s.buyer_fingerprint,await sha256(['lavka',UID]));assert(!JSON.stringify(s).includes(UID));
 assert(f.metadata.every(m=>m.operation==='lavka_history_profile_tab'));assert.equal(f.api.devtools.network.onRequestFinished.size(),0);
});
test('normal profile cannot implicitly opt in to SSR or network history',async t=>{
 const f=await fixture(t);await assert.rejects(f.recorder.captureInitial(),/INCOGNITO_REQUIRED/);await assert.rejects(f.recorder.arm(),/INCOGNITO_REQUIRED/);assert.equal(f.native.length,0);
});
for(const change of [r=>delete r.browser_source,r=>r.browser_source='incognito',r=>r.snapshot_version=2,r=>r.nonce='invalid',r=>r.session_sha256='invalid'])test('profile preparation source/version/nonce must match exact v5 agreement',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(...a)=>{const r=await send(...a);change(r);return r;};
 await assert.rejects(f.recorder.captureInitial(profile),/BROWSER_HISTORY_PREPARE_FAILED/);assert.equal(f.native.length,1);
});
for(const field of ['id','windowId','incognito','url'])test(`profile tab ${field} changed during projection never imports`,async t=>{
 const f=await fixture(t),evaluate=f.api.devtools.inspectedWindow.eval;
 f.api.devtools.inspectedWindow.eval=(expression,cb)=>{f.tab[field]=field==='incognito'?true:field==='url'?SOURCE_URL+'?private=1':99;evaluate(expression,cb);};
 await assert.rejects(f.recorder.captureInitial(profile),/TAB_CHANGED|BROWSER_HISTORY_PAGE_REQUIRED/);assert.equal(f.native.length,1);
});
test('profile navigation event before projection callback prevents import',async t=>{
 const f=await fixture(t),evaluate=f.api.devtools.inspectedWindow.eval;
 f.api.devtools.inspectedWindow.eval=(expression,cb)=>{f.api.devtools.network.onNavigated.emit();evaluate(expression,cb);};
 await assert.rejects(f.recorder.captureInitial(profile),/TAB_CHANGED/);assert.equal(f.native.length,1);
});
for(const change of [p=>p.document_time_origin_ms=800000,p=>p.source_updated_at_ms=800000,p=>p.uid='9876543210',p=>p.cookies=[],
 p=>p.orders=Array.from({length:21},(_,i)=>({...p.orders[0],orderId:'order-'+i}))])test('profile keeps original age, buyer, size and allowlisted projection checks',async t=>{
 const f=await fixture(t);change(f.getProjection());await assert.rejects(f.recorder.captureInitial(profile));assert.equal(f.native.length,1);
});
test('unknown v5 import is not retried; receipt recovery preserves original profile source',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_import')throw Error('private');return r;};
 await assert.rejects(f.recorder.captureInitial(profile),/SESSION_SYNC_OUTCOME_UNKNOWN/);const captureID=f.recorder.status().capture_id;
 await assert.rejects(f.recorder.captureInitial(profile),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal(f.native.filter(x=>x.operation==='history_browser_import').length,1);
 f.setClock(2000);const r=await f.recorder.receipt({...profile,captureID});assert.equal(r.code,'IMPORTED');assert.equal(r.browser_source,'profile');assert.equal(r.snapshot_version,5);assert.equal(r.captured_at,1000);
});
test('profile receipt rejects a legacy-source response and keeps UNKNOWN fenced',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_import'){delete r.browser_source;r.snapshot_version=2;}return r;};
 await assert.rejects(f.recorder.captureInitial(profile),/SESSION_SYNC_OUTCOME_UNKNOWN/);await assert.rejects(f.recorder.captureInitial(profile),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 assert.equal(f.native.filter(x=>x.operation==='history_browser_import').length,1);
});
async function broker(){
 const source=await readFile(new URL('../extensions/wb-session-capture/catalog-background.mjs',import.meta.url),'utf8');let listener;const chrome={extension:{inIncognitoContext:false},runtime:{id:'own',onMessage:{addListener:f=>listener=f}},tabs:{get:async()=>({id:7,windowId:3,incognito:false,url:SOURCE_URL})}};
 vm.runInNewContext(source.slice(source.indexOf('chrome.runtime.onMessage.addListener')), {chrome,URL});
 return {chrome,call:(message,sender={id:'own'})=>new Promise(resolve=>{const r=listener(message,sender,resolve);if(r!==true)resolve(null);})};
}
test('broker has separate exact normal-profile Lavka SSR metadata route',async()=>{
 const b=await broker(),r=await b.call({operation:'lavka_history_profile_tab',tabId:7});assert.equal(r.incognito,false);assert.equal(r.url,SOURCE_URL);
 for(const operation of ['lavka_history_tab','wb_history_tab'])assert((await b.call({operation,tabId:7})).error);
 assert.equal(await b.call({operation:'lavka_history_profile_tab',tabId:7},{id:'foreign'}),null);
 assert((await b.call({operation:'lavka_history_profile_tab',tabId:7,scope:'account'})).error);
 b.chrome.tabs.get=async()=>({id:7,windowId:3,incognito:false,url:SOURCE_URL+'?token=private'});assert((await b.call({operation:'lavka_history_profile_tab',tabId:7})).error);
});
test('profile UI explicitly labels both captures and passes opt-in source',async()=>{
 const src=(await readFile(new URL('../extensions/wb-session-capture/browser-history-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
 const controls=Object.fromEntries(['arm','account','status','receipt','capture','initial'].map(k=>['#history-browser-'+k,{value:k==='account'?'primary':'',disabled:false,textContent:''}]));const calls=[];
 vm.runInNewContext(src,{chrome:{extension:{inIncognitoContext:false}},document:{querySelector:k=>controls[k]},window:{addEventListener:()=>{}},
  createHistoryRecorder:()=>({captureInitial:async args=>{calls.push(args);return {code:'IMPORTED'};},arm:async args=>{calls.push(args);return {code:'ARMED'};},status:()=>({})})});
 assert.equal(controls['#history-browser-arm'].disabled,false);assert.match(controls['#history-browser-initial'].textContent,/текущего профиля/);
 await controls['#history-browser-initial'].onclick();assert.equal(calls[0].browserSource,'profile');assert.equal(calls[0].account,'primary');assert.equal(controls['#history-browser-arm'].disabled,false);
 await controls['#history-browser-arm'].onclick();assert.equal(calls[1].browserSource,'profile');assert.equal(calls[1].account,'primary');assert.match(controls['#history-browser-arm'].textContent,/текущего профиля/);
});


test('real Node v5 native messages pass the exact account gateway payload policy offline',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;
 const gatewayPath=fileURLToPath(new URL('../scripts/localcart-session-ssh.py',import.meta.url));
 const script="import importlib.util,sys,json; sys.dont_write_bytecode=True; s=importlib.util.spec_from_file_location('gate',sys.argv[1]); g=importlib.util.module_from_spec(s); s.loader.exec_module(g); raw=sys.stdin.buffer.read(g.MAX_INPUT+1); allowed=g.scoped_payload('history',raw,account_history=True); print(allowed.decode())";
 f.api.runtime.sendNativeMessage=async(host,message)=>{
  const accepted=JSON.parse(execFileSync('python3',['-I','-B','-c',script,gatewayPath],{input:JSON.stringify(message),encoding:'utf8',timeout:10000}));
  assert.deepEqual(accepted,message);return send(host,message);
 };
 const result=await f.recorder.captureInitial(profile);assert.equal(result.code,'IMPORTED');
 const recovered=await f.recorder.receipt({...profile,captureID:result.capture_id});assert.equal(recovered.snapshot_version,5);
 assert.deepEqual(f.native.map(m=>m.operation),['history_browser_prepare','history_browser_import','history_browser_receipt']);
});

for(const offset of [1.2,30])test(`v5 post-prepare browser capture tolerates bounded server-ahead clock ${offset}s without restamping`,async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_prepare'){r.prepared_at=1000+offset;r.valid_until=r.prepared_at+120;}return r;};
 const original=structuredClone(f.getProjection());const result=await f.recorder.captureInitial(profile);assert.equal(result.code,'IMPORTED');
 const s=f.native.find(m=>m.operation==='history_browser_import').snapshot;
 for(const k of ['captured_at','source_updated_at_ms','document_time_origin_ms'])assert.equal(s[k],original[k]);
});
test('v5 server-ahead clock beyond 30 seconds is rejected before capture dispatch',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);r.prepared_at=1030.001;r.valid_until=1150.001;return r;};
 await assert.rejects(f.recorder.captureInitial(profile),/BROWSER_HISTORY_PREPARE_FAILED/);assert.equal(f.native.length,1);
});
test('v5 skew allowance does not accept a capture preceding same-client armedAt',async t=>{
 const f=await fixture(t);f.getProjection().captured_at=999.999;
 await assert.rejects(f.recorder.captureInitial(profile),/BROWSER_HISTORY_CAPTURE_EXPIRED/);assert.equal(f.native.length,1);
});
test('legacy Incognito SSR keeps strict server preparation lower bound',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.extension.inIncognitoContext=true;f.tab.incognito=true;
 f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);delete r.snapshot_version;delete r.browser_source;r.prepared_at=1001.2;r.valid_until=1121.2;return r;};
 await assert.rejects(f.recorder.captureInitial(),/BROWSER_HISTORY_CAPTURE_EXPIRED/);assert.equal(f.native.length,1);
});
test('v5 bounded clock drift never renews 121-second-old source evidence',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_prepare'){r.prepared_at=1001.2;r.valid_until=1121.2;}return r;};
 f.getProjection().source_updated_at_ms=879000;
 await assert.rejects(f.recorder.captureInitial(profile),/BROWSER_HISTORY_SOURCE_EXPIRED/);assert.equal(f.native.length,1);
});
