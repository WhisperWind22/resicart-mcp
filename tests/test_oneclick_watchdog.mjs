import test from 'node:test';import assert from 'node:assert/strict';
const m=await import('../extensions/wb-session-capture/oneclick-watchdog.mjs').catch(()=>({}));
const id='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const owner={id:2,url:'chrome-extension://fixture/connect.html',incognito:true,windowId:8};
const tab={id:5,url:'https://www.wildberries.ru/',incognito:true,windowId:8};
function fixture(){
 const state={},detached=[],alarms=[];
 const api={extension:{inIncognitoContext:true},runtime:{id:'fixture',getURL:p=>'chrome-extension://fixture/'+p},tabs:{get:async n=>({...n===2?owner:tab})},
 storage:{session:{get:async k=>({[k]:state[k]}),set:async x=>Object.assign(state,x),remove:async k=>delete state[k]}},
 debugger:{detach:async x=>detached.push(x.tabId)},alarms:{create:async(n,v)=>alarms.push([n,v]),clear:async()=>true}};
 return {api,state,detached,alarms};
}
const request={operation:'localcart_wb_watch',leaseId:id,ownerTabId:2,tabId:5};
const sender={id:'fixture',url:owner.url};
test('watchdog exists independently of the popup lifetime',()=>assert.equal(typeof m.createWatchdog,'function'));
test('owned WB target detaches when dashboard is closed',async()=>{
 const f=fixture(),w=m.createWatchdog(f.api,{now:()=>1000});assert.deepEqual(await w.handle(request,sender),{ok:true});
 assert.equal(f.alarms[0][1].when,61000);await w.removed(2);assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
test('deadline detaches even if dashboard stopped executing',async()=>{
 const f=fixture(),w=m.createWatchdog(f.api,{now:()=>1000});await w.handle(request,sender);await w.alarm({name:f.alarms[0][0]});assert.deepEqual(f.detached,[5]);
});
test('site messages and ordinary tabs cannot lease a debugger',async()=>{
 for(const s of [{id:'other',url:owner.url},{id:'fixture',url:'https://www.wildberries.ru/'}]){
  const f=fixture(),w=m.createWatchdog(f.api);assert.equal((await w.handle(request,s)).ok,false);assert.equal(f.alarms.length,0);
 }
 const f=fixture();f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false});const w=m.createWatchdog(f.api);
 assert.equal((await w.handle(request,sender)).ok,false);
});
test('second lease cannot overwrite first; release needs exact id',async()=>{
 const f=fixture(),w=m.createWatchdog(f.api);await w.handle(request,sender);
 assert.equal((await w.handle({...request,leaseId:'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'},sender)).ok,false);
 assert.equal((await w.handle({operation:'localcart_wb_unwatch',leaseId:'wrong'},sender)).ok,false);
 assert.equal((await w.handle({operation:'localcart_wb_unwatch',leaseId:id},sender)).ok,true);assert.deepEqual(f.state,{});
});
test('explicit profile lease is allowed only in the normal worker and detaches on owner close',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=false;f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false});
 const w=m.createWatchdog(f.api),q={...request,browserSource:'profile'};
 assert.equal((await w.handle(q,sender)).ok,true);
 assert.equal(Object.values(f.state)[0].browser_source,'profile');
 await w.removed(2);assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
