import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
import * as ui from '../extensions/wb-session-capture/oneclick-ui.mjs';
import {CONNECTIONS,JOURNAL,safeRow} from '../extensions/wb-session-capture/oneclick.mjs';
import {AUTO_KEY,autoStatusKey} from '../extensions/wb-session-capture/oneclick-auto.mjs';
class Element{
 constructor(tag='div'){this.tagName=tag;this.children=[];this.textContent='';this.hidden=false;this.dataset={};this.classList={toggle(){}};}
 append(...values){this.children.push(...values);}
 replaceChildren(...values){this.children=values;}
 setAttribute(k,v){this[k]=v;}
 querySelectorAll(){return [];}
 scrollIntoView(){}
}
const job=(store='ozon',scope='catalog')=>({store,scope,context:scope==='account'?'primary':'home',accountConsent:scope==='account',ssoConsent:false});
const descendants=e=>[e,...(e.children??[]).flatMap(descendants)];
const text=e=>descendants(e).map(n=>n.textContent??'').join(' ');
async function fixture(allowed=true,{page='popup',jobs=[job()],rows=[],source,incognito=false,incognitoAccess=true}={}){
 const html=await readFile(new URL(`../extensions/wb-session-capture/${page==='popup'?'popup':'connect'}.html`,import.meta.url),'utf8');
 const ids=new Map([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],new Element()]));
 const doc={body:{dataset:{page}},createElement:tag=>new Element(tag),getElementById:id=>ids.get(id),createTextNode:s=>({textContent:s})};
 const state={[CONNECTIONS]:{version:1,jobs},[JOURNAL]:{version:1,rows:rows.map(r=>safeRow({...r,updated_at:r.updated_at??100}))}},calls=[],listeners=[];
 if(source!==undefined)state[ui.PREFERENCES]={version:1,browserSource:source};
 const api={storage:{local:{get:async key=>Object.fromEntries([key].flat().map(k=>[k,state[k]])),set:async x=>Object.assign(state,x),remove:async key=>{for(const k of [key].flat())delete state[k];}},onChanged:{addListener:fn=>listeners.push(fn),removeListener:fn=>listeners.splice(listeners.indexOf(fn),1)}},
  permissions:{request:async p=>{calls.push(['permissions',p]);return allowed;}},extension:{inIncognitoContext:incognito,isAllowedIncognitoAccess:cb=>{calls.push(['incognito-access']);cb(incognitoAccess);}},
  runtime:{id:'fixture',getURL:p=>'chrome-extension://fixture/'+p,getManifest:()=>({version:'0.10.0'})},tabs:{create:async x=>calls.push(['tab',x])},windows:{create:async x=>calls.push(['window',x]),get:async id=>({id,incognito})}};
 return {api,doc,ids,calls,state,listeners};
}
async function dashboard(jobs,rows,options={}){
 const f=await fixture(true,{page:'dashboard',jobs,rows,...options}),old=globalThis.addEventListener;
 globalThis.addEventListener=()=>{};
 try{await ui.mount(f.api,f.doc);}finally{globalThis.addEventListener=old;}
 return f;
}

test('server refresh diagnostics distinguish a disabled Lightpanda backend from a broken host',async()=>{
 const f=await dashboard([job()],[]),before=structuredClone(f.state),requests=[];
 f.api.runtime.sendNativeMessage=async(host,msg)=>{
  requests.push({host,msg});
  return {version:2,request_id:msg.request_id,code:'OK',enabled:false,browser:'lightpanda',jobs:[]};
 };
 await f.ids.get('server-status').onclick();
 const shown=f.ids.get('server-message').textContent;
 assert.match(shown,/(?:от|вы)ключ[её]н/i);assert.match(shown,/Lightpanda/);
 assert(!shown.includes('Проверьте Native Messaging'));
 assert.equal(requests.length,1);assert.equal(requests[0].msg.version,2);
 assert.equal(requests[0].msg.operation,'refresh_status');
 assert.deepEqual(f.state,before);assert.deepEqual(f.calls,[]);
 assert.equal(f.ids.get('server-status').disabled,false);
});

test('server refresh diagnostics retain scope and context and never repeat an uncertain import',async()=>{
 const f=await dashboard([job('ozon','account')],[]),before=structuredClone(f.state);
 f.api.runtime.sendNativeMessage=async(_host,msg)=>({version:2,request_id:msg.request_id,
  code:'OK',enabled:true,browser:'lightpanda',jobs:[
   {store:'ozon',scope:'catalog',context_id:'home',code:'COOKIE_PARTITION_DENIED'},
   {store:'ozon',scope:'account',context_id:'primary',code:'IMPORT_OUTCOME_UNKNOWN'}]});
 await f.ids.get('server-status').onclick();
 const shown=f.ids.get('server-message').textContent;
 for(const value of ['Lightpanda','home','primary','COOKIE_PARTITION_DENIED','IMPORT_OUTCOME_UNKNOWN'])assert(shown.includes(value),value);
 assert.match(shown,/не повтор|без повтор/i);
 assert.deepEqual(f.state,before);assert.deepEqual(f.calls,[]);
});

