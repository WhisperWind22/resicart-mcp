import test from 'node:test';
import assert from 'node:assert/strict';
let m;try{m=await import('../extensions/wb-session-capture/store-state.mjs');}catch{}
const now=1800000000;
function ready(){assert.ok(m,'session state module missing');}
function snapshot(store='ozon',scope='account'){return {store,scope,context_id:'primary',captured_at:now,cookies:[{value:'DO_NOT_KEEP'}]};}
function receipt(s){return {imported:true,store:s.store,scope:s.scope,context_id:s.context_id,live_verified:false,
 authenticated_verified:false,reload_strategy:s.scope==='account'?'new_account_reader_per_call':'restart_required'};}
for(const store of ['ozon','wildberries','lavka','lamoda'])test('account clock '+store,()=>{
 ready();const s=snapshot(store);const r=m.fromReceipt(s,receipt(s),now);
 assert.equal(m.describe(r,now+100).remaining_seconds,3500);
 assert.equal(m.describe(r,now+3601).expired,true);
 assert.equal(r.remote_authenticated,false);
 assert.ok(!JSON.stringify(r).includes('DO_NOT_KEEP'));
});
test('separate namespaces for shop, account/catalogue and context',()=>{
 ready();const keys=[m.key('ozon','account','home'),m.key('ozon','catalog','home'),m.key('lavka','account','home'),m.key('ozon','account','work')];
 assert.equal(new Set(keys).size,4);
});
test('forged receipt never creates imported status',()=>{
 ready();const s=snapshot();assert.throws(()=>m.fromReceipt(s,{...receipt(s),store:'lavka'},now));
 assert.throws(()=>m.fromReceipt(s,{...receipt(s),authenticated_verified:true},now));
 assert.throws(()=>m.fromReceipt(s,{...receipt(s),imported:null},now));
});
test('malformed persisted records are ignored, not executed or shown as text',()=>{
 ready();for(const value of [null,{},'token',{...m.fromReceipt(snapshot(),receipt(snapshot()),now),cookie:'secret'}])
 assert.equal(m.describe(value,now).state,'unknown');
});
test('reimporting old timestamps never renews clock',()=>{
 ready();const s=snapshot();const record=m.fromReceipt(s,receipt(s),now+100);
 assert.equal(record.valid_until,now+3600);
});
test('storage contains only whitelisted metadata; forget targets one profile',async()=>{
 ready();const bag={};const api={storage:{local:{set:async o=>Object.assign(bag,o),get:async k=>({[k]:bag[k]}),remove:async k=>{delete bag[k];}}}};
 const s=snapshot();await m.save(api,m.fromReceipt(s,receipt(s),now));
 assert.ok(!JSON.stringify(bag).includes('DO_NOT_KEEP'));
 assert.equal((await m.load(api,'ozon','account','primary')).captured_at,now);
 await m.forget(api,'ozon','account','primary');assert.equal(Object.keys(bag).length,0);
});
test('future time and unsupported scope rejected',()=>{
 ready();assert.throws(()=>m.key('ozon','bank','home'));assert.throws(()=>m.key('__proto__','account','home'));
 assert.throws(()=>m.fromReceipt({...snapshot(),captured_at:now+90},receipt(snapshot()),now));
});
