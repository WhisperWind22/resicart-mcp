import test from 'node:test';
import assert from 'node:assert/strict';
import {mountStoreRefresh,selectedStore} from '../extensions/wb-session-capture/store-refresh.mjs';
import {AUTO_KEY,autoStatusKey} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {CONNECTIONS,JOURNAL} from '../extensions/wb-session-capture/oneclick.mjs';
const GEN='11111111-1111-4111-8111-111111111111',RUN='22222222-2222-4222-8222-222222222222';
const base='chrome-extension://fixture/store-refresh.html';
const job=store=>({store,scope:'catalog',context:'home',accountConsent:false,ssoConsent:false});
function fixture({store='lenta',autoCode='SCHEDULED',native='success',held=false}={}){
 const jobs=[job('ozon'),job('lavka')],now=Date.now(),state={
  [CONNECTIONS]:{version:1,jobs},[AUTO_KEY]:{version:1,enabled:true,generation:GEN,jobs,browserSource:'profile',nextAt:now+1800000},
  [autoStatusKey(GEN)]:{version:1,generation:GEN,code:autoCode,nextAt:now+1800000,lastAt:null,nonce:['STARTING','RUNNING'].includes(autoCode)?RUN:null,until:['STARTING','RUNNING'].includes(autoCode)?now+120000:null},
  [JOURNAL]:{version:1,rows:[{store:'ozon',scope:'catalog',context:'home',code:'IMPORTED_UNVERIFIED',imported:true,browser_source:'profile',updated_at:now-1000,legacy_marker:'preserve-existing-row'},{store:'lavka',scope:'catalog',context:'home',code:'IMPORTED_UNVERIFIED',imported:true,browser_source:'profile',run_id:RUN,updated_at:now-500}]}};
 const original=structuredClone(state),tabs=new Map(),sent=[],permissionRequests=[],lockRequests=[];let next=10,captures=0;
 const api={extension:{inIncognitoContext:false},runtime:{getURL:p=>'chrome-extension://fixture/'+p,sendNativeMessage:async(host,request)=>{sent.push(request);if(native==='unknown')throw Error('PRIVATE');if(request.operation==='import_wb')return {version:1,request_id:request.request_id,context_id:'home',captured_at:request.snapshot.captured_at,imported:true,live_verified:false,auth_context_valid:true,reload_strategy:'new_reader_per_request'};return {version:1,request_id:request.request_id,context_id:'home',store:request.snapshot.store,scope:'catalog',imported:true,live_verified:false,authenticated_verified:false,reload_strategy:'restart_required'};}},
  permissions:{request:async p=>{permissionRequests.push(p);return true;},contains:async()=>true},
  storage:{local:{get:async key=>key===null?structuredClone(state):Object.fromEntries((Array.isArray(key)?key:[key]).map(k=>[k,structuredClone(state[k])])),set:async data=>Object.assign(state,structuredClone(data)),remove:async keys=>{for(const k of [keys].flat())delete state[k];}}},
  windows:{getCurrent:async()=>({id:7,incognito:false}),get:async id=>({id,incognito:false})},
  tabs:{create:async data=>{const tab={...data,id:next++,incognito:false,status:'complete'};tabs.set(tab.id,tab);return tab;},get:async id=>({...tabs.get(id)}),remove:async id=>tabs.delete(id)}};
 const doc={ids:new Map(['start','cancel','message','result','store-heading','store-description'].map(id=>[id,{disabled:false,textContent:''}])),getElementById(id){return this.ids.get(id);}};
 const locks={request:async(name,options,callback)=>{lockRequests.push({name,options});if(held)return callback(null);held=true;try{return await callback({name});}finally{held=false;}}};
 const runOptions={wait:async()=> 'READY',collectSession:async(_api,selected,options)=>{captures++;assert.equal(selected,store);assert.equal(options.scope,'catalog');assert.equal(options.context,'home');assert.equal(options.browserSource,'profile');return {store:selected,scope:'catalog',context_id:'home'};},wbCapture:async(_api,_tab,options)=>{captures++;assert.equal(options.browserSource,'profile');return {captured_at:123};},lentaCapture:async()=>{captures++;return {version:1,store:'lenta',scope:'catalog',context_id:'home',incognito:false,browser_source:'profile',captured_at:Date.now()/1000,user_agent:'Fixture',account_consent:false,yandex_sso_consent:false,cookies:[{name:'catalog',value:'PRIVATE_SYNTHETIC'}],lenta_catalog:{version:2,header_source:'request_event',wire_verified:false}};}};
 const mount=()=>mountStoreRefresh(api,doc,{href:base+'?store='+store,locks,runOptions});
 return {store,state,original,api,doc,sent,permissionRequests,lockRequests,runOptions,mount,get captures(){return captures;},setHeld:value=>held=value};
}
function unchanged(f){assert.deepEqual(f.state[AUTO_KEY],f.original[AUTO_KEY]);assert.deepEqual(f.state[autoStatusKey(GEN)],f.original[autoStatusKey(GEN)]);assert.deepEqual(f.state[CONNECTIONS],f.original[CONNECTIONS]);assert.deepEqual(f.state[JOURNAL].rows.filter(r=>r.store!==f.store),f.original[JOURNAL].rows);}
test('explicit one-store real executor preserves automatic intent deadline and exact other store rows',async()=>{
 const f=fixture();assert.equal(await f.mount().start(),true);unchanged(f);assert.equal(f.captures,1);assert.equal(f.sent.length,1);assert.equal(f.sent[0].snapshot.store,'lenta');assert.equal(f.sent[0].snapshot.scope,'catalog');
 assert.deepEqual(f.lockRequests,[{name:'localcart-session-refresh',options:{ifAvailable:true}}]);assert.deepEqual(f.permissionRequests[0],{permissions:['cookies','scripting'],origins:['https://*.lenta.com/*']});assert(!JSON.stringify(f.state).includes('PRIVATE_SYNTHETIC'));
});
for(const autoCode of ['STARTING','RUNNING'])test(`automatic ${autoCode} refuses separate capture`,async()=>{const f=fixture({autoCode});assert.equal(await f.mount().start(),false);assert.equal(f.captures,0);assert.equal(f.sent.length,0);unchanged(f);});
test('busy shared lock refuses capture and automatic status remains untouched',async()=>{const f=fixture({held:true});assert.equal(await f.mount().start(),false);assert.equal(f.sent.length,0);unchanged(f);});
test('existing unknown import fence is not superseded by separate refresh',async()=>{const f=fixture();const pending={...job('lenta'),code:'UNKNOWN_RESULT',imported:null,browser_source:'profile',run_id:RUN,updated_at:Date.now()};f.state[JOURNAL].rows.push(pending);assert.equal(await f.mount().start(),false);assert.equal(f.captures,0);assert.equal(f.sent.length,0);assert.deepEqual(f.state[JOURNAL].rows.find(r=>r.store==='lenta'),pending);unchanged(f);});
test('unknown native outcome blocks a new click and remounted page without retrying',async()=>{const f=fixture({native:'unknown'}),page=f.mount();assert.equal(await page.start(),false);assert.equal(f.sent.length,1);assert.equal(f.state[JOURNAL].rows.find(r=>r.store==='lenta').code,'UNKNOWN_RESULT');assert.equal(await page.start(),false);assert.equal(await f.mount().start(),false);assert.equal(f.sent.length,1);unchanged(f);});
test('automatic start during manual permission grant is rechecked before capture',async()=>{const f=fixture();f.api.permissions.request=async()=>{f.state[autoStatusKey(GEN)]={...f.state[autoStatusKey(GEN)],code:'STARTING',nonce:RUN,until:Date.now()+120000};return true;};const expected=structuredClone(f.state[AUTO_KEY]);assert.equal(await f.mount().start(),false);assert.equal(f.captures,0);assert.deepEqual(f.state[AUTO_KEY],expected);});
test('concurrent manual start is serialized by the existing common lock',async()=>{const f=fixture();let release,entered;const enteredPromise=new Promise(r=>entered=r),capture=f.runOptions.lentaCapture;f.runOptions.lentaCapture=async(...args)=>{entered();await new Promise(r=>release=r);return capture(...args);};const first=f.mount().start();await enteredPromise;assert.equal(await f.mount().start(),false);release();assert.equal(await first,true);assert.equal(f.sent.length,1);unchanged(f);});
for(const value of ['', '?store=ozon','?store=lenta&scope=account','?store=lenta&store=lenta','?store=lenta#account','?store=lenta&context=other'])test(`unsupported store-refresh route refuses ${value}`,()=>{assert.throws(()=>selectedStore(base+value,base),/CONFIG_INVALID/);});
test('incognito and foreign extension pages cannot start profile refresh',async()=>{const f=fixture();f.api.extension.inIncognitoContext=true;assert.equal(await f.mount().start(),false);assert.equal(f.sent.length,0);assert.throws(()=>selectedStore('chrome-extension://foreign/store-refresh.html?store=lenta',base));});