for(const kind of ['worker','target','owner','window'])test(`profile lease rejects context mismatch: ${kind}`,async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=kind==='worker';
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:kind==='owner'&&n===2||kind==='target'&&n===5,
  windowId:kind==='window'&&n===5?9:8});
 const w=m.createWatchdog(f.api);
 assert.equal((await w.handle({...request,browserSource:'profile'},sender)).ok,false);
 assert.equal(f.alarms.length,0);assert.deepEqual(f.state,{});
});
for(const browserSource of [null,false,'auto'])test(`invalid source never creates a debugger lease: ${String(browserSource)}`,async()=>{
 const f=fixture(),w=m.createWatchdog(f.api);
 assert.equal((await w.handle({...request,browserSource},sender)).ok,false);assert.equal(f.alarms.length,0);
});
test('normal and private watchdogs sharing session storage retain independent leases and cleanup',async()=>{
 const privateFixture=fixture(),profileFixture=fixture();
 profileFixture.api.extension.inIncognitoContext=false;
 profileFixture.api.tabs.get=async n=>({...n===20?owner:tab,id:n,windowId:80,incognito:false});
 profileFixture.api.storage.session=privateFixture.api.storage.session;
 const privateWatch=m.createWatchdog(privateFixture.api),profileWatch=m.createWatchdog(profileFixture.api);
 const profileRequest={...request,browserSource:'profile',ownerTabId:20,tabId:50};
 assert.equal((await privateWatch.handle(request,sender)).ok,true);
 assert.equal((await profileWatch.handle(profileRequest,sender)).ok,true);
 const entries=Object.entries(privateFixture.state);
 assert.equal(entries.length,2);assert(entries.some(([key,r])=>!key.endsWith('.profile')&&r.tabId===5));
 assert(entries.some(([key,r])=>key.endsWith('.profile')&&r.tabId===50));
 assert.notEqual(privateFixture.alarms[0][0],profileFixture.alarms[0][0]);
 await profileWatch.alarm({name:privateFixture.alarms[0][0]});
 assert.equal(Object.keys(privateFixture.state).length,2);assert.deepEqual(profileFixture.detached,[]);
 await profileWatch.removed(20);
 assert.deepEqual(profileFixture.detached,[50]);assert.deepEqual(privateFixture.detached,[]);
 assert.equal(Object.values(privateFixture.state).length,1);assert.equal(Object.values(privateFixture.state)[0].tabId,5);
 await privateWatch.alarm({name:privateFixture.alarms[0][0]});
 assert.deepEqual(privateFixture.detached,[5]);assert.deepEqual(privateFixture.state,{});
});
test('a normal worker ignores the legacy private lease during unrelated tab events',async()=>{
 const f=fixture(),legacyKey='localcart.wb.capture.lease.v1';
 f.state[legacyKey]={leaseId:id,tabId:5,ownerTabId:2,until:Date.now()+60000};
 f.api.extension.inIncognitoContext=false;
 const w=m.createWatchdog(f.api),before=structuredClone(f.state);
 await w.removed(2);await w.detached({tabId:5});await w.alarm({name:'localcart-wb-capture-'+id});
 assert.deepEqual(f.state,before);assert.deepEqual(f.detached,[]);
});

test('explicit Lenta cleanup uses its own lease and never broadens WB origin',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=false;f.api.tabs.get=async id=>({...id===2?owner:tab,incognito:false,...(id===5?{url:'https://lenta.com/'}:{})});
 const wb=m.createWatchdog(f.api),lenta=m.createWatchdog(f.api,{store:'lenta'}),q={...request,operation:'localcart_lenta_watch',browserSource:'profile'};
 assert.equal((await wb.handle({...q,operation:'localcart_wb_watch'},sender)).ok,false);
 assert.equal((await lenta.handle(q,sender)).ok,true);assert(Object.keys(f.state)[0].startsWith('localcart.lenta.capture.lease.v1'));
 assert.equal((await lenta.handle({...q,leaseId:'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'},sender)).ok,false);
 await lenta.removed(2);assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
for(const url of ['https://lenta.com/account/','https://lenta.com/?x=1','https://lenta.com:444/','https://www.lenta.com/','https://www.wildberries.ru/'])test(`Lenta watch refuses ${url}`,async()=>{
 const f=fixture();f.api.tabs.get=async id=>({...id===2?owner:tab,...(id===5?{url}:{})});
 assert.equal((await m.createWatchdog(f.api,{store:'lenta'}).handle({...request,operation:'localcart_lenta_watch'},sender)).ok,false);
 assert.equal(f.alarms.length,0);
});

test('only the exact dedicated Lenta page can own a Lenta capture without widening WB access',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=false;const manual='chrome-extension://fixture/store-refresh.html?store=lenta';
 f.api.tabs.get=async id=>({...id===2?owner:tab,incognito:false,...(id===2?{url:manual}:{url:'https://lenta.com/'})});
 const q={...request,browserSource:'profile',operation:'localcart_lenta_watch'},s={id:'fixture',url:manual};
 assert.equal((await m.createWatchdog(f.api,{store:'lenta'}).handle(q,s)).ok,true);
 assert.equal((await m.createWatchdog(f.api).handle({...q,operation:'localcart_wb_watch'},s)).ok,false);
});
test('the exact Wildberries single-store page can own a normal-profile capture',async()=>{
 const f=fixture(),url='chrome-extension://fixture/store-refresh.html?store=wildberries';f.api.extension.inIncognitoContext=false;
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,url:n===2?url:'https://www.wildberries.ru/'});
 const w=m.createWatchdog(f.api),q={...request,browserSource:'profile'},s={id:'fixture',url};
 assert.equal((await w.handle(q,s)).ok,true);
 await w.removed(2);assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
