import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {loadTimerJournal} from '../extensions/wb-session-capture/timer-diagnostics.mjs';
import {createLavkaAuto,registerLavkaAuto,createStoreAuto,registerStoreAuto,autoNames,KEY,ALARM} from '../extensions/wb-session-capture/lavka-auto.mjs';
import {autoStatusKey,autoPauseKey} from '../extensions/wb-session-capture/oneclick-auto.mjs';

function fixture(){
 let time=10000;
 const local={},session={},writes=[],sent=[],cookieReads=[];
 const tab={id:7,windowId:3,incognito:true,url:'https://lavka.yandex.ru/'};
 let exists=true,permitted=true;
 const area=data=>({get:async key=>key===null?structuredClone(data):Object.fromEntries((Array.isArray(key)?key:[key]).map(k=>[k,structuredClone(data[k])])),set:async value=>{
  writes.push(structuredClone(value));Object.assign(data,structuredClone(value));
 }});
 const api={extension:{inIncognitoContext:true},storage:{local:area(local),session:area(session)},
  runtime:{id:'paired',onMessage:{addListener:f=>api.message=f},sendNativeMessage:async(host,message)=>{
   sent.push(structuredClone(message));return {version:1,request_id:message.request_id,imported:true,
    store:'lavka',scope:'catalog',context_id:'home',live_verified:false,authenticated_verified:false,
    reload_strategy:'restart_required',address_verification_required:true};}},
  tabs:{get:async id=>{if(!exists||id!==tab.id)throw Error('private error');return {...tab};}},
  permissions:{contains:async()=>permitted},
  cookies:{getAllCookieStores:async()=>[{id:'private',tabIds:[7]}],getAll:async details=>{
   cookieReads.push(details);return [{name:'session',value:'FIRST_PARTY_SECRET',domain:'lavka.yandex.ru',path:'/',
    secure:true,httpOnly:true,hostOnly:true,sameSite:'lax',session:true,storeId:'private'},
   {name:'Session_id',value:'SSO_SECRET',domain:'.yandex.ru',path:'/',secure:true,httpOnly:true,
    hostOnly:false,sameSite:'lax',session:true,storeId:'private'}];}},
  alarms:{create:async(name,options)=>{api.alarm={name,options};},clear:async()=>{api.alarm=null;},
   onAlarm:{addListener:f=>api.onAlarm=f}}};
 const snapshot=()=>({version:1,store:'lavka',context_id:'home',scope:'catalog',incognito:true,captured_at:time,
  account_consent:false,yandex_sso_consent:false,user_agent:'Fixture',cookies:[{name:'session',value:'FIRST_PARTY_SECRET'}]});
 const opts={now:()=>time,userAgent:'Fixture',collectSnapshot:async()=>snapshot()};
 return {api,local,session,writes,sent,cookieReads,tab,opts,setTime:v=>{time=v;},setExists:v=>{exists=v;},
  setPermitted:v=>{permitted=v;},snapshot};
}

const HOURLY_KEY='localcart.oneclick.auto.v1';
const JOURNAL_KEY='localcart.oneclick.results.v1',GENERATION='12345678-1234-4234-8234-123456789abc';
const HOURLY_STATUS=autoStatusKey(GENERATION),HOURLY_PAUSE=autoPauseKey(GENERATION);
function claimHourly(m,{store='lavka',enabled=true,code=enabled?'SCHEDULED':'NEEDS_USER',jobs,
 browserSource='profile'}={}){
 const intended=enabled||code!=='DISABLED',nextAt=intended?3600000:null;
 m.local[HOURLY_KEY]={version:1,enabled:intended,generation:GENERATION,
  jobs:jobs??[{store,scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}],browserSource,nextAt};
 m.local[HOURLY_STATUS]={version:1,generation:GENERATION,code,nextAt:enabled?nextAt:null,lastAt:null,
  nonce:code==='RUNNING'?GENERATION:null,until:code==='RUNNING'?4500000:null};
 delete m.local[HOURLY_PAUSE];
 if(!enabled&&code!=='DISABLED')m.local[HOURLY_PAUSE]=structuredClone(m.local[HOURLY_STATUS]);
}
function legacyFixture(store='lavka',incognito=true){
 const m=fixture();m.api.extension.inIncognitoContext=incognito;m.tab.incognito=incognito;
 m.tab.url=store==='ozon'?'https://www.ozon.ru/':'https://lavka.yandex.ru/';
 const options={...m.opts,collectSnapshot:async()=>({...m.snapshot(),store,incognito}),
  sendSnapshot:async(api,snapshot)=>{m.sent.push(snapshot);return {imported:true};}};
 return {m,options,c:createStoreAuto(m.api,store,options),key:autoNames(store,incognito).key};
}
function journalClaim(m,code){
 m.local[JOURNAL_KEY]={version:1,rows:[{store:'lavka',scope:'catalog',context:'home',
  browser_source:'profile',code,imported:code==='UNKNOWN_RESULT'?null:['IMPORTED_NOT_READY','IMPORTED_UNVERIFIED'].includes(code),
  run_id:GENERATION,tabId:77,updated_at:10000000,reload_required:false,live_verified:false,authenticated_verified:false}]};
}

