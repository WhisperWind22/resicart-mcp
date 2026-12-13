import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from '../extensions/wb-session-capture/oneclick.mjs';

const job=(store='ozon',scope='account')=>({store,scope,context:scope==='account'?'primary':'home',accountConsent:scope==='account',ssoConsent:false});
const shared=(store='ozon',extra={})=>({...job(store),sharedSession:true,catalogContext:'home',...extra});
function fixture({source='profile'}={}){
 const incognito=source==='incognito',state={},tabs=new Map(),sent=[],opened=[],closed=[],reads=[];let next=1,responder;
 const api={extension:{inIncognitoContext:incognito},windows:{get:async id=>({id,incognito})},permissions:{contains:async()=>true},
  storage:{local:{get:async k=>({[k]:structuredClone(state[k])}),set:async values=>Object.assign(state,structuredClone(values))}},
  tabs:{create:async options=>{const t={...options,id:next++,incognito,status:'complete'};tabs.set(t.id,t);opened.push(t);return {...t};},
   get:async id=>{if(!tabs.has(id))throw Error('gone');return {...tabs.get(id)};},remove:async id=>{closed.push(id);tabs.delete(id);}},
  cookies:{getAllCookieStores:async()=>[{id:source,tabIds:[...tabs.keys()]}],getAll:async details=>{
   reads.push(details);
   const names=details.domain==='yandex.ru'?['Session_id','sessionid2','yandexuid','L','unrelated']:['shop'];
   return names.map(name=>({name,value:source+'-cookie-secret',domain:details.domain==='yandex.ru'?'.yandex.ru':details.domain,
    path:'/',secure:true,httpOnly:true,hostOnly:false,sameSite:'lax',session:true,storeId:details.storeId}));
  }},
  runtime:{sendNativeMessage:async(host,r)=>{
   sent.push(structuredClone(r));
   const receipt=r.operation==='import_wb'?{version:1,request_id:r.request_id,context_id:r.context_id,captured_at:r.snapshot.captured_at,
    imported:true,live_verified:false,reload_strategy:'new_reader_per_request',auth_context_valid:true}:
    {version:1,request_id:r.request_id,context_id:r.context_id,store:r.snapshot.store,scope:r.snapshot.scope,imported:true,
     live_verified:false,authenticated_verified:false,reload_strategy:r.snapshot.scope==='account'?'new_account_reader_per_call':'restart_required',address_verification_required:false};
   return responder?responder(r,receipt):receipt;
  }}};
 return {api,state,tabs,sent,opened,closed,reads,reply:f=>responder=f,
  options:{windowId:8,browserSource:source,wait:async()=> 'READY'}};
}

