import test from 'node:test';
import assert from 'node:assert/strict';
import {mountPyaterochkaCatalog,PYATEROCHKA_PENDING} from '../extensions/wb-session-capture/pyaterochka-catalog-ui.mjs';
import {PEREKRESTOK_PENDING} from '../extensions/wb-session-capture/perekrestok-catalog-ui.mjs';
import {AUTO_KEY,autoStatusKey} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {CONNECTIONS,JOURNAL} from '../extensions/wb-session-capture/oneclick.mjs';
import {DIAGNOSTICS} from '../extensions/wb-session-capture/oneclick-diagnostics.mjs';
const GEN='11111111-1111-4111-8111-111111111111',CAP='22222222-2222-4222-8222-222222222222';
function fixture(){
 const now=Date.now(),jobs=[{store:'ozon',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}];
 const state={[AUTO_KEY]:{version:1,enabled:true,generation:GEN,jobs,browserSource:'profile',nextAt:now+1800000},[autoStatusKey(GEN)]:{version:1,generation:GEN,code:'SCHEDULED',nextAt:now+1800000,lastAt:null,nonce:null,until:null},[CONNECTIONS]:{version:1,jobs},[JOURNAL]:{version:1,rows:[]},[PEREKRESTOK_PENDING]:{version:1,capture_id:CAP,captured_at:100,request_id:GEN}};
 const before=structuredClone(state),calls=[],permissions=[],queries=[],tab={id:5,windowId:2,incognito:false,url:'https://5ka.ru/search/?text=молоко'};let captures=0;
 const api={extension:{inIncognitoContext:false},windows:{getCurrent:async()=>({id:2,incognito:false})},tabs:{query:async q=>{queries.push(q);return [tab];},get:async()=>tab},permissions:{request:async q=>{permissions.push(q);return true;}},storage:{local:{get:async k=>Object.fromEntries((Array.isArray(k)?k:[k]).map(key=>[key,structuredClone(state[key])])),set:async v=>Object.assign(state,structuredClone(v)),remove:async k=>delete state[k]}}};
 const ids=new Map(['tab','list','capture','cancel','receipt','message'].map(id=>[id,{disabled:false,textContent:'',value:'',options:[],replaceChildren(){this.options=[];this.value='';},append(o){this.options.push(o);this.value||=o.value;}}]));
 const doc={getElementById:id=>ids.get(id),createElement:()=>({value:'',textContent:''})},locks={request:async(name,opts,cb)=>{assert.equal(name,'localcart-session-refresh');assert.equal(opts.ifAvailable,true);return cb({name});}};
 const options={locks,capture:async(api,id,q,opts)=>{captures++;assert.equal(q,'молоко');opts.onReady();assert.ok(ids.get('message').textContent.includes('вкладку Пятёрочки'));return {capture_id:CAP,captured_at:now/1000,items:[{}],source_items:1};},send:async(api,s,id)=>{calls.push({kind:'send',id});return {items:1,capture_id:CAP};},read:async(api,pending)=>{calls.push({kind:'read',capture_id:pending.capture_id});return {items:1,capture_id:CAP};}};
 return {state,before,calls,permissions,queries,tab,api,ids,options,mount:()=>mountPyaterochkaCatalog(api,doc,options),get captures(){return captures;}};
}
function unchanged(f){for(const [k,v] of Object.entries(f.before))assert.deepEqual(f.state[k],v);}
test('Pyaterochka UI uses only observed apex/search path, preserves other-store uncertainty and automatic settings',async()=>{
 const f=fixture(),page=await f.mount();assert.deepEqual(f.queries[0],{windowId:2,url:['https://5ka.ru/search/*']});assert.equal(await page.start(),true);assert.deepEqual(f.permissions,[{origins:['https://5ka.ru/*']}]);assert.equal(f.captures,1);assert.equal(f.state[PYATEROCHKA_PENDING],undefined);unchanged(f);
 const events=f.state[DIAGNOSTICS].events;assert.ok(events.every(e=>e.store==='pyaterochka'));assert.deepEqual(events.map(e=>e.code),['CAPTURING','SENDING','IMPORTED_UNVERIFIED']);assert.equal(events[1].request_id,f.calls[0].id);assert.ok(!JSON.stringify(events).includes('молоко'));
});
test('unknown import stays in its own durable store key across remount, then exact read-only receipt clears it',async()=>{
 const f=fixture();f.options.send=async(api,s,id)=>{f.calls.push({kind:'send',id});throw Error('lost');};const page=await f.mount();assert.equal(await page.start(),false);assert.ok(f.state[PYATEROCHKA_PENDING]);assert.equal(await page.start(),false);
 const second=await f.mount();assert.equal(await second.start(),false);assert.equal(f.captures,1);assert.equal(await second.reconcile(),true);assert.deepEqual(f.calls.map(c=>c.kind),['send','read']);assert.equal(f.calls[1].capture_id,CAP);assert.equal(f.state[PYATEROCHKA_PENDING],undefined);unchanged(f);
});
for(const code of ['STARTING','RUNNING'])test('automatic '+code+' blocks capture without changing queue',async()=>{
 const f=fixture();f.state[autoStatusKey(GEN)].code=code;const prior=structuredClone(f.state);assert.equal(await(await f.mount()).start(),false);assert.equal(f.captures,0);assert.deepEqual(f.state,prior);
});
test('malformed own pending and held shared queue stop before capture',async()=>{
 const f=fixture();f.state[PYATEROCHKA_PENDING]={version:1,secret:'unknown'};assert.equal(await(await f.mount()).start(),false);assert.equal(f.captures,0);
 const g=fixture();g.options.locks={request:async(name,opts,cb)=>cb(null)};assert.equal(await(await g.mount()).start(),false);assert.equal(g.captures,0);unchanged(g);
});
test('unobserved www host is excluded even if a broad tab inventory supplied it',async()=>{
 const f=fixture();f.tab.url='https://www.5ka.ru/search/?text=молоко';const page=await f.mount();assert.equal(f.ids.get('tab').value,'');assert.equal(await page.start(),false);assert.equal(f.captures,0);unchanged(f);
});
test('automatic work starting in permission callback is rechecked before shared capture',async()=>{
 const f=fixture();f.api.permissions.request=async()=>{f.state[autoStatusKey(GEN)].code='RUNNING';return true;};assert.equal(await(await f.mount()).start(),false);assert.equal(f.captures,0);
});