test('server refresh diagnostics identify an older host instead of promising a complete status',async()=>{
 const f=await dashboard([job()],[]),requests=[];
 f.api.runtime.sendNativeMessage=async(_host,msg)=>{
  requests.push(msg);
  return msg.version===2?{version:1,code:'STATUS_UNAVAILABLE',jobs:[]}:
   {version:1,request_id:msg.request_id,code:'OK',enabled:true,jobs:[]};
 };
 await f.ids.get('server-status').onclick();
 assert.deepEqual(requests.map(r=>r.version),[2,1]);
 assert.notEqual(requests[0].request_id,requests[1].request_id);
 assert.match(f.ids.get('server-message').textContent,/обновите|стар[а-я]* верси/i);
 assert.deepEqual(f.calls,[]);
});

test('server refresh diagnostics discard a delayed reply after the browser source changes',async()=>{
 const f=await dashboard([job()],[]);let finish,request;
 f.api.runtime.sendNativeMessage=(_host,msg)=>{request=msg;return new Promise(resolve=>{finish=resolve;});};
 const waiting=f.ids.get('server-status').onclick();
 assert.equal(typeof finish,'function');
 f.ids.get('browser-source').value='incognito';await f.ids.get('browser-source').onchange();
 finish({version:2,request_id:request.request_id,code:'OK',enabled:true,browser:'lightpanda',
  jobs:[{store:'ozon',scope:'catalog',context_id:'home',code:'REAUTH_REQUIRED'}]});
 await waiting;
 assert.match(f.ids.get('server-message').textContent,/изменилось/);
 assert(!f.ids.get('server-message').textContent.includes('REAUTH_REQUIRED'));
 assert.equal(f.state[ui.PREFERENCES].browserSource,'incognito');
});

test('server refresh diagnostics discard a delayed reply when another window starts importing',async()=>{
 const f=await dashboard([job()],[]);let finish,request;
 f.api.runtime.sendNativeMessage=(_host,msg)=>{request=msg;return new Promise(resolve=>{finish=resolve;});};
 const waiting=f.ids.get('server-status').onclick();
 const oldValue=f.state[JOURNAL],newValue={version:1,rows:[safeRow({...job(),code:'SENDING',imported:null,updated_at:Date.now()})]};
 f.state[JOURNAL]=newValue;
 for(const listener of f.listeners)await listener({[JOURNAL]:{oldValue,newValue}},'local');
 finish({version:2,request_id:request.request_id,code:'OK',enabled:true,browser:'lightpanda',
  jobs:[{store:'ozon',scope:'catalog',context_id:'home',code:'NOT_DUE'}]});
 await waiting;
 assert.match(f.ids.get('server-message').textContent,/изменилось/);
 assert(!f.ids.get('server-message').textContent.includes('NOT_DUE'));
 assert.deepEqual(f.state[JOURNAL],newValue);
});
test('UI entrypoint can be tested without loading browser globals',()=>assert.equal(typeof ui.mount,'function'));
test('popup uses the current profile by default without requiring incognito permission',async()=>{
 const f=await fixture(true,{incognitoAccess:false});const old=globalThis.close;globalThis.close=()=>{};
 try{await ui.mount(f.api,f.doc);assert(f.ids.get('summary').children.length===1);await f.ids.get('start').onclick();
  assert.equal(f.calls[0][0],'permissions');assert.equal(f.calls[1][0],'window');assert.equal(f.calls[1][1].incognito,false);
  assert(f.calls[1][1].url.startsWith('chrome-extension://fixture/connect.html#'));assert(!JSON.stringify(f.state).includes('Cookie'));
  assert.equal(f.state[ui.TICKET].browserSource,'profile');assert.equal(f.state[ui.PREFERENCES].browserSource,'profile');
 }finally{globalThis.close=old;}
});
test('explicit incognito selection opens private window and verifies access',async()=>{
 const f=await fixture(true,{source:'incognito'}),old=globalThis.close;globalThis.close=()=>{};
 try{await ui.mount(f.api,f.doc);await f.ids.get('start').onclick();
  assert.deepEqual(f.calls.map(x=>x[0]),['permissions','incognito-access','window']);assert.equal(f.calls[2][1].incognito,true);
  assert.equal(f.state[ui.TICKET].browserSource,'incognito');
 }finally{globalThis.close=old;}
});
test('incognito permission rejection does not fall back to the personal profile',async()=>{
 const f=await fixture(true,{source:'incognito',incognitoAccess:false});await ui.mount(f.api,f.doc);await f.ids.get('start').onclick();
 assert.deepEqual(f.calls.map(x=>x[0]),['permissions','incognito-access']);assert.equal(f.state[ui.TICKET],undefined);
 assert.match(f.ids.get('message').textContent,/разрешите ResiCart/);
});
test('source switch persists independently of scope and keeps uncertain imports blocked',async()=>{
 const j=job('wildberries'),row={...j,code:'UNKNOWN_RESULT',imported:null};
 const f=await dashboard([j],[row]);f.ids.get('browser-source').value='incognito';await f.ids.get('browser-source').onchange();
 assert.deepEqual(f.state[ui.PREFERENCES],{version:1,browserSource:'incognito'});
 assert.deepEqual(f.state[CONNECTIONS].jobs,[j]);assert.equal(f.state[JOURNAL].rows[0].code,'UNKNOWN_RESULT');
 assert.match(text(f.ids.get('summary')),/Источник последнего действия: Инкогнито/);
});
test('resume across a context switch remains a resume ticket',async()=>{
 const j=job(),f=await dashboard([j],[{...j,code:'NEEDS_USER',imported:false}],{source:'incognito'});
 await f.ids.get('resume').onclick();assert.equal(f.state[ui.TICKET].resume,true);assert.equal(f.state[ui.TICKET].browserSource,'incognito');
 assert(f.calls.some(x=>x[0]==='window'&&x[1].incognito===true));
});
test('launching current profile from an incognito popup explicitly requests a regular window',async()=>{
 const f=await fixture(true,{source:'profile',incognito:true}),old=globalThis.close;globalThis.close=()=>{};
 try{await ui.mount(f.api,f.doc);await f.ids.get('start').onclick();assert.equal(f.calls.at(-1)[1].incognito,false);assert(!f.calls.some(x=>x[0]==='incognito-access'));}
 finally{globalThis.close=old;}
});
test('declining first-run permissions opens no store or private window',async()=>{
 const f=await fixture(false);await ui.mount(f.api,f.doc);await f.ids.get('start').onclick();
 assert.deepEqual(f.calls.map(x=>x[0]),['permissions']);assert(f.ids.get('message').textContent.includes('не получено'));
});

