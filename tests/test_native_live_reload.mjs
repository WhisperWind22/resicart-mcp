import test from 'node:test';
import assert from 'node:assert/strict';
import {send} from '../extensions/wb-session-capture/stores.mjs';
import {safeImportCode,NativeImportError} from '../extensions/wb-session-capture/native-bridge.mjs';
const snapshot={store:'ozon',scope:'catalog',context_id:'home'};
const fixture=(change={})=>({runtime:{sendNativeMessage:async(_host,r)=>({version:1,request_id:r.request_id,
 store:r.snapshot.store,scope:r.snapshot.scope,context_id:r.context_id,imported:true,live_verified:false,
 authenticated_verified:false,reload_strategy:'native_live_reload',address_verification_required:true,...change})}});
test('catalogue accepts exact native live reload receipt without extra metadata',async()=>{
 const r=await send(fixture(),snapshot);assert.equal(r.reload_strategy,'native_live_reload');
 assert.equal(r.live_verified,false);assert.equal(r.authenticated_verified,false);
});
for(const scope of ['account'])test('native live reload cannot label an account receipt',async()=>{
 await assert.rejects(send(fixture(),{...snapshot,scope,context_id:'primary'}),/NATIVE_RECEIPT_INVALID/);
});
for(const change of [{reload_strategy:'native_live_reload_extra'},{extra:true},{live_verified:true}])
test('new strategy does not relax exact receipt validation '+JSON.stringify(change),async()=>{
 await assert.rejects(send(fixture(change),snapshot),/NATIVE_RECEIPT_INVALID/);
});
for(const error of ['CATALOG_RELOAD_POLICY_INVALID','OZON_HISTORY_BUYER_MISMATCH'])test('known prewrite refusal is typed '+error,async()=>{
 assert.equal(safeImportCode(error),error);
 await assert.rejects(send(fixture({imported:false,error}),snapshot),e=>e instanceof NativeImportError&&e.imported===false&&e.message===error);
 assert.equal(safeImportCode(error+'_PRIVATE'),null);
});

test('standalone catalogue metadata preserves live reload without extending its lifetime',async()=>{
 const state=await import('../extensions/wb-session-capture/store-state.mjs');
 const now=1800000000,s={...snapshot,captured_at:now};
 const r=await send(fixture(),s),record=state.fromReceipt(s,r,now+20);
 assert.equal(record.valid_until,now+3600);assert.equal(state.describe(record,now+20).restart_required,false);
 const bag={},api={storage:{local:{set:async x=>Object.assign(bag,x),get:async k=>({[k]:bag[k]})}}};
 await state.save(api,record);assert.deepEqual(await state.load(api,'ozon','catalog','home'),record);
 assert.throws(()=>state.fromReceipt({...s,scope:'account'},{...r,scope:'account'},now),/SESSION_RECEIPT_INVALID/);
 assert.equal(state.describe({...record,scope:'account'},now).state,'unknown');
 assert.equal(state.describe({...record,reload_strategy:'native_live_reload_extra'},now).state,'unknown');
});

for(const strategy of ['restart_required','new_account_reader_per_call'])test('legacy account reload strategy remains accepted '+strategy,async()=>{
 const r=await send(fixture({reload_strategy:strategy}),{...snapshot,scope:'account',context_id:'primary'});
 assert.equal(r.reload_strategy,strategy);
});
