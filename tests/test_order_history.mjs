import test from 'node:test';
import assert from 'node:assert/strict';
import {projectLamodaList,projectLamodaDetail,orderId,cacheClass} from '../extensions/wb-session-capture/order-history.mjs';
test('Lamoda projections keep membership and product facts without contacts',()=>{
 const list=projectLamodaList({orders:[{order_number:'ORDER1',private:'SECRET'}],total:1,active_total:0});
 assert.deepEqual(list,{orders:[{order_number:'ORDER1'}],total:1,active_total:0});
 const detail=projectLamodaDetail({order_number:'ORDER1',status_code:'delivered',customer:{phone:'SECRET'},cart_info:{items:[{product:{sku:'AB123456',title:'Товар',private:'SECRET'},size:null,quantity:2}]}});
 assert(!JSON.stringify({list,detail}).includes('SECRET'));assert.equal(detail.cart_info.items[0].quantity,2);
});
test('Ozon preserves only exact observed detail URLs',()=>{
 assert.equal(orderId('/my/orderdetails/?order=123456-123&selectedTab=archive'),'123456-123');
 for(const u of ['https://evil.test/my/orderdetails/?order=123456-123','/my/orderdetails/?order=123456-123&selectedTab=active','/my/orderdetails/?order=123456-123&x=1'])assert.throws(()=>orderId(u));
});
test('cache provenance never claims server freshness from a browser response',()=>{
 assert.equal(cacheClass({response:{_fromServiceWorker:true}}),'service_worker');
 assert.equal(cacheClass({response:{_fromDiskCache:true}}),'disk_cache');
 assert.equal(cacheClass({response:{status:200}}),'unknown');
});