test('hourly ownership stops enabled legacy catalog exports across both browser contexts and paused shared jobs',async()=>{
 for(const [store,incognito] of [['lavka',true],['ozon',true],['ozon',false]]){
  for(const enabled of [true,false]){
   const {m,c,key}=legacyFixture(store,incognito);await c.enable(7);
   claimHourly(m,{store,enabled,browserSource:incognito?'profile':'incognito',jobs:[{
    store,scope:'account',context:'me',accountConsent:true,ssoConsent:false,sharedSession:true,catalogContext:'home'}]});
   m.setTime(11800);const result=await c.tick();
   assert.equal(result.code,'HOURLY_AUTO_ENABLED');assert.equal(result.enabled,false);
   assert.equal(m.sent.length,1);assert.equal(m.local[key].phase,'idle');assert.equal(m.api.alarm,null);
  }
 }
});

test('late legacy enables respect hourly claims and unresolved queue destinations even after hourly is explicitly off',async()=>{
 const cases=[
  {configure:m=>claimHourly(m,{code:'RUNNING'}),error:'HOURLY_AUTO_ENABLED'},
  {configure:m=>claimHourly(m,{enabled:false}),error:'HOURLY_AUTO_ENABLED'},
  {configure:m=>{claimHourly(m);m.local[HOURLY_KEY].cookies='SECRET';},error:'CONFIG_INVALID'},
  {configure:m=>{claimHourly(m);m.local[HOURLY_STATUS].extra=true;},error:'CONFIG_INVALID'},
  {configure:m=>{claimHourly(m,{enabled:false});m.local[HOURLY_PAUSE].extra=true;},error:'CONFIG_INVALID'},
  {configure:m=>{claimHourly(m,{enabled:false});m.local[HOURLY_STATUS].extra=true;},error:'CONFIG_INVALID'},
  {configure:m=>{claimHourly(m,{enabled:false,code:'DISABLED'});m.local[JOURNAL_KEY]={version:2,rows:[]};},error:'CONFIG_INVALID'},
  {configure:m=>claimHourly(m,{enabled:false,code:'DISABLED'})},
  {configure:m=>{claimHourly(m,{enabled:false,code:'DISABLED'});
   m.local[autoStatusKey('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')]={extra:true};
   m.local['localcart.oneclick.auto.status.v1']={extra:true};}},
  {configure:m=>claimHourly(m,{jobs:[{store:'lavka',scope:'account',context:'me',accountConsent:true,ssoConsent:false}]})},
  {configure:m=>claimHourly(m,{jobs:[{store:'lavka',scope:'account',context:'me',accountConsent:true,ssoConsent:false,
   sharedSession:true,catalogContext:'work'}]})},
  ...['UNKNOWN_RESULT','IMPORTED_NOT_READY','OPENING','CHECKING','CAPTURING','SENDING'].map(code=>({
   configure:m=>{claimHourly(m,{enabled:false,code:'DISABLED'});journalClaim(m,code);},error:'HOURLY_AUTO_ENABLED'})),
 ];
 for(const {configure,error} of cases){
  const {m,c}=legacyFixture();configure(m);const journal=structuredClone(m.local[JOURNAL_KEY]);
  if(error){await assert.rejects(c.enable(7),{message:error});assert.equal(m.sent.length,0);}
  else{assert.equal((await c.enable(7)).code,'IMPORTED_UNVERIFIED');assert.equal(m.sent.length,1);}
  assert.deepEqual(m.local[JOURNAL_KEY],journal);
 }
});

