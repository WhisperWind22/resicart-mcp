import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHistoryRecorder,sha256,SOURCE_URL,SOURCE_PATH} from '../extensions/wb-session-capture/browser-history.mjs';
const UID='1234567890',NONCE='12345678-1234-4234-8234-123456789abc';
const event=()=>{const a=new Set();return {addListener:f=>a.add(f),removeListener:f=>a.delete(f),emit:x=>{for(const f of a)f(x);},size:()=>a.size};};
async function fixture(t){
 let clock=1000,stored;const sent=[],tab={id:7,windowId:3,incognito:false,url:SOURCE_URL},fp=await sha256(['lavka',UID]);
 const api={extension:{inIncognitoContext:false},devtools:{inspectedWindow:{tabId:7},network:{onNavigated:event(),onRequestFinished:event()}},runtime:{
 sendMessage:async m=>{assert.equal(m.operation,'lavka_history_profile_tab');return {...tab};},sendNativeMessage:async(h,m)=>{sent.push(structuredClone(m));
 if(m.operation==='history_browser_prepare')return {version:1,request_id:m.request_id,store:'lavka',account:'primary',nonce:NONCE,session_sha256:'a'.repeat(64),buyer_fingerprint:fp,prepared_at:1001.2,valid_until:1121.2,live_verified:false,authenticated_verified:false,snapshot_version:6,browser_source:'profile'};
 if(m.operation==='history_browser_import'){const s=m.snapshot;stored={version:1,request_id:m.request_id,store:'lavka',account:'primary',capture_id:s.capture_id,snapshot_sha256:'b'.repeat(64),rows:s.rows.length,orders:s.orders,source:'browser_export',imported:true,live_verified:false,authenticated_verified:false,snapshot_version:6,browser_source:'profile',source_kind:'lavka_history_response',captured_at:s.captured_at};return stored;}
 if(m.operation==='history_browser_receipt')return {...stored,request_id:m.request_id};throw Error('unexpected');}}};
 const recorder=createHistoryRecorder(api,{now:()=>clock});t.after(()=>recorder.dispose());
 const entry={startedDateTime:new Date(1000*1000).toISOString(),request:{method:'POST',url:'https://lavka.yandex.ru'+SOURCE_PATH,postData:{mimeType:'application/json',text:JSON.stringify({range:{count:21,olderThan:'order-2'},userIdentity:{yandexUid:UID,boundYandexUids:[]},includeServiceMetadata:false})}},response:{status:200,content:{mimeType:'application/json',size:100}},getContent:cb=>cb(JSON.stringify({orders:[{orderId:'order-1',calculation:{currencyCode:'RUB',items:[{productId:'product-1',name:'Молоко',count:2}]}}]}),'')};
 return {api,recorder,sent,tab,entry,setClock:n=>clock=n,deliver:async()=>{api.devtools.network.onRequestFinished.emit(entry);for(let i=0;i<30&&['ARMED','IMPORTING'].includes(recorder.status().code);i++)await new Promise(r=>setTimeout(r,1));return recorder.status();}};
}
const explicit={account:'primary',browserSource:'profile'};
test('v6 explicit normal-profile network capture preserves wire provenance and bounded clock skew',async t=>{
 const f=await fixture(t);assert.equal((await f.recorder.arm(explicit)).code,'ARMED');assert.equal(f.sent[0].snapshot_version,6);assert.equal(f.sent[0].browser_source,'profile');
 const r=await f.deliver();assert.equal(r.code,'IMPORTED');assert.equal(r.snapshot_version,6);const s=f.sent[1].snapshot;
 assert.equal(s.version,6);assert.equal(s.incognito,false);assert.equal(s.browser_source,'profile');assert.equal(s.source_kind,'lavka_history_response');assert.equal(s.source_path,SOURCE_PATH);assert.equal(s.captured_at,1000);
 assert(!('source_updated_at_ms'in s));assert(!('document_time_origin_ms'in s));assert(!JSON.stringify(s).includes(UID));assert.equal(f.api.devtools.network.onRequestFinished.size(),0);
 assert.equal((await f.recorder.receipt({...explicit,captureID:r.capture_id})).snapshot_version,6);
});
test('normal network never implicitly opts in',async t=>{const f=await fixture(t);await assert.rejects(f.recorder.arm(),/INCOGNITO_REQUIRED/);assert.equal(f.sent.length,0);});
for(const change of [r=>r.snapshot_version=5,r=>delete r.browser_source,r=>r.browser_source='incognito'])test('v6 prepare rejects downgrade or missing profile agreement',async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(...a)=>{const r=await send(...a);change(r);return r;};await assert.rejects(f.recorder.arm(explicit),/PREPARE_FAILED/);assert.equal(f.sent.length,1);});
for(const [name,change]of [
 ['pre-arm request',f=>f.entry.startedDateTime=new Date(999999).toISOString()],
 ['expired request',f=>f.setClock(1120)],
 ['expired nonce',f=>f.setClock(1122)],
 ['buyer mismatch',f=>{const b=JSON.parse(f.entry.request.postData.text);b.userIdentity.yandexUid='998877';f.entry.request.postData.text=JSON.stringify(b);}],
 ['navigation',f=>f.api.devtools.network.onNavigated.emit()],
 ['window changed',f=>f.tab.windowId=99],['tab changed',f=>f.tab.id=99],['URL changed',f=>f.tab.url+='?x=1'],
 ['body schema extra field',f=>{const b=JSON.parse(f.entry.request.postData.text);b.extra=true;f.entry.request.postData.text=JSON.stringify(b);}],
 ['status not200',f=>f.entry.response.status=403]
])test(`v6 ${name} never imports`,async t=>{const f=await fixture(t);await f.recorder.arm(explicit);change(f);const r=await f.deliver();assert.notEqual(r.code,'IMPORTED');assert.equal(f.sent.filter(x=>x.operation==='history_browser_import').length,0);});
test('v6 unknown import cannot be retried and exact receipt reconciles it',async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_import')throw Error('lost');return r;};await f.recorder.arm(explicit);const r=await f.deliver();assert.equal(r.code,'SESSION_SYNC_OUTCOME_UNKNOWN');await assert.rejects(f.recorder.arm(explicit),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal((await f.recorder.receipt({...explicit,captureID:r.capture_id})).code,'IMPORTED');assert.equal(f.sent.filter(x=>x.operation==='history_browser_import').length,1);});
for(const offset of [30,30.01])test(`v6 server-ahead prepare ${offset} seconds remains bounded`,async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(...a)=>{const r=await send(...a);if(a[1].operation==='history_browser_prepare'){r.prepared_at=1000+offset;r.valid_until=r.prepared_at+120;}return r;};if(offset>30){await assert.rejects(f.recorder.arm(explicit),/PREPARE_FAILED/);assert.equal(f.sent.length,1);}else{await f.recorder.arm(explicit);assert.equal((await f.deliver()).code,'IMPORTED');assert.equal(f.sent[1].snapshot.captured_at,1000);}});
test('v6 navigation while DevTools content callback waits prevents import',async t=>{const f=await fixture(t),read=f.entry.getContent;f.entry.getContent=cb=>{f.api.devtools.network.onNavigated.emit();read(cb);};await f.recorder.arm(explicit);assert.equal((await f.deliver()).code,'TAB_CHANGED');assert.equal(f.sent.length,1);});
test('v6 multiple request-finished events produce only one native import',async t=>{const f=await fixture(t);await f.recorder.arm(explicit);f.api.devtools.network.onRequestFinished.emit(f.entry);assert.equal((await f.deliver()).code,'IMPORTED');assert.equal(f.sent.filter(x=>x.operation==='history_browser_import').length,1);});
for(const change of [r=>r.snapshot_version=5,r=>r.source_kind='lavka_ssr_initial',r=>delete r.browser_source,r=>r.captured_at+=1,r=>r.source_updated_at_ms=999000])test('v6 malformed import receipt stays UNKNOWN without retry',async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_import')change(r);return r;};await f.recorder.arm(explicit);assert.equal((await f.deliver()).code,'SESSION_SYNC_OUTCOME_UNKNOWN');await assert.rejects(f.recorder.arm(explicit),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal(f.sent.filter(x=>x.operation==='history_browser_import').length,1);});

test('actual v6 Node native envelopes pass account-only Python SSH policy offline',async t=>{const f=await fixture(t),send=f.api.runtime.sendNativeMessage;
 const path=fileURLToPath(new URL('../scripts/localcart-session-ssh.py',import.meta.url));
 const script="import importlib.util,sys,json;sys.dont_write_bytecode=True;s=importlib.util.spec_from_file_location('gate',sys.argv[1]);g=importlib.util.module_from_spec(s);s.loader.exec_module(g);raw=sys.stdin.buffer.read(g.MAX_INPUT+1);print(g.scoped_payload('history',raw,account_history=True).decode())";
 f.api.runtime.sendNativeMessage=async(h,m)=>{assert.deepEqual(JSON.parse(execFileSync('python3',['-I','-B','-c',script,path],{input:JSON.stringify(m),encoding:'utf8',timeout:10000})),m);return send(h,m);};
 await f.recorder.arm(explicit);const r=await f.deliver();assert.equal(r.code,'IMPORTED');assert.equal((await f.recorder.receipt({...explicit,captureID:r.capture_id})).snapshot_version,6);
});
