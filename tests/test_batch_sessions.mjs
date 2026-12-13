import assert from 'node:assert/strict';
import test from 'node:test';
import {collect, STORES} from '../extensions/wb-session-capture/stores.mjs';
let batch;
try { batch=await import('../extensions/wb-session-capture/batch.mjs'); } catch {}

export function browser() {
 const tabs=Object.entries(STORES).map(([store,s],i)=>({id:i+1,windowId:11,incognito:true,url:`https://${s.hosts[0]}/`,store}));
 const sent=[],reads=[];
 const api={extension:{inIncognitoContext:true}, tabs:{query:async()=>[tabs[0]],get:async id=>structuredClone(tabs.find(t=>t.id===id))},
  cookies:{getAllCookieStores:async()=>[{id:'private',tabIds:tabs.map(t=>t.id)}],getAll:async d=>{reads.push(d);
   return d.partitionKey?[]:[{name:'fixture',value:'SECRET_COOKIE',domain:'.'+d.domain,path:'/',secure:true,httpOnly:true,
    hostOnly:false,session:true,sameSite:'lax',storeId:d.storeId}];}},
  permissions:{contains:async()=>true},
  runtime:{sendNativeMessage:async(host,m)=>{sent.push(m);return {version:1,request_id:m.request_id,imported:true,
    store:m.snapshot.store,scope:m.snapshot.scope,context_id:m.context_id,live_verified:false,authenticated_verified:false,
    reload_strategy:'restart_required',address_verification_required:false};}}};
 return {api,tabs,sent,reads};
}
function entry(store,extra={}) { return {store,scope:'catalog',context:'home',tabId:Object.keys(STORES).indexOf(store)+1,...extra}; }
function ready(){assert.ok(batch,'batch coordinator missing');}