test('hourly or queue ownership arriving at the durable fence or final tab check prevents native dispatch',async()=>{
 for(const boundary of ['fence','tab']){
  for(const claim of [m=>claimHourly(m,{code:'RUNNING'}),m=>journalClaim(m,'SENDING')]){
   const {m,c,key}=legacyFixture(),write=m.api.storage.local.set,get=m.api.tabs.get;
   m.api.storage.local.set=async value=>{await write(value);if(boundary==='fence'&&value[key]?.phase==='inflight')claim(m);};
   m.api.tabs.get=async id=>{const tab=await get(id);if(boundary==='tab'&&m.local[key]?.phase==='inflight')claim(m);return tab;};
   const result=await c.enable(7);
   assert.equal(result.code,'HOURLY_AUTO_ENABLED');assert.equal(result.enabled,false);assert.equal(m.sent.length,0);
   assert.equal(m.local[key].phase,'idle');assert.equal(m.api.alarm,null);
  }
 }
});

test('hourly ownership never clears an existing legacy inflight or unknown outcome',async()=>{
 for(const phase of ['inflight','unknown']){
  const {m,c,key,options}=legacyFixture();await c.enable(7);
  m.local[key]={...m.local[key],phase,...(phase==='unknown'?{
   enabled:false,code:'SESSION_SYNC_OUTCOME_UNKNOWN',next_at:null}:{})};
  claimHourly(m);const prior=structuredClone(m.local[key]);
  const restarted=createLavkaAuto(m.api,options);
  assert.equal((await restarted.restore()).code,'SESSION_SYNC_OUTCOME_UNKNOWN');
  assert.equal((await restarted.tick()).code,'SESSION_SYNC_OUTCOME_UNKNOWN');
  await assert.rejects(restarted.enable(7),{message:'SESSION_SYNC_OUTCOME_UNKNOWN'});
  await restarted.disable();
  assert.deepEqual(m.local[key],{...prior,enabled:false,phase:'unknown',code:'SESSION_SYNC_OUTCOME_UNKNOWN',next_at:null});
  assert.equal(m.sent.length,1);
 }
});

test('enable exports immediately then fresh captures every 30 minutes with original one-hour bounds',async()=>{
 const m=fixture(),c=createLavkaAuto(m.api,m.opts);
 const first=await c.enable(7);assert.equal(first.code,'IMPORTED_UNVERIFIED');
 assert.equal(first.next_at,11800);assert.equal(first.valid_until,13600);
 assert.deepEqual(m.api.alarm,{name:ALARM,options:{delayInMinutes:30,periodInMinutes:30}});
 assert.equal(m.sent.length,1);assert.equal(m.sent[0].snapshot.captured_at,10000);
 await c.tick();assert.equal(m.sent.length,1);
 m.setTime(11800);await c.tick();assert.equal(m.sent.length,2);
 assert.equal(m.sent[1].snapshot.captured_at,11800);assert.equal((await c.status()).valid_until,15400);
 assert.ok(m.writes.some(w=>w[KEY]?.phase==='inflight'));
 assert.ok(!JSON.stringify(m.local).includes('FIRST_PARTY_SECRET'));
 assert.ok(!JSON.stringify(await c.status()).includes('session'));
});

test('duplicate alarm events serialize to one due dispatch',async()=>{
 const m=fixture(),c=createLavkaAuto(m.api,m.opts);await c.enable(7);m.setTime(11800);
 await Promise.all([c.tick(),c.tick(),c.tick()]);assert.equal(m.sent.length,2);
});

test('disable during a pending dispatch stops later exports without misreporting cancellation',async()=>{
 const m=fixture();let finish;
 const c=createLavkaAuto(m.api,{...m.opts,sendSnapshot:async()=>new Promise(resolve=>{finish=resolve;})});
 const enabling=c.enable(7);
 while(!finish)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(m.local[KEY].phase,'inflight');
 const disabling=c.disable();finish({imported:true});await enabling;
 const state=await disabling;assert.equal(state.enabled,false);assert.equal(state.code,'DISABLED');
 m.setTime(20000);await c.tick();assert.equal(m.api.alarm,null);
});

