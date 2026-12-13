import test from 'node:test';
import assert from 'node:assert/strict';
import {readPending,selectPending,mountReauth} from '../extensions/wb-session-capture/reauth-status.mjs';
import * as refresh from '../extensions/wb-session-capture/reauth-status.mjs';

const FIRST='11111111-1111-4111-8111-111111111111';
const SECOND='22222222-2222-4222-8222-222222222222';
const job=(code='REAUTH_REQUIRED',extra={})=>({store:'ozon',scope:'catalog',context_id:'home',code,...extra});
const response=(message,extra={})=>({version:2,request_id:message.request_id,code:'OK',enabled:true,browser:'lightpanda',jobs:[],...extra});
function native(answer){
 const calls=[];
 return {calls,api:{sendNativeMessage:async(host,message)=>{calls.push({host,message});return answer(message);}}};
}
const selection=()=>({enabled:{checked:false},scope:{value:'catalog'},context:{value:'home'},tab:{value:''},sso:{checked:false}});

test('v2 status returns precise server state without selecting or granting anything',async()=>{
 const supplied=[job('UPDATED_UNVERIFIED'),job('IMPORT_OUTCOME_UNKNOWN',{store:'lamoda'}),job('COOKIE_PARTITION_DENIED',{store:'lavka'})];
 const {api,calls}=native(message=>response(message,{jobs:supplied}));
 const result=await refresh.readRefreshStatus(api,{uuid:()=>FIRST});
 assert.deepEqual(result,{enabled:true,browser:'lightpanda',jobs:supplied,legacy:false});
 assert.deepEqual(calls,[{host:'com.localcart.wb_session',message:{version:2,operation:'refresh_status',request_id:FIRST}}]);
 supplied[0].code='POLICY_DENIED';assert.equal(result.jobs[0].code,'UPDATED_UNVERIFIED');
});

test('all current server result codes and browser choices have explicit status text',async()=>{
 const codes=('UPDATED_UNVERIFIED NOT_DUE COOLDOWN DISABLED BUSY CONFIG_INVALID SEED_INVALID '+
  'REAUTH_REQUIRED IDENTITY_UNVERIFIED IDENTITY_CHANGED NO_CREDENTIAL_ROTATION INTERACTIVE_AUTH_REQUIRED '+
  'INSUFFICIENT_MEMORY RESOURCE_UNKNOWN BROWSER_START_FAILED BROWSER_TIMEOUT BROWSER_FAILED ROOT_DENIED '+
  'DEPENDENCY_MISSING SOURCE_CHANGED IMPORT_OUTCOME_UNKNOWN WB_REQUEST_REQUIRED WB_DESTINATION_CHANGED '+
  'COOKIE_PARTITION_DENIED POLICY_DENIED CLOCK_CHANGED NOT_ATTEMPTED STATUS_UNAVAILABLE').split(' ');
 for(const code of codes){
  const {api}=native(message=>response(message,{jobs:[job(code)]}));
  const value=await refresh.readRefreshStatus(api,{uuid:()=>FIRST});
  assert.match(refresh.statusDescription(value),new RegExp(code));
 }
 for(const browser of ['lightpanda','chromium','headless-shell',null]){
  const {api}=native(message=>response(message,{enabled:false,browser}));
  const value=await refresh.readRefreshStatus(api,{uuid:()=>FIRST});
  assert.deepEqual(value,{enabled:false,browser,jobs:[],legacy:false});
  assert.match(refresh.statusText(value),/выключено/);
 }
});

test('v2 schema rejects malformed data without falling back',async()=>{
 const changes=[
  {version:true},{version:1},{request_id:SECOND},{request_id:[FIRST]},{code:'UNKNOWN'},
  {enabled:1},{browser:'firefox'},{browser:undefined},{token:'fixture-private'},
  {jobs:null},{jobs:[job('REAUTH_REQUIRED',{context_id:42})]},
  {jobs:[job('REAUTH_REQUIRED',{scope:['catalog']})]},
  {jobs:[job('REAUTH_REQUIRED',{store:new String('ozon')})]},
  {jobs:[job('UNKNOWN')]},{jobs:[job('REAUTH_REQUIRED',{token:'fixture-private'})]},
  {jobs:[job(),job()]},{jobs:Array.from({length:14},(_,i)=>job('NOT_ATTEMPTED',{context_id:'p'+i}))},
  {jobs:[job('REAUTH_REQUIRED',{store:'samokat',scope:'account'})]},
  {enabled:false,jobs:[job()]},
 ];
 for(const change of changes){
  const {api,calls}=native(message=>response(message,change));
  await assert.rejects(refresh.readRefreshStatus(api,{uuid:()=>FIRST}),/^Error: STATUS_INVALID$/);
  assert.equal(calls.length,1);
 }
});

