import assert from 'node:assert/strict';
import test from 'node:test';
let m;try{m=await import('../extensions/wb-session-capture/stores.mjs');}catch{}
function browser(host='www.ozon.ru'){
 const domain=host==='lavka.yandex.ru'?host:host.replace(/^www\./,'');
 const calls=[];
 const api={tabs:{query:async()=>[{id:1,url:`https://${host}/`,incognito:true}]},
  cookies:{getAllCookieStores:async()=>[{id:'private',tabIds:[1]}],getAll:async p=>{
   calls.push(p);return p.partitionKey?[]:[{name:'fixture',value:'not-real',domain:'.'+domain,path:'/',secure:true,
    httpOnly:true,hostOnly:false,session:true,sameSite:'lax',storeId:'private'}];}},
  runtime:{sendNativeMessage:async(host,message)=>({version:1,request_id:message.request_id,
    imported:true,store:message.snapshot.store,scope:message.snapshot.scope,context_id:'home',live_verified:false,
    authenticated_verified:false,reload_strategy:'restart_required',address_verification_required:true})}};
 return {api,calls};
}
function ready(){assert.ok(m,'unified store session module missing');}
test('observed Kuper web host is a catalog tab and retains only explicit first-party cookies',async()=>{
 ready();const {api,calls}=browser('web.kuper.ru');
 const value=await m.collect(api,'kuper',{scope:'catalog',context:'home',userAgent:'Fixture'});
 assert.equal(value.store,'kuper');assert.equal(value.scope,'catalog');
 assert.equal(value.account_consent,false);assert.equal(value.yandex_sso_consent,false);
 assert.deepEqual(value.cookies.map(c=>c.domain),['.web.kuper.ru']);
 assert.deepEqual(calls,[{domain:'kuper.ru',storeId:'private'}]);
});
test('Kuper web tab lookalikes and unobserved subdomains are rejected before cookies',async()=>{
 for(const host of ['web.kuper.ru.evil.test','web-kuper.ru','api.kuper.ru','other.web.kuper.ru']){
  const {api,calls}=browser(host);
  await assert.rejects(m.collect(api,'kuper',{userAgent:'Fixture'}),/STORE_TAB_MISMATCH/);
  assert.equal(calls.length,0);
 }
});
test('Kuper web host does not enable account imports or accept other cookie domains',async()=>{
 const {api,calls}=browser('web.kuper.ru');
 await assert.rejects(m.collect(api,'kuper',{scope:'account',accountConsent:true,userAgent:'Fixture'}),/ACCOUNT_CONSENT_REQUIRED/);
 assert.equal(calls.length,0);
 const get=api.cookies.getAll;
 api.cookies.getAll=async details=>{
  const [good]=await get(details);
  return [good,...['.api.kuper.ru','.web.kuper.ru.evil.test','.ru'].map(domain=>({...good,domain}))];
 };
 const value=await m.collect(api,'kuper',{scope:'catalog',userAgent:'Fixture'});
 assert.deepEqual(value.cookies.map(c=>c.domain),['.web.kuper.ru']);
});
for(const store of ['ozon','wildberries','lavka','lamoda'])test('account export '+store,async()=>{
 ready();const {api}=browser(m.STORES[store].hosts[0]);
 const d=await m.collect(api,store,{context:'home',scope:'account',accountConsent:true,userAgent:'Fixture'});
 assert.equal(d.store,store);assert.equal(d.scope,'account');assert.equal(d.cookies[0].value,'not-real');
});
test('incognito and consent required',async()=>{
 ready();const {api}=browser();await assert.rejects(m.collect(api,'ozon',{context:'home',scope:'account',userAgent:'Fixture'}),/CONSENT/);
 api.tabs.query=async()=>[{id:1,url:'https://www.ozon.ru/',incognito:false}];
 await assert.rejects(m.collect(api,'ozon',{context:'home',scope:'catalog',userAgent:'Fixture'}),/INCOGNITO/);
});
test('recheck active tab after cookies await',async()=>{
 ready();const {api}=browser();let n=0;api.tabs.query=async()=>[{id:++n,url:n===1?'https://www.ozon.ru/':'https://evil.test/',incognito:true}];
 await assert.rejects(m.collect(api,'ozon',{context:'home',scope:'catalog',userAgent:'Fixture'}),/TAB_CHANGED/);
});
test('Ozon partition is explicitly requested and preserved',async()=>{
 ready();const {api,calls}=browser();const orig=api.cookies.getAll;
 api.cookies.getAll=async p=>p.partitionKey?[{name:'partition',value:'fixture',domain:'.ozon.ru',path:'/',secure:true,
 httpOnly:true,hostOnly:false,session:true,sameSite:'lax',storeId:'private',partitionKey:p.partitionKey}]:orig(p);
 const d=await m.collect(api,'ozon',{context:'home',scope:'catalog',userAgent:'Fixture'});
 assert.equal(d.cookies[1].partitionKey.topLevelSite,'https://ozon.ru');
});
test('unrelated partition is never flattened',async()=>{
 ready();const {api}=browser();const orig=api.cookies.getAll;
 api.cookies.getAll=async p=>(await orig(p)).map(c=>({...c,partitionKey:{topLevelSite:'https://evil.test',hasCrossSiteAncestor:false}}));
 await assert.rejects(m.collect(api,'ozon',{context:'home',scope:'catalog',userAgent:'Fixture'}),/PARTITION/);
});
test('no shared Yandex cookies without separate account consent',async()=>{
 ready();const {api,calls}=browser('lavka.yandex.ru');
 const getAll=api.cookies.getAll;
 api.cookies.getAll=async p=>{if(!p.url)return getAll(p);calls.push(p);return [{name:'Session_id',value:'NOT_EXPORTED',domain:'.yandex.ru',path:'/',secure:true,httpOnly:true,hostOnly:false,session:true,sameSite:'lax',storeId:'private'}];};
 const snapshot=await m.collect(api,'lavka',{context:'home',scope:'account',accountConsent:true,userAgent:'Fixture'});
 assert.deepEqual(calls,[{domain:'lavka.yandex.ru',storeId:'private'},{url:'https://lavka.yandex.ru/',storeId:'private'}]);
 assert.ok(!snapshot.cookies.some(c=>c.name==='Session_id'));
});
test('WB catalogue requires request capture not cookie imitation',async()=>{
 ready();const {api}=browser('www.wildberries.ru');
 await assert.rejects(m.collect(api,'wildberries',{context:'home',scope:'catalog',userAgent:'Fixture'}),/WB_REQUEST_CAPTURE_REQUIRED/);
});
test('native receipt verified and never returns arbitrary error payload',async()=>{
 ready();const {api}=browser();const d=await m.collect(api,'ozon',{context:'home',scope:'catalog',userAgent:'Fixture'});
 const r=await m.send(api,d);assert.equal(r.imported,true);
 api.runtime.sendNativeMessage=async()=>({imported:true,secret:'SECRET'});
 await assert.rejects(m.send(api,d),/NATIVE_RECEIPT_INVALID/);
});
function profileBrowser(store='ozon'){
 const f=browser(m.STORES[store].hosts[0]),tab={id:1,windowId:8,url:`https://${m.STORES[store].hosts[0]}/`,incognito:false};
 f.api.extension={inIncognitoContext:false};f.api.tabs.query=async()=>[{...tab}];
 f.api.cookies.getAllCookieStores=async()=>[{id:'private',tabIds:[99]},{id:'profile',tabIds:[1]}];
 const getAll=f.api.cookies.getAll;
 f.api.cookies.getAll=async q=>(await getAll(q)).map(c=>({...c,value:'profile-session',storeId:'profile'}));
 return {...f,tab};
}
test('explicit current-profile collection adds matching provenance and uses only that tab cookie store',async()=>{
 const f=profileBrowser('lamoda');
 const result=await m.collect(f.api,'lamoda',{browserSource:'profile',scope:'account',accountConsent:true,context:'primary',userAgent:'Fixture'});
 assert.equal(result.browser_source,'profile');assert.equal(result.incognito,false);assert.equal(result.scope,'account');
 assert.equal(result.cookies[0].value,'profile-session');assert(f.calls.every(q=>q.storeId==='profile'));
});
test('regular profile remains forbidden without an explicit source or the legacy Ozon catalog exception',async()=>{
 const f=profileBrowser('lamoda');
 await assert.rejects(m.collect(f.api,'lamoda',{scope:'account',accountConsent:true,userAgent:'Fixture'}),/INCOGNITO_REQUIRED/);
 assert.equal(f.calls.length,0);
});
test('choosing the current profile does not waive account or SSO consent',async()=>{
 const f=profileBrowser('lavka');
 await assert.rejects(m.collect(f.api,'lavka',{browserSource:'profile',scope:'account',userAgent:'Fixture'}),/ACCOUNT_CONSENT_REQUIRED/);
 await assert.rejects(m.collect(f.api,'lavka',{browserSource:'profile',scope:'catalog',ssoConsent:true,userAgent:'Fixture'}),/SSO_CONSENT_INVALID/);
 assert.equal(f.calls.length,0);
});
test('profile capture cannot read a private tab from the normal extension context',async()=>{
 const f=profileBrowser();f.tab.incognito=true;
 await assert.rejects(m.collect(f.api,'ozon',{browserSource:'profile',userAgent:'Fixture'}),/STORE_TAB_MISMATCH/);
 assert.equal(f.calls.length,0);
});
test('private extension context cannot read a profile tab',async()=>{
 const f=profileBrowser();f.api.extension.inIncognitoContext=true;
 await assert.rejects(m.collect(f.api,'ozon',{browserSource:'profile',userAgent:'Fixture'}),/PROFILE_REQUIRED/);
 assert.equal(f.calls.length,0);
});
test('a browser returning a cookie from another store aborts profile capture',async()=>{
 const f=profileBrowser(),getAll=f.api.cookies.getAll;
 f.api.cookies.getAll=async q=>(await getAll(q)).map(c=>({...c,storeId:'private'}));
 await assert.rejects(m.collect(f.api,'ozon',{browserSource:'profile',userAgent:'Fixture'}),/COOKIE_STORE_CHANGED/);
});
test('ambiguous or changed cookie store membership never exports a mixed profile',async()=>{
 const f=profileBrowser();f.api.cookies.getAllCookieStores=async()=>[{id:'profile',tabIds:[1]},{id:'private',tabIds:[1]}];
 await assert.rejects(m.collect(f.api,'ozon',{browserSource:'profile',userAgent:'Fixture'}),/COOKIE_STORE_AMBIGUOUS/);
 assert.equal(f.calls.length,0);
 let reads=0;f.api.cookies.getAllCookieStores=async()=>[{id:++reads===1?'profile':'changed',tabIds:[1]}];
 await assert.rejects(m.collect(f.api,'ozon',{browserSource:'profile',userAgent:'Fixture'}),/COOKIE_STORE_CHANGED/);
});
test('same-store navigation during profile capture rejects an outdated page snapshot',async()=>{
 const f=profileBrowser(),getAll=f.api.cookies.getAll;
 f.api.cookies.getAll=async q=>{const cookies=await getAll(q);f.tab.url+='?new-address';return cookies;};
 await assert.rejects(m.collect(f.api,'ozon',{browserSource:'profile',userAgent:'Fixture'}),/TAB_CHANGED/);
});
test('matching requires the exact selected browser source, never a fallback',()=>{
 const f=profileBrowser('lavka');
 assert.equal(m.matches(f.tab,'lavka',{browserSource:'profile'}),true);
 for(const source of ['incognito','auto',null,false])assert.equal(m.matches(f.tab,'lavka',{browserSource:source}),false);
 f.tab.incognito=true;
 assert.equal(m.matches(f.tab,'lavka',{browserSource:'profile'}),false);
 assert.equal(m.matches(f.tab,'lavka',{browserSource:'incognito'}),true);
});
test('legacy private snapshot shape is unchanged for non-oneclick callers',async()=>{
 const f=browser('www.lamoda.ru');
 const result=await m.collect(f.api,'lamoda',{userAgent:'Fixture'});
 assert.equal(result.incognito,true);assert(!Object.hasOwn(result,'browser_source'));
});