import {createOrderHistoryRecorder,PENDING} from '../extensions/wb-session-capture/order-history.mjs';
import {sha256} from '../extensions/wb-session-capture/browser-history.mjs';
import {snapshotDigest} from '../extensions/wb-session-capture/wb-history.mjs';
const NOW=1800000000,NONCE='12345678-1234-4234-8234-123456789abc';
function event(){const listeners=new Set();return {addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f),emit:e=>{for(const f of listeners)f(e);},size:()=>listeners.size};}
function completed(promise,label){
 let timer;
 return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Missing completion: '+label)),5000);})]).finally(()=>clearTimeout(timer));
}
async function fixture(t,bag={}){
 let clock=NOW,buyer='12345',origin=NOW*1000,held=false,lockReleased=Promise.resolve(),tab={id:7,windowId:3,incognito:false,url:'https://www.lamoda.ru/sales/order/history/'},stored;
 const calls=[],events=[],statusWaiters=new Set(),network={onRequestFinished:event(),onNavigated:event()};
 const locks={request:async(_name,_options,fn)=>{
  if(held)return fn(null);held=true;let released;lockReleased=new Promise(resolve=>{released=resolve;});
  try{return await fn({});}finally{held=false;released();}
 }};
 const api={extension:{inIncognitoContext:false},storage:{local:{get:async k=>({[k]:bag[k]}),set:async o=>Object.assign(bag,structuredClone(o)),remove:async k=>{delete bag[k];}}},
 devtools:{network,inspectedWindow:{tabId:7,eval:(_s,cb)=>cb({url:tab.url,document_time_origin_ms:origin,captured_at:clock,buyer},null)}},runtime:{sendMessage:async()=>({...tab}),sendNativeMessage:async(_host,m)=>{
  calls.push(structuredClone(m));const fingerprint=await sha256({account:'primary',basis:'bound_browser_history_identity',buyer,store:'lamoda'});
  if(m.operation==='history_browser_prepare')return {version:1,request_id:m.request_id,store:m.store,account:m.account,nonce:NONCE,session_sha256:'a'.repeat(64),buyer_fingerprint:fingerprint,prepared_at:clock,valid_until:clock+120,config_revision:'c'.repeat(64),snapshot_version:9,browser_source:'profile',live_verified:false,authenticated_verified:false};
  if(m.operation==='history_browser_bind')return {version:1,request_id:m.request_id,store:m.store,account:m.account,buyer_fingerprint:m.buyer_fingerprint,config_revision:'c'.repeat(64),bound:true,live_verified:false,authenticated_verified:false};
  if(m.operation==='history_browser_import'){
   assert.ok(bag[PENDING],'durable pending must precede import dispatch');assert(!JSON.stringify(bag[PENDING]).includes('ORDER1'));const s=m.snapshot;
   stored={version:1,request_id:m.request_id,store:s.store,account:s.account,capture_id:s.capture_id,snapshot_sha256:await snapshotDigest(s),rows:1,orders:1,source:'browser_export',imported:true,live_verified:false,authenticated_verified:false,
    snapshot_version:9,browser_source:'profile',source_kind:s.source_kind,source_requested_at:s.source_requested_at,document_time_origin_ms:s.document_time_origin_ms,captured_at:s.captured_at,config_revision:s.config_revision,source_server_freshness:'unknown',source_cache:s.source_cache};return stored;
  }
  if(m.operation==='history_browser_receipt')return {...stored,request_id:m.request_id};assert.fail('unexpected operation');
 }}};
 const rec=createOrderHistoryRecorder(api,{now:()=>clock,locks,onStatus:r=>{events.push(r);for(const notify of statusWaiters)notify(r);}});t.after(()=>rec.dispose());
 const waitUnlocked=()=>completed(lockReleased,'refresh lock release');
 const waitForStatus=async expected=>{
  let notify;const processing=['PREPARING','ARMED','LIST_READY','IMPORTING'];
  const result=await completed(new Promise(resolve=>{
   notify=r=>{if(r.code===expected||!processing.includes(r.code))resolve(r);};
   statusWaiters.add(notify);notify(rec.status());
  }),'recorder '+expected).finally(()=>statusWaiters.delete(notify));
  assert.equal(result.code,expected);
  if(!processing.includes(result.code))await waitUnlocked();
  return result;
 };
 function entry(path,body,change={}){return {startedDateTime:new Date(clock*1000).toISOString(),request:{url:'https://www.lamoda.ru'+path,method:'GET'},response:{status:200,content:{mimeType:'application/json'}},getContent:cb=>cb(JSON.stringify(body),''),...change};}
 const list=()=>entry('/api/v1/orders/list?offset=0&limit=10&is_active_only=false',{orders:[{order_number:'ORDER1',private:'SECRET'}],total:1,active_total:0});
 const detail=()=>entry('/api/v1/orders/details?order_number=ORDER1',{order_number:'ORDER1',status_code:'delivered',customer:{phone:'SECRET'},cart_info:{items:[{product:{sku:'AB123456',title:'Товар'},size:null,quantity:2}]}});
 return {api,rec,bag,calls,events,locks,network,tab,list,detail,waitForStatus,waitUnlocked,getStored:()=>stored,setBuyer:v=>buyer=v,setOrigin:v=>origin=v,setClock:v=>clock=v,
  reload:()=>{origin=clock*1000;network.onNavigated.emit(tab.url);},detailPage:()=>{tab.url='https://www.lamoda.ru/sales/order/view/order_id/ORDER1';network.onNavigated.emit(tab.url);}};
}
async function listReady(f){await f.rec.arm({store:'lamoda'});f.setClock(NOW+1);f.reload();f.network.onRequestFinished.emit(f.list());await f.waitForStatus('LIST_READY');assert.equal(f.rec.status().code,'LIST_READY');}
test('explicit normal-profile Lamoda list and one observed detail import only whitelist fields',async t=>{
 const f=await fixture(t);await listReady(f);f.setClock(NOW+2);f.detailPage();f.network.onRequestFinished.emit(f.detail());await f.waitForStatus('IMPORTED');
 assert.equal(f.rec.status().code,'IMPORTED');assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,1);assert.equal(f.bag[PENDING],undefined);
 const s=f.calls.find(x=>x.operation==='history_browser_import').snapshot;assert.equal(s.version,9);assert.equal(s.source_server_freshness,'unknown');assert.equal(s.browser_source,'profile');assert.equal(s.source_cache,'unknown');
 assert(!JSON.stringify(s).includes('SECRET'));assert(!JSON.stringify(s).includes('"12345"'));assert.equal(s.projection.details[0].cart_info.items[0].quantity,2);
});
test('unarmed source events do not prepare or import anything',async t=>{const f=await fixture(t);assert.equal(f.network.onRequestFinished.size(),0);f.network.onRequestFinished.emit(f.list());assert.equal(f.calls.length,0);});
test('old Lamoda bootstrap is refused at binding without a native write',async t=>{const f=await fixture(t);f.setOrigin((NOW-121)*1000);await assert.rejects(f.rec.bind({store:'lamoda'}),/SOURCE_EXPIRED/);assert.equal(f.calls.length,0);});
for(const mutation of ['buyer','document','foreign','stale'])test('capture stops before dispatch when '+mutation+' changes',async t=>{
 const f=await fixture(t);await listReady(f);f.setClock(NOW+2);f.detailPage();
 if(mutation==='buyer')f.setBuyer('98765');if(mutation==='document')f.setOrigin((NOW-121)*1000);
 if(mutation==='foreign'){f.tab.url='https://evil.test/';f.network.onNavigated.emit(f.tab.url);}if(mutation==='stale')f.setClock(NOW+121);
 f.network.onRequestFinished.emit(f.detail());
 await f.waitForStatus({buyer:'BROWSER_HISTORY_IDENTITY_MISMATCH',document:'BROWSER_HISTORY_SOURCE_EXPIRED',foreign:'TAB_CHANGED',stale:'BROWSER_HISTORY_CAPTURE_EXPIRED'}[mutation]);
 assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,0);assert.notEqual(f.rec.status().code,'IMPORTED');
});
test('import UNKNOWN persists across panel reload and resolves only exact receipt, never resend',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_import')throw Error('PRIVATE');return r;};
 await listReady(f);f.setClock(NOW+2);f.detailPage();f.network.onRequestFinished.emit(f.detail());await f.waitForStatus('SESSION_SYNC_OUTCOME_UNKNOWN');assert.equal(f.rec.status().code,'SESSION_SYNC_OUTCOME_UNKNOWN');assert(f.bag[PENDING]);
 const recovered=createOrderHistoryRecorder(f.api,{now:()=>NOW+200,locks:f.locks});t.after(()=>recovered.dispose());assert.equal((await recovered.restore()).code,'SESSION_SYNC_OUTCOME_UNKNOWN');
 await assert.rejects(recovered.arm({store:'ozon'}),/UNKNOWN/);await assert.rejects(recovered.bind({store:'lamoda'}),/UNKNOWN/);
 const ok=await recovered.receipt();assert.equal(ok.code,'IMPORTED');assert.equal(f.bag[PENDING],undefined);assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,1);
});
test('receipt with correct hash but changed counts cannot clear durable UNKNOWN',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);return m.operation==='history_browser_import'||m.operation==='history_browser_receipt'?{...r,rows:2}:r;};
 await listReady(f);f.setClock(NOW+2);f.detailPage();f.network.onRequestFinished.emit(f.detail());await f.waitForStatus('SESSION_SYNC_OUTCOME_UNKNOWN');assert.equal(f.rec.status().code,'SESSION_SYNC_OUTCOME_UNKNOWN');await assert.rejects(f.rec.receipt(),/UNKNOWN/);assert(f.bag[PENDING]);
});
test('bind UNKNOWN reconciles with a new prepare and never repeats the bind',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_bind')throw Error('PRIVATE');return r;};
 await assert.rejects(f.rec.bind({store:'lamoda'}),/UNKNOWN/);assert.equal(f.bag[PENDING].kind,'bind');
 await assert.rejects(f.rec.arm({store:'lamoda'}),/UNKNOWN/);await f.rec.checkBinding({store:'lamoda'});assert.equal(f.bag[PENDING],undefined);
 assert.deepEqual(f.calls.map(x=>x.operation),['history_browser_bind','history_browser_prepare']);
});

