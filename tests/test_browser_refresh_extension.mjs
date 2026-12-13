import test from 'node:test';
import assert from 'node:assert/strict';
import {access,readFile} from 'node:fs/promises';
const path=new URL('../extensions/wb-session-capture/browser-refresh.mjs',import.meta.url);
async function mod(){await access(path);return import(path);}
const row={store:'ozon',scope:'catalog',context:'home'};
const uuid='00000000-0000-4000-8000-000000000001';
test('jobs carry consent but never browser paths or old tabs',async()=>{
 const m=await mod();const q=m.makeRequest([{...row,tabId:12}],uuid);
 assert.equal(q.jobs[0].context_id,'home');assert.equal(q.operation,'browser_refresh');
 assert.ok(!JSON.stringify(q).includes('tabId'));
});
test('account consent checked before native launch',async()=>{
 const m=await mod();assert.throws(()=>m.makeRequest([{...row,scope:'account'}],uuid));
 assert.throws(()=>m.makeRequest([row,{...row,store:'ozon_fresh'}],uuid));
});
test('missing native host never prints raw exception',async()=>{
 const m=await mod();const q=m.makeRequest([row],uuid);
 const r=await m.run({sendNativeMessage:async()=>{throw Error('cookie=SECRET');}},q);
 assert.equal(r.results[0].imported,null);assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('receipt carrying secrets is rejected',async()=>{
 const m=await mod();const q=m.makeRequest([row],uuid);const r=m.unknown(q);
 assert.ok(m.checkReport(r,q));r.results[0].cookie='PRIVATE';assert.equal(m.checkReport(r,q),null);
});
test('invalid success cannot look like imported',async()=>{
 const m=await mod();const q=m.makeRequest([row],uuid);const r=m.unknown(q);
 r.results[0].imported=true;assert.equal(m.checkReport(r,q),null);
});
test('desktop browser refresh remains native-only; one-click WB uses separately declared debugger',async()=>{
 const manifest=JSON.parse(await readFile(new URL('../extensions/wb-session-capture/manifest.json',import.meta.url),'utf8'));
 const helper=await readFile(path,'utf8');
 assert.ok(!/\.debugger\b|Network\.getResponseBody/.test(helper));
 assert.ok(manifest.permissions.includes('debugger'));
 assert.ok(!manifest.optional_permissions.includes('debugger'));
 assert.deepEqual(manifest.background,{service_worker:'catalog-background.mjs',type:'module'});
 assert.ok(!JSON.stringify(manifest).includes('<all_urls>'));
});

for(const scope of ['catalog','account'])test('native live reload browser report is catalogue-only '+scope,async()=>{
 const m=await mod(),q=m.makeRequest([{...row,scope,context:scope==='catalog'?'home':'primary',accountConsent:scope==='account'}],uuid);
 const r=m.unknown(q);Object.assign(r.results[0],{imported:true,code:'IMPORTED_UNVERIFIED',reload_strategy:'native_live_reload'});
 if(scope==='catalog')assert.deepEqual(m.checkReport(r,q),r);else assert.equal(m.checkReport(r,q),null);
 r.results[0].reload_strategy='native_live_reload_extra';assert.equal(m.checkReport(r,q),null);
 r.results[0].reload_strategy='native_live_reload';r.results[0].private='PRIVATE';assert.equal(m.checkReport(r,q),null);
});
