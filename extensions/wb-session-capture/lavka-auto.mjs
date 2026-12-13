import {recordTimerEvent} from './timer-diagnostics.mjs';
/** Fresh first-party exports from one explicitly selected Incognito tab. No browsing. */
import {collect,send,matches,permissions} from './stores.mjs';
import * as sessionState from './store-state.mjs';
import {JOURNAL,connectionTargets,keyOf,loadJournal} from './oneclick.mjs';
import {AUTO_KEY,autoStatusKey,autoPauseKey,loadAutoIntent,loadAutoStatus} from './oneclick-auto.mjs';

export const KEY='localcart.lavka.auto.incognito.v1';
export const ALARM='localcart-lavka-cookie-export-v1';
export function autoNames(store,incognito=true){
 if(!['lavka','ozon'].includes(store))throw Error('CONFIG_INVALID');
 if(typeof incognito!=='boolean'||!incognito&&store!=='ozon')throw Error('CONFIG_INVALID');
 const suffix=incognito?'':'normal.';
 return {key:`localcart.${store}.auto.${incognito?'incognito':'normal'}.v1`,
  alarm:`localcart-${store}-${incognito?'':'normal-'}cookie-export-v1`,
  session:`localcart.${store}.auto.${suffix}browser-session.v1`};
}
export function autoTabMatches(tab,store,incognito=true){
 if(typeof incognito!=='boolean'||tab?.incognito!==incognito||
  !matches(tab,store,{allowRegularOzon:!incognito,scope:'catalog',context:'home'}))return false;
 if(store==='lavka')return true;
 const u=new URL(tab.url);
 // Keep the selected Ozon tab on its home catalogue, away from SSO/account pages.
 return u.pathname==='/'&&!u.search&&!u.hash;
}
const PERIOD=30*60;
const CODES=new Set(['DISABLED','ENABLED','IMPORTED_UNVERIFIED','SESSION_SYNC_OUTCOME_UNKNOWN',
 'TAB_UNAVAILABLE','PERMISSION_DENIED','CAPTURE_FAILED','RESELECT_REQUIRED','CONFIG_INVALID','HOURLY_AUTO_ENABLED']);
const ACTIVE_QUEUE=new Set(['OPENING','CHECKING','CAPTURING','SENDING']);
const FIELDS=['version','session','enabled','tab_id','window_id','phase','code','next_at','captured_at','valid_until'];
const blank=session=>({version:1,session,enabled:false,tab_id:null,window_id:null,phase:'idle',code:'DISABLED',
 next_at:null,captured_at:null,valid_until:null});
function valid(s){
 return s&&Object.keys(s).length===FIELDS.length&&Object.keys(s).every(k=>FIELDS.includes(k))&&s.version===1&&
  typeof s.session==='string'&&/^[a-z0-9-]{1,64}$/i.test(s.session)&&typeof s.enabled==='boolean'&&
  ['idle','inflight','unknown'].includes(s.phase)&&CODES.has(s.code)&&
  [s.tab_id,s.window_id].every(x=>x===null||Number.isInteger(x)&&x>=0)&&
  [s.next_at,s.captured_at,s.valid_until].every(x=>x===null||Number.isFinite(x)&&x>0)&&
  (s.captured_at===null?s.valid_until===null:s.valid_until===s.captured_at+3600)&&
  (!s.enabled||s.tab_id!==null&&s.window_id!==null&&s.next_at!==null&&s.phase!=='unknown')&&
  (s.phase!=='unknown'||!s.enabled&&s.code==='SESSION_SYNC_OUTCOME_UNKNOWN');
}
const view=s=>({enabled:s.enabled,code:s.code,tab_id:s.tab_id,next_at:s.next_at,
 captured_at:s.captured_at,valid_until:s.valid_until,authenticated_verified:false});

