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
const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function fixture(t){
 let clock=1793700000.25,uid='12345',origin=1793699000123.25,receiptStored=null;
 const fingerprint=await sha256(['wildberries',uid]),native=[],statuses=[],metadata=[],projections=[],statusListeners=new Set();
 const tab={id:7,windowId:3,incognito:true,url:SOURCE_URL};let contents=0;
 const api={extension:{inIncognitoContext:true},devtools:{network:{onNavigated:event(),onRequestFinished:event()},inspectedWindow:{tabId:7,
  eval:(source,callback)=>{projections.push(source);callback({uid,source_url:tab.url,document_time_origin_ms:origin});}}},
  runtime:{sendMessage:async message=>{metadata.push(message);return {...tab};},sendNativeMessage:async(host,q)=>{
   native.push(structuredClone(q));
   if(q.operation==='history_browser_bind')return {version:1,request_id:q.request_id,store:'wildberries',account:q.account,buyer_fingerprint:q.buyer_fingerprint,
    config_revision:'c'.repeat(64),bound:true,live_verified:false,authenticated_verified:false};
   if(q.operation==='history_browser_prepare')return {version:1,request_id:q.request_id,store:'wildberries',account:q.account,
    nonce:UUID,session_sha256:'a'.repeat(64),buyer_fingerprint:fingerprint,config_revision:'c'.repeat(64),prepared_at:clock-0.01,valid_until:clock+119.99,
    live_verified:false,authenticated_verified:false};
   if(q.operation==='history_browser_import'){
    const s=q.snapshot;receiptStored={version:1,request_id:q.request_id,store:'wildberries',account:s.account,capture_id:s.capture_id,
     snapshot_sha256:await snapshotDigest(s),rows:s.rows.length,orders:s.orders,source:'browser_export',imported:true,live_verified:false,authenticated_verified:false,
     snapshot_version:s.version,unknown_order_lines:s.unknown_order_lines,captured_at:s.captured_at,source_kind:s.source_kind,source_requested_at:s.source_requested_at,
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
 async function wait(code){
  const found=statuses.find(s=>s.code===code);if(found)return found;
  let listener,timer;
  try{return await new Promise((resolve,reject)=>{
   listener=status=>{if(status.code===code)resolve(status);};statusListeners.add(listener);
   timer=setTimeout(()=>reject(new assert.AssertionError({message:'Missing fixed status '+code+'; got '+statuses.map(s=>s.code)})),1000);
  });}finally{clearTimeout(timer);statusListeners.delete(listener);}
 }
 return {api,recorder,native,statuses,tab,metadata,projections,entry,wait,contents:()=>contents,uid:value=>{uid=value;},origin:value=>{origin=value;},clock:()=>clock,setClock:value=>{clock=value;}};
}
test('fresh explicit arm imports v4 with exact row identities and uncertainty, never credentials',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry());await m.wait('IMPORTED');
 const imports=m.native.filter(q=>q.operation==='history_browser_import');assert.equal(imports.length,1);
 const s=imports[0].snapshot;assert.equal(s.version,4);assert.equal(s.unknown_order_lines,0);assert.equal(s.source_kind,'wb_purchases');assert.equal(s.source_url,SOURCE_URL);
 assert.ok(s.captured_at>=m.native[0].prepared_at||s.captured_at===m.clock());assert.ok(s.source_requested_at>=s.captured_at);
 assert.deepEqual(s.rows,[{order_id:'order-1',line_id:'rid-1',product_id:'123',title:'Example',quantity:null,paid_minor:null,currency:'RUB',status:'unknown',occurred_at:null,date_kind:'unknown'}]);
 for(const forbidden of ['Bearer','Authorization','"12345"','BrandName','Status','search='])assert.ok(!JSON.stringify(imports).includes(forbidden));
 assert.deepEqual(m.metadata[0],{operation:'wb_history_tab',tabId:7});assert.ok(m.projections.every(s=>s===`(${projectBuyer.toString()})()`));
 assert.equal(m.api.devtools.network.onRequestFinished.size(),0);
});
test('explicit binding transfers only fingerprint to configured primary account',async t=>{
 const m=await fixture(t);assert.equal((await m.recorder.bind()).code,'BOUND');assert.equal(m.native.length,1);
 assert.deepEqual(Object.keys(m.native[0]).sort(),['version','operation','request_id','store','account','buyer_fingerprint'].sort());
 assert.equal(m.native[0].buyer_fingerprint,await sha256(['wildberries','12345']));assert.ok(!JSON.stringify(m.native).includes('12345'));
 await assert.rejects(m.recorder.bind({account:'catalog'}),/BROWSER_HISTORY_ACCOUNT_INVALID/);
});
test('observed CORS preflight leaves capture armed for the following purchases GET',async t=>{
 const m=await fixture(t);await m.recorder.arm();
 const preflight=m.entry();preflight.request.method='OPTIONS';preflight.request.headers=[];
 preflight.response.content={mimeType:'',size:0};
 m.api.devtools.network.onRequestFinished.emit(preflight);await flush();
 assert.equal(m.recorder.status().code,'ARMED');assert.equal(m.contents(),0);
 assert.equal(m.native.length,1);assert.equal(m.api.devtools.network.onRequestFinished.size(),1);
 m.api.devtools.network.onRequestFinished.emit(m.entry());await m.wait('IMPORTED');
 assert.equal(m.native.filter(q=>q.operation==='history_browser_import').length,1);
});
test('a non-preflight unexpected method still refuses capture before reading content',async t=>{
 const m=await fixture(t);await m.recorder.arm();const entry=m.entry();entry.request.method='POST';
 m.api.devtools.network.onRequestFinished.emit(entry);await m.wait('BROWSER_HISTORY_REQUEST_INVALID');
 assert.equal(m.contents(),0);assert.equal(m.native.length,1);
});
test('official getter projector uses getId plus authenticated matching t, never uid/getUid',()=>{
 const run=user=>vm.runInNewContext(`(${projectBuyer.toString()})()`,{window:{wb:{user}},location:{href:SOURCE_URL},performance:{timeOrigin:123},Number});
 assert.equal(run({getId:()=> '123',getUserInfo:()=>({isAuth:true,t:'123',uid:'999'}),getUid:()=>{throw Error();}}).uid,'123');
 for(const user of [{getId:()=> '123',getUserInfo:()=>({isAuth:false,t:'123'})},{getId:()=> '123',getUserInfo:()=>({isAuth:true,t:'999'})},
  {getId:()=>123,getUserInfo:()=>({isAuth:true,t:123})}])assert.equal(run(user).error,'BROWSER_HISTORY_IDENTITY_MISMATCH');
});
test('specific network JWT must match current getter before getContent',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry({user:'999'}));
 await m.wait('BROWSER_HISTORY_IDENTITY_MISMATCH');assert.equal(m.contents(),0);assert.equal(m.native.length,1);
});
test('JWT duplicate claims, invalid canonical base64url and duplicate auth headers fail closed',async t=>{
 const m=await fixture(t);
 for(const token of [jwt('{"user":"12345","user":"999"}'),'e30.Zh.c2ln',jwt({user:12345})]){
  const e=m.entry();e.request.headers[0].value='Bearer '+token;assert.throws(()=>requestIdentity(e),/BROWSER_HISTORY_IDENTITY_MISMATCH/);
 }
 const e=m.entry();e.request.headers.push({name:'authorization',value:e.request.headers[0].value});assert.throws(()=>requestIdentity(e),/BROWSER_HISTORY_IDENTITY_MISMATCH/);
});
test('cross-buyer A/B/A cannot restore an already refused capture',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.uid('999');m.api.devtools.network.onRequestFinished.emit(m.entry());
 await m.wait('BROWSER_HISTORY_IDENTITY_MISMATCH');m.uid('12345');m.api.devtools.network.onRequestFinished.emit(m.entry());await flush();
 assert.equal(m.contents(),0);assert.equal(m.native.length,1);assert.equal(m.recorder.status().code,'BROWSER_HISTORY_IDENTITY_MISMATCH');
});
test('buyer change after prepare prevents arm without reading any response',async t=>{
 const m=await fixture(t),send=m.api.runtime.sendNativeMessage;m.api.runtime.sendNativeMessage=async(h,q)=>{const r=await send(h,q);m.uid('999');return r;};
 await assert.rejects(m.recorder.arm(),/BROWSER_HISTORY_IDENTITY_MISMATCH/);assert.equal(m.contents(),0);
});
test('same-URL navigation invalidates delayed content callback',async t=>{
 const m=await fixture(t);await m.recorder.arm();let callback;const e=m.entry();e.getContent=f=>{callback=f;};m.api.devtools.network.onRequestFinished.emit(e);
 for(let i=0;i<1000&&!callback;i++)await flush();assert.ok(callback);m.api.devtools.network.onNavigated.emit(SOURCE_URL);
 callback(JSON.stringify(body()),'');await m.wait('TAB_CHANGED');assert.equal(m.native.length,1);
});
test('changed document time origin without navigation event prevents content read',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.origin(1793699000999);m.api.devtools.network.onRequestFinished.emit(m.entry());
 await m.wait('TAB_CHANGED');assert.equal(m.contents(),0);assert.equal(m.native.length,1);
});
test('expired content callback cannot import',async t=>{
 const m=await fixture(t);await m.recorder.arm();let callback;const e=m.entry();e.getContent=f=>{callback=f;};m.api.devtools.network.onRequestFinished.emit(e);
 for(let i=0;i<1000&&!callback;i++)await flush();assert.ok(callback);m.setClock(m.clock()+121);callback(JSON.stringify(body()),'');
 await m.wait('BROWSER_HISTORY_CAPTURE_EXPIRED');assert.equal(m.native.length,1);
});
test('old response and unsuccessful 401 never read body or import',async t=>{
 const m=await fixture(t);await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry({started:m.clock()-1}));
 await m.wait('BROWSER_HISTORY_CAPTURE_EXPIRED');assert.equal(m.contents(),0);
 await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry({status:401}));await m.wait('BROWSER_HISTORY_REQUEST_INVALID');
 assert.equal(m.contents(),0);assert.equal(m.native.filter(q=>q.operation==='history_browser_import').length,0);
});
test('request filters are bounded and typed, unknown/duplicate/credential filters rejected',async t=>{
 const m=await fixture(t);
 for(const query of ['limit=1001','offset=-1','status=NaN','search=x&search=y','token=secret','exclude_b2b=maybe','legal_old_id=1.1','include_mode=4294967296'])
  assert.throws(()=>requestIdentity(m.entry({url:ENDPOINT+'?'+query})),/BROWSER_HISTORY_REQUEST_INVALID/);
 assert.equal(requestIdentity(m.entry({url:ENDPOINT+'?limit=100&offset=0&status=32&df=2026-01-01&dt=2026-12-31&search=test&exclude_b2b=true&legal_old_id=0&is_egrocery=0&include_mode=1'})).uid,'12345');
});
test('normalization requires raw capital Items and preserves only verified fields',()=>{
 assert.deepEqual(normalizePurchases(body([])),{orders:0,unknown_order_lines:0,rows:[]});
 for(const raw of [{purchases:{data:{Items:[]}}},{data:{purchases:{data:{items:[]}}}},body([item(),item()]),
  body([{...item(),NmId:9007199254740992}]),body([{...item(),NmId:'00123'}])])assert.throws(()=>normalizePurchases(raw),/BROWSER_HISTORY_RESPONSE_INVALID/);
 for(const CurrencyCode of [null,'USD',undefined])assert.equal(normalizePurchases(body([{...item(),CurrencyCode}])).rows[0].currency,null);
 assert.equal(normalizePurchases(body([{...item(),CurrencyCode:'RUB',NmId:'123'}])).rows[0].product_id,'123');
 assert.throws(()=>normalizePurchases(body(Array.from({length:1001},(_,i)=>({...item(),Rid:'rid-'+i})))),/BROWSER_HISTORY_RESPONSE_INVALID/);
 const large=Array.from({length:1000},(_,i)=>({...item(),Rid:'rid-'+i,GoodsName:'x'.repeat(512)}));assert.throws(()=>normalizePurchases(body(large)),/BROWSER_HISTORY_RESPONSE_INVALID/);
});
test('observed empty OrderId preserves exact positions as unknown orders without inventing grouping',()=>{
 const rows=[item(),...Array.from({length:4},(_,i)=>({...item(),OrderId:'',Rid:'unknown-'+i}))];
 const result=normalizePurchases(body(rows));assert.equal(result.rows.length,5);
 assert.equal(result.orders,1);assert.equal(result.unknown_order_lines,4);
 assert.deepEqual(result.rows.slice(1).map(r=>r.order_id),[null,null,null,null]);
 assert.deepEqual(result.rows.slice(1).map(r=>r.line_id),['unknown-0','unknown-1','unknown-2','unknown-3']);
 for(const OrderId of [null,undefined,42,'x'.repeat(129),'bad'+String.fromCharCode(10)])
  assert.throws(()=>normalizePurchases(body([{...item(),OrderId}])),/BROWSER_HISTORY_RESPONSE_INVALID/);
});
test('snapshot digest matches Python canonical UTF-8 for synthetic Unicode and epoch times',async()=>{
 const snapshot={version:3,orders:1,rows:normalizePurchases(body([{...item(),GoodsName:'Пример 🛒 café'}])).rows,
  captured_at:1793700000.123456,source_requested_at:1793700000.001,document_time_origin_ms:1793699000123.25};
 const result=spawnSync('python3',['-c','import hashlib,json,sys; print(hashlib.sha256(json.dumps(json.load(sys.stdin),sort_keys=True,ensure_ascii=False,allow_nan=False,separators=(",", ":")).encode()).hexdigest())'],{input:JSON.stringify(snapshot),encoding:'utf8'});
 assert.equal(result.status,0);assert.equal(await snapshotDigest(snapshot),result.stdout.trim());
 assert.throws(()=>snapshotDigest({...snapshot,captured_at:1e-7}),/BROWSER_HISTORY_RESPONSE_INVALID/);
});
test('unknown import disables rearm and wrong receipt hash cannot settle it; matching lookup never resends',async t=>{
 const m=await fixture(t),send=m.api.runtime.sendNativeMessage;let badHash=false;
 m.api.runtime.sendNativeMessage=async(h,q)=>{const reply=await send(h,q);if(q.operation==='history_browser_import')throw Error('PRIVATE');
  if(q.operation==='history_browser_receipt'&&badHash)return {...reply,snapshot_sha256:'d'.repeat(64)};return reply;};
 const armed=await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry());await m.wait('SESSION_SYNC_OUTCOME_UNKNOWN');
 await assert.rejects(m.recorder.arm(),/SESSION_SYNC_OUTCOME_UNKNOWN/);await assert.rejects(m.recorder.bind(),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 badHash=true;await assert.rejects(m.recorder.receipt(),/SESSION_SYNC_OUTCOME_UNKNOWN/);badHash=false;
 assert.equal((await m.recorder.receipt({captureID:armed.capture_id})).code,'IMPORTED');
 assert.equal(m.native.filter(q=>q.operation==='history_browser_import').length,1);assert.ok(!JSON.stringify(m.statuses).includes('PRIVATE'));
});
test('normal context, unsupported account and wrong page never prepare',async t=>{
 const m=await fixture(t);m.api.extension.inIncognitoContext=false;await assert.rejects(m.recorder.arm(),/INCOGNITO_REQUIRED/);
 m.api.extension.inIncognitoContext=true;await assert.rejects(m.recorder.arm({account:'catalog'}),/BROWSER_HISTORY_ACCOUNT_INVALID/);
 m.tab.url=SOURCE_URL+'?page=2';await assert.rejects(m.recorder.arm(),/BROWSER_HISTORY_PAGE_REQUIRED/);assert.equal(m.native.length,0);
});
test('v4 receipt must preserve the unknown-order count from the exact snapshot',async t=>{
 const m=await fixture(t),send=m.api.runtime.sendNativeMessage;
 m.api.runtime.sendNativeMessage=async(h,q)=>{const reply=await send(h,q);return q.operation==='history_browser_import'?{...reply,unknown_order_lines:1}:reply;};
 await m.recorder.arm();m.api.devtools.network.onRequestFinished.emit(m.entry());await m.wait('SESSION_SYNC_OUTCOME_UNKNOWN');
 assert.equal(m.native.filter(q=>q.operation==='history_browser_import').length,1);
 assert.equal((await m.recorder.receipt()).code,'IMPORTED');
});
test('receipt recovery still accepts a strict legacy v3 receipt without unknown-order metadata',async t=>{
 const m=await fixture(t);m.api.runtime.sendNativeMessage=async(h,q)=>({version:1,request_id:q.request_id,store:'wildberries',account:'primary',capture_id:UUID,
  snapshot_sha256:'d'.repeat(64),rows:1,orders:1,source:'browser_export',imported:true,live_verified:false,authenticated_verified:false,
  snapshot_version:3,captured_at:m.clock(),source_kind:'wb_purchases',source_requested_at:m.clock(),document_time_origin_ms:1793699000123.25,config_revision:'c'.repeat(64)});
 assert.equal((await m.recorder.receipt({captureID:UUID})).code,'IMPORTED');
});
test('bare/www source equivalence is canonical in snapshot and frozen within capture',async t=>{
 const m=await fixture(t);m.tab.url='https://wildberries.ru/lk/myorders/archive';await m.recorder.arm();
 m.api.devtools.network.onRequestFinished.emit(m.entry());await m.wait('IMPORTED');assert.equal(m.native.at(-1).snapshot.source_url,SOURCE_URL);
});
test('a cancelled callback cannot replace a newly armed capture',async t=>{
 const m=await fixture(t);await m.recorder.arm();let callback;const e=m.entry();e.getContent=f=>{callback=f;};m.api.devtools.network.onRequestFinished.emit(e);
 for(let i=0;i<1000&&!callback;i++)await flush();assert.ok(callback);const armed=await m.recorder.arm();callback(JSON.stringify(body()),'');await flush();
 assert.equal(m.statuses.at(-1).capture_id,armed.capture_id);assert.equal(m.statuses.at(-1).code,'ARMED');assert.equal(m.native.filter(q=>q.operation==='history_browser_import').length,0);
});
test('UI can recover by saved UUID after panel reload and retains unknown arm block',async()=>{
 const source=(await readFile(new URL('../extensions/wb-session-capture/wb-history-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
 const controls=Object.fromEntries(['bind','arm','account','capture','receipt','status'].map(k=>['#wb-history-'+k,{value:k==='account'?'primary':'',disabled:false}]));let statusCallback;
 vm.runInNewContext(source,{chrome:{},document:{querySelector:id=>controls[id]},window:{addEventListener:()=>{}},createWBHistoryRecorder:(api,{onStatus})=>{
  statusCallback=onStatus;return {receipt:async q=>({code:'IMPORTED',capture_id:q.captureID,rows:1,orders:1})};}});
 controls['#wb-history-capture'].value=UUID;controls['#wb-history-capture'].oninput();assert.equal(controls['#wb-history-receipt'].disabled,false);
 await controls['#wb-history-receipt'].onclick();assert.match(controls['#wb-history-status'].textContent,/Заказов с номером: 1/);
 statusCallback({code:'SESSION_SYNC_OUTCOME_UNKNOWN',capture_id:UUID});assert.equal(controls['#wb-history-arm'].disabled,true);
 const other='22345678-1234-4234-8234-123456789abc';
 statusCallback({code:'SESSION_SYNC_OUTCOME_UNKNOWN',capture_id:other});
 statusCallback({code:'IMPORTED',capture_id:other,rows:1,orders:1});assert.equal(controls['#wb-history-arm'].disabled,true);
 statusCallback({code:'IMPORTED',capture_id:UUID,rows:1,orders:1});assert.equal(controls['#wb-history-arm'].disabled,false);
});