test('exact old unsupported response gets one fresh-id v1 fallback',async()=>{
 const ids=[FIRST,SECOND];
 const {api,calls}=native(message=>message.version===2?{version:1,code:'STATUS_UNAVAILABLE',jobs:[]}:
  {version:1,request_id:message.request_id,code:'OK',enabled:true,jobs:[job()]});
 assert.deepEqual(await refresh.readRefreshStatus(api,{uuid:()=>ids.shift()}),
  {enabled:true,browser:null,jobs:[job()],legacy:true});
 assert.deepEqual(calls.map(call=>call.message),[
  {version:2,operation:'refresh_status',request_id:FIRST},
  {version:1,operation:'refresh_status',request_id:SECOND},
 ]);
});

test('unavailable and malformed responses never negotiate down',async()=>{
 const replies=[
  [{version:2,request_id:FIRST,code:'STATUS_UNAVAILABLE',jobs:[]},'STATUS_UNAVAILABLE'],
  [{version:1,request_id:FIRST,code:'STATUS_UNAVAILABLE',jobs:[]},'STATUS_INVALID'],
  [{version:1,code:'STATUS_UNAVAILABLE',jobs:[job()]},'STATUS_INVALID'],
  [{version:1,code:'STATUS_UNAVAILABLE',jobs:[],token:'fixture-private'},'STATUS_INVALID'],
  [{version:2,request_id:SECOND,code:'STATUS_UNAVAILABLE',jobs:[]},'STATUS_INVALID'],
  [{version:2,request_id:FIRST,code:'STATUS_UNAVAILABLE',jobs:[],browser:null},'STATUS_INVALID'],
  [null,'STATUS_INVALID'],
 ];
 for(const [reply,code] of replies){
  const {api,calls}=native(()=>reply);
  await assert.rejects(refresh.readRefreshStatus(api,{uuid:()=>FIRST}),new RegExp('^Error: '+code+'$'));
  assert.equal(calls.length,1);
 }
});

test('transport errors and bounded timeouts do not trigger fallback or expose details',async()=>{
 for(const answer of [()=>{throw Error('fixture-private transport details');},()=>new Promise(()=>{})]){
  const {api,calls}=native(answer);
  await assert.rejects(refresh.readRefreshStatus(api,{uuid:()=>FIRST,timeoutMs:5}),/^Error: STATUS_UNAVAILABLE$/);
  assert.equal(calls.length,1);
 }
});

