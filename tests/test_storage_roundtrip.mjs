import test from 'node:test';
import assert from 'node:assert/strict';
import {setAutoRefresh,loadAutoIntent,loadAutoRefresh,loadAutoStatus,createAutoRefresh,consumeAutoTicket,markAutoRunning,finishAutoRefresh,AUTO_KEY,autoStatusKey,autoTicketKey,PERIOD_MS} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {mountAutoRefresh} from '../extensions/wb-session-capture/oneclick-auto-ui.mjs';
import {consumeTicket,TICKET,PREFERENCES} from '../extensions/wb-session-capture/oneclick-config.mjs';
const CONNECTIONS='localcart.connections.v1', JOURNAL='localcart.oneclick.results.v1';
const jobs=[{store:'lavka',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}];
function ordered(value,reverse=false){
 if(Array.isArray(value))return value.map(v=>ordered(v,reverse));
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>[k,ordered(value[k],reverse)]).slice()[reverse?'reverse':'slice']());
 return value;
}
function fixture(reverse=false){
 let data=ordered({[CONNECTIONS]:{version:1,jobs},[PREFERENCES]:{version:1,browserSource:'profile'}},reverse);
 const listeners=[];
 const storage={get:async key=>{const keys=key===null?Object.keys(data):Array.isArray(key)?key:[key];return ordered(Object.fromEntries(keys.filter(k=>Object.hasOwn(data,k)).map(k=>[k,data[k]])),reverse);},
  set:async values=>{const changes={};for(const [key,value] of Object.entries(values)){changes[key]={oldValue:data[key],newValue:ordered(value,reverse)};data[key]=changes[key].newValue;}
   for(const fn of listeners)queueMicrotask(()=>fn(changes,'local'));},
  remove:async keys=>{for(const key of Array.isArray(keys)?keys:[keys])delete data[key];}};
 const windows=[],alarms=[];
 const api={storage:{local:storage,onChanged:{addListener:fn=>listeners.push(fn)}},permissions:{request:async()=>true,contains:async()=>true},extension:{inIncognitoContext:false,isAllowedIncognitoAccess:fn=>fn(true)},runtime:{getURL:x=>'chrome-extension://test/'+x},alarms:{create:async(...args)=>alarms.push(args),clear:async()=>true},windows:{create:async x=>windows.push(x)}};
 return {api,storage,windows,alarms};
}
for(const reverse of [false,true])test(`schedule survives reordered storage, reverse=${reverse}`,async()=>{
 const {api,storage}=fixture(reverse);
 const saved=await setAutoRefresh(api,true,{jobs,browserSource:'profile',now:1000});
 const restored=await loadAutoIntent(storage);
 assert.equal(restored.enabled,true);assert.equal(restored.generation,saved.generation);
 assert.equal((await loadAutoRefresh(storage)).nextAt,1000+PERIOD_MS);
 assert.equal((await loadAutoStatus(storage)).code,'SCHEDULED');
});
test('actual UI change remains checked after storage round-trip and remount',async()=>{
 const {api}=fixture();const checkbox={checked:false,disabled:false},out={textContent:''};const doc={getElementById:id=>id==='auto-refresh'?checkbox:out};
 const ui=await mountAutoRefresh(api,doc,{getJobs:()=>jobs,getBrowserSource:()=> 'profile'});
 checkbox.checked=true;await checkbox.onchange();await ui.refresh();
 assert.equal(checkbox.checked,true);assert.match(out.textContent,/Следующее обновление|30 минут/);
 await mountAutoRefresh(api,doc,{getJobs:()=>jobs,getBrowserSource:()=> 'profile'});
 assert.equal(checkbox.checked,true);
 checkbox.checked=false;await checkbox.onchange();assert.equal(checkbox.checked,false);assert.match(out.textContent,/Выключено/);
});
test('worker restores alarm, consumes sorted launch ticket and finishes one run',async()=>{
 const {api,storage,windows,alarms}=fixture();let now=1000;
 await setAutoRefresh(api,true,{jobs,browserSource:'profile',now});
 const controller=createAutoRefresh(api,{now:()=>now});
 await controller.restore();assert.equal(alarms.length,1);assert.equal(windows.length,0);
 now+=PERIOD_MS;assert.equal(await controller.tick(),true);assert.equal(windows.length,1);
 const config=await loadAutoIntent(storage),key=autoTicketKey(config.generation),t=(await storage.get(key))[key];
 assert.ok(t);const consumed=await consumeAutoTicket(api,t.nonce,jobs,'profile',{now});assert.ok(consumed);
 assert.equal(await consumeAutoTicket(api,t.nonce,jobs,'profile',{now}),false);
 assert.equal(await markAutoRunning(api,consumed,{now}),true);
 assert.equal(await finishAutoRefresh(api,consumed,{success:true,now:now+100}),true);
 assert.equal((await loadAutoStatus(storage)).code,'SCHEDULED');
});
test('manual launch accepts reordered objects but rejects a changed context',async()=>{
 const {storage}=fixture();const nonce=crypto.randomUUID();
 await storage.set({[TICKET]:{version:2,nonce,until:1001,jobs,browserSource:'profile',resume:false}});
 assert.deepEqual(await consumeTicket(storage,nonce,jobs,'profile',1000),{resume:false});
 await storage.set({[TICKET]:{version:2,nonce,until:1001,jobs,browserSource:'profile',resume:false}});
 assert.equal(await consumeTicket(storage,nonce,[{...jobs[0],context:'other'}],'profile',1000),false);
});
test('unknown WB import becomes a visible pause, never silently an off switch',async()=>{
 const {api,storage}=fixture();const wb=[{...jobs[0],store:'wildberries'}];
 await storage.set({[CONNECTIONS]:{version:1,jobs:wb},[JOURNAL]:{version:1,rows:[{...wb[0],code:'UNKNOWN_RESULT',imported:null,updated_at:1000}]}});
 const c=await setAutoRefresh(api,true,{jobs:wb,browserSource:'profile',now:1000});
 await createAutoRefresh(api,{now:1001}).restore();
 assert.equal((await loadAutoIntent(storage)).enabled,true);
 assert.equal((await loadAutoStatus(storage)).code,'UNKNOWN_RESULT');
 assert.equal((await loadAutoRefresh(storage)).enabled,false);
 assert.ok((await storage.get(AUTO_KEY))[AUTO_KEY].generation===c.generation);
 const checkbox={checked:false},out={textContent:''};
 await mountAutoRefresh(api,{getElementById:id=>id==='auto-refresh'?checkbox:out},{getJobs:()=>wb,getBrowserSource:()=> 'profile'});
 assert.equal(checkbox.checked,true);
 assert.match(out.textContent,/приостановлено.*неподтверждённый импорт/);
});
test('changing a job after enabling still invalidates the schedule',async()=>{
 const {api,storage}=fixture();await setAutoRefresh(api,true,{jobs,browserSource:'profile',now:1000});
 await storage.set({[CONNECTIONS]:{version:1,jobs:[{...jobs[0],context:'other'}]}});
 await createAutoRefresh(api,{now:1001}).restore();
 assert.equal((await loadAutoStatus(storage)).code,'CONFIG_CHANGED');
});
test('extra fields in saved jobs are still rejected',async()=>{
 const {api,storage}=fixture();const c=await setAutoRefresh(api,true,{jobs,browserSource:'profile',now:1000});
 await storage.set({[AUTO_KEY]:{...c,jobs:[{...jobs[0],url:'https://foreign.test'}]}});
 assert.equal((await loadAutoIntent(storage)).enabled,false);
});