test('preserving a full unrelated journal fails closed before capture without trimming it',async()=>{
 const f=fixture();f.state[JOURNAL].rows=Array.from({length:100},(_,i)=>({store:'ozon',scope:'catalog',context:'c'+i,code:'IMPORTED_UNVERIFIED',imported:true,browser_source:'profile',updated_at:1}));
 const original=structuredClone(f.state[JOURNAL]);assert.equal(await f.mount().start(),false);assert.equal(f.captures,0);assert.equal(f.sent.length,0);assert.deepEqual(f.state[JOURNAL],original);
});
test('manual stop aborts before native dispatch while preserving other stores and timer',async()=>{
 const f=fixture();let entered,release;const waiting=new Promise(r=>entered=r),capture=f.runOptions.lentaCapture;
 f.runOptions.lentaCapture=async(...args)=>{entered();await new Promise(r=>release=r);return capture(...args);};
 const page=f.mount(),running=page.start();await waiting;f.doc.getElementById('cancel').onclick();release();assert.equal(await running,false);assert.equal(f.sent.length,0);unchanged(f);assert.equal(f.doc.getElementById('start').disabled,false);
});

for(const [store,title,origin] of [
 ['lenta','Лента','https://*.lenta.com/*'],['lamoda','Lamoda','https://*.lamoda.ru/*'],
 ['wildberries','Wildberries','https://*.wildberries.ru/*'],['aliexpress','AliExpress RU','https://*.aliexpress.ru/*']
]){
 test(`${store} refresh uses only its catalog and origin, preserves other state`,async()=>{
  const f=fixture({store}),page=f.mount();
  assert.equal(selectedStore(base+'?store='+store,base),store);
  assert.match(f.doc.getElementById('store-heading').textContent,new RegExp(title));
  assert.match(f.doc.getElementById('start').textContent,new RegExp(title));
  assert.equal(await page.start(),true);unchanged(f);
  assert.equal(f.captures,1);assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].operation,store==='wildberries'?'import_wb':'import_store');
  assert.equal(f.sent[0].context_id,'home');
  if(store!=='wildberries'){assert.equal(f.sent[0].snapshot.store,store);assert.equal(f.sent[0].snapshot.scope,'catalog');}
  assert.deepEqual(f.permissionRequests,[{permissions:['cookies','scripting'],origins:[origin]}]);
  assert.deepEqual(f.lockRequests,[{name:'localcart-session-refresh',options:{ifAvailable:true}}]);
  assert.equal(f.state[JOURNAL].rows.find(r=>r.store===store).code,'IMPORTED_UNVERIFIED');
 });
 test(`${store} unknown result cannot be retried by separate refresh`,async()=>{
  const f=fixture({store,native:'unknown'}),page=f.mount();
  assert.equal(await page.start(),false);assert.equal(f.state[JOURNAL].rows.find(r=>r.store===store).code,'UNKNOWN_RESULT');
  assert.equal(await page.start(),false);assert.equal(await f.mount().start(),false);
  assert.equal(f.sent.length,1);unchanged(f);
 });
}
test('Wildberries uses the existing capture implementation when no test capture is injected',async()=>{
 const f=fixture({store:'wildberries'});delete f.runOptions.wbCapture;
 let attached=0;const event={addListener(){},removeListener(){}};
 f.api.debugger={onEvent:event,onDetach:event,attach:async()=>{attached++;throw Error('TEST_ATTACH_FAILURE');}};
 f.api.tabs.onUpdated=event;f.api.tabs.getCurrent=async()=>({id:2,windowId:7,incognito:false});
 f.api.runtime.sendMessage=async()=>({ok:true});
 assert.equal(await f.mount().start(),false);assert.equal(attached,1);assert.equal(f.sent.length,0);unchanged(f);
});
for(const value of ['?store=ozon_fresh','?store=wildberries&scope=account','?store=lamoda&context=other','?store=aliexpress&store=lenta'])
 test(`unsupported extended route refuses ${value}`,()=>assert.throws(()=>selectedStore(base+value,base),/CONFIG_INVALID/));