test('a document predating same-client arm is refused despite server skew allowance',async t=>{
 const f=await fixture(t);await f.rec.arm({store:'lamoda'});f.setClock(NOW+1);f.setOrigin((NOW-1)*1000);f.network.onRequestFinished.emit(f.list());await f.waitForStatus('BROWSER_HISTORY_SOURCE_EXPIRED');
 assert.equal(f.rec.status().code,'BROWSER_HISTORY_SOURCE_EXPIRED');assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,0);
});
test('buyer rotation while response content is read never dispatches',async t=>{
 const f=await fixture(t);await listReady(f);f.setClock(NOW+2);f.detailPage();const e=f.detail(),get=e.getContent;e.getContent=cb=>{f.setBuyer('98765');get(cb);};f.network.onRequestFinished.emit(e);await f.waitForStatus('BROWSER_HISTORY_IDENTITY_MISMATCH');
 assert.equal(f.rec.status().code,'BROWSER_HISTORY_IDENTITY_MISMATCH');assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,0);
});
for(const change of [r=>r.snapshot_sha256='d'.repeat(64),r=>r.snapshot_version=8,r=>r.source_cache='network',r=>r.config_revision='d'.repeat(64),r=>r.live_verified=true,r=>r.raw='PRIVATE'])
test('malformed native import receipt retains durable UNKNOWN '+change.toString(),async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_import')change(r);return r;};
 await listReady(f);f.setClock(NOW+2);f.detailPage();f.network.onRequestFinished.emit(f.detail());await f.waitForStatus('SESSION_SYNC_OUTCOME_UNKNOWN');assert.equal(f.rec.status().code,'SESSION_SYNC_OUTCOME_UNKNOWN');assert(f.bag[PENDING]);
 await assert.rejects(f.rec.arm({store:'ozon'}),/UNKNOWN/);assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,1);
});
test('pending persistence failure prevents native dispatch',async t=>{
 const f=await fixture(t);await listReady(f);f.api.storage.local.set=async()=>{throw Error('PRIVATE');};f.setClock(NOW+2);f.detailPage();f.network.onRequestFinished.emit(f.detail());await f.waitForStatus('BROWSER_HISTORY_RESPONSE_INVALID');assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,0);
});
test('corrupt persisted custody is fail-closed across both stores',async t=>{
 const f=await fixture(t,{[PENDING]:{kind:'import',cookie:'PRIVATE'}});await assert.rejects(f.rec.restore(),/UNKNOWN/);for(const store of ['ozon','lamoda']){await assert.rejects(f.rec.bind({store}),/UNKNOWN/);await assert.rejects(f.rec.arm({store}),/UNKNOWN/);}assert.equal(f.calls.length,0);
});
test('shared refresh lock blocks parallel panel and is released after cancellation',async t=>{
 const f=await fixture(t);await f.rec.arm({store:'lamoda'});const other=createOrderHistoryRecorder(f.api,{now:()=>NOW,locks:f.locks});t.after(()=>other.dispose());
 await assert.rejects(other.arm({store:'lamoda'}),/BUSY/);f.rec.dispose();await f.waitUnlocked();await other.arm({store:'lamoda'});assert.equal(other.status().code,'ARMED');
});