export function createStoreAuto(api,store,{now=()=>Date.now()/1000,userAgent=globalThis.navigator?.userAgent,
 collectSnapshot=collect,sendSnapshot=send}={}){
 const incognito=api.extension?.inIncognitoContext;
 const {key:KEY,alarm:ALARM,session:SESSION}=autoNames(store,store==='ozon'&&incognito===false?false:true);
 let queue=Promise.resolve(),stopGeneration=0,runID=null,requestID=null,startedAt=null,stage='restore',trigger='restore';
 const trace=(s,event)=>recordTimerEvent(api.storage.local,{engine:'cookie_export',store,scope:'catalog',browser_source:incognito?'incognito':'profile',context_is_home:true,generation_id:s.session,...(runID?{run_id:runID}:{}),...(requestID?{request_id:requestID}:{}),trigger,stage,timestamp:Math.round(now()*1000),...event},{now:()=>Math.round(now()*1000)});
 const serial=f=>{const p=queue.then(f);queue=p.catch(()=>{});return p;};
 const privateContext=()=>{if(typeof incognito!=='boolean'||api.extension?.inIncognitoContext!==incognito||
  !incognito&&store!=='ozon')throw Error('INCOGNITO_REQUIRED');};
 const write=s=>api.storage.local.set({[KEY]:s});
 async function queueBlock(){
  try{
   // Both browser contexts write the same destinations; only current user intent owns them.
   const intent=await loadAutoIntent(api.storage.local);
   const runtimeKeys=intent.generation===null?[]:[autoStatusKey(intent.generation),autoPauseKey(intent.generation)];
   const raw=await api.storage.local.get([AUTO_KEY,JOURNAL,...runtimeKeys]);
   const snapshot=values=>({get:async keys=>Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,values[key]]))});
   const storage=snapshot(raw);
   const [config,rows]=await Promise.all([loadAutoIntent(storage),loadJournal(storage)]);
   // Defaults or a concurrent intent change cannot grant permission to the old timer.
   if(config.generation!==intent.generation||raw[AUTO_KEY]!==undefined&&
    JSON.stringify(raw[AUTO_KEY])!==JSON.stringify(config))return 'CONFIG_INVALID';
   for(const key of runtimeKeys){
    if(raw[key]===undefined)continue;
    // Validate status and pause independently: a valid pause can mask a corrupt status.
    const parsed=await loadAutoStatus(snapshot({[AUTO_KEY]:config,[key]:raw[key]}));
    if(JSON.stringify(raw[key])!==JSON.stringify(parsed))return 'CONFIG_INVALID';
   }
   const destination=`${store}/catalog/home`;
   if(rows.some(row=>keyOf(row)===destination&&['UNKNOWN_RESULT','IMPORTED_NOT_READY'].includes(row.code))||
    (raw[JOURNAL]?.rows??[]).some(row=>keyOf(row)===destination&&ACTIVE_QUEUE.has(row.code)))return 'HOURLY_AUTO_ENABLED';
   if(config.enabled){
    if(!config.jobs.length)return 'CONFIG_INVALID';
    if(config.jobs.flatMap(connectionTargets).some(target=>keyOf(target)===destination))return 'HOURLY_AUTO_ENABLED';
   }
   return null;
  }catch{return 'CONFIG_INVALID';}
 }
 async function session(){
  const current=(await api.storage.session.get(SESSION))[SESSION];
  if(typeof current==='string'&&/^[a-z0-9-]{1,64}$/i.test(current))return current;
  const id=crypto.randomUUID();await api.storage.session.set({[SESSION]:id});return id;
 }
 async function load(){
  privateContext();const id=await session();let s=(await api.storage.local.get(KEY))[KEY];
  if(s===undefined)return blank(id);
  if(!valid(s))throw Error('CONFIG_INVALID');
  // A previous dispatch may have reached the server even if this worker died.
  if(s.phase==='inflight'){
   s={...s,enabled:false,phase:'unknown',code:'SESSION_SYNC_OUTCOME_UNKNOWN',next_at:null};
   await write(s);await api.alarms.clear(ALARM);
   await trace(s,{event:'recovered',code:s.code,stage:'restore'});return s;
  }
  if(s.session!==id&&s.phase!=='unknown'){
   s={...blank(id),code:'RESELECT_REQUIRED'};await write(s);await api.alarms.clear(ALARM);
   await trace(s,{event:'paused',code:s.code,stage:'restore'});
  }
  return s;
 }
 async function stopped(s,code){
  s={...s,enabled:false,phase:code==='SESSION_SYNC_OUTCOME_UNKNOWN'?'unknown':'idle',code,next_at:null};
  await write(s);await api.alarms.clear(ALARM);
  await trace(s,{event:code==='DISABLED'?'disabled':'paused',code,finished_at:Math.round(now()*1000),...(startedAt!==null?{started_at:startedAt,duration_ms:Math.max(0,Math.round(now()*1000)-startedAt)}:{})});return view(s);
 }
 async function exportDue(s,generation=stopGeneration){
  if(generation!==stopGeneration)return stopped(s,'DISABLED');
  if(!s.enabled||s.phase==='unknown')return view(s);
  const blocked=await queueBlock();if(blocked)return stopped(s,blocked);
  if(now()<s.next_at)return view(s);
  runID=crypto.randomUUID();requestID=null;startedAt=Math.round(now()*1000);stage='preflight';
  await trace(s,{event:'started',code:'ENABLED',scheduled_at:Math.round(s.next_at*1000),started_at:startedAt,lag_ms:Math.max(0,startedAt-Math.round(s.next_at*1000))});
  let snapshot;
  try{
   const tab=await api.tabs.get(s.tab_id);
   if(!autoTabMatches(tab,store,incognito)||tab.windowId!==s.window_id)return stopped(s,'TAB_UNAVAILABLE');
   if(!await api.permissions.contains(permissions(store)))return stopped(s,'PERMISSION_DENIED');
   stage='capture';
   snapshot=await collectSnapshot(api,store,{context:'home',scope:'catalog',tabId:s.tab_id,
    accountConsent:false,ssoConsent:false,userAgent,...(!incognito?{allowRegularOzon:true}:{})});
   const current=await api.tabs.get(s.tab_id);
   if(current.url!==tab.url||current.windowId!==s.window_id||!autoTabMatches(current,store,incognito))return stopped(s,'TAB_UNAVAILABLE');
  }catch{return stopped(s,'CAPTURE_FAILED');}
  if(generation!==stopGeneration)return stopped(s,'DISABLED');
  // Durable uncertainty fence precedes the first effect-capable native call.
  s={...s,phase:'inflight',next_at:now()+PERIOD};await write(s);
  // disable may have arrived while persistence was awaiting the storage API.
  if(generation!==stopGeneration)return stopped(s,'DISABLED');
  try{
   const current=await api.tabs.get(s.tab_id);
   if(current.windowId!==s.window_id||!autoTabMatches(current,store,incognito))return stopped(s,'TAB_UNAVAILABLE');
  }catch{return stopped(s,'TAB_UNAVAILABLE');}
  // A claim can arrive while capture, fence persistence or tab validation is awaiting Chrome.
  const blockedBeforeSend=await queueBlock();if(blockedBeforeSend)return stopped(s,blockedBeforeSend);
  if(generation!==stopGeneration)return stopped(s,'DISABLED');
  stage='dispatch';
  let receipt;
  try{receipt=await sendSnapshot(api,snapshot,{onRequest:id=>{
   if(typeof id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)){
    requestID=id;void trace(s,{event:'started',stage:'dispatch',code:'SENDING'});
   }
  }});}catch{return stopped(s,'SESSION_SYNC_OUTCOME_UNKNOWN');}
  s={...s,phase:'idle',code:'IMPORTED_UNVERIFIED',captured_at:snapshot.captured_at,
   valid_until:snapshot.captured_at+3600};
  // Failure to persist after a native receipt retains the inflight fence.
  await write(s);
  try{await sessionState.save(api,sessionState.fromReceipt(snapshot,receipt,now()));}catch{/* Receipt remains authoritative. */}
  await trace(s,{event:'finished',stage:'receipt',code:'IMPORTED_UNVERIFIED',finished_at:Math.round(now()*1000),started_at:startedAt,duration_ms:Math.max(0,Math.round(now()*1000)-startedAt),scheduled_at:Math.round(s.next_at*1000)});
  return view(s);
 }
 return {
  status:()=>serial(async()=>view(await load())),
  tick:()=>serial(async()=>{trigger='alarm';stage='restore';runID=null;startedAt=null;return exportDue(await load());}),
  enable:tabId=>{const generation=stopGeneration;return serial(async()=>{
   trigger='user';stage='intent';runID=null;startedAt=null;
   if(!Number.isInteger(tabId)||tabId<0)throw Error('CONFIG_INVALID');
   let s=await load();
   if(s.phase==='unknown')throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');
   if(generation!==stopGeneration)return stopped(s,'DISABLED');
   const blocked=await queueBlock();if(blocked)throw Error(blocked);
   if(s.enabled&&s.tab_id===tabId)return view(s);
   const tab=await api.tabs.get(tabId);
   if(!autoTabMatches(tab,store,incognito))throw Error('TAB_UNAVAILABLE');
   if(!await api.permissions.contains(permissions(store)))throw Error('PERMISSION_DENIED');
   if(generation!==stopGeneration)return stopped(s,'DISABLED');
   s={...blank(await session()),enabled:true,tab_id:tab.id,window_id:tab.windowId,
    code:'ENABLED',next_at:now()};
   await write(s);await api.alarms.create(ALARM,{delayInMinutes:30,periodInMinutes:30});
   await trace(s,{event:'enabled',code:'ENABLED',scheduled_at:Math.round(s.next_at*1000)});
   return exportDue(s,generation);
  });},
  disable:()=>{
   // Set the stop intent synchronously; do not wait behind a pending capture.
   stopGeneration++;
   return serial(async()=>{
    trigger='user';stage='stop';runID=null;startedAt=null;
    const s=await load();return stopped(s,s.phase==='unknown'?'SESSION_SYNC_OUTCOME_UNKNOWN':'DISABLED');
   });
  },
  restore:()=>serial(async()=>{
   trigger='restore';stage='restore';runID=null;startedAt=null;
   const s=await load();
   if(s.enabled){
    const blocked=await queueBlock();if(blocked)return stopped(s,blocked);
    await api.alarms.create(ALARM,{when:Math.max(Date.now()+1000,s.next_at*1000),periodInMinutes:30});
    await trace(s,{event:'scheduled',stage:'schedule',code:s.code,scheduled_at:Math.round(s.next_at*1000)});
   }
   return view(s);
  })
 };
}