function savedLavka(f,{shared=true}={}){
 const connection={store:'lavka',scope:'account',context:'primary',accountConsent:true,ssoConsent:false,
  ...(shared?{sharedSession:true,catalogContext:'home'}:{})};
 f.state[CONNECTIONS].jobs=[job('ozon'),job('wildberries'),connection,job('lamoda'),job('aliexpress')];
 f.original[CONNECTIONS]=structuredClone(f.state[CONNECTIONS]);
 f.original[JOURNAL].rows=f.original[JOURNAL].rows.filter(r=>r.store!=='lavka');
 let captures=0;
 f.runOptions.collectSession=async(_api,store,options)=>{captures++;assert.equal(store,'lavka');assert.equal(options.scope,'account');assert.equal(options.context,'primary');assert.equal(options.accountConsent,true);assert.equal(options.ssoConsent,false);
  return {store,scope:options.scope,context_id:options.context,cookies:[{name:'fixture',value:'PRIVATE_SYNTHETIC',domain:'lavka.yandex.ru'}]};};
 f.api.runtime.sendNativeMessage=async(_host,request)=>{f.sent.push(request);const s=request.snapshot;return {version:1,request_id:request.request_id,store:s.store,scope:s.scope,context_id:s.context_id,imported:true,live_verified:false,authenticated_verified:false,reload_strategy:'new_account_reader_per_call'};};
 return {connection,get captures(){return captures;}};
}
for(const shared of [false,true])test(`Lavka uses saved account consent and ${shared?'both shared targets':'account target'} only`,async()=>{
 const f=fixture({store:'lavka'}),saved=savedLavka(f,{shared});
 assert.equal(selectedStore(base+'?store=lavka',base),'lavka');
 assert.equal(await f.mount().start(),true);unchanged(f);
 assert.equal(saved.captures,1);assert.equal(f.sent.length,shared?2:1);
 assert.deepEqual(f.sent.map(r=>[r.snapshot.store,r.snapshot.scope,r.snapshot.context_id]),
  shared?[['lavka','account','primary'],['lavka','catalog','home']]:[['lavka','account','primary']]);
 assert.deepEqual(f.permissionRequests,[]);
 assert(!JSON.stringify(f.state).includes('PRIVATE_SYNTHETIC'));
});
test('Lavka without saved connection fails before permission or capture',async()=>{
 const f=fixture({store:'lavka'});f.state[CONNECTIONS].jobs=[job('ozon')];
 assert.equal(await f.mount().start(),false);assert.equal(f.sent.length,0);assert.equal(f.permissionRequests.length,0);
});
test('shared Lavka partial receipt is not reported as complete and cannot retry unknown account',async()=>{
 const f=fixture({store:'lavka'});savedLavka(f);
 f.api.runtime.sendNativeMessage=async(_host,request)=>{f.sent.push(request);throw Error('PRIVATE');};
 const page=f.mount();assert.equal(await page.start(),false);assert.equal(f.sent.length,1);
 assert.equal(await page.start(),false);assert.equal(f.sent.length,1);unchanged(f);
});
test('saved Lavka consent removed while permissions are pending stops before capture',async()=>{
 const f=fixture({store:'lavka'}),saved=savedLavka(f);
 f.api.permissions.contains=async()=>{f.state[CONNECTIONS].jobs=f.state[CONNECTIONS].jobs.filter(r=>r.store!=='lavka');return true;};
 assert.equal(await f.mount().start(),false);assert.equal(saved.captures,0);assert.equal(f.sent.length,0);
});
test('unconsented saved Lavka account configuration never asks permissions or captures',async()=>{
 const f=fixture({store:'lavka'});savedLavka(f);f.state[CONNECTIONS].jobs.find(r=>r.store==='lavka').accountConsent=false;
 assert.equal(await f.mount().start(),false);assert.equal(f.permissionRequests.length,0);assert.equal(f.sent.length,0);
});
for(const during of ['wait','capture'])test(`Lavka consent revoked during ${during} never reaches native dispatch`,async()=>{
 const f=fixture({store:'lavka'});savedLavka(f);
 const revoke=()=>{f.state[CONNECTIONS].jobs=f.state[CONNECTIONS].jobs.filter(r=>r.store!=='lavka');};
 if(during==='wait')f.runOptions.wait=async()=>{revoke();return 'READY';};
 else{const collect=f.runOptions.collectSession;f.runOptions.collectSession=async(...a)=>{const s=await collect(...a);revoke();return s;};}
 assert.equal(await f.mount().start(),false);assert.equal(f.sent.length,0);
 assert(f.state[JOURNAL].rows.filter(r=>r.store==='lavka').every(r=>r.imported!==null&&r.code!=='UNKNOWN_RESULT'));
});
test('Lavka consent revoked after account receipt prevents catalog import and retains confirmed account',async()=>{
 const f=fixture({store:'lavka'});savedLavka(f);const send=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(...a)=>{const result=await send(...a);f.state[CONNECTIONS].jobs=f.state[CONNECTIONS].jobs.filter(r=>r.store!=='lavka');return result;};
 const page=f.mount();assert.equal(await page.start(),false);assert.equal(f.sent.length,1);
 const account=f.state[JOURNAL].rows.find(r=>r.store==='lavka'&&r.scope==='account');assert.equal(account.imported,true);assert.equal(account.code,'IMPORTED_UNVERIFIED');
 const catalog=f.state[JOURNAL].rows.find(r=>r.store==='lavka'&&r.scope==='catalog');assert.equal(catalog.imported,false);assert.notEqual(catalog.code,'UNKNOWN_RESULT');
 assert.equal(await page.start(),false);assert.equal(f.sent.length,1);
});
test('Lavka missing pregranted permission directs to settings without requesting new access',async()=>{
 const f=fixture({store:'lavka'});savedLavka(f);f.api.permissions.contains=async()=>false;
 assert.equal(await f.mount().start(),false);assert.equal(f.permissionRequests.length,0);assert.equal(f.sent.length,0);
});
test('foreign UNKNOWN arriving during saved-consent validation wins before native dispatch',async()=>{
 const f=fixture({store:'lavka'});savedLavka(f);const get=f.api.storage.local.get;let reads=0;
 f.api.storage.local.get=async key=>{
  if(key===CONNECTIONS&&++reads===3){const row=f.state[JOURNAL].rows.find(r=>r.store==='lavka'&&r.scope==='account');Object.assign(row,{code:'UNKNOWN_RESULT',imported:null,run_id:'33333333-3333-4333-8333-333333333333'});}
  return get(key);
 };
 assert.equal(await f.mount().start(),false);assert.equal(f.sent.length,0);
 assert.equal(f.state[JOURNAL].rows.find(r=>r.store==='lavka'&&r.scope==='account').code,'UNKNOWN_RESULT');
});
test('stop during final saved-consent read aborts before dispatch with known unsent result',async()=>{
 const f=fixture({store:'lavka'});savedLavka(f);const get=f.api.storage.local.get;let reads=0;
 f.api.storage.local.get=async key=>{if(key===CONNECTIONS&&++reads===3)f.doc.getElementById('cancel').onclick();return get(key);};
 assert.equal(await f.mount().start(),false);assert.equal(f.sent.length,0);
 const row=f.state[JOURNAL].rows.find(r=>r.store==='lavka'&&r.scope==='account');assert.equal(row.code,'CANCELLED');assert.equal(row.imported,false);
});
