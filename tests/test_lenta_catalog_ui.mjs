import test from 'node:test';import assert from 'node:assert/strict';
import {mountLentaCatalog,LENTA_PENDING} from '../extensions/wb-session-capture/lenta-catalog-ui.mjs';
import {AUTO_KEY,autoStatusKey} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {CONNECTIONS,JOURNAL} from '../extensions/wb-session-capture/oneclick.mjs';
const GEN='11111111-1111-4111-8111-111111111111',CAP='22222222-2222-4222-8222-222222222222';
function fixture({unknown=false,autoCode='SCHEDULED',held=false}={}){
 const now=Date.now(),jobs=[{store:'ozon',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}];
 const state={[AUTO_KEY]:{version:1,enabled:true,generation:GEN,jobs,browserSource:'profile',nextAt:now+1800000},[autoStatusKey(GEN)]:{version:1,generation:GEN,code:autoCode,nextAt:now+1800000,lastAt:null,nonce:null,until:null},[CONNECTIONS]:{version:1,jobs},[JOURNAL]:{version:1,rows:[]}};
 const before=structuredClone(state),calls=[],permissions=[];let captures=0;
 const api={extension:{inIncognitoContext:false},windows:{getCurrent:async()=>({id:2,incognito:false})},tabs:{query:async()=>[{id:5,windowId:2,incognito:false,url:'https://lenta.com/'}]},permissions:{request:async p=>{permissions.push(p);return true;}},storage:{local:{get:async k=>Object.fromEntries((Array.isArray(k)?k:[k]).map(key=>{const v=structuredClone(state[key]);return [key,key===LENTA_PENDING&&v?Object.fromEntries(Object.entries(v).sort()):v];})),set:async v=>Object.assign(state,structuredClone(v)),remove:async k=>delete state[k]}}};
 const ids=new Map(['tab','list','capture','cancel','receipt','message','query'].map(id=>[id,{disabled:false,textContent:'',value:id==='query'?'хлеб':'',options:[],replaceChildren(){this.options=[];this.value='';},append(o){this.options.push(o);this.value||=o.value;}}]));
 const doc={getElementById:id=>ids.get(id),createElement:()=>({value:'',textContent:''})};
 const options={locks:{request:async(name,o,cb)=>{assert.equal(name,'localcart-session-refresh');return cb(held?null:{name});}},capture:async(api,tab,options)=>{captures++;return {capture_id:CAP,captured_at:now/1000,query:options.query,items:[{}]};},send:async(api,s,id)=>{calls.push(id);if(unknown)throw Error('lost');return {items:1,capture_id:CAP};},read:async()=>{calls.push('receipt');return {items:1,capture_id:CAP};}};
 return {state,before,api,doc,ids,options,calls,permissions,mount:()=>mountLentaCatalog(api,doc,options),get captures(){return captures;}};
}
const unchanged=f=>{for(const[k,v]of Object.entries(f.before))assert.deepEqual(f.state[k],v);};
test('public Lenta action preserves automatic intent and accepts reordered storage keys',async()=>{
 const f=fixture();assert.equal(await(await f.mount()).start(),true);assert.equal(f.calls.length,1);assert.equal(f.state[LENTA_PENDING],undefined);unchanged(f);
 assert.deepEqual(f.permissions[0],{permissions:['scripting'],origins:['https://lenta.com/*']});
});
test('unknown outcome survives remount; only exact receipt lookup can clear pending',async()=>{
 const f=fixture({unknown:true}),p=await f.mount();assert.equal(await p.start(),false);const saved=structuredClone(f.state[LENTA_PENDING]);
 assert.equal(await p.start(),false);const again=await f.mount();assert.equal(await again.start(),false);assert.deepEqual(f.state[LENTA_PENDING],saved);assert.equal(f.calls.length,1);
 assert.equal(await again.reconcile(),true);assert.equal(f.calls.at(-1),'receipt');assert.equal(f.state[LENTA_PENDING],undefined);unchanged(f);
});
for(const autoCode of ['STARTING','RUNNING'])test(`active automatic ${autoCode} blocks public capture`,async()=>{const f=fixture({autoCode});assert.equal(await(await f.mount()).start(),false);assert.equal(f.captures,0);unchanged(f);});
test('shared lock, invalid pending and missing normal profile fail closed',async()=>{
 const f=fixture({held:true});assert.equal(await(await f.mount()).start(),false);assert.equal(f.captures,0);
 const g=fixture();g.state[LENTA_PENDING]={bad:true};assert.equal(await(await g.mount()).start(),false);assert.equal(g.captures,0);
 const h=fixture();h.api.extension.inIncognitoContext=true;assert.equal(await(await h.mount()).start(),false);assert.equal(h.captures,0);
});
test('changed pending after native ACK is retained rather than cleared',async()=>{
 const f=fixture();f.options.send=async()=>{f.state[LENTA_PENDING].request_id=GEN;return {items:1,capture_id:CAP};};
 assert.equal(await(await f.mount()).start(),false);assert.equal(f.state[LENTA_PENDING].request_id,GEN);
});