import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
async function broker(){const src=await readFile(new URL('../extensions/wb-session-capture/catalog-background.mjs',import.meta.url),'utf8');let listener;const tab={id:7,windowId:3,incognito:false,url:'https://www.lamoda.ru/sales/order/history/'};
 const chrome={extension:{inIncognitoContext:false},runtime:{id:'own',onMessage:{addListener:f=>listener=f}},tabs:{get:async()=>({...tab})}};
 vm.runInNewContext(src.slice(src.indexOf('chrome.runtime.onMessage.addListener')),{chrome,URL});return {tab,call:(q,sender={id:'own'})=>new Promise(resolve=>{if(listener(q,sender,resolve)!==true)resolve(null);})};}
test('metadata broker only exposes exact owned normal-profile store history routes',async()=>{
 const b=await broker();for(const [store,urls] of Object.entries({ozon:['https://www.ozon.ru/my/orderlist/','https://www.ozon.ru/my/orderdetails/?order=123456-123&selectedTab=archive'],lamoda:['https://www.lamoda.ru/sales/order/history/','https://www.lamoda.ru/sales/order/view/order_id/ORDER1']})){
  const q={operation:store+'_order_history_profile_tab',tabId:7};for(const u of urls){b.tab.url=u;assert.equal((await b.call(q)).url,u);assert((await b.call({...q,extra:true})).error);assert.equal(await b.call(q,{id:'foreign'}),null);b.tab.incognito=true;assert((await b.call(q)).error);b.tab.incognito=false;}
  for(const u of [urls[0]+'?token=PRIVATE','https://evil.test/','http://www.'+store+'.ru/']){b.tab.url=u;assert((await b.call(q)).error);}
 }
});
test('new order UI never arms on mount and exposes explicit recovery without resend',async()=>{
 const src=(await readFile(new URL('../extensions/wb-session-capture/order-history-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
 const controls=Object.fromEntries(['store','account','bind','check-binding','arm','receipt','capture','status'].map(k=>['#order-history-'+k,{value:k==='store'?'lamoda':'primary',disabled:false,textContent:'',dataset:{}}])),calls=[];
 let shown,code;const mounted=new Promise(resolve=>{shown=resolve;});
 Object.defineProperty(controls['#order-history-status'].dataset,'code',{get:()=>code,set:value=>{code=value;shown(value);}});
 vm.runInNewContext(src,{chrome:{},document:{querySelector:k=>controls[k]},window:{addEventListener:()=>{}},createOrderHistoryRecorder:()=>({restore:async()=>({code:'IDLE'}),arm:async x=>{calls.push(x);return {code:'ARMED'};},status:()=>({code:'IDLE'})})});
 assert.equal(await completed(mounted,'initial history UI render'),'IDLE');assert.equal(calls.length,0);await controls['#order-history-arm'].onclick();assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{store:'lamoda',account:'primary'}]);
});

import {projectOzonDocument} from '../extensions/wb-session-capture/order-history.mjs';
const widget={shipmentId:'123456',header:[{type:'textIcon',textIcon:{text:{text:'Получен 15 ноября'}}}],items:[{sellers:[{name:'PRIVATE',products:[{title:{name:{text:'Товар Ozon'},common:{action:{id:'456789'}}},price:{price:[{text:'99 ₽'}]},addToCartButton:{action:{id:'456789'}},phone:'SECRET'}]}]}]};
const FakeParser=class{parseFromString(){return {querySelectorAll:()=>[{getAttribute:()=>JSON.stringify(widget)}]};}};
async function ozonFixture(t){
 const f=await fixture(t),oldParser=globalThis.DOMParser;globalThis.DOMParser=FakeParser;t.after(()=>{globalThis.DOMParser=oldParser;});
 f.tab.url='https://www.ozon.ru/my/orderlist/';f.setOrigin((NOW-1000)*1000);
 f.api.devtools.inspectedWindow.eval=(_s,cb)=>cb({url:f.tab.url,document_time_origin_ms:f.origin??(NOW-1000)*1000,captured_at:f.clock??NOW},null);
 const cookie={name:'__Secure-user-id',value:'12345',domain:'.ozon.ru',hostOnly:false,path:'/',secure:true,storeId:'profile'};
 f.api.cookies={getAllCookieStores:async()=>[{id:'profile',tabIds:[7]}],getAll:async q=>{assert.deepEqual(q,{domain:'ozon.ru',name:'__Secure-user-id',storeId:'profile'});return [{...cookie}];}};
 const fingerprint=await sha256({account:'primary',basis:'bound_http_history_identity',buyer:cookie.value,store:'ozon'}),send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_prepare')return {...r,snapshot_version:8,buyer_fingerprint:fingerprint};if(m.operation==='history_browser_import')return {...r,snapshot_version:8};return r;};
 return Object.assign(f,{cookie});
}
const ozonList=clock=>({startedDateTime:new Date(clock*1000).toISOString(),request:{method:'POST',url:'https://www.ozon.ru/api/entrypoint-api.bx/page/json/v2?url='+encodeURIComponent('/my/orderlist?selectedTab=archive&page_changed=true'),postData:{mimeType:'application/json',text:'{}'}},
 response:{status:200,content:{mimeType:'application/json'}},getContent:cb=>cb(JSON.stringify({widgetStates:{'orderList-1':JSON.stringify({ordersV2:[{common:{action:{link:'/my/orderdetails/?order=123456-123&selectedTab=archive'}}}]})}}),'')});
async function ozonReady(f){await f.rec.arm({store:'ozon'});f.clock=NOW+1;f.setClock(f.clock);f.network.onRequestFinished.emit(ozonList(f.clock));await f.waitForStatus('LIST_READY');assert.equal(f.rec.status().code,'LIST_READY');}
test('Ozon root first-party UID and observed POST list authorize exactly one rendered detail',async t=>{
 const f=await ozonFixture(t);await ozonReady(f);f.clock=NOW+2;f.origin=f.clock*1000;f.setClock(f.clock);f.tab.url='https://www.ozon.ru/my/orderdetails/?order=123456-123&selectedTab=archive';f.network.onNavigated.emit(f.tab.url);
 f.network.onRequestFinished.emit({startedDateTime:new Date(f.clock*1000).toISOString(),request:{method:'GET',url:f.tab.url},response:{status:200,_fromServiceWorker:true,content:{mimeType:'text/html'}},getContent:cb=>cb('<html>synthetic</html>','')});await f.waitForStatus('IMPORTED');
 assert.equal(f.rec.status().code,'IMPORTED');const s=f.calls.find(x=>x.operation==='history_browser_import').snapshot;
 assert.equal(s.version,8);assert.equal(s.source_cache,'service_worker');assert.equal(s.source_server_freshness,'unknown');assert.equal(s.projection.shipments[0].products[0].product_id,'456789');assert(!JSON.stringify(s).includes('SECRET'));assert(!JSON.stringify(s).includes('PRIVATE'));
});
for(const patch of [{value:'0'},{domain:'.evil.test'},{path:'/else'},{hostOnly:true},{secure:false},{partitionKey:{}},{expirationDate:NOW-1}])
test('Ozon identity proof rejects cookie shadowing or invalid cookie '+JSON.stringify(patch),async t=>{
 const f=await ozonFixture(t);Object.assign(f.cookie,patch);await assert.rejects(f.rec.arm({store:'ozon'}),/IDENTITY/);assert.equal(f.calls.length,0);
});
test('Ozon duplicate identity cookies are never selected by order',async t=>{
 const f=await ozonFixture(t),get=f.api.cookies.getAll;f.api.cookies.getAll=async q=>{const c=await get(q);return [...c,...c];};await assert.rejects(f.rec.arm({store:'ozon'}),/IDENTITY/);assert.equal(f.calls.length,0);
});

import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
test('synthetic Lamoda and Ozon projections and canonical snapshot digests match real Python normalizers',async t=>{
 const lamoda=await fixture(t);await listReady(lamoda);lamoda.setClock(NOW+2);lamoda.detailPage();lamoda.network.onRequestFinished.emit(lamoda.detail());await lamoda.waitForStatus('IMPORTED');
 const l=lamoda.calls.find(x=>x.operation==='history_browser_import').snapshot;
 const o={...l,version:8,store:'ozon',source_kind:'ozon_browser_rendered_snapshot',projection:projectOzonDocument('<html/>','https://www.ozon.ru/my/orderdetails/?order=123456-123&selectedTab=archive',['/my/orderdetails/?order=123456-123&selectedTab=archive'],FakeParser)};
 const script="import json,sys;sys.path.insert(0,'src');from ozon_mcp.browser_order_history import normalize,_rows;from ozon_mcp.accounts.core import digest;x=normalize(json.load(sys.stdin));print(json.dumps({'sha':digest(x),'rows':len(_rows(x))}))";
 for(const snapshot of [l,o]){const result=JSON.parse(execFileSync('.venv/bin/python',['-B','-c',script],{cwd:fileURLToPath(new URL('..',import.meta.url)),input:JSON.stringify(snapshot),encoding:'utf8',timeout:10000}));assert.equal(result.sha,await snapshotDigest(snapshot));assert.equal(result.rows,1);}
});

test('bind UNKNOWN recovered after panel reload permits a later new arm',async t=>{
 const f=await fixture(t),send=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(h,m)=>{const r=await send(h,m);if(m.operation==='history_browser_bind')throw Error('PRIVATE');return r;};
 await assert.rejects(f.rec.bind({store:'lamoda'}),/UNKNOWN/);
 const after=createOrderHistoryRecorder(f.api,{now:()=>NOW,locks:f.locks});t.after(()=>after.dispose());await after.restore();await after.checkBinding({store:'lamoda'});
 assert.equal(f.bag[PENDING],undefined);await f.waitUnlocked();await after.arm({store:'lamoda'});assert.equal(after.status().code,'ARMED');
});

for(const mode of ['unavailable','conflict'])test('actual Ozon title action identifies unavailable products and refuses conflicting cart identity '+mode,()=>{
 const w=structuredClone(widget),p=w.items[0].sellers[0].products[0];p.title.common={action:{id:mode==='conflict'?'999999':'456789'}};
 if(mode==='unavailable')delete p.addToCartButton;
 const Parser=class{parseFromString(){return {querySelectorAll:()=>[{getAttribute:()=>JSON.stringify(w)}]};}};
 const act=()=>projectOzonDocument('<html/>','https://www.ozon.ru/my/orderdetails/?order=123456-123',['/my/orderdetails/?order=123456-123'],Parser);
 if(mode==='conflict')assert.throws(act,/RESPONSE_INVALID/);else assert.equal(act().shipments[0].products[0].product_id,'456789');
});
for(const [name,change,code] of [
 ['eval exception',(_v,cb)=>cb(undefined,{isException:true,value:'PRIVATE-cookie'}),'BROWSER_HISTORY_IDENTITY_EVAL_EXCEPTION'],
 ['eval protocol failure',(_v,cb)=>cb(undefined,{isError:true,description:'PRIVATE-cookie'}),'BROWSER_HISTORY_IDENTITY_EVAL_ERROR'],
 ['unclassified callback',(_v,cb)=>cb(undefined,{}),'BROWSER_HISTORY_IDENTITY_EVAL_CALLBACK'],
 ['return shape',(v,cb)=>cb({...v,unexpected:'PRIVATE-cookie'},null),'BROWSER_HISTORY_IDENTITY_SHAPE_INVALID'],
 ['frame URL',(v,cb)=>cb({...v,url:'https://example.test/'},null),'BROWSER_HISTORY_IDENTITY_URL_MISMATCH'],
 ['invalid time',(v,cb)=>cb({...v,document_time_origin_ms:0},null),'BROWSER_HISTORY_IDENTITY_TIME_INVALID']
])test('identity diagnostic identifies '+name+' without dispatch or sensitive errors',async t=>{
 const f=await fixture(t),evaluate=f.api.devtools.inspectedWindow.eval;
 f.api.devtools.inspectedWindow.eval=(s,cb)=>evaluate(s,v=>change(v,cb));
 await assert.rejects(f.rec.bind({store:'lamoda'}),e=>e.message===code&&!e.message.includes('PRIVATE'));
 assert.equal(f.calls.length,0);assert.equal(f.bag[PENDING],undefined);
});
function sortedStorage(value){return Array.isArray(value)?value.map(sortedStorage):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,sortedStorage(value[k])])):value;}
function reorderStorage(f){const get=f.api.storage.local.get;f.api.storage.local.get=async key=>sortedStorage(await get(key));}
test('Chrome sorted storage keys preserve exact bind values without false UNKNOWN',async t=>{
 const f=await fixture(t);reorderStorage(f);
 assert.equal((await f.rec.bind({store:'lamoda'})).code,'BOUND');
 assert.equal(f.calls.filter(x=>x.operation==='history_browser_bind').length,1);assert.equal(f.bag[PENDING],undefined);
});
test('Chrome sorted nested receipt metadata preserve import and reconciliation',async t=>{
 const f=await fixture(t);reorderStorage(f);await listReady(f);f.setClock(NOW+2);f.detailPage();f.network.onRequestFinished.emit(f.detail());await f.waitForStatus('IMPORTED');
 assert.equal(f.rec.status().code,'IMPORTED');assert.equal(f.calls.filter(x=>x.operation==='history_browser_import').length,1);assert.equal(f.bag[PENDING],undefined);
});
test('a changed pending value still prevents native dispatch even when keys are sorted',async t=>{
 const f=await fixture(t);const set=f.api.storage.local.set;f.api.storage.local.set=async values=>{await set(values);if(f.bag[PENDING])f.bag[PENDING].buyer_fingerprint='f'.repeat(64);};reorderStorage(f);
 await assert.rejects(f.rec.bind({store:'lamoda'}),/UNKNOWN/);assert.equal(f.calls.length,0);assert(f.bag[PENDING]);
});
test('actual Ozon archive list without trailing slash remains the same restricted route',async t=>{
 const observed='https://www.ozon.ru/my/orderlist?selectedTab=archive',b=await broker();b.tab.url=observed;
 assert.equal((await b.call({operation:'ozon_order_history_profile_tab',tabId:7})).url,observed);
 const f=await ozonFixture(t);f.tab.url=observed;await ozonReady(f);
 for(const bad of ['https://www.ozon.ru/my/orderlist//?selectedTab=archive','https://www.ozon.ru/my/orderlist?selectedTab=active','https://www.ozon.ru/my/orderlist?selectedTab=archive&pay=1']){
  b.tab.url=bad;assert((await b.call({operation:'ozon_order_history_profile_tab',tabId:7})).error);
 }
});
