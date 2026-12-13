import test from 'node:test';import assert from 'node:assert/strict';
import {mountPerekrestokCatalog,PEREKRESTOK_PENDING} from '../extensions/wb-session-capture/perekrestok-catalog-ui.mjs';
import {AUTO_KEY,autoStatusKey} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {CONNECTIONS,JOURNAL} from '../extensions/wb-session-capture/oneclick.mjs';
import {DIAGNOSTICS} from '../extensions/wb-session-capture/oneclick-diagnostics.mjs';
const GEN='11111111-1111-4111-8111-111111111111',CAP='22222222-2222-4222-8222-222222222222';
function fixture({native='ok',autoCode='SCHEDULED',held=false}={}){
 const jobs=[{store:'ozon',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}],now=Date.now();
 const state={[AUTO_KEY]:{version:1,enabled:true,generation:GEN,jobs,browserSource:'profile',nextAt:now+1800000},[autoStatusKey(GEN)]:{version:1,generation:GEN,code:autoCode,nextAt:now+1800000,lastAt:null,nonce:null,until:null},[CONNECTIONS]:{version:1,jobs},[JOURNAL]:{version:1,rows:[]}};
 const before=structuredClone(state),calls=[],permissions=[],queries=[];let captures=0;
 const tab={id:5,windowId:2,incognito:false,url:'https://perekrestok.ru/search?text=молоко'};
 const api={extension:{inIncognitoContext:false},windows:{getCurrent:async()=>({id:2,incognito:false})},tabs:{query:async q=>{queries.push(q);return [tab];},get:async()=>tab},permissions:{request:async p=>{permissions.push(p);return true;}},storage:{local:{get:async k=>Object.fromEntries((Array.isArray(k)?k:[k]).map(key=>[key,structuredClone(state[key])])),set:async v=>Object.assign(state,structuredClone(v)),remove:async k=>delete state[k]}}};
 const ids=new Map(['tab','list','capture','cancel','receipt','message'].map(id=>[id,{disabled:false,textContent:'',value:'',options:[],replaceChildren(){this.options=[];this.value='';},append(o){this.options.push(o);this.value||=o.value;}}]));
 const doc={getElementById:id=>ids.get(id),createElement:()=>({value:'',textContent:''})};
 const locks={request:async(name,o,cb)=>{assert.equal(name,'localcart-session-refresh');if(held)return cb(null);held=true;try{return await cb({name});}finally{held=false;}}};
 const options={locks,capture:async()=>{captures++;return {capture_id:CAP,captured_at:now/1000,items:[{}]};},send:async(api,s,r)=>{calls.push(r);if(native==='unknown')throw Error('lost');return {items:1,capture_id:CAP};},read:async()=>{calls.push('receipt');return {items:1,capture_id:CAP};}};
 const mount=()=>mountPerekrestokCatalog(api,doc,options);return {state,before,api,doc,ids,options,mount,calls,permissions,queries,tab,get captures(){return captures;}};
}
function unchanged(f){for(const [k,v] of Object.entries(f.before))assert.deepEqual(f.state[k],v);}
test('manual Perekrestok import preserves automatic intent, other journals, and narrow permissions',async()=>{
 const f=fixture(),page=await f.mount();assert.equal(await page.start(),true);assert.equal(f.calls.length,1);assert.equal(f.captures,1);assert.equal(f.state[PEREKRESTOK_PENDING],undefined);unchanged(f);
 assert.deepEqual(f.permissions[0],{origins:['https://perekrestok.ru/*','https://www.perekrestok.ru/*']});
});
test('uncertain native import persists fence across remount and permits receipt lookup only',async()=>{
 const f=fixture({native:'unknown'}),page=await f.mount();assert.equal(await page.start(),false);assert.equal(f.calls.length,1);assert.ok(f.state[PEREKRESTOK_PENDING]);assert.equal(await page.start(),false);
 const other=await f.mount();assert.equal(await other.start(),false);assert.equal(f.calls.length,1);assert.equal(await other.reconcile(),true);assert.equal(f.calls.at(-1),'receipt');assert.equal(f.state[PEREKRESTOK_PENDING],undefined);unchanged(f);
});
for(const autoCode of ['STARTING','RUNNING'])test(`active automatic ${autoCode} blocks manual capture`,async()=>{const f=fixture({autoCode}),page=await f.mount();assert.equal(await page.start(),false);assert.equal(f.captures,0);unchanged(f);});
test('shared lock and malformed pending fence refuse capture',async()=>{
 const f=fixture({held:true});assert.equal(await(await f.mount()).start(),false);assert.equal(f.captures,0);
 const g=fixture();g.state[PEREKRESTOK_PENDING]={version:1,unknown:true};assert.equal(await(await g.mount()).start(),false);assert.equal(g.calls.length,0);unchanged(g);
});
test('automatic queue starting during permission dialog is rechecked',async()=>{
 const f=fixture();f.api.permissions.request=async()=>{f.state[autoStatusKey(GEN)].code='STARTING';return true;};assert.equal(await(await f.mount()).start(),false);assert.equal(f.captures,0);
});
test('first permission grant refreshes previously hidden tab choices without reporting a changed document',async()=>{
 const f=fixture();let granted=false;const query=f.api.tabs.query;f.api.tabs.query=async()=>granted?query():[];f.api.permissions.request=async()=>{granted=true;return true;};
 const page=await f.mount();assert.equal(f.ids.get('tab').value,'');assert.equal(await page.start(),false);assert.equal(f.captures,0);assert.equal(f.ids.get('tab').value,'5');assert.ok(f.ids.get('message').textContent.startsWith('Доступ проверен.'));assert.equal(await page.start(),true);unchanged(f);
});
test('diagnostics link capture/dispatch/import by UUID and never persist product text',async()=>{
 const f=fixture(),page=await f.mount();assert.equal(await page.start(),true);const rows=f.state[DIAGNOSTICS].events;
 assert.deepEqual(rows.map(r=>[r.code,r.imported]),[['CAPTURING',false],['SENDING',null],['IMPORTED_UNVERIFIED',true]]);assert.equal(new Set(rows.map(r=>r.run_id)).size,1);assert.equal(rows[1].request_id,f.calls[0]);assert.equal(rows[2].request_id,f.calls[0]);assert.ok(!JSON.stringify(rows).includes('молоко'));unchanged(f);
});
test('native unknown outcome is logged separately and diagnostic storage failure never replays import',async()=>{
 const f=fixture({native:'unknown'});assert.equal(await(await f.mount()).start(),false);const rows=f.state[DIAGNOSTICS].events;assert.equal(rows.at(-1).code,'UNKNOWN_RESULT');assert.equal(rows.at(-1).imported,null);assert.equal(rows.at(-1).error_code,'SESSION_SYNC_OUTCOME_UNKNOWN');assert.equal(f.calls.length,1);
 const g=fixture(),set=g.api.storage.local.set;g.api.storage.local.set=async v=>{if(DIAGNOSTICS in v)throw Error('private raw storage error');return set(v);};assert.equal(await(await g.mount()).start(),true);assert.equal(g.calls.length,1);unchanged(g);
});

test('UI discovers www through two finite query patterns and no foreign or API origin permissions',async()=>{
 const f=fixture();f.tab.url='https://www.perekrestok.ru/search?text=молоко';const page=await f.mount();assert.deepEqual(f.queries[0],{windowId:2,url:['https://perekrestok.ru/search*','https://www.perekrestok.ru/search*']});assert.equal(f.ids.get('tab').value,'5');assert.equal(await page.start(),true);assert.deepEqual(f.permissions[0],{origins:['https://perekrestok.ru/*','https://www.perekrestok.ru/*']});
});

test('UI exposes an armed instruction only after the observer ready callback',async()=>{
 const f=fixture();f.options.capture=async(api,id,query,options)=>{assert.equal(f.ids.get('message').textContent,'Подключаю наблюдение к вкладке Перекрёстка.');options.onReady();assert.ok(f.ids.get('message').textContent.startsWith('Наблюдение включено на 45 секунд.'));assert.ok(f.ids.get('message').textContent.includes('Страницу не перезагружайте.'));return {capture_id:CAP,captured_at:Date.now()/1000,items:[{}]};};assert.equal(await(await f.mount()).start(),true);
});