test('unknown native outcome is durable and cannot be retried by alarm, restart or enable',async()=>{
 const m=fixture();m.api.runtime.sendNativeMessage=async()=>{m.sent.push({});throw Error('SECRET_UPSTREAM');};
 let c=createLavkaAuto(m.api,m.opts);const result=await c.enable(7);
 assert.equal(result.code,'SESSION_SYNC_OUTCOME_UNKNOWN');assert.equal(result.enabled,false);
 assert.equal(m.local[KEY].phase,'unknown');assert.equal(m.api.alarm,null);
 c=createLavkaAuto(m.api,m.opts);m.setTime(20000);await c.restore();await c.tick();
 await assert.rejects(c.enable(7),/SESSION_SYNC_OUTCOME_UNKNOWN/);
 assert.equal(m.sent.length,1);assert.ok(!JSON.stringify(m.local).includes('SECRET_UPSTREAM'));
});

test('worker death after durable dispatch fence becomes unknown on restart',async()=>{
 const m=fixture(),c=createLavkaAuto(m.api,m.opts);await c.enable(7);
 m.local[KEY].phase='inflight';
 const next=createLavkaAuto(m.api,m.opts);assert.equal((await next.restore()).code,'SESSION_SYNC_OUTCOME_UNKNOWN');
 await next.tick();assert.equal(m.sent.length,1);assert.equal(m.api.alarm,null);
});

test('closed or changed selected tab stops without replacing it or sending',async()=>{
 for(const change of [m=>m.setExists(false),m=>{m.tab.url='https://passport.yandex.ru/';},m=>{m.tab.windowId=9;}]){
  const m=fixture(),c=createLavkaAuto(m.api,m.opts);await c.enable(7);change(m);m.setTime(11800);
  const state=await c.tick();assert.equal(state.enabled,false);assert.equal(m.sent.length,1);
 }
});

test('normal profile cannot read configuration or cookies',async()=>{
 const m=fixture();m.api.extension.inIncognitoContext=false;
 const c=createLavkaAuto(m.api,m.opts);await assert.rejects(c.enable(7),/INCOGNITO_REQUIRED/);
 assert.equal(registerLavkaAuto(m.api),null);assert.equal(m.writes.length,0);assert.equal(m.cookieReads.length,0);
});

test('fresh browser session requires tab selection again',async()=>{
 const m=fixture(),c=createLavkaAuto(m.api,m.opts);await c.enable(7);
 for(const key of Object.keys(m.session))delete m.session[key];
 const state=await createLavkaAuto(m.api,m.opts).restore();assert.equal(state.code,'RESELECT_REQUIRED');
 assert.equal(state.enabled,false);assert.equal(m.api.alarm,null);assert.equal(m.sent.length,1);
});

test('permissions are checked before capture; revocation stops the schedule',async()=>{
 const m=fixture(),c=createLavkaAuto(m.api,m.opts);m.setPermitted(false);
 await assert.rejects(c.enable(7),/PERMISSION_DENIED/);assert.equal(m.sent.length,0);
 m.setPermitted(true);await c.enable(7);m.setPermitted(false);m.setTime(11800);
 assert.equal((await c.tick()).code,'PERMISSION_DENIED');assert.equal(m.sent.length,1);
});

test('real collection queries Lavka applicable cookies and excludes Yandex SSO',async()=>{
 const m=fixture();const c=createLavkaAuto(m.api,{now:()=>Date.now()/1000,userAgent:'Fixture'});
 await c.enable(7);assert.equal(m.sent.length,1);
 assert.deepEqual(m.cookieReads,[{domain:'lavka.yandex.ru',storeId:'private'},{url:'https://lavka.yandex.ru/',storeId:'private'}]);
 const s=m.sent[0].snapshot;assert.equal(s.cookies.length,1);assert.equal(s.cookies[0].domain,'lavka.yandex.ru');
 assert.equal(s.yandex_sso_consent,false);assert.equal(s.scope,'catalog');assert.equal(s.context_id,'home');
 assert.equal(s.account_consent,false);assert.ok(!JSON.stringify(m.local).includes('SECRET'));
});

test('message broker rejects foreign senders, extra fields and arbitrary operations',async()=>{
 const m=fixture(),c=registerLavkaAuto(m.api,m.opts);await c.status();let replies=0;
 assert.equal(m.api.message({operation:'lavka_auto_enable',tabId:7},{id:'foreign'},()=>replies++),undefined);
 assert.equal(m.api.message({operation:'arbitrary'},{id:'paired'},()=>replies++),undefined);
 let result;m.api.message({operation:'lavka_auto_enable',tabId:7,cookies:'SECRET'},{id:'paired'},r=>{result=r;replies++;});
 assert.deepEqual(result,{error:'CONFIG_INVALID'});assert.equal(replies,1);assert.equal(m.sent.length,0);
});

