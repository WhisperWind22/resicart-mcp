import {recordTimerEvent} from './timer-diagnostics.mjs';
import {jsonEqual} from './json-equal.mjs';
/** User intent is immutable to workers; each generation owns separate runtime metadata. */
import {CONNECTIONS,JOURNAL,connections,connectionTargets,keyOf,requestedPermissions,loadConnections,loadJournal,TEXT} from './oneclick.mjs';
import {PREFERENCES,loadBrowserSource} from './oneclick-config.mjs';
import {LEGACY_KEYS as LEGACY,legacyAcknowledged} from './oneclick-legacy.mjs';
export const AUTO_KEY='localcart.oneclick.auto.v1';
export const AUTO_STATUS='localcart.oneclick.auto.status.v1';
export const AUTO_TICKET='localcart.oneclick.auto.ticket.v1';
export const ALARM='localcart.oneclick.auto.hourly';
export const PERIOD_MS=30*60000;
export const LOCK_RETRY_MS=20000;
export const PAGE_RETRY_MS=20000;
export const autoPageRetryKey=generation=>`localcart.oneclick.auto.page-retry.v1.${generation}`;
export const autoRetryKey=generation=>`localcart.oneclick.auto.retry.v1.${generation}`;
const LOCK_RETRY_LIMIT=2,LOCK_RETRY_CAUSE='ADDRESS_STATE_LOCK_TIMEOUT';
export const autoStatusKey=generation=>`${AUTO_STATUS}.${generation}`;
export const autoPauseKey=generation=>`${autoStatusKey(generation)}.paused`;
export const autoTicketKey=generation=>`${AUTO_TICKET}.${generation}`;
export const autoTargetsKey=generation=>`${autoStatusKey(generation)}.targets`;
const TTL=120000,RUN_TTL=45*60000,UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const CODES=new Set([...Object.keys(TEXT),'DISABLED','SCHEDULED','DEGRADED','RETRY_SCHEDULED','STARTING','RUNNING','SKIPPED_BUSY','CONFIG_CHANGED','CONFIG_INVALID','INTERRUPTED','LEGACY_AUTO_ENABLED']);
const ENABLED=new Set(['SCHEDULED','DEGRADED','RETRY_SCHEDULED','STARTING','RUNNING','SKIPPED_BUSY']);
const ACTIVE=new Set(['OPENING','CHECKING','CAPTURING','SENDING']);
const pending=new WeakMap();
const serial=(storage,fn)=>{const p=(pending.get(storage)??Promise.resolve()).then(fn,fn);pending.set(storage,p.catch(()=>{}));return p;};
const fields=(r,names)=>!!r&&typeof r==='object'&&!Array.isArray(r)&&Object.keys(r).sort().join(',')===names.split(',').sort().join(',');
const date=v=>v===null||Number.isFinite(v)&&v>=0;
const uuid=v=>typeof v==='string'&&UUID.test(v);
const canonical=value=>connections(value).map(r=>({store:r.store,scope:r.scope,context:r.context,accountConsent:r.accountConsent,ssoConsent:r.ssoConsent,...(r.sharedSession?{sharedSession:true,catalogContext:r.catalogContext??'home'}:{})}));
const equal=jsonEqual;
const defaults=()=>({version:1,enabled:false,generation:null,jobs:[],browserSource:'profile',nextAt:null});
const statusDefault=()=>({version:1,generation:null,code:'DISABLED',nextAt:null,lastAt:null,nonce:null,until:null});
function config(r){
 try{
  if(!fields(r,'version,enabled,generation,jobs,browserSource,nextAt')||r.version!==1||typeof r.enabled!=='boolean'||!(r.generation===null||uuid(r.generation))||!['profile','incognito'].includes(r.browserSource)||!date(r.nextAt))return null;
  const jobs=canonical(r.jobs);
  if(!equal(jobs,r.jobs)||r.enabled&&(!jobs.length||!uuid(r.generation)||r.nextAt===null)||!r.enabled&&r.nextAt!==null)return null;
  return {...r,jobs};
 }catch{return null;}
}
function status(r){return fields(r,'version,generation,code,nextAt,lastAt,nonce,until')&&r.version===1&&(r.generation===null||uuid(r.generation))&&CODES.has(r.code)&&date(r.nextAt)&&date(r.lastAt)&&(r.nonce===null||uuid(r.nonce))&&date(r.until)?{...r}:null;}
function ticket(r){try{return fields(r,'version,generation,nonce,jobs,browserSource,createdAt,until')&&r.version===1&&uuid(r.generation)&&uuid(r.nonce)&&['profile','incognito'].includes(r.browserSource)&&Number.isFinite(r.createdAt)&&r.createdAt>=0&&Number.isFinite(r.until)&&r.until-r.createdAt===TTL&&equal(canonical(r.jobs),r.jobs)?r:null;}catch{return null;}}
export async function loadAutoIntent(storage){return config((await storage.get(AUTO_KEY))[AUTO_KEY])??defaults();}
async function readStatus(storage,c){
 if(c.generation===null)return statusDefault();
 const key=autoStatusKey(c.generation),stop=autoPauseKey(c.generation);
 const raw=await storage.get([key,stop]);
 const paused=raw[stop]!==undefined,value=paused?raw[stop]:raw[key],parsed=status(value);
 if(parsed?.generation===c.generation&&(!paused||!ENABLED.has(parsed.code)))return parsed;
 return {...statusDefault(),generation:c.generation,code:c.enabled?'CONFIG_INVALID':'DISABLED'};
}
export async function loadAutoStatus(storage){return readStatus(storage,await loadAutoIntent(storage));}
export async function loadAutoRefresh(storage){
 const c=await loadAutoIntent(storage);
 if(!c.enabled)return c;
 const st=await readStatus(storage,c);
 return ENABLED.has(st.code)?{...c,nextAt:st.nextAt??c.nextAt}:{...c,enabled:false,nextAt:null};
}
const targetPauseKey=(generation,index)=>`${autoTargetsKey(generation)}.${index}`;
async function activeJobs(storage,c){
 const marker=(await storage.get(autoTargetsKey(c.generation)))[autoTargetsKey(c.generation)];
 if(!fields(marker,'version,generation,paused')||marker.version!==1||marker.generation!==c.generation||!Array.isArray(marker.paused)||marker.paused.length)throw Error('CONFIG_INVALID');
 const result=[];
 for(let i=0;i<c.jobs.length;i++){
  const key=targetPauseKey(c.generation,i),v=(await storage.get(key))[key];
  if(v===undefined){result.push(c.jobs[i]);continue;}
  if(!fields(v,'version,generation,index')||v.version!==1||v.generation!==c.generation||v.index!==i)throw Error('CONFIG_INVALID');
 }
 return result;
}
export async function loadAutoPausedTargets(storage){
 const c=await loadAutoIntent(storage);
 if(!c.enabled)return [];
 const active=await activeJobs(storage,c);
 if(!equal(await loadAutoIntent(storage),c))throw Error('CONFIG_CHANGED');
 return c.jobs.filter(j=>!active.some(a=>equal(a,j))).map(j=>j.store);
}
function pauseWrites(c,jobs){
 const writes={};
 for(const j of jobs){const i=c.jobs.findIndex(x=>equal(x,j));if(i<0)throw Error('CONFIG_INVALID');writes[targetPauseKey(c.generation,i)]={version:1,generation:c.generation,index:i};}
 return writes;
}
async function saved(storage,c){return equal(canonical(await loadConnections(storage)),c.jobs)&&(await loadBrowserSource(storage))===c.browserSource;}
const clock=o=>typeof o.now==='function'?o.now():o.now??Date.now();
const codeOf=e=>CODES.has(e?.message)?e.message:'FAILED';
async function current(storage,c){const latest=await loadAutoRefresh(storage);return latest.enabled&&latest.generation===c.generation&&equal(latest.jobs,c.jobs)&&latest.browserSource===c.browserSource;}
async function writeStatus(storage,st,{paused=false,extra={}}={}){
 // A late successful completion cannot erase a pause or another generation's state.
 await storage.set({...extra,[autoStatusKey(st.generation)]:st,...(paused?{[autoPauseKey(st.generation)]:st}:{})});
}
const trace=(storage,c,event)=>recordTimerEvent(storage,{engine:'oneclick',store:c.jobs?.length===1?c.jobs[0].store:'all',scope:new Set(c.jobs?.map(j=>j.scope)).size===1?c.jobs[0].scope:'mixed',browser_source:c.browserSource,generation_id:c.generation,context_is_home:c.jobs?.every(j=>j.context==='home'),...event},{now:()=>event.timestamp??Date.now()});
async function pause(api,c,code,now,detail={}){return serial(api.storage.local,async()=>{
 const s=api.storage.local;if(!await current(s,c))return false;
 await writeStatus(s,{version:1,generation:c.generation,code:CODES.has(code)?code:'FAILED',nextAt:null,lastAt:now,nonce:null,until:null},{paused:true});
 await s.remove(autoTicketKey(c.generation));
 await trace(s,c,{event:'paused',trigger:'restore',stage:'preflight',code:CODES.has(code)?code:'FAILED',finished_at:now,...detail});return true;
});}
export async function setAutoRefresh(api,enabled,options={}){
 return serial(api.storage.local,async()=>{
  const s=api.storage.local,now=clock(options),prior=await loadAutoIntent(s);
  if(typeof enabled!=='boolean'||!Number.isFinite(now)||now<0)throw Error('CONFIG_INVALID');
  const c=enabled?{version:1,enabled:true,generation:crypto.randomUUID(),jobs:canonical(options.jobs),browserSource:options.browserSource,nextAt:now+PERIOD_MS}:{...prior,enabled:false,generation:crypto.randomUUID(),nextAt:null};
  if(enabled&&(!c.jobs.length||!['profile','incognito'].includes(c.browserSource)||!await saved(s,c)))throw Error('CONFIG_CHANGED');
  const st={version:1,generation:c.generation,code:enabled?'SCHEDULED':'DISABLED',nextAt:c.nextAt,lastAt:null,nonce:null,until:null};
  // Only this explicit user action can change intent. Runners never write AUTO_KEY.
  await s.set({[AUTO_KEY]:c,[autoStatusKey(c.generation)]:st,...(enabled?{[autoTargetsKey(c.generation)]:{version:1,generation:c.generation,paused:[]},[autoRetryKey(c.generation)]:{version:1,generation:c.generation,count:0,last_run_id:null},[autoPageRetryKey(c.generation)]:{version:1,generation:c.generation,count:0,last_run_id:null}}:{})});
  if(prior.generation)await s.remove([autoStatusKey(prior.generation),autoPauseKey(prior.generation),autoTicketKey(prior.generation),autoTargetsKey(prior.generation)]);
  await trace(s,c,{event:enabled?'enabled':'disabled',trigger:'user',stage:'intent',code:st.code,timestamp:now,...(enabled?{scheduled_at:c.nextAt}:{})});
  // The normal worker is the sole alarm writer; storage events wake it in split mode.
  return c;
 });
}
async function tokenState(api,t,stages){
 const s=api.storage.local,c=await loadAutoRefresh(s),st=await readStatus(s,c);
 if(!ticket(t)||!c.enabled||c.generation!==t.generation||!equal(await activeJobs(s,c),t.jobs)||c.browserSource!==t.browserSource||api.extension?.inIncognitoContext!==(t.browserSource==='incognito')||st.generation!==t.generation||st.nonce!==t.nonce||!stages.includes(st.code)||!await saved(s,c))return null;
 return {c,st};
}
export async function consumeAutoTicket(api,nonce,jobs,browserSource,options={}){
 return serial(api.storage.local,async()=>{
  const s=api.storage.local,c=await loadAutoIntent(s),key=autoTicketKey(c.generation);
  const t=ticket((await s.get(key))[key]),now=clock(options);
  try{
   if(!t||!uuid(nonce)||t.nonce!==nonce||t.until<now||t.createdAt>now||t.browserSource!==browserSource||!equal(c.jobs,canonical(jobs))||!await tokenState(api,t,['STARTING']))return false;
   await s.remove(key);return structuredClone(t);
  }catch{return false;}
 });
}
export async function markAutoRunning(api,token,options={}){
 return serial(api.storage.local,async()=>{try{
  const state=await tokenState(api,token,['STARTING']),now=clock(options);
  const key=autoTicketKey(token.generation);
  if(!state||token.until<now||(await api.storage.local.get(key))[key])return false;
  await writeStatus(api.storage.local,{...state.st,code:'RUNNING',until:now+RUN_TTL});
  await trace(api.storage.local,state.c,{event:'started',trigger:'receipt',stage:'capture',code:'RUNNING',run_id:token.nonce,started_at:token.createdAt,timestamp:now});return true;
 }catch{return false;}});
}
function retryBudget(value,generation){
 return fields(value,'version,generation,count,last_run_id')&&value.version===1&&value.generation===generation&&
  Number.isInteger(value.count)&&value.count>=0&&value.count<=LOCK_RETRY_LIMIT&&
  (value.count===0?value.last_run_id===null:uuid(value.last_run_id))?value:null;
}
async function lockRetry(api,c,state,token,now,queueRunId,page=false){
 if(!uuid(queueRunId))return null;
 const s=api.storage.local,raw=(await s.get(JOURNAL))[JOURNAL];
 await loadJournal({get:async()=>({[JOURNAL]:raw})});
 if(!raw?.rows?.length||raw.rows.some(r=>ACTIVE.has(r.code)||['UNKNOWN_RESULT','IMPORTED_NOT_READY','NEEDS_USER'].includes(r.code)))return null;
 const keys=new Set(c.jobs.flatMap(connectionTargets).map(keyOf)),rows=raw.rows.filter(r=>keys.has(keyOf(r)));
 const rejected=row=>page?row.code==='TAB_TIMEOUT'&&row.imported===false&&!row.error_code:row.code==='IMPORT_REJECTED'&&row.imported===false&&row.error_code===LOCK_RETRY_CAUSE;
 if(rows.length!==keys.size||!rows.some(rejected)||
  !rows.every(r=>r.browser_source===c.browserSource&&r.run_id===queueRunId&&
   Number.isFinite(r.updated_at)&&r.updated_at>=state.st.lastAt&&r.updated_at<=now&&
   (r.code==='IMPORTED_UNVERIFIED'&&r.imported===true||rejected(r))))return null;
 const key=(page?autoPageRetryKey:autoRetryKey)(c.generation),budget=retryBudget((await s.get(key))[key],c.generation);
 // Only explicit user enable creates a budget. Restores, old generations and
 // successful cycles cannot grant more retries; no snapshot/request is retained.
 if(!budget||budget.count>=LOCK_RETRY_LIMIT||budget.last_run_id===token.nonce)return null;
 const latest=await tokenState(api,token,['STARTING','RUNNING']);
 if(!latest||!equal(latest.st,state.st)||!equal((await s.get(JOURNAL))[JOURNAL],raw)||!equal((await s.get(key))[key],budget))return null;
 return {key,value:{...budget,count:budget.count+1,last_run_id:token.nonce}};
}
// Only this observed prewrite refusal is safe for another normal-period capture.
// Unknown outcomes and other refusal codes retain their existing pause policy.
async function knownDestinationRejection(api,c,state,token,now,queueRunId){
 if(!uuid(queueRunId))return false;
 const s=api.storage.local,raw=(await s.get(JOURNAL))[JOURNAL];
 await loadJournal({get:async()=>({[JOURNAL]:raw})});
 if(!raw?.rows?.length||raw.rows.some(r=>ACTIVE.has(r.code)||['UNKNOWN_RESULT','IMPORTED_NOT_READY','NEEDS_USER'].includes(r.code)))return false;
 const keys=new Set(token.jobs.flatMap(connectionTargets).map(keyOf)),rows=raw.rows.filter(r=>keys.has(keyOf(r)));
 const rejected=r=>r.store==='wildberries'&&r.scope==='catalog'&&r.code==='IMPORT_REJECTED'&&r.imported===false&&r.error_code==='WB_DESTINATION_CHANGED';
 if(rows.length!==keys.size||!rows.some(rejected)||!rows.every(r=>
  r.run_id===queueRunId&&r.browser_source===c.browserSource&&Number.isFinite(r.updated_at)&&r.updated_at>=state.st.lastAt&&r.updated_at<=now&&
  (r.code==='IMPORTED_UNVERIFIED'&&r.imported===true||rejected(r))))return false;
 const latest=await tokenState(api,token,['STARTING','RUNNING']);
 return Boolean(latest&&equal(latest.st,state.st)&&equal((await s.get(JOURNAL))[JOURNAL],raw));
}
export async function finishAutoRefresh(api,token,{code,success,busy=false,queueRunId=null,...options}={}){
 return serial(api.storage.local,async()=>{try{
  const state=await tokenState(api,token,busy?['STARTING']:['STARTING','RUNNING']);if(!state)return false;
  const {c}=state,now=clock(options);
  const contention=code==='IMPORT_REJECTED'&&success===false&&!busy?await lockRetry(api,c,state,token,now,queueRunId):null;
  const pageRetry=code==='TAB_TIMEOUT'&&success===false&&!busy?await lockRetry(api,c,state,token,now,queueRunId,true):null;
  const retry=contention??pageRetry;
  const degraded=code==='IMPORT_REJECTED'&&success===false&&!busy&&!retry?await knownDestinationRejection(api,c,state,token,now,queueRunId):false;
  let isolated=null;
  if(!success&&!busy&&!retry&&!degraded&&uuid(queueRunId)){
   const s=api.storage.local,raw=(await s.get(JOURNAL))[JOURNAL];
   await loadJournal({get:async()=>({[JOURNAL]:raw})});
   const all=token.jobs.flatMap(connectionTargets).map(keyOf),rows=(raw?.rows??[]).filter(r=>all.includes(keyOf(r)));
   const valid=rows.length===all.length&&rows.every(r=>r.run_id===queueRunId&&r.browser_source===c.browserSource&&Number.isFinite(r.updated_at)&&r.updated_at>=state.st.lastAt&&r.updated_at<=now&&!ACTIVE.has(r.code));
   if(valid){
    const failed=token.jobs.filter(j=>connectionTargets(j).some(t=>{const r=rows.find(x=>keyOf(x)===keyOf(t));return !r||r.code!=='IMPORTED_UNVERIFIED'||r.imported!==true;}));
    if(failed.length&&failed.length<token.jobs.length&&failed.every(j=>connectionTargets(j).some(t=>['UNKNOWN_RESULT','NEEDS_USER','IMPORTED_NOT_READY','WB_HTTP_BLOCKED','LENTA_HTTP_BLOCKED'].includes(rows.find(x=>keyOf(x)===keyOf(t))?.code)))){
     await activeJobs(s,c);
     if(equal((await s.get(JOURNAL))[JOURNAL],raw))isolated=pauseWrites(c,failed);
    }
   }
  }
  const enabled=success===true||busy===true||Boolean(retry)||Boolean(isolated)||degraded;
  const nextAt=retry?now+(pageRetry?PAGE_RETRY_MS:LOCK_RETRY_MS):enabled?(c.nextAt>now?c.nextAt:now+PERIOD_MS):null;
  await writeStatus(api.storage.local,{version:1,generation:c.generation,code:busy?'SKIPPED_BUSY':degraded?'DEGRADED':success||isolated?'SCHEDULED':retry?'RETRY_SCHEDULED':CODES.has(code)?code:'FAILED',nextAt,lastAt:now,nonce:null,until:null},{paused:!enabled,extra:retry?{[retry.key]:retry.value}:isolated?isolated:{}});
  await api.storage.local.remove(autoTicketKey(c.generation));
  await trace(api.storage.local,c,{event:enabled?'finished':'paused',trigger:'receipt',stage:'finalize',code:busy?'SKIPPED_BUSY':degraded?'DEGRADED':success||isolated?'SCHEDULED':retry?'RETRY_SCHEDULED':CODES.has(code)?code:'FAILED',...(degraded?{cause_code:'WB_DESTINATION_CHANGED'}:retry?{cause_code:pageRetry?'TAB_TIMEOUT':LOCK_RETRY_CAUSE}:{}),run_id:token.nonce,started_at:token.createdAt,finished_at:now,duration_ms:Math.max(0,now-token.createdAt),...(enabled?{scheduled_at:nextAt}:{}),timestamp:now});
  return true;
 }catch{return false;}});
}
async function isolateKnownRows(api,c){
 return serial(api.storage.local,async()=>{
  const s=api.storage.local;if(!await current(s,c)||!await saved(s,c))return false;
  const jobs=await activeJobs(s,c),raw=(await s.get(JOURNAL))[JOURNAL];
  await loadJournal({get:async()=>({[JOURNAL]:raw})});
  const rows=raw?.rows??[];
  if(rows.some(r=>ACTIVE.has(r.code)))return false;
  const blocked=jobs.filter(j=>connectionTargets(j).some(t=>rows.some(r=>keyOf(r)===keyOf(t)&&['UNKNOWN_RESULT','NEEDS_USER','IMPORTED_NOT_READY','WB_HTTP_BLOCKED','LENTA_HTTP_BLOCKED'].includes(r.code))));
  if(!blocked.length||blocked.length===jobs.length)return false;
  if(!equal((await s.get(JOURNAL))[JOURNAL],raw)||!await current(s,c))return false;
  await s.set(pauseWrites(c,blocked));return true;
 });
}
async function preflight(api,c,now,jobs=c.jobs,journal){
 const s=api.storage.local;if(!await saved(s,c))return 'CONFIG_CHANGED';
 if(!api.permissions?.contains||!await api.permissions.contains(requestedPermissions(jobs)))return 'PERMISSION_DENIED';
 if(jobs.some(j=>j.store==='wildberries')&&!await api.permissions.contains({permissions:['debugger']}))return 'PERMISSION_DENIED';
 if(c.browserSource==='incognito'&&!await new Promise(resolve=>{try{api.extension.isAllowedIncognitoAccess(resolve);}catch{resolve(false);}}))return 'INCOGNITO_REQUIRED';
 const keys=new Set(jobs.flatMap(connectionTargets).map(keyOf)),raw=journal??(await s.get(JOURNAL))[JOURNAL];
 await loadJournal({get:async()=>({[JOURNAL]:raw})});
 const rows=(raw?.rows??[]).filter(r=>keys.has(keyOf(r)));
 if(rows.some(r=>r.code==='UNKNOWN_RESULT'))return 'UNKNOWN_RESULT';
 if(rows.some(r=>r.code==='NEEDS_USER'))return 'NEEDS_USER';
 if(rows.some(r=>r.code==='IMPORTED_NOT_READY'))return 'IMPORTED_NOT_READY';
 const active=(raw?.rows??[]).filter(r=>ACTIVE.has(r.code));
 const stale=active.filter(r=>!Number.isFinite(r.updated_at)||r.updated_at>now+30000||now-r.updated_at>=TTL);
 if(stale.some(r=>r.code==='SENDING'))return 'UNKNOWN_RESULT';
 if(stale.length)return 'INTERRUPTED';
 if(active.length)return 'SKIPPED_BUSY';
 for(const [index,key] of LEGACY.entries()){
  const old=(await s.get(key))[key],store=key.includes('.ozon.')?'ozon':'lavka';
  if(!keys.has(`${store}/catalog/home`)||!old)continue;
  if(old.enabled||old.phase==='inflight')return 'LEGACY_AUTO_ENABLED';
  if((old.phase==='unknown'||old.code==='SESSION_SYNC_OUTCOME_UNKNOWN')&&!await legacyAcknowledged(s,index,old,rows))return 'UNKNOWN_RESULT';
 }
 return null;
}
// Only the real profile startup event proves the old browser lifecycle ended.
// The shared queue lock additionally excludes a newly opened manual runner.
async function recoverColdStart(api,options,launchedNonce,candidate){
 const locks=Object.hasOwn(options,'locks')?options.locks:globalThis.navigator?.locks;
 if(!locks?.request)return false;
 return locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
  if(!lock)return false;
  return serial(api.storage.local,async()=>{
   const s=api.storage.local,c=await loadAutoIntent(s),now=clock(options);
   if(!c.enabled||c.browserSource!=='profile'||!await saved(s,c))return false;
   const st=await readStatus(s,c),pauseKey=autoPauseKey(c.generation),pauseValue=(await s.get(pauseKey))[pauseKey];
   if(!['SCHEDULED','STARTING','RUNNING','INTERRUPTED'].includes(st.code)||st.nonce&&st.nonce===launchedNonce||
    st.code==='INTERRUPTED'&&(!candidate||!equal(candidate.intent,c)||!equal(candidate.pause,st))||
    pauseValue!==undefined&&(st.code!=='INTERRUPTED'||!equal(status(pauseValue),st)))return false;
   const raw=(await s.get(JOURNAL))[JOURNAL];
   await loadJournal({get:async()=>({[JOURNAL]:raw})});
   const jobs=await activeJobs(s,c),keys=new Set(jobs.flatMap(connectionTargets).map(keyOf)),rows=raw?.rows??[];
   if(!jobs.length||rows.some(r=>['SENDING','UNKNOWN_RESULT','IMPORTED_NOT_READY','NEEDS_USER'].includes(r.code)))return false;
   if(!raw||[...keys].some(key=>!rows.some(r=>keyOf(r)===key)))return false;
   const interrupted=rows.filter(r=>ACTIVE.has(r.code));
   if(interrupted.some(r=>r.browser_source!=='profile'||!keys.has(keyOf(r))||!uuid(r.run_id)||
    !Number.isFinite(r.updated_at)||r.updated_at<0||r.updated_at>now))return false;
   if(st.code==='SCHEDULED'&&!interrupted.length)return false;
   const nextRaw={version:1,rows:rows.map(r=>ACTIVE.has(r.code)?{...r,code:'CANCELLED',imported:false}:r)};
   if(await preflight(api,c,now,jobs,nextRaw))return false;
   // Recheck the exact evidence after asynchronous permission/legacy probes.
   if(!equal(await loadAutoIntent(s),c)||!await saved(s,c)||!equal(await readStatus(s,c),st)||
    !equal((await s.get(JOURNAL))[JOURNAL],raw)||!equal((await s.get(pauseKey))[pauseKey],pauseValue))return false;
   const nextAt=Math.max(now,c.nextAt),auditKey=`${autoStatusKey(c.generation)}.startup.${crypto.randomUUID()}`;
   await s.set({[auditKey]:{version:1,generation:c.generation,recoveredAt:now,status:st,interrupted:candidate?.previous??null,pause:pauseValue??null,
     cancelled:interrupted.map(r=>({store:r.store,scope:r.scope,context:r.context,run_id:r.run_id,code:r.code,updated_at:r.updated_at}))},
    ...(raw===undefined?{}:{[JOURNAL]:nextRaw}),
    [autoStatusKey(c.generation)]:{version:1,generation:c.generation,code:'SCHEDULED',nextAt,lastAt:now,nonce:null,until:null}});
   // The original interruption is archived before removing its sticky marker.
   if(!equal(await loadAutoIntent(s),c))return false;
   await s.remove([pauseKey,autoTicketKey(c.generation)]);
   await trace(s,c,{event:'scheduled',trigger:'startup',stage:'restore',code:'SCHEDULED',scheduled_at:nextAt,timestamp:now});
   return true;
  });
 });
}
export function createAutoRefresh(api,options={}){
 let chain=Promise.resolve(),launchedNonce=null,startupCandidate=null;
 const s=api.storage.local,normal=api.extension?.inIncognitoContext===false;
 const enqueue=fn=>{const p=chain.then(fn,fn);chain=p.catch(()=>{});return p;};
 const arm=async when=>api.alarms?.create(ALARM,{when});
 async function run({startup=false,coldStart=false,trigger=startup?'startup':'restore'}={}){
  if(!normal)return false;
  if(coldStart)await recoverColdStart(api,options,launchedNonce,startupCandidate);
  const c=await loadAutoRefresh(s),st=await loadAutoStatus(s),now=clock(options);
  if(!c.enabled){await api.alarms?.clear(ALARM);return false;}
  let stage='preflight',runID=st.nonce;
  const halt=async code=>{
   const published=await pause(api,c,code,now,{trigger,stage,...(runID?{run_id:runID}:{}),timestamp:now});
   if(published&&code==='INTERRUPTED')startupCandidate={intent:await loadAutoIntent(s),previous:st,pause:await readStatus(s,c)};
   return published;
  };
  try{
   if(!await saved(s,c))return halt('CONFIG_CHANGED');
   if(st.generation!==c.generation)return halt('CONFIG_INVALID');
   if(['STARTING','RUNNING'].includes(st.code)){
    if(startup&&st.nonce!==launchedNonce||!st.nonce||st.until===null||st.until<=now)return halt('INTERRUPTED');
    await arm(st.until);return false;
   }
   await isolateKnownRows(api,c);
   const jobs=await activeJobs(s,c);
   if(!jobs.length)return halt('FAILED');
   const reason=await preflight(api,c,now,jobs);
   if(reason&&reason!=='SKIPPED_BUSY')return halt(reason);
   if(c.nextAt>now){await arm(c.nextAt);return false;}
   const t={version:1,generation:c.generation,nonce:crypto.randomUUID(),jobs,browserSource:c.browserSource,createdAt:now,until:now+TTL};
   const nextAt=now+PERIOD_MS;
   const started=await serial(s,async()=>{
    if(!await current(s,c)||!await saved(s,c)||!equal(await activeJobs(s,c),jobs))return false;
    await s.set({[autoStatusKey(c.generation)]:{version:1,generation:c.generation,code:reason?'SKIPPED_BUSY':'STARTING',nextAt,lastAt:now,nonce:reason?null:t.nonce,until:reason?null:t.until},...(!reason?{[autoTicketKey(c.generation)]:t}:{})});
    return true;
   });
   if(!started)return false;
   runID=t.nonce;
   await trace(s,c,{event:reason?'skipped':'started',trigger,stage:'preflight',code:reason??'STARTING',run_id:t.nonce,scheduled_at:c.nextAt,started_at:now,lag_ms:Math.max(0,now-c.nextAt),timestamp:now});
   if(!reason)launchedNonce=t.nonce;
   stage='schedule';
   await arm(reason?nextAt:t.until);
   if(reason||!await current(s,c))return false;
   stage='launch';
   await api.windows.create({url:api.runtime.getURL(`connect.html#auto-${t.nonce}`),incognito:c.browserSource==='incognito',focused:false});
   return true;
  }catch(e){await halt(codeOf(e));return false;}
 }
 return {restore:opts=>enqueue(()=>run(opts)),tick:()=>enqueue(()=>run({trigger:'alarm'}))};
}
export function registerAutoRefresh(api,options={}){
 const controller=createAutoRefresh(api,options);
 if(api.extension?.inIncognitoContext!==false)return controller;
 const failure=(e,trigger)=>recordTimerEvent(api.storage.local,{engine:'oneclick',event:'failed',trigger,stage:'restore',code:codeOf(e),store:'all',scope:'mixed',browser_source:'profile'});
 const restore=(opts={})=>controller.restore(opts).catch(e=>failure(e,opts.trigger??(opts.startup?'startup':'restore')));
 api.alarms?.onAlarm?.addListener(a=>{if(a.name===ALARM)controller.tick().catch(e=>failure(e,'alarm'));});
 api.runtime?.onStartup?.addListener(()=>restore({startup:true,coldStart:true}));
 api.runtime?.onInstalled?.addListener(()=>restore({startup:true}));
 api.storage?.onChanged?.addListener((changes,area)=>{
  if(area==='local'&&(Object.keys(changes).some(k=>k.startsWith(AUTO_STATUS+'.'))||[AUTO_KEY,CONNECTIONS,JOURNAL,PREFERENCES,...LEGACY].some(k=>Object.hasOwn(changes,k))))return restore({trigger:'storage'});
 });
 controller.ready=restore();return controller;
}
