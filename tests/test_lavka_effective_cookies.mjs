import test from 'node:test';
import assert from 'node:assert/strict';
import {collect,permissions} from '../extensions/wb-session-capture/stores.mjs';
const ua='Mozilla/5.0 Chrome/155.0.0.0';
const cookie=(name,domain='lavka.yandex.ru',extra={})=>({name,value:'synthetic-'+name,domain,path:'/',secure:true,httpOnly:true,hostOnly:!domain.startsWith('.'),sameSite:'lax',session:true,storeId:'0',...extra});
function fixture(values){
 const tab={id:1,windowId:1,incognito:false,url:'https://lavka.yandex.ru/'};const calls=[];
 return {calls,api:{extension:{inIncognitoContext:false},tabs:{get:async()=>({...tab})},cookies:{
  getAllCookieStores:async()=>[{id:'0',tabIds:[1]}],getAll:async q=>{
   calls.push(q);
   if(q.url==='https://lavka.yandex.ru/')return structuredClone(values);
   return structuredClone(values.filter(c=>c.domain.replace(/^\./,'')===q.domain));
  }}}};
}
const capture=api=>collect(api,'lavka',{tabId:1,browserSource:'profile',userAgent:ua});
test('Lavka reads effective URL cookies and projects approved parent cookies to exact host',async()=>{
 const {api,calls}=fixture([cookie('lavka_session'),cookie('spravka','.yandex.ru'),cookie('_yasc','.yandex.ru'),cookie('yashr','.yandex.ru'),cookie('Session_id','.yandex.ru'),cookie('sessionid2','.yandex.ru'),cookie('yandexuid','.yandex.ru'),cookie('L','.yandex.ru'),cookie('other','.yandex.ru')]);
 const s=await capture(api);
 assert.deepEqual(s.cookies.map(c=>c.name).sort(),['_yasc','lavka_session','spravka','yashr']);
 assert.equal(s.user_agent,ua);assert.equal(s.yandex_sso_consent,false);
 for(const c of s.cookies.filter(c=>c.name!=='lavka_session')){assert.equal(c.domain,'lavka.yandex.ru');assert.equal(c.hostOnly,true);}
 assert.ok(calls.some(q=>q.url==='https://lavka.yandex.ru/'&&q.storeId==='0'));
});
test('technical parent cookies may be the only available Lavka cookies',async()=>{
 const {api}=fixture([cookie('spravka','.yandex.ru')]);const s=await capture(api);assert.equal(s.cookies.length,1);assert.equal(s.cookies[0].name,'spravka');
});
test('same-value parent/host collisions are deduplicated, conflicting values fail closed',async()=>{
 let f=fixture([cookie('spravka'),cookie('spravka','.yandex.ru')]);assert.equal((await capture(f.api)).cookies.length,1);
 f=fixture([cookie('spravka'),cookie('spravka','.yandex.ru',{value:'different'})]);
 await assert.rejects(capture(f.api),/COOKIE_NAMESPACE_COLLISION/);
});
test('parent cookies with a different cookie store are never copied',async()=>{
 const {api}=fixture([cookie('normal'),cookie('spravka','.yandex.ru',{storeId:'1'})]);
 await assert.rejects(capture(api),/COOKIE_STORE_CHANGED/);
});
test('parent host-only or partitioned cookies are not widened into Lavka',async()=>{
 const {api}=fixture([cookie('normal'),cookie('spravka','yandex.ru'),cookie('_yasc','.yandex.ru',{partitionKey:{topLevelSite:'https://yandex.ru'}})]);
 const s=await capture(api);assert.deepEqual(s.cookies.map(c=>c.name),['normal']);
});
test('Lavka default permission covers only its exact host; Yandex SSO stays explicit',()=>{
 assert.deepEqual(permissions('lavka'),{permissions:['cookies'],origins:['https://lavka.yandex.ru/*']});
 assert.deepEqual(permissions('lavka',false),{permissions:['cookies'],origins:['https://lavka.yandex.ru/*']});
 assert.deepEqual(permissions('lavka',true),{permissions:['cookies'],origins:['https://lavka.yandex.ru/*','https://*.yandex.ru/*']});
 assert.deepEqual(permissions('lamoda').origins,['https://*.lamoda.ru/*']);
});
test('Lavka own cookies suffice when the exact-host grant exposes no effective parent cookies',async()=>{
 const {api,calls}=fixture([cookie('lavka_session'),cookie('Session_id','.yandex.ru')]);
 const get=api.cookies.getAll;
 api.cookies.getAll=async q=>q.url?(calls.push(q),[]):get(q);
 const s=await capture(api);
 assert.deepEqual(s.cookies.map(c=>({name:c.name,domain:c.domain})),[{name:'lavka_session',domain:'lavka.yandex.ru'}]);
 assert.equal(s.yandex_sso_consent,false);assert.equal(s.scope,'catalog');
 assert.deepEqual(calls,[{domain:'lavka.yandex.ru',storeId:'0'},{url:'https://lavka.yandex.ru/',storeId:'0'}]);
});
test('missing authorized first-party cookies do not manufacture a parent snapshot',async()=>{
 const {api}=fixture([cookie('spravka','.yandex.ru'),cookie('Session_id','.yandex.ru')]);
 const get=api.cookies.getAll;
 api.cookies.getAll=async q=>q.url?[]:get(q);
 await assert.rejects(capture(api),/^Error: COOKIES_MISSING_OR_TOO_MANY$/);
});
test('parent cookie expiry and attributes are preserved, input is not mutated',async()=>{
 const c=cookie('spravka','.yandex.ru',{session:false,expirationDate:1900000000,sameSite:'no_restriction',httpOnly:false});const {api}=fixture([cookie('normal'),c]);
 const s=await capture(api),p=s.cookies.find(x=>x.name==='spravka');assert.ok(p);
 assert.equal(p.expires,c.expirationDate);assert.equal(p.session,false);assert.equal(p.httpOnly,false);assert.equal(c.domain,'.yandex.ru');
});