test('failure to persist uncertainty fence prevents native dispatch',async()=>{
 const m=fixture();const original=m.api.storage.local.set;
 m.api.storage.local.set=async value=>{if(value[KEY]?.phase==='inflight')throw Error('disk');return original(value);};
 const c=createLavkaAuto(m.api,m.opts);await assert.rejects(c.enable(7),/disk/);assert.equal(m.sent.length,0);
});

test('corrupt or secret-bearing scheduler records cannot enable a capture',async()=>{
 const m=fixture(),c=createLavkaAuto(m.api,m.opts);await c.enable(7);
 m.local[KEY].cookie='SECRET';
 await assert.rejects(c.status(),/CONFIG_INVALID/);
 await assert.rejects(c.enable(7),/CONFIG_INVALID/);assert.equal(m.sent.length,1);
});

test('disable during cookie capture prevents a new native dispatch',async()=>{
 const m=fixture();let finishCapture;
 const c=createLavkaAuto(m.api,{...m.opts,collectSnapshot:async()=>new Promise(resolve=>{finishCapture=resolve;})});
 const enabling=c.enable(7);
 while(!finishCapture)await new Promise(resolve=>setImmediate(resolve));
 const disabling=c.disable();finishCapture(m.snapshot());
 assert.equal((await enabling).code,'DISABLED');
 assert.equal((await disabling).enabled,false);assert.equal(m.sent.length,0);assert.equal(m.api.alarm,null);
 assert.equal(m.local[KEY].phase,'idle');
});

test('disable while persisting a dispatch fence prevents native dispatch',async()=>{
 const m=fixture();let finishWrite;
 const original=m.api.storage.local.set;
 m.api.storage.local.set=async value=>{
  if(value[KEY]?.phase==='inflight')await new Promise(resolve=>{finishWrite=resolve;});
  return original(value);
 };
 const c=createLavkaAuto(m.api,m.opts),enabling=c.enable(7);
 while(!finishWrite)await new Promise(resolve=>setImmediate(resolve));
 const disabling=c.disable();finishWrite();await enabling;await disabling;
 assert.equal(m.sent.length,0);assert.equal(m.local[KEY].phase,'idle');assert.equal(m.api.alarm,null);
});


