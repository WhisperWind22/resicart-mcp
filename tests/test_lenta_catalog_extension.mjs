import test from 'node:test';import assert from 'node:assert/strict';
import {projectLentaCatalog,sendLentaCatalog,readLentaCatalogReceipt} from '../extensions/wb-session-capture/lenta-catalog.mjs';
const CAP='11111111-1111-4111-8111-111111111111',REQ='22222222-2222-4222-8222-222222222222';
const body=()=>({items:[{id:345136,name:'Хлеб',slug:'hleb',storeId:377,prices:{price:8499,priceRegular:8999,cost:8499,costRegular:8999,isLoyaltyCardPrice:false,isPromoactionPrice:true,isQuantPrice:false,isSubscriptionPrice:false},images:[{id:345136,position:1,medium:'https://cdn.api.lenta.com/resample/webp/500x500/photo/345136/0123456789abcdef.png'}]}],total:116});
test('public projection never enumerates private fields and preserves conditions',()=>{
 const raw=body();for(const obj of [raw,raw.items[0],raw.items[0].prices,raw.items[0].images[0]])Object.defineProperty(obj,'private',{enumerable:true,get(){throw Error('PRIVATE');}});
 const rows=projectLentaCatalog(raw);assert.equal(rows[0].prices.isPromoactionPrice,true);assert(!JSON.stringify(rows).includes('private'));
});
for(const change of [b=>b.items[0].images[0].id=999,b=>b.items[0].images[0].medium+='?token=x',b=>b.items[0].prices.cost=1.1,b=>b.items.push({...b.items[0]}),b=>b.total=true])test('invalid public source refuses complete snapshot',()=>{const b=body();change(b);assert.throws(()=>projectLentaCatalog(b),/LENTA_RESPONSE_INVALID/);});
test('fixed native import and exact receipt never renew capture identity',async()=>{
 const snapshot={capture_id:CAP,captured_at:100,items:projectLentaCatalog(body())},calls=[];
 const api={runtime:{sendNativeMessage:async(host,message)=>{calls.push(message);return {version:1,request_id:message.request_id,imported:true,store:'lenta',context_id:'home',live_verified:false,capture_id:CAP,captured_at:100,valid_until:700,items:1,snapshot_sha256:'a'.repeat(64)};}}};
 await sendLentaCatalog(api,snapshot,REQ);await readLentaCatalogReceipt(api,snapshot);
 assert.equal(calls[0].operation,'import_lenta_browser_catalog');assert.equal(calls[1].operation,'lenta_browser_catalog_receipt');assert(!('snapshot'in calls[1]));
});
test('lost or mismatched acknowledgement is unknown without resend',async()=>{
 let calls=0;const api={runtime:{sendNativeMessage:async()=>{calls++;throw Error('lost');}}};
 await assert.rejects(sendLentaCatalog(api,{capture_id:CAP,captured_at:100,items:[{}]},REQ),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal(calls,1);
});