test('explicit inactive incognito tab, not whichever tab happens to be active',async()=>{
 const {api}=browser();const d=await collect(api,'lavka',{context:'home',tabId:4,userAgent:'Fixture'});
 assert.equal(d.store,'lavka');assert.equal(d.cookies[0].domain,'.lavka.yandex.ru');
});
test('explicit tab cannot navigate during cookie export',async()=>{
 const {api,tabs}=browser();api.cookies.getAll=async()=>{tabs[3].url='https://evil.invalid/';return [{name:'x',value:'x',domain:'.lavka.yandex.ru',path:'/',secure:true,httpOnly:true,hostOnly:false,sameSite:'lax',session:true,storeId:'private'}];};
 await assert.rejects(collect(api,'lavka',{context:'home',tabId:4,userAgent:'Fixture'}),/TAB_CHANGED/);
});
test('cookie store mapping is checked after collection too',async()=>{
 const {api}=browser();let n=0;api.cookies.getAllCookieStores=async()=>[{id:++n===1?'private':'different',tabIds:[4]}];
 await assert.rejects(collect(api,'lavka',{context:'home',tabId:4,userAgent:'Fixture'}),/COOKIE_STORE_CHANGED/);
});
test('an account cookie snapshot requires explicit consent even in batch',async()=>{
 ready();const {api,sent}=browser();const r=await batch.runBatch(api,[entry('ozon',{scope:'account'})],{userAgent:'Fixture'});
 assert.equal(r.results[0].code,'ACCOUNT_CONSENT_REQUIRED');assert.equal(sent.length,0);
});
test('updates all 13 stores with separate receipts and no credential values in results',async()=>{
 ready();const {api,sent}=browser();const selections=Object.keys(STORES).map(s=>entry(s));let wb=0;
 const r=await batch.runBatch(api,selections,{userAgent:'Fixture',wbProvider:async()=>{wb++;return {imported:true,live_verified:false,authenticated_verified:false,reload_strategy:'new_reader_per_request',valid_until:Date.now()/1000+1800};}});
 assert.equal(r.results.length,13);assert.equal(r.imported,13);assert.equal(sent.length,12);assert.equal(wb,1);
 assert.equal(new Set(sent.map(m=>m.snapshot.store)).size,12);assert.ok(!JSON.stringify(r).includes('SECRET_COOKIE'));
});
test('one rejection does not cancel the other store',async()=>{
 ready();const {api,sent}=browser();const native=api.runtime.sendNativeMessage;
 api.runtime.sendNativeMessage=async(h,m)=>m.snapshot.store==='ozon'?{version:1,request_id:m.request_id,store:'ozon',scope:'catalog',context_id:'home',imported:false,live_verified:false,authenticated_verified:false,error:'SESSION_IMPORT_BUSY'}:native(h,m);
 const r=await batch.runBatch(api,[entry('ozon'),entry('lavka')],{userAgent:'Fixture'});
 assert.equal(r.results[0].code,'SESSION_IMPORT_BUSY');assert.equal(r.results[1].imported,true);assert.equal(sent.length,1);
});
test('missing WB request is not replaced with cookies or guessed Bearer',async()=>{
 ready();const {api,sent}=browser();const r=await batch.runBatch(api,[entry('wildberries'),entry('lavka')],{userAgent:'Fixture'});
 assert.equal(r.results.find(x=>x.store==='wildberries').code,'WB_REQUEST_CAPTURE_REQUIRED');assert.equal(sent.length,1);
});
test('native error after dispatch has unknown outcome, never successful refresh',async()=>{
 ready();const {api,sent}=browser();api.runtime.sendNativeMessage=async(h,m)=>{sent.push(m);throw new Error('SECRET_VALUE');};
 const r=await batch.runBatch(api,[entry('ozon')],{userAgent:'Fixture'});
 assert.equal(r.results[0].imported,null);assert.equal(r.results[0].code,'SESSION_SYNC_OUTCOME_UNKNOWN');assert.equal(sent.length,1);
 assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('cancellation before dispatch has no write',async()=>{
 ready();const {api,sent}=browser();const controller=new AbortController();api.cookies.getAll=async()=>{controller.abort();return [{name:'x',value:'x',domain:'.ozon.ru',path:'/',secure:true,httpOnly:true,hostOnly:false,sameSite:'lax',session:true,storeId:'private'}];};
 const r=await batch.runBatch(api,[entry('ozon'),entry('lavka')],{userAgent:'Fixture',signal:controller.signal});
 assert.equal(sent.length,0);assert.ok(r.results.every(x=>x.code==='BATCH_CANCELLED'));
});
test('batch parameters are snapshotted before first await',async()=>{
 ready();const {api,sent}=browser();const entries=[entry('ozon'),entry('lavka')];const original=api.cookies.getAll;
 api.cookies.getAll=async d=>{entries[1].scope='account';entries[1].context='different';return original(d);};
 await batch.runBatch(api,entries,{userAgent:'Fixture'});assert.equal(sent[1].snapshot.scope,'catalog');assert.equal(sent[1].context_id,'home');
});
test('duplicate stores rejected to avoid two accounts on the same browser jar',async()=>{
 ready();const {api,sent}=browser();await assert.rejects(batch.runBatch(api,[entry('ozon'),entry('ozon',{context:'other'})],{userAgent:'Fixture'}),/BATCH_DUPLICATE_STORE/);assert.equal(sent.length,0);
});
test('no selected store, oversized selection or extra settings are rejected',async()=>{
 ready();const {api}=browser();for(const entries of [[],Array(14).fill(entry('ozon')),[entry('ozon',{token:'SECRET'})]])await assert.rejects(batch.runBatch(api,entries,{userAgent:'Fixture'}),/BATCH_/);
});
test('batch only requests the selected permissions',()=>{
 ready();const p=batch.batchPermissions([entry('lavka'),entry('lamoda')]);
 assert.deepEqual(p.permissions,['cookies']);assert.deepEqual(p.origins.sort(),['https://*.lamoda.ru/*','https://lavka.yandex.ru/*']);
 assert.ok(!p.origins.includes('https://*.yandex.ru/*'));
 assert.ok(!JSON.stringify(p).includes('all_urls'));
});
test('preferences are strict non-secret settings, not grants',()=>{
 ready();const p=batch.preferences([entry('lavka',{scope:'account'})]);assert.ok(!JSON.stringify(p).includes('tabId'));assert.ok(!JSON.stringify(p).includes('accountConsent'));
 assert.throws(()=>batch.restorePreferences({...p,cookies:'SECRET'}),/BATCH_/);
 const r=batch.restorePreferences(p);assert.equal(r[0].store,'lavka');assert.ok(!r[0].accountConsent);
});
test('saved preferences reject numeric context, unsupported store and credentials',()=>{
 ready();for(const change of [{context:123},{store:'__proto__'},{scope:'checkout'},{headers:{authorization:'secret'}}])assert.throws(()=>batch.preferences([entry('ozon',change)]),/BATCH_/);
});
test('normal profile cookie jar is never queried by the batch',async()=>{
 ready();const {api,reads,sent}=browser();api.extension.inIncognitoContext=false;
 const r=await batch.runBatch(api,[entry('ozon')],{userAgent:'Fixture'});
 assert.equal(reads.length,0);assert.equal(sent.length,0);assert.equal(r.results[0].code,'INCOGNITO_REQUIRED');
});
test('account scope never leaks into ordinary catalogue profile',async()=>{
 ready();const {api,sent}=browser();await batch.runBatch(api,[entry('ozon',{scope:'account',context:'primary',accountConsent:true})],{userAgent:'Fixture'});
 assert.equal(sent.length,1);assert.equal(sent[0].snapshot.scope,'account');assert.equal(sent[0].context_id,'primary');
});
test('request provider waits after cookie stores, preserving user-visible result order',async()=>{
 ready();const {api,sent}=browser();let count=-1;
 const r=await batch.runBatch(api,[entry('wildberries'),entry('ozon')],{userAgent:'Fixture',wbProvider:async()=>{
 count=sent.length;throw new Error('WB_CAPTURE_TIMEOUT');}});
 assert.equal(count,1);assert.equal(r.results[0].store,'wildberries');assert.equal(r.results[1].store,'ozon');
});
test('unknown or foreign native receipt is never displayed or accepted',async()=>{
 ready();const {api}=browser();api.runtime.sendNativeMessage=async(h,m)=>({version:1,request_id:m.request_id,store:'lavka',scope:'account',context_id:'another',imported:true,live_verified:false,authenticated_verified:false,reload_strategy:'restart_required',secret:'SENSITIVE'});
 const r=await batch.runBatch(api,[entry('ozon')],{userAgent:'Fixture'});assert.equal(r.results[0].imported,null);assert.ok(!JSON.stringify(r).includes('SENSITIVE'));
});
test('callback exceptions do not duplicate successful import',async()=>{
 ready();const {api,sent}=browser();const r=await batch.runBatch(api,[entry('ozon'),entry('lamoda')],{userAgent:'Fixture',onResult:()=>{throw new Error('UI error');}});
 assert.equal(sent.length,2);assert.equal(r.imported,2);
});
test('ambiguous duplicate tabs cannot pick a random account',async()=>{
 ready();const {api,tabs,sent}=browser();api.tabs.query=async()=>[tabs[0],{...tabs[0],id:900}];
 const r=await batch.runBatch(api,[{store:'ozon',scope:'catalog',context:'home'}],{userAgent:'Fixture'});
 assert.equal(r.results[0].code,'BATCH_TAB_AMBIGUOUS');assert.equal(sent.length,0);
});
test('parent Yandex SSO permission is explicit and not part of default catalogue batch',()=>{
 ready();assert.ok(!batch.batchPermissions([entry('lavka')]).origins.includes('https://*.yandex.ru/*'));
 assert.ok(batch.batchPermissions([entry('lavka',{scope:'account',ssoConsent:true})]).origins.includes('https://*.yandex.ru/*'));
});