test('UI renders only validated metadata and fixed errors, never arbitrary receipts',async()=>{
 const source=(await readFile(new URL('../extensions/wb-session-capture/lavka-auto-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/gm,'');
 for(const receipt of [{error:'SECRET_FROM_HOST'},{error:'toString'},
  {error:'PERMISSION_DENIED',cookies:'SECRET_FROM_HOST'},
  {enabled:true,code:'IMPORTED_UNVERIFIED',tab_id:7,next_at:11800,captured_at:10000,valid_until:13600,
   authenticated_verified:false,cookies:'SECRET_FROM_HOST'}]){
  const status={textContent:''},enable={},disable={};
  vm.runInNewContext(source,{document:{querySelector:s=>s==='#lavka-auto-enable'?enable:s==='#lavka-auto-disable'?disable:status},
   chrome:{runtime:{sendMessage:async()=>receipt}},window:{addEventListener:()=>{}},setInterval:()=>1,clearInterval:()=>{}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(status.textContent,'Автообновление не подтверждено.');
 }
});

test('Ozon namespaces preserve Lavka compatibility and reject unsupported stores',async()=>{
 assert.deepEqual(autoNames('lavka'),{key:KEY,alarm:ALARM,session:'localcart.lavka.auto.browser-session.v1'});
 const m=fixture();assert.throws(()=>createStoreAuto(m.api,'lamoda'),/CONFIG_INVALID/);
 const lavka=createLavkaAuto(m.api,m.opts);await lavka.enable(7);
 const old=structuredClone(m.local[KEY]);
 m.tab.url='https://www.ozon.ru/';
 const ozon=createStoreAuto(m.api,'ozon',{...m.opts,collectSnapshot:async(api,store,options)=>{
  assert.equal(store,'ozon');assert.deepEqual(options,{context:'home',scope:'catalog',tabId:7,
   accountConsent:false,ssoConsent:false,userAgent:'Fixture'});
  return {...m.snapshot(),store};},sendSnapshot:async(api,snapshot)=>{m.sent.push(snapshot);return {imported:true};}});
 await ozon.restore();assert.equal(m.sent.length,1);assert.equal(m.local[autoNames('ozon').key],undefined);
 await ozon.enable(7);assert.equal(m.api.alarm.name,autoNames('ozon').alarm);
 assert.deepEqual(m.local[KEY],old);await ozon.disable();assert.deepEqual(m.local[KEY],old);
 assert.equal((await lavka.status()).enabled,true);
});

test('Ozon broker messages and alarm events are isolated from Lavka',async()=>{
 const m=fixture();const messages=[],alarms=[];
 m.api.runtime.onMessage.addListener=f=>messages.push(f);m.api.alarms.onAlarm.addListener=f=>alarms.push(f);
 const lavka=registerLavkaAuto(m.api,m.opts);
 const ozon=registerStoreAuto(m.api,'ozon',m.opts);
 await Promise.all([lavka.status(),ozon.status()]);
 let replies=0;assert.equal(messages[0]({operation:'ozon_auto_status'},{id:'paired'},()=>replies++),undefined);
 assert.equal(messages[1]({operation:'lavka_auto_enable',tabId:7},{id:'paired'},()=>replies++),undefined);
 assert.equal(messages[1]({operation:'ozon_auto_enable',tabId:7},{id:'foreign'},()=>replies++),undefined);
 let invalid;messages[1]({operation:'ozon_auto_enable',tabId:7,store:'lavka'},{id:'paired'},r=>invalid=r);
 assert.deepEqual(invalid,{error:'CONFIG_INVALID'});assert.equal(replies,0);
 await lavka.enable(7);m.setTime(11800);
 alarms[0]({name:autoNames('ozon').alarm});await lavka.status();assert.equal(m.sent.length,1);
 alarms[0]({name:ALARM});await lavka.status();assert.equal(m.sent.length,2);
});

test('Ozon collection uses only selected Incognito first-party jar with original UA and hourly TTL',async()=>{
 const m=fixture();m.tab.url='https://www.ozon.ru/';
 const read=m.api.cookies.getAll;
 m.api.cookies.getAll=async details=>(await read(details)).map(c=>c.domain==='lavka.yandex.ru'?{...c,domain:'.ozon.ru'}:c);
 m.api.runtime.sendNativeMessage=async(host,message)=>{m.sent.push(message);return {version:1,
  request_id:message.request_id,imported:true,store:'ozon',scope:'catalog',context_id:'home',
  live_verified:false,authenticated_verified:false,reload_strategy:'restart_required',address_verification_required:true};};
 const c=createStoreAuto(m.api,'ozon',{userAgent:'Exact first-party UA'});
 const state=await c.enable(7);assert.equal(state.code,'IMPORTED_UNVERIFIED');
 assert.equal(state.valid_until-state.captured_at,3600);
 const snapshot=m.sent[0].snapshot;assert.equal(snapshot.user_agent,'Exact first-party UA');
 assert.equal(snapshot.store,'ozon');assert.equal(snapshot.account_consent,false);assert.equal(snapshot.yandex_sso_consent,false);
 assert.ok(snapshot.cookies.every(c=>c.domain==='.ozon.ru'));
 assert.ok(m.cookieReads.every(r=>r.domain==='ozon.ru'&&r.storeId==='private'));
});

test('Ozon refuses SSO, orders, other stores and normal tabs without capture',async()=>{
 for(const url of ['https://id.ozon.ru/','https://www.ozon.ru/my/orderlist','https://passport.yandex.ru/',
  'https://www.ozon.ru/?redirect=orders','https://lavka.yandex.ru/']){
  const m=fixture();m.tab.url=url;
  await assert.rejects(createStoreAuto(m.api,'ozon',m.opts).enable(7),/TAB_UNAVAILABLE/);
  assert.equal(m.sent.length,0);
 }
 const m=fixture();m.tab.url='https://ozon.ru/';m.tab.incognito=false;
 await assert.rejects(createStoreAuto(m.api,'ozon',m.opts).enable(7),/TAB_UNAVAILABLE/);
});

test('Ozon tab change during capture stops before durable dispatch or native send',async()=>{
 const m=fixture();m.tab.url='https://ozon.ru/';
 const c=createStoreAuto(m.api,'ozon',{...m.opts,collectSnapshot:async()=>{
  m.tab.url='https://ozon.ru/my/orderlist';return {...m.snapshot(),store:'ozon'};}});
 assert.equal((await c.enable(7)).code,'TAB_UNAVAILABLE');assert.equal(m.sent.length,0);
 assert.ok(!m.writes.some(w=>w[autoNames('ozon').key]?.phase==='inflight'));
});

test('Ozon unknown result stops only Ozon and never repeats on restore',async()=>{
 const m=fixture();const lavka=createLavkaAuto(m.api,m.opts);await lavka.enable(7);
 const prior=structuredClone(m.local[KEY]);m.tab.url='https://ozon.ru/';let calls=0;
 const options={...m.opts,collectSnapshot:async()=>({...m.snapshot(),store:'ozon'}),
  sendSnapshot:async()=>{calls++;throw Error('unknown');}};
 const c=createStoreAuto(m.api,'ozon',options);assert.equal((await c.enable(7)).code,'SESSION_SYNC_OUTCOME_UNKNOWN');
 m.setTime(20000);await createStoreAuto(m.api,'ozon',options).restore();await c.tick();
 await assert.rejects(c.enable(7),/SESSION_SYNC_OUTCOME_UNKNOWN/);assert.equal(calls,1);
 assert.deepEqual(m.local[KEY],prior);
});

test('ordinary Chrome Ozon exports only its selected normal cookie jar and actual profile boolean',async()=>{
 const m=fixture();m.api.extension.inIncognitoContext=false;m.tab.incognito=false;m.tab.url='https://www.ozon.ru/';
 const read=m.api.cookies.getAll;
 m.api.cookies.getAll=async details=>(await read(details)).map(c=>c.domain==='lavka.yandex.ru'?{...c,domain:'.ozon.ru'}:c);
 m.api.runtime.sendNativeMessage=async(host,message)=>{m.sent.push(message);return {version:1,
  request_id:message.request_id,imported:true,store:'ozon',scope:'catalog',context_id:'home',
  live_verified:false,authenticated_verified:false,reload_strategy:'restart_required',address_verification_required:true};};
 const c=createStoreAuto(m.api,'ozon',{userAgent:'Normal Chrome UA'});
 assert.equal((await c.restore()).enabled,false);assert.equal(m.sent.length,0);
 assert.equal((await c.enable(7)).code,'IMPORTED_UNVERIFIED');
 const s=m.sent[0].snapshot;assert.equal(s.incognito,false);assert.equal(s.user_agent,'Normal Chrome UA');
 assert.equal(s.context_id,'home');assert.equal(s.scope,'catalog');assert.equal(s.account_consent,false);
 assert.equal(s.yandex_sso_consent,false);assert.ok(s.cookies.every(c=>c.domain==='.ozon.ru'));
 assert.equal(m.api.alarm.name,autoNames('ozon',false).alarm);
 assert.ok(m.local[autoNames('ozon',false).key]);assert.equal(m.local[autoNames('ozon').key],undefined);
 assert.ok(m.cookieReads.every(r=>r.storeId==='private'&&r.domain==='ozon.ru'));
});

test('normal and Incognito Ozon workers cannot restore or dispatch each other states',async()=>{
 const m=fixture();m.tab.url='https://ozon.ru/';
 const opts={...m.opts,collectSnapshot:async()=>({...m.snapshot(),store:'ozon'}),sendSnapshot:async()=>({imported:true})};
 const incognito=createStoreAuto(m.api,'ozon',opts);await incognito.enable(7);
 const previous=structuredClone(m.local[autoNames('ozon').key]);
 m.api.extension.inIncognitoContext=false;m.tab.incognito=false;
 const normal=createStoreAuto(m.api,'ozon',opts);assert.equal((await normal.restore()).enabled,false);
 await normal.enable(7);assert.ok(m.local[autoNames('ozon',false).key]);
 assert.deepEqual(m.local[autoNames('ozon').key],previous);
 await assert.rejects(incognito.status(),/INCOGNITO_REQUIRED/);
 await normal.disable();assert.deepEqual(m.local[autoNames('ozon').key],previous);
 assert.notEqual(autoNames('ozon').session,autoNames('ozon',false).session);
 assert.notEqual(autoNames('ozon').alarm,autoNames('ozon',false).alarm);
});

test('normal Ozon worker refuses incognito, malformed profile booleans and changed profile during capture',async()=>{
 for(const profile of [true,undefined,null,0,'false']){
  const m=fixture();m.api.extension.inIncognitoContext=false;m.tab.incognito=profile;m.tab.url='https://ozon.ru/';
  await assert.rejects(createStoreAuto(m.api,'ozon',m.opts).enable(7),/TAB_UNAVAILABLE/);assert.equal(m.sent.length,0);
 }
 const m=fixture();m.api.extension.inIncognitoContext=false;m.tab.incognito=false;m.tab.url='https://ozon.ru/';
 const c=createStoreAuto(m.api,'ozon',{...m.opts,collectSnapshot:async()=>{
  m.tab.incognito=true;return {...m.snapshot(),store:'ozon',incognito:false};}});
 assert.equal((await c.enable(7)).code,'TAB_UNAVAILABLE');assert.equal(m.sent.length,0);
 for(const profile of [undefined,null,'false']){
  const n=fixture();n.api.extension.inIncognitoContext=profile;
  await assert.rejects(createStoreAuto(n.api,'ozon',n.opts).enable(7),/INCOGNITO_REQUIRED/);
  assert.equal(registerStoreAuto(n.api,'ozon',n.opts),null);
 }
});

test('normal background registers only Ozon, and regular opt-in cannot grant account or other-store collection',async()=>{
 const {collect,matches}=await import('../extensions/wb-session-capture/stores.mjs');
 const m=fixture();m.api.extension.inIncognitoContext=false;m.tab.incognito=false;m.tab.url='https://ozon.ru/';
 assert.equal(registerLavkaAuto(m.api,m.opts),null);assert.ok(registerStoreAuto(m.api,'ozon',m.opts));
 assert.equal(matches(m.tab,'ozon'),false);
 assert.equal(matches(m.tab,'ozon',{allowRegularOzon:true,scope:'catalog',context:'home'}),true);
 for(const options of [{scope:'account',context:'home',accountConsent:true},{scope:'catalog',context:'work'}]){
  assert.equal(matches(m.tab,'ozon',{...options,allowRegularOzon:true}),false);
  await assert.rejects(collect(m.api,'ozon',{...options,allowRegularOzon:true,tabId:7}),/INCOGNITO_REQUIRED/);
 }
 m.tab.url='https://lavka.yandex.ru/';
 await assert.rejects(collect(m.api,'lavka',{allowRegularOzon:true,tabId:7}),/INCOGNITO_REQUIRED/);
 assert.equal(m.cookieReads.length,0);
});

test('legacy timer keeps correlated overdue capture failure without secret payload',async()=>{
 const m=fixture();let fail=false;
 const c=createLavkaAuto(m.api,{...m.opts,collectSnapshot:async()=>{if(fail)throw Error('COOKIE_PRIVATE');return m.snapshot();},sendSnapshot:async()=>({imported:true})});
 await c.enable(7);fail=true;m.setTime(11807);await c.tick();
 const {events}=await loadTimerJournal(m.api.storage.local,{now:()=>11807000});
 const failure=events.find(r=>r.code==='CAPTURE_FAILED');assert.ok(failure);
 const start=events.find(r=>r.event==='started'&&r.run_id===failure.run_id);
 assert.equal(start.lag_ms,7000);assert.equal(start.trigger,'alarm');assert.equal(failure.stage,'capture');
 assert.equal(failure.generation_id,start.generation_id);assert.equal(JSON.stringify(events).includes('COOKIE_PRIVATE'),false);
 assert.equal(m.local[KEY].enabled,false);
});
test('recovered legacy inflight stays UNKNOWN and emits a restore incident',async()=>{
 const m=fixture(),c=createLavkaAuto(m.api,{...m.opts,sendSnapshot:async()=>({imported:true})});await c.enable(7);
 m.local[KEY].phase='inflight';await createLavkaAuto(m.api,m.opts).restore();
 const {events}=await loadTimerJournal(m.api.storage.local,{now:()=>10000000});
 assert(events.some(r=>r.event==='recovered'&&r.code==='SESSION_SYNC_OUTCOME_UNKNOWN'&&r.stage==='restore'));
 assert.equal(m.local[KEY].phase,'unknown');assert.equal(m.local[KEY].enabled,false);
});