test('shared sessions default to separate destinations unless explicitly enabled',async()=>{
 const f=fixture();await m.runConnections(f.api,[job()],f.options);
 assert.deepEqual(m.connections([job()]),[job()]);
 assert.deepEqual(f.sent.map(r=>[r.snapshot.scope,r.context_id]),[['account','primary']]);
});
test('shared account defaults catalog destination to home without changing account context',()=>{
 assert.deepEqual(m.connections([{...job(),sharedSession:true}]),[shared()]);
});
for(const bad of [
 {...job('ozon','catalog'),sharedSession:true},shared('samokat'),shared('ozon',{catalogContext:'office'}),
 shared('lavka',{catalogContext:'../private'}),shared('ozon',{sharedSession:'true'}),{...job(),catalogContext:'home'}
])test(`invalid shared-session configuration is rejected: ${JSON.stringify(bad)}`,()=>assert.throws(()=>m.connections([bad])));
test('shared Ozon includes Fresh destination when checking collisions',()=>{
 assert.throws(()=>m.connections([shared(),job('ozon_fresh','catalog')]),/DUPLICATE_CONNECTION/);
});
for(const store of ['ozon','lavka','lamoda'])for(const source of ['profile','incognito'])
test(`shared ${store} sends the same captured cookies to distinct targets from ${source}`,async()=>{
 const f=fixture({source});let captures=0;
 const {collect}=await import('../extensions/wb-session-capture/stores.mjs');
 f.reply((request,receipt)=>{
  if(request.snapshot.scope==='account')f.api.cookies.getAll=async()=>{throw Error('must reuse captured cookies');};
  return receipt;
 });
 const rows=await m.runConnections(f.api,[shared(store,{context:'owner'})],{...f.options,collectSession:async(...args)=>{captures++;return collect(...args);}});
 assert.equal(captures,1);assert.equal(f.opened.length,1);assert.deepEqual(f.closed,[1]);
 assert.deepEqual(f.sent.map(r=>[r.operation,r.snapshot.scope,r.context_id,r.snapshot.context_id]),[
  ['import_store','account','owner','owner'],['import_store','catalog','home','home']]);
 const [account,catalog]=f.sent.map(r=>r.snapshot);
 assert.deepEqual(account.cookies,catalog.cookies);assert.equal(account.captured_at,catalog.captured_at);
 assert.equal(account.account_consent,true);assert.equal(catalog.account_consent,false);assert.equal(catalog.yandex_sso_consent,false);
 assert.equal(catalog.browser_source,source);assert.equal(catalog.incognito,source==='incognito');
 assert.deepEqual(rows.map(r=>[r.scope,r.context,r.code]),[['account','owner','IMPORTED_UNVERIFIED'],['catalog','home','IMPORTED_UNVERIFIED']]);
 assert.equal(f.state[m.JOURNAL].rows.length,2);assert(!JSON.stringify(f.state).includes('cookie-secret'));
});
test('shared Lavka keeps Yandex SSO in the consenting account destination only',async()=>{
 const f=fixture();await m.runConnections(f.api,[shared('lavka',{ssoConsent:true,catalogContext:'office'})],f.options);
 const [account,catalog]=f.sent.map(r=>r.snapshot);
 assert.equal(account.yandex_sso_consent,true);assert.equal(account.cookies.filter(c=>c.domain==='.yandex.ru').length,4);
 assert.equal(catalog.yandex_sso_consent,false);assert(catalog.cookies.every(c=>c.domain==='lavka.yandex.ru'));
 assert.equal(catalog.context_id,'office');assert.equal(account.context_id,'primary');
});
test('shared WB captures catalog request and account cookies in the same selected tab',async()=>{
 const f=fixture();let capturedTab;
 const rows=await m.runConnections(f.api,[shared('wildberries',{catalogContext:'office'})],{...f.options,wbCapture:async(api,id,options)=>{
  capturedTab=await api.tabs.get(id);assert.equal(options.browserSource,'profile');
  return {version:1,store:'wildberries',browser_source:'profile',captured_at:Date.now()/1000,headers:{cookie:'profile-cookie-secret'}};
 }});
 assert.equal(f.opened.length,1);assert.equal(capturedTab.id,f.opened[0].id);assert.equal(capturedTab.incognito,false);
 assert.deepEqual(f.sent.map(r=>[r.operation,r.context_id]),[['import_store','primary'],['import_wb','office']]);
 assert(rows.every(r=>r.code==='IMPORTED_UNVERIFIED'));assert.deepEqual(f.closed,[1]);
});
for(const scope of ['account','catalog'])for(const code of ['UNKNOWN_RESULT','IMPORTED_NOT_READY','SENDING'])
test(`uncertain ${scope} destination blocks the whole shared run: ${code}`,async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:[m.safeRow({...job('ozon',scope),code,imported:code==='IMPORTED_NOT_READY'?true:code==='UNKNOWN_RESULT'?null:false,browser_source:'incognito'})]};
 const before=structuredClone(f.state);
 await m.runConnections(f.api,[shared()],f.options);
 assert.equal(f.sent.length,0);assert.equal(f.opened.length,0);assert.deepEqual(f.state,before);
});
test('unknown account receipt stops catalog dispatch and is never replayed across sources',async()=>{
 const f=fixture();f.reply(()=>{throw Error('disconnected');});
 const rows=await m.runConnections(f.api,[shared()],f.options);
 assert.equal(rows[0].code,'UNKNOWN_RESULT');assert.equal(f.sent.length,1);
 await m.runConnections(f.api,[shared()],{...f.options,resume:true});
 await m.runConnections(f.api,[shared()],f.options);assert.equal(f.sent.length,1);
 assert.equal(f.state[m.JOURNAL].rows.find(r=>r.scope==='account').code,'UNKNOWN_RESULT');
});
test('resume retries a rejected catalog destination without resending successful account',async()=>{
 const f=fixture();f.reply((request,receipt)=>request.snapshot.scope==='catalog'?{...receipt,imported:false,error:'SESSION_IMPORT_BUSY'}:receipt);
 let rows=await m.runConnections(f.api,[shared()],f.options);
 assert.deepEqual(rows.map(r=>r.code),['IMPORTED_UNVERIFIED','IMPORT_REJECTED']);assert.equal(f.closed.length,0);
 f.reply((_r,receipt)=>receipt);rows=await m.runConnections(f.api,[shared()],{...f.options,resume:true});
 assert.deepEqual(f.sent.map(r=>r.snapshot.scope),['account','catalog','catalog']);
 assert.equal(f.opened.length,1);assert(rows.every(r=>r.code==='IMPORTED_UNVERIFIED'));
});
test('a late uncertain sibling blocks dispatch after account cookies were captured',async()=>{
 const f=fixture(),{collect}=await import('../extensions/wb-session-capture/stores.mjs');
 await m.runConnections(f.api,[shared()],{...f.options,collectSession:async(...args)=>{
  const snapshot=await collect(...args);
  f.state[m.JOURNAL].rows.push(m.safeRow({...job('ozon','catalog'),code:'UNKNOWN_RESULT',imported:null,browser_source:'incognito'}));
  return snapshot;
 }});
 assert.equal(f.sent.length,0);assert.equal(f.state[m.JOURNAL].rows.find(r=>r.scope==='catalog').code,'UNKNOWN_RESULT');
});
for(const completedScope of ['account','catalog'])
test(`shared resume cannot mix a completed ${completedScope} from another browser source`,async()=>{
 const f=fixture({source:'incognito'}),pendingScope=completedScope==='account'?'catalog':'account';
 const completed=m.safeRow({...job('ozon',completedScope),code:'IMPORTED_UNVERIFIED',imported:true,browser_source:'profile'});
 f.state[m.JOURNAL]={version:1,rows:[completed,m.safeRow({...job('ozon',pendingScope),code:'IMPORT_REJECTED',imported:false,browser_source:'profile'})]};
 let rows=await m.runConnections(f.api,[shared()],{...f.options,resume:true});
 assert.equal(f.sent.length,0);assert.equal(f.opened.length,0);
 assert.deepEqual(rows.find(r=>r.scope===completedScope),completed);
 assert.equal(rows.find(r=>r.scope===pendingScope).code,'SHARED_SOURCE_CHANGED');
 assert.equal(m.canResume('SHARED_SOURCE_CHANGED'),true);
 rows=await m.runConnections(f.api,[shared()],f.options);
 assert.deepEqual(f.sent.map(r=>[r.snapshot.scope,r.snapshot.browser_source]),[['account','incognito'],['catalog','incognito']]);
 assert(rows.every(r=>r.code==='IMPORTED_UNVERIFIED'));
});

test('manual fresh capture supersedes both exact uncertain shared outcomes',async()=>{
 const f=fixture();f.state[m.JOURNAL]={version:1,rows:['account','catalog'].map((scope,i)=>m.safeRow({...job('ozon',scope),code:'UNKNOWN_RESULT',imported:null,browser_source:'profile',updated_at:100+i}))};
 const rows=await m.runConnections(f.api,[shared()],{...f.options,retryUncertain:true});
 assert.deepEqual(rows.map(r=>r.code),['IMPORTED_UNVERIFIED','IMPORTED_UNVERIFIED']);
 assert.equal(f.sent.length,2);
 const events=f.state['localcart.oneclick.diagnostics.v1'].events;
 assert(events.some(e=>e.code==='UNKNOWN_RESULT'&&e.scope==='account'&&e.timestamp===100));
 assert(events.some(e=>e.code==='UNKNOWN_RESULT'&&e.scope==='catalog'&&e.timestamp===101));
});