test('manual popup does not launch over an automatic queue in either browser context',async()=>{
 for(const source of ['profile','incognito']){
  const f=await fixture(true,{source});
  f.state[AUTO_KEY]={version:1,enabled:true,generation:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',jobs:[job()],browserSource:source,nextAt:Date.now()+3600000};
  f.state[autoStatusKey(f.state[AUTO_KEY].generation)]={version:1,generation:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',code:'RUNNING',
   nextAt:Date.now()+3600000,lastAt:Date.now(),nonce:'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',until:Date.now()+120000};
  await ui.mount(f.api,f.doc);await f.ids.get('start').onclick();
  assert(!f.calls.some(c=>['window','tab'].includes(c[0])));assert.match(f.ids.get('message').textContent,/автоматическое обновление/);
 }
});
test('success identifies the imported scope without implying catalog or account refresh',async()=>{
 const account=job('ozon','account'),catalog=job();
 const a=await dashboard([account],[{...account,code:'IMPORTED_UNVERIFIED',imported:true}]);
 const c=await dashboard([catalog],[{...catalog,code:'IMPORTED_UNVERIFIED',imported:true}]);
 assert.match(text(a.ids.get('summary')),/Личная сессия передана/);
 assert.match(text(a.ids.get('summary')),/Каталог и Ozon Fresh не обновлены/);
 assert(!text(a.ids.get('summary')).includes('+ Fresh'));
 assert.match(text(c.ids.get('summary')),/Сессия каталога передана/);
 assert.match(text(c.ids.get('summary')),/Личная сессия аккаунта не обновлена/);
 const p=await fixture(true,{jobs:[account],rows:[{...account,code:'IMPORTED_UNVERIFIED',imported:true}]});
 await ui.mount(p.api,p.doc);assert.match(text(p.ids.get('summary')),/Личная сессия передана/);
});
test('account settings explain catalog isolation and preserve explicit consent on save',async()=>{
 const account=job('ozon','account'),f=await dashboard([account],[]);
 const choice=f.ids.get('choices').children[0];
 assert.match(text(choice),/Только личная сессия/);
 assert.match(text(choice),/Личная сессия не обновляет каталог и Ozon Fresh/);
 await f.ids.get('save').onclick();assert.deepEqual(f.state[CONNECTIONS].jobs,[account]);
});
test('uncertain result offers direct continuation without a confirmation button',async()=>{
 const j=job('wildberries'),row={...j,code:'IMPORTED_NOT_READY',imported:true,error_code:'WB_IMPORTED_CONTEXT_NOT_READY'};
 const f=await dashboard([j],[row],{source:'incognito'}),summary=f.ids.get('summary');
 assert.match(text(summary),/Код ошибки: WB_IMPORTED_CONTEXT_NOT_READY/);
 assert(descendants(summary).some(n=>n.className==='status-dot bad'));
 assert(!descendants(summary).some(n=>n.textContent==='Разрешить повторную передачу'));
 assert.equal(f.ids.get('resume').hidden,false);
 const old=globalThis.confirm;globalThis.confirm=()=>{throw Error('confirmation must not be shown');};
 try{await f.ids.get('resume').onclick();assert.equal(f.state[ui.TICKET].resume,true);
  assert.equal(f.state[JOURNAL].rows[0].code,'IMPORTED_NOT_READY');
 }finally{globalThis.confirm=old;}
});
test('account checkbox opts into shared capture while preserving separate MCP context names',async()=>{
 const account=job('lavka','account'),f=await dashboard([account],[]);
 const input=id=>descendants(f.ids.get('choices')).find(n=>n.id===id);
 const shared=input('shared-session-lavka'),catalog=input('catalog-context-lavka');
 assert(shared,'shared-session checkbox is available for a supported account');assert.equal(shared.checked,false);
 shared.checked=true;shared.onchange();catalog.value='office';
 await f.ids.get('save').onclick();
 assert.deepEqual(f.state[CONNECTIONS].jobs,[{...account,sharedSession:true,catalogContext:'office'}]);
 assert.equal(f.ids.get('summary').children.length,2);
 assert.match(text(f.ids.get('summary')),/Личный аккаунт/);assert.match(text(f.ids.get('summary')),/Каталог/);
 shared.checked=false;shared.onchange();await f.ids.get('save').onclick();
 assert.deepEqual(f.state[CONNECTIONS].jobs,[account]);assert.equal(f.ids.get('summary').children.length,1);
});
test('shared checkbox remains subject to account consent and is not offered for unsupported stores',async()=>{
 const f=await dashboard([job()],[]),choices=descendants(f.ids.get('choices'));
 assert(!choices.some(n=>n.id==='shared-session-samokat'));
 const shared=choices.find(n=>n.id==='shared-session-ozon');assert(shared);
 const label=choices.find(n=>n.children?.includes(shared));assert.equal(label.hidden,true);
 const card=f.ids.get('choices').children[0],scope=descendants(card).find(n=>n.tagName==='select');
 scope.value='account';scope.onchange();assert.equal(label.hidden,false);shared.checked=true;shared.onchange();
 await f.ids.get('save').onclick();assert.deepEqual(f.state[CONNECTIONS].jobs,[job()]);
 assert.match(f.ids.get('message').textContent,/разрешение на личные сессии/);
});
test('shared connection displays catalog uncertainty and keeps the account receipt',async()=>{
 const account=job('ozon','account'),catalog=job(),connection={...account,sharedSession:true,catalogContext:'home'};
 const f=await dashboard([connection],[{...account,code:'IMPORTED_UNVERIFIED',imported:true},
  {...catalog,code:'UNKNOWN_RESULT',imported:null}]);
 const summary=f.ids.get('summary');assert.equal(summary.children.length,2);
 assert.match(text(summary),/Личная сессия передана/);assert.match(text(summary),/MCP не подтвердил результат/);
 assert.match(text(summary),/Fresh/);assert(!text(summary).includes('Каталог и Ozon Fresh не обновлены'));
 assert(!descendants(summary).some(n=>n.textContent==='Разрешить повторную передачу'));
 assert.equal(f.ids.get('resume').hidden,false);
 assert.equal(f.state[JOURNAL].rows.find(r=>r.scope==='account').code,'IMPORTED_UNVERIFIED');
 assert.equal(f.state[JOURNAL].rows.find(r=>r.scope==='catalog').code,'UNKNOWN_RESULT');
});
test('popup keeps both shared destination results in the launch ticket and summary',async()=>{
 const connection={...job('ozon','account'),sharedSession:true,catalogContext:'home'},f=await fixture(true,{jobs:[connection]});
 const old=globalThis.close;globalThis.close=()=>{};
 try{await ui.mount(f.api,f.doc);assert.equal(f.ids.get('summary').children.length,2);await f.ids.get('start').onclick();
  assert.deepEqual(f.state[ui.TICKET].jobs,[connection]);
 }finally{globalThis.close=old;}
});