test('UUIDs are strings and fallback cannot reuse a request id',async()=>{
 for(const uuid of [()=>42,()=>[FIRST],()=> 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',()=>{throw Error('fixture-private');}]){
  const {api,calls}=native(message=>response(message));
  await assert.rejects(refresh.readRefreshStatus(api,{uuid}),/^Error: STATUS_INVALID$/);
  assert.equal(calls.length,0);
 }
 const {api,calls}=native(()=>({version:1,code:'STATUS_UNAVAILABLE',jobs:[]}));
 await assert.rejects(refresh.readRefreshStatus(api,{uuid:()=>FIRST}),/^Error: STATUS_INVALID$/);
 assert.equal(calls.length,1);
});

test('v1 fallback stays restricted to old pending codes and exposes disabled legacy state',async()=>{
 for(const [enabled,jobs,expected] of [[false,[],{enabled:false,browser:null,jobs:[],legacy:true}],[true,[job('POLICY_DENIED')],null]]){
  const ids=[FIRST,SECOND];
  const {api}=native(message=>message.version===2?{version:1,code:'STATUS_UNAVAILABLE',jobs:[]}:
   {version:1,request_id:message.request_id,code:'OK',enabled,jobs});
  if(expected)assert.deepEqual(await refresh.readRefreshStatus(api,{uuid:()=>ids.shift()}),expected);
  else await assert.rejects(refresh.readRefreshStatus(api,{uuid:()=>ids.shift()}),/STATUS_INVALID/);
 }
});

test('v1 reader rejects numeric context labels instead of coercing them',async()=>{
 const {api}=native(message=>({version:1,request_id:message.request_id,code:'OK',enabled:true,jobs:[job('REAUTH_REQUIRED',{context_id:42})]}));
 await assert.rejects(readPending(api,{uuid:()=>FIRST}),/STATUS_INVALID/);
});

test('broad statuses select only genuine reauth rows',()=>{
 const rows=new Map(['ozon','lamoda','lavka','wildberries'].map(store=>[store,selection()]));
 assert.equal(selectPending([
  job('IMPORT_OUTCOME_UNKNOWN'),job('POLICY_DENIED',{store:'lamoda'}),
  job('COOKIE_PARTITION_DENIED',{store:'lavka'}),job('REAUTH_REQUIRED',{store:'wildberries'}),
 ],rows),1);
 for(const [store,row]of rows)assert.equal(row.enabled.checked,store==='wildberries');
});

test('account retargeting clears inherited consent and notifies the global consent owner',()=>{
 const row=selection();row.sso.checked=true;
 let cleared=0;
 const rows=new Map([['lavka',row]]);
 const pending=[job('REAUTH_REQUIRED',{store:'lavka',scope:'account',context_id:'primary'})];
 assert.equal(selectPending(pending,rows,{onAccountSelectionChange:()=>cleared++}),1);
 assert.equal(row.sso.checked,false);assert.equal(cleared,1);
 row.sso.checked=true;
 selectPending(pending,rows,{onAccountSelectionChange:()=>cleared++});
 assert.equal(row.sso.checked,true);assert.equal(cleared,1);
});

test('shared formatting identifies backend, exact status, target and safe next action',()=>{
 const value={enabled:true,browser:'lightpanda',legacy:false,jobs:[
  job('IMPORT_OUTCOME_UNKNOWN',{scope:'account',context_id:'primary'}),
  job('NOT_ATTEMPTED',{store:'wildberries'}),
  job('COOKIE_PARTITION_DENIED',{store:'lavka'}),
 ]};
 const text=refresh.statusText(value)+' '+refresh.statusDescription(value);
 assert.match(text,/Lightpanda/);assert.match(text,/IMPORT_OUTCOME_UNKNOWN/);
 assert.match(text,/личный аккаунт.*primary/);assert.match(text,/предыдущ/);
 assert.match(text,/автоматически не повтор/);assert.match(text,/Chromium/);
 assert.match(text,/Wildberries.*1\.0\.4|1\.0\.4.*Wildberries/);
 assert.equal((text.match(/Доступ к магазинам, авторизация и доставка этой проверкой не подтверждаются/g)||[]).length,1);
 assert.doesNotMatch(text,/https?:\/\//);
});

test('disabled, empty and legacy statuses cannot be presented as healthy',()=>{
 const disabled={enabled:false,browser:null,jobs:[],legacy:false};
 assert.match(refresh.statusText(disabled),/выключено/);
 assert.match(refresh.statusDescription(disabled),/не включ/);
 const empty={enabled:true,browser:'chromium',jobs:[],legacy:false};
 assert.match(refresh.statusDescription(empty),/не подтверждает исправность/);
 const old={enabled:true,browser:null,jobs:[],legacy:true};
 const text=refresh.statusText(old)+' '+refresh.statusDescription(old);
 assert.match(text,/стар|Стар/);assert.match(text,/Native Messaging/);assert.match(text,/MCP/);
});

test('reauth panel reads only on click and explains all statuses without choosing policy failures',async()=>{
 const rows=new Map([['ozon',selection()],['lavka',selection()]]),button={disabled:false},output={textContent:''};
 const {api,calls}=native(message=>response(message,{jobs:[job('POLICY_DENIED'),job('REAUTH_REQUIRED',{store:'lavka'})]}));
 mountReauth(api,rows,button,output,{uuid:()=>FIRST});
 assert.equal(calls.length,0);
 await button.onclick();
 assert.equal(calls.length,1);assert.equal(rows.get('ozon').enabled.checked,false);
 assert.equal(rows.get('lavka').enabled.checked,true);assert.equal(button.disabled,false);
 assert.match(output.textContent,/POLICY_DENIED/);assert.match(output.textContent,/REAUTH_REQUIRED/);
});

test('delayed status cannot change selections after a queue starts',async()=>{
 let resolve,busy=false;
 const rows=new Map([['ozon',selection()]]),button={disabled:false},output={textContent:''};
 const {api}=native(message=>new Promise(done=>{resolve=()=>done(response(message,{jobs:[job()]}));}));
 mountReauth(api,rows,button,output,{uuid:()=>FIRST,isBusy:()=>busy});
 const pending=button.onclick();busy=true;resolve();await pending;
 assert.equal(rows.get('ozon').enabled.checked,false);assert.equal(button.disabled,true);
 assert.match(output.textContent,/устареть/);
});

test('delayed status preserves row edits and a changed global consent',async()=>{
 for(const change of ['context','checkbox','consent']){
  let resolve,consent=false;
  const row=selection(),rows=new Map([['ozon',row]]),button={disabled:false},output={textContent:''};
  const {api}=native(message=>new Promise(done=>{resolve=()=>done(response(message,{jobs:[job('REAUTH_REQUIRED',{scope:'account',context_id:'primary'})]}));}));
  mountReauth(api,rows,button,output,{uuid:()=>FIRST,getSelectionState:()=>consent});
  const pending=button.onclick();
  if(change==='context')row.context.value='edited';
  if(change==='checkbox')row.enabled.checked=true;
  if(change==='consent')consent=true;
  resolve();await pending;
  assert.equal(row.scope.value,'catalog');
  assert.equal(row.context.value,change==='context'?'edited':'home');
  assert.equal(row.enabled.checked,change==='checkbox');
  assert.match(output.textContent,/устареть/);
 }
});

test('a queue generation token rejects suggestions even if that queue already finished',async()=>{
 let resolve,busy=false,generation=0;
 const row=selection(),rows=new Map([['ozon',row]]),button={disabled:false},output={textContent:''};
 const {api}=native(message=>new Promise(done=>{resolve=()=>done(response(message,{jobs:[job()]}));}));
 mountReauth(api,rows,button,output,{uuid:()=>FIRST,isBusy:()=>busy,getSelectionState:()=>generation});
 const pending=button.onclick();busy=true;generation++;busy=false;
 resolve();await pending;
 assert.equal(row.enabled.checked,false);assert.equal(button.disabled,false);
 assert.match(output.textContent,/устареть/);
});

test('one explicit status request remains in flight and failure output contains no raw exception',async()=>{
 let resolve;
 const {api,calls}=native(()=>new Promise(done=>{resolve=done;}));
 const button={disabled:false},output={textContent:''};
 mountReauth(api,new Map(),button,output,{uuid:()=>FIRST});
 const first=button.onclick();await button.onclick();assert.equal(calls.length,1);
 resolve({version:2,request_id:FIRST,code:'STATUS_UNAVAILABLE',jobs:[]});await first;
 assert.match(output.textContent,/Native Messaging/);assert.match(output.textContent,/MCP/);
 assert.doesNotMatch(output.textContent,/fixture-private/);assert.equal(button.disabled,false);
});

test('poll is explicit and returns only allowlisted status codes',async()=>{
 const req=[];const api={sendNativeMessage:async(host,msg)=>{req.push({host,msg});return {version:1,request_id:msg.request_id,code:'OK',enabled:true,jobs:[{store:'ozon',scope:'catalog',context_id:'home',code:'INTERACTIVE_AUTH_REQUIRED'}]};}};
 const result=await readPending(api,{uuid:()=> '11111111-1111-4111-8111-111111111111'});
 assert.equal(req[0].host,'com.localcart.wb_session');assert.equal(req[0].msg.operation,'refresh_status');
 assert.equal(result.length,1);
});

test('rejects any hidden credential in status response',async()=>{
 const api={sendNativeMessage:async(host,msg)=>({version:1,request_id:msg.request_id,code:'OK',enabled:true,jobs:[{store:'ozon',scope:'account',context_id:'primary',code:'REAUTH_REQUIRED',token:'SECRET'}]})};
 await assert.rejects(readPending(api),/STATUS_INVALID/);
});

test('choosing pending rows cannot approve account or SSO automatically',()=>{
 const row={enabled:{checked:false},scope:{value:'catalog'},context:{value:'home'},sso:{checked:false}};
 const rows=new Map([['lavka',row]]);
 selectPending([{store:'lavka',scope:'account',context_id:'primary',code:'REAUTH_REQUIRED'}],rows);
 assert.equal(row.enabled.checked,true);assert.equal(row.scope.value,'account');assert.equal(row.context.value,'primary');
 assert.equal(row.sso.checked,false);
});

test('disabled server status cannot be mistaken for all sessions healthy',async()=>{
 const api={sendNativeMessage:async(host,msg)=>({version:1,request_id:msg.request_id,code:'OK',enabled:false,jobs:[]})};
 await assert.rejects(readPending(api),/STATUS_UNAVAILABLE/);
});