export function createLavkaAuto(api,options={}){return createStoreAuto(api,'lavka',options);}

export function registerStoreAuto(api,store,options={}){
 const incognito=api.extension?.inIncognitoContext;
 if(incognito!==true&&!(incognito===false&&store==='ozon'))return null;
 const {alarm:ALARM}=autoNames(store,incognito);
 const operations=['status','enable','disable'].map(action=>`${store}_auto_${action}`);
 const controller=createStoreAuto(api,store,options);
 const failure=(e,trigger)=>recordTimerEvent(api.storage.local,{engine:'cookie_export',event:'failed',trigger,stage:'restore',code:CODES.has(e?.message)?e.message:'CONFIG_INVALID',store,scope:'catalog',browser_source:incognito?'incognito':'profile',context_is_home:true});
 api.runtime.onMessage.addListener((message,sender,respond)=>{
  if(sender.id!==api.runtime.id||!message||!operations.includes(message.operation))return;
  const fields=message.operation===`${store}_auto_enable`?'operation,tabId':'operation';
  if(Object.keys(message).sort().join(',')!==fields){respond({error:'CONFIG_INVALID'});return;}
  const p=message.operation===`${store}_auto_enable`?controller.enable(message.tabId):
   message.operation===`${store}_auto_disable`?controller.disable():controller.status();
  p.then(respond).catch(e=>respond({error:CODES.has(e?.message)?e.message:'CONFIG_INVALID'}));return true;
 });
 api.alarms.onAlarm.addListener(alarm=>{if(alarm.name===ALARM)controller.tick().catch(e=>failure(e,'alarm'));});
 controller.restore().catch(e=>failure(e,'restore'));
 return controller;
}

export function registerLavkaAuto(api,options={}){return registerStoreAuto(api,'lavka',options);}