for(const suffix of ['?store=lenta','?store=wildberries&scope=account','?store=wildberries#x','?store=wildberries&store=wildberries'])test(`WB single-store watchdog refuses noncanonical owner ${suffix}`,async()=>{
 const f=fixture(),url='chrome-extension://fixture/store-refresh.html'+suffix;f.api.extension.inIncognitoContext=false;
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,url:n===2?url:'https://www.wildberries.ru/'});
 assert.equal((await m.createWatchdog(f.api).handle({...request,browserSource:'profile'},{id:'fixture',url})).ok,false);
 assert.equal(f.alarms.length,0);
});
test('WB single-store watchdog refuses a foreign sender and private context',async()=>{
 const url='chrome-extension://fixture/store-refresh.html?store=wildberries';
 for(const kind of ['sender','private']){
  const f=fixture();f.api.extension.inIncognitoContext=kind==='private';
  f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:kind==='private',url:n===2?url:'https://www.wildberries.ru/'});
  const q={...request,browserSource:kind==='private'?'incognito':'profile'},s={id:kind==='sender'?'foreign':'fixture',url};
  assert.equal((await m.createWatchdog(f.api).handle(q,s)).ok,false);
  assert.equal(f.alarms.length,0);
 }
});
for(const suffix of ['?store=ozon','?store=lenta&scope=account','?store=lenta#account'])test(`separate Lenta watchdog refuses noncanonical owner ${suffix}`,async()=>{
 const f=fixture(),url='chrome-extension://fixture/store-refresh.html'+suffix;f.api.tabs.get=async id=>({...id===2?owner:tab,...(id===2?{url}:{url:'https://lenta.com/'})});
 assert.equal((await m.createWatchdog(f.api,{store:'lenta'}).handle({...request,operation:'localcart_lenta_watch'},{id:'fixture',url})).ok,false);
});
test('Kuper capture has one exact normal-profile owner and bounded cleanup without broadening WB/Lenta',async()=>{
 const f=fixture(),url='chrome-extension://fixture/kuper-catalog.html';f.api.extension.inIncognitoContext=false;
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,url:n===2?url:'https://web.kuper.ru/multisearch?q=молоко'});
 const q={...request,browserSource:'profile',operation:'localcart_kuper_watch'},s={id:'fixture',url};
 const k=m.createWatchdog(f.api,{store:'kuper'});assert.equal((await k.handle(q,s)).ok,true);assert(Object.keys(f.state)[0].startsWith('localcart.kuper.capture.lease.v1'));
 for(const store of ['wildberries','lenta'])assert.equal((await m.createWatchdog(f.api,{store}).handle({...q,operation:store==='lenta'?'localcart_lenta_watch':'localcart_wb_watch'},s)).ok,false);
 await k.removed(2);assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
for(const path of ['/account','/multisearch?q=milk&scope=account','/multisearch?q=milk&q=bread','/'])test(`Kuper watchdog refuses ${path}`,async()=>{
 const f=fixture(),url='chrome-extension://fixture/kuper-catalog.html';f.api.extension.inIncognitoContext=false;f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,url:n===2?url:'https://web.kuper.ru'+path});
 assert.equal((await m.createWatchdog(f.api,{store:'kuper'}).handle({...request,browserSource:'profile',operation:'localcart_kuper_watch'},{id:'fixture',url})).ok,false);
});

test('Samokat owner has isolated cleanup and cannot claim another store lease',async()=>{
 const f=fixture(),url='chrome-extension://fixture/samokat-catalog.html';f.api.extension.inIncognitoContext=false;
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,url:n===2?url:'https://samokat.ru/search?value=молоко'});
 const q={...request,browserSource:'profile',operation:'localcart_samokat_watch'},s={id:'fixture',url};
 const w=m.createWatchdog(f.api,{store:'samokat'});assert.equal((await w.handle(q,s)).ok,true);
 assert.equal(Object.keys(f.state)[0],'localcart.samokat.capture.lease.v1.profile');
 for(const [store,operation] of [['wildberries','localcart_wb_watch'],['kuper','localcart_kuper_watch'],['lenta','localcart_lenta_watch']])
  assert.equal((await m.createWatchdog(f.api,{store}).handle({...q,operation},s)).ok,false);
 await w.alarm({name:'localcart-kuper-capture-profile-'+id});assert.deepEqual(f.detached,[]);
 await w.alarm({name:f.alarms[0][0]});assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