test('chosen query is frozen during capture and retained in unknown pending after remount',async()=>{
 const f=fixture({unknown:true});f.ids.get('query').value='молоко';const capture=f.options.capture;
 f.options.capture=async(...args)=>{assert.equal(f.ids.get('query').disabled,true);assert.equal(f.ids.get('tab').disabled,true);assert.equal(args[2].query,'молоко');return capture(...args);};
 assert.equal(await(await f.mount()).start(),false);assert.equal(f.state[LENTA_PENDING].query,'молоко');
 f.ids.get('query').value='хлеб';await f.mount();assert.equal(f.ids.get('query').value,'молоко');assert.equal(f.ids.get('query').disabled,true);
});

test('Stop during pending persistence prevents Native and removes only own undispatched pending',async()=>{
 const f=fixture(),set=f.api.storage.local.set;let release,entered;const waiting=new Promise(resolve=>{entered=resolve;});
 f.api.storage.local.set=async value=>{if(value[LENTA_PENDING])await new Promise(resolve=>{release=resolve;entered();});return set(value);};
 const ui=await f.mount(),start=ui.start();await waiting;f.ids.get('cancel').onclick();release();assert.equal(await start,false);
 assert.equal(f.calls.length,0);assert.equal(f.state[LENTA_PENDING],undefined);unchanged(f);
});
test('Stop during SENDING diagnostics prevents Native before dispatch',async()=>{
 const f=fixture(),set=f.api.storage.local.set;
 f.api.storage.local.set=async value=>{const events=value['localcart.oneclick.diagnostics.v1']?.events;if(events?.at(-1)?.code==='SENDING')f.ids.get('cancel').onclick();return set(value);};
 assert.equal(await(await f.mount()).start(),false);assert.equal(f.calls.length,0);assert.equal(f.state[LENTA_PENDING],undefined);
});
test('Stop in a dispatched Native call retains unknown pending and never resends',async()=>{
 const f=fixture();f.options.send=async()=>{f.calls.push('native');f.ids.get('cancel').onclick();throw Error('lost');};
 const ui=await f.mount();assert.equal(await ui.start(),false);assert.equal(f.calls.length,1);assert.ok(f.state[LENTA_PENDING]);
 assert.equal(await(await f.mount()).start(),false);assert.equal(f.calls.length,1);
});
test('confirmed Native ACK after Stop may clear only the confirmed original pending',async()=>{
 const f=fixture();f.options.send=async()=>{f.calls.push('native');f.ids.get('cancel').onclick();return {items:1,capture_id:CAP};};
 assert.equal(await(await f.mount()).start(),true);assert.equal(f.calls.length,1);assert.equal(f.state[LENTA_PENDING],undefined);
});
test('Stop cleanup failure retains conservative pending with no Native call',async()=>{
 const f=fixture(),set=f.api.storage.local.set;f.api.storage.local.set=async value=>{const result=await set(value);if(value[LENTA_PENDING])f.ids.get('cancel').onclick();return result;};
 f.api.storage.local.remove=async()=>{throw Error('disk');};
 assert.equal(await(await f.mount()).start(),false);assert.equal(f.calls.length,0);assert.ok(f.state[LENTA_PENDING]);
});
test('Stop never removes a changed foreign pending record before dispatch',async()=>{
 const f=fixture(),set=f.api.storage.local.set;f.api.storage.local.set=async value=>{const result=await set(value);if(value[LENTA_PENDING]){f.state[LENTA_PENDING].request_id=GEN;f.ids.get('cancel').onclick();}return result;};
 assert.equal(await(await f.mount()).start(),false);assert.equal(f.calls.length,0);assert.equal(f.state[LENTA_PENDING].request_id,GEN);
});
