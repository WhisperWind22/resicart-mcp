import test from 'node:test';
import assert from 'node:assert/strict';
import {createWatchdog} from '../extensions/wb-session-capture/oneclick-watchdog.mjs';

const id='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',other='bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
const ownerURL='chrome-extension://fixture/pyaterochka-catalog.html';
const sender={id:'fixture',url:ownerURL};
const request={operation:'localcart_pyaterochka_watch',leaseId:id,ownerTabId:2,tabId:5,browserSource:'profile'};
function fixture({page='https://5ka.ru/search/?text=молоко',owner=ownerURL,workerPrivate=false,ownerPrivate=false,targetPrivate=false,targetWindow=8}={}){
 const state={},detached=[],alarms=[];
 const api={extension:{inIncognitoContext:workerPrivate},runtime:{id:'fixture',getURL:p=>'chrome-extension://fixture/'+p},
 tabs:{get:async n=>({id:n,url:n===2?owner:page,incognito:n===2?ownerPrivate:targetPrivate,windowId:n===2?8:targetWindow})},
 storage:{session:{get:async k=>({[k]:state[k]}),set:async x=>Object.assign(state,x),remove:async k=>delete state[k]}},
 debugger:{detach:async x=>detached.push(x.tabId)},alarms:{create:async(n,v)=>alarms.push([n,v]),clear:async()=>true}};
 return {api,state,detached,alarms};
}
for(const host of ['5ka.ru'])test(`Pyaterochka exact normal owner/search route creates isolated bounded lease: ${host}`,async()=>{
 const f=fixture({page:`https://${host}/search/?text=молоко`}),w=createWatchdog(f.api,{store:'pyaterochka',now:()=>1000});
 assert.deepEqual(await w.handle(request,sender),{ok:true});
 assert.equal(Object.keys(f.state)[0],'localcart.pyaterochka.capture.lease.v1.profile');
 assert.deepEqual(Object.values(f.state)[0],{leaseId:id,tabId:5,ownerTabId:2,browser_source:'profile',until:61000});
 assert.equal(f.alarms[0][0],'localcart-pyaterochka-capture-profile-'+id);
 assert.equal(f.alarms[0][1].when,61000);
 await w.removed(2);assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
for(const page of [
 'https://5ka.ru/account','https://5ka.ru/search/',
 'https://5ka.ru/search/?text=','https://5ka.ru/search/?text=%20',
 'https://5ka.ru/search/?text=milk&text=bread','https://5ka.ru/search/?text=milk&scope=account',
 'https://5ka.ru/search/?text=milk#account','https://5ka.ru/search?text=milk',
 'https://www.5ka.ru/search/?text=milk','https://5d.5ka.ru/search/?text=milk',
 'https://5ka.ru.evil.test/search/?text=milk','https://www.5ka.ru.evil.test/search/?text=milk',
 'https://www.5ka.ru:444/search/?text=milk','https://user@www.5ka.ru/search/?text=milk',
 'https://x5m.x5.ru/search?text=milk','https://5ka.ru:444/search/?text=milk',
 'https://user@5ka.ru/search/?text=milk','http://5ka.ru/search/?text=milk',
 'https://5ka.ru/search/?text='+'x'.repeat(201),
])test(`Pyaterochka watchdog refuses noncanonical target ${page}`,async()=>{
 const f=fixture({page}),w=createWatchdog(f.api,{store:'pyaterochka'});
 assert.deepEqual(await w.handle(request,sender),{ok:false});
 assert.deepEqual(f.state,{});assert.deepEqual(f.alarms,[]);assert.deepEqual(f.detached,[]);
});
for(const owner of [
 'chrome-extension://fixture/connect.html','chrome-extension://fixture/samokat-catalog.html',
 'chrome-extension://fixture/perekrestok-catalog.html',
 ownerURL+'?scope=account',ownerURL+'#account','https://5ka.ru/search/?text=milk',
 'chrome-extension://other/pyaterochka-catalog.html',
])test(`Pyaterochka watchdog refuses foreign owner ${owner}`,async()=>{
 const f=fixture({owner}),w=createWatchdog(f.api,{store:'pyaterochka'});
 assert.equal((await w.handle(request,{id:'fixture',url:owner})).ok,false);
 assert.deepEqual(f.state,{});assert.deepEqual(f.alarms,[]);
});
for(const config of [{workerPrivate:true},{ownerPrivate:true},{targetPrivate:true},{targetWindow:9},
 {workerPrivate:true,ownerPrivate:true,targetPrivate:true}])test(`Pyaterochka watchdog requires same normal window ${JSON.stringify(config)}`,async()=>{
 const f=fixture(config),w=createWatchdog(f.api,{store:'pyaterochka'});
 assert.equal((await w.handle(request,sender)).ok,false);
 assert.deepEqual(f.state,{});assert.deepEqual(f.alarms,[]);
});
test('Pyaterochka page cannot claim or detach another store lease',async()=>{
 const f=fixture(),w=createWatchdog(f.api,{store:'pyaterochka'});
 assert.equal((await w.handle(request,sender)).ok,true);const before=structuredClone(f.state);
 assert.equal((await w.handle({...request,leaseId:other},sender)).ok,false);
 assert.equal((await w.handle({operation:'localcart_pyaterochka_unwatch',leaseId:other},sender)).ok,false);
 for(const [store,operation] of [['wildberries','localcart_wb_watch'],['lenta','localcart_lenta_watch'],['kuper','localcart_kuper_watch'],['samokat','localcart_samokat_watch'],['perekrestok','localcart_perekrestok_watch']]){
  assert.equal((await createWatchdog(f.api,{store}).handle({...request,operation},sender)).ok,false);
 }
 await w.alarm({name:'localcart-samokat-capture-profile-'+id});assert.deepEqual(f.detached,[]);assert.deepEqual(f.state,before);
 await w.alarm({name:f.alarms[0][0]});assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
test('Pyaterochka sender identity and actual owner tab must both match',async()=>{
 for(const senderValue of [{id:'other',url:ownerURL},{id:'fixture',url:'https://5ka.ru/search/?text=milk'}]){
  const f=fixture();assert.equal((await createWatchdog(f.api,{store:'pyaterochka'}).handle(request,senderValue)).ok,false);
  assert.deepEqual(f.state,{});
 }
 const f=fixture({owner:'chrome-extension://fixture/connect.html'});
 assert.equal((await createWatchdog(f.api,{store:'pyaterochka'}).handle(request,sender)).ok,false);
 assert.deepEqual(f.state,{});
});