for(const page of ['https://samokat.ru/account','https://samokat.ru/search?value=milk&scope=account','https://samokat.ru/search?value=milk&value=bread','https://api-web.samokat.ru/search?value=milk','https://samokat.ru:444/search?value=milk'])test(`Samokat cleanup refuses ${page}`,async()=>{
 const f=fixture(),url='chrome-extension://fixture/samokat-catalog.html';f.api.extension.inIncognitoContext=false;
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,url:n===2?url:page});
 assert.equal((await m.createWatchdog(f.api,{store:'samokat'}).handle({...request,browserSource:'profile',operation:'localcart_samokat_watch'},{id:'fixture',url})).ok,false);
 assert.equal(f.alarms.length,0);
});
test('Samokat watchdog refuses private profile even with its exact search route',async()=>{
 const f=fixture(),url='chrome-extension://fixture/samokat-catalog.html';
 f.api.tabs.get=async n=>({...n===2?owner:tab,url:n===2?url:'https://samokat.ru/search?value=milk'});
 assert.equal((await m.createWatchdog(f.api,{store:'samokat'}).handle({...request,operation:'localcart_samokat_watch'},{id:'fixture',url})).ok,false);
});
test('WB lease refusals expose fixed categories without values',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=false;f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false});
 const w=m.createWatchdog(f.api),q={...request,browserSource:'profile'};
 assert.deepEqual(await w.handle(q,{id:'foreign',url:'PRIVATE_URL'}),{ok:false,reason:'sender_id'});
 assert.deepEqual(await w.handle(q,{id:'fixture',url:'PRIVATE_URL'}),{ok:false,reason:'sender_url'});
 assert.equal((await w.handle(q,sender)).ok,true);
 assert.deepEqual(await w.handle({...q,leaseId:'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'},sender),{ok:false,reason:'active_lease'});
 await w.handle({operation:'localcart_wb_unwatch',leaseId:id},sender);
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,windowId:n===2?8:9});
 assert.deepEqual(await w.handle(q,sender),{ok:false,reason:'owner_window'});
});
for(const [scenario,expected] of [['worker','worker_profile'],['owner_url','owner_url'],['target_page','target_page'],['owner_profile','owner_profile'],['target_profile','target_profile'],['storage_error','internal_read'],['lookup_error','internal_lookup'],['alarm_error','internal_alarm']])
test(`WB lease category is exact for ${scenario}`,async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=scenario==='worker';
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:scenario==='owner_profile'&&n===2||scenario==='target_profile'&&n===5,
  url:scenario==='owner_url'&&n===2?'chrome-extension://fixture/other.html':scenario==='target_page'&&n===5?'https://www.wildberries.ru/account':n===2?owner.url:tab.url});
 if(scenario==='storage_error')f.api.storage.session.get=async()=>{throw Error('PRIVATE_URL');};
 if(scenario==='lookup_error')f.api.tabs.get=async()=>{throw Error('PRIVATE_URL');};
 if(scenario==='alarm_error')f.api.alarms.create=async()=>{throw Error('PRIVATE_URL');};
 const result=await m.createWatchdog(f.api).handle({...request,browserSource:'profile'},sender);
 assert.deepEqual(result,{ok:false,reason:expected});assert(!JSON.stringify(result).includes('PRIVATE_URL'));
});

test('exact public Lenta catalogue page owns only its normal-profile Lenta lease',async()=>{
 const url='chrome-extension://fixture/lenta-catalog.html',f=fixture();f.api.extension.inIncognitoContext=false;
 f.api.tabs.get=async n=>({...n===2?owner:tab,incognito:false,url:n===2?url:'https://lenta.com/'});
 const q={...request,operation:'localcart_lenta_watch',browserSource:'profile'},s={id:'fixture',url};
 assert.equal((await m.createWatchdog(f.api,{store:'lenta'}).handle(q,s)).ok,true);
 const g=fixture();g.api.extension.inIncognitoContext=false;g.api.tabs.get=f.api.tabs.get;
 assert.equal((await m.createWatchdog(g.api).handle({...q,operation:'localcart_wb_watch'},s)).ok,false);
});
