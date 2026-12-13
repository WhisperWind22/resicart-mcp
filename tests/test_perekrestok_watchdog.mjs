import test from 'node:test';
import assert from 'node:assert/strict';
import {createWatchdog} from '../extensions/wb-session-capture/oneclick-watchdog.mjs';

const id='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',other='bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
const ownerURL='chrome-extension://fixture/perekrestok-catalog.html';
const sender={id:'fixture',url:ownerURL};
const request={operation:'localcart_perekrestok_watch',leaseId:id,ownerTabId:2,tabId:5,browserSource:'profile'};
function fixture({page='https://perekrestok.ru/search?text=молоко',owner=ownerURL,workerPrivate=false,ownerPrivate=false,targetPrivate=false,targetWindow=8}={}){
 const state={},detached=[],alarms=[];
 const api={extension:{inIncognitoContext:workerPrivate},runtime:{id:'fixture',getURL:p=>'chrome-extension://fixture/'+p},
 tabs:{get:async n=>({id:n,url:n===2?owner:page,incognito:n===2?ownerPrivate:targetPrivate,windowId:n===2?8:targetWindow})},
 storage:{session:{get:async k=>({[k]:state[k]}),set:async x=>Object.assign(state,x),remove:async k=>delete state[k]}},
 debugger:{detach:async x=>detached.push(x.tabId)},alarms:{create:async(n,v)=>alarms.push([n,v]),clear:async()=>true}};
 return {api,state,detached,alarms};
}
for(const host of ['perekrestok.ru','www.perekrestok.ru'])test(`Perekrestok exact normal owner/search route creates isolated bounded lease: ${host}`,async()=>{
 const f=fixture({page:`https://${host}/search?text=молоко`}),w=createWatchdog(f.api,{store:'perekrestok',now:()=>1000});
 assert.deepEqual(await w.handle(request,sender),{ok:true});
 assert.equal(Object.keys(f.state)[0],'localcart.perekrestok.capture.lease.v1.profile');
 assert.deepEqual(Object.values(f.state)[0],{leaseId:id,tabId:5,ownerTabId:2,browser_source:'profile',until:61000});
 assert.equal(f.alarms[0][0],'localcart-perekrestok-capture-profile-'+id);
 assert.equal(f.alarms[0][1].when,61000);
 await w.removed(2);assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
for(const page of [
 'https://perekrestok.ru/account','https://perekrestok.ru/search',
 'https://perekrestok.ru/search?text=','https://perekrestok.ru/search?text=%20',
 'https://perekrestok.ru/search?text=milk&text=bread','https://perekrestok.ru/search?text=milk&scope=account',
 'https://perekrestok.ru/search?text=milk#account','https://perekrestok.ru/search/?text=milk',
 'https://perekrestok.ru.evil.test/search?text=milk','https://www.perekrestok.ru.evil.test/search?text=milk',
 'https://www.perekrestok.ru:444/search?text=milk','https://user@www.perekrestok.ru/search?text=milk',
 'https://x5m.x5.ru/search?text=milk','https://perekrestok.ru:444/search?text=milk',
 'https://user@perekrestok.ru/search?text=milk','http://perekrestok.ru/search?text=milk',
 'https://perekrestok.ru/search?text='+'x'.repeat(201),
])test(`Perekrestok watchdog refuses noncanonical target ${page}`,async()=>{
 const f=fixture({page}),w=createWatchdog(f.api,{store:'perekrestok'});
 assert.deepEqual(await w.handle(request,sender),{ok:false});
 assert.deepEqual(f.state,{});assert.deepEqual(f.alarms,[]);assert.deepEqual(f.detached,[]);
});
for(const owner of [
 'chrome-extension://fixture/connect.html','chrome-extension://fixture/samokat-catalog.html',
 ownerURL+'?scope=account',ownerURL+'#account','https://perekrestok.ru/search?text=milk',
 'chrome-extension://other/perekrestok-catalog.html',
])test(`Perekrestok watchdog refuses foreign owner ${owner}`,async()=>{
 const f=fixture({owner}),w=createWatchdog(f.api,{store:'perekrestok'});
 assert.equal((await w.handle(request,{id:'fixture',url:owner})).ok,false);
 assert.deepEqual(f.state,{});assert.deepEqual(f.alarms,[]);
});
for(const config of [{workerPrivate:true},{ownerPrivate:true},{targetPrivate:true},{targetWindow:9},
 {workerPrivate:true,ownerPrivate:true,targetPrivate:true}])test(`Perekrestok watchdog requires same normal window ${JSON.stringify(config)}`,async()=>{
 const f=fixture(config),w=createWatchdog(f.api,{store:'perekrestok'});
 assert.equal((await w.handle(request,sender)).ok,false);
 assert.deepEqual(f.state,{});assert.deepEqual(f.alarms,[]);
});
test('Perekrestok page cannot claim or detach another store lease',async()=>{
 const f=fixture(),w=createWatchdog(f.api,{store:'perekrestok'});
 assert.equal((await w.handle(request,sender)).ok,true);const before=structuredClone(f.state);
 assert.equal((await w.handle({...request,leaseId:other},sender)).ok,false);
 assert.equal((await w.handle({operation:'localcart_perekrestok_unwatch',leaseId:other},sender)).ok,false);
 for(const [store,operation] of [['wildberries','localcart_wb_watch'],['lenta','localcart_lenta_watch'],['kuper','localcart_kuper_watch'],['samokat','localcart_samokat_watch']]){
  assert.equal((await createWatchdog(f.api,{store}).handle({...request,operation},sender)).ok,false);
 }
 await w.alarm({name:'localcart-samokat-capture-profile-'+id});assert.deepEqual(f.detached,[]);assert.deepEqual(f.state,before);
 await w.alarm({name:f.alarms[0][0]});assert.deepEqual(f.detached,[5]);assert.deepEqual(f.state,{});
});
test('Perekrestok sender identity and actual owner tab must both match',async()=>{
 for(const senderValue of [{id:'other',url:ownerURL},{id:'fixture',url:'https://perekrestok.ru/search?text=milk'}]){
  const f=fixture();assert.equal((await createWatchdog(f.api,{store:'perekrestok'}).handle(request,senderValue)).ok,false);
  assert.deepEqual(f.state,{});
 }
 const f=fixture({owner:'chrome-extension://fixture/connect.html'});
 assert.equal((await createWatchdog(f.api,{store:'perekrestok'}).handle(request,sender)).ok,false);
 assert.deepEqual(f.state,{});
});
