/** Separate append keys prevent independent extension contexts overwriting history. */
import {STORES} from './stores.mjs';
import {safeImportCode} from './native-bridge.mjs';
export const TIMER_PREFIX='localcart.timer.event.v1.';
export const TIMER_RETENTION='localcart.timer.retention.v1';
export const MAX_TIMER_EVENTS=2000;
export const TIMER_RETENTION_MS=30*86400000;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ENGINES=new Set(['oneclick','cookie_export','browser_catalog']);
const EVENTS=new Set(['enabled','disabled','scheduled','started','finished','paused','skipped','recovered','failed']);
const TRIGGERS=new Set(['user','alarm','restore','startup','storage','receipt']);
const STAGES=new Set(['intent','schedule','preflight','launch','capture','dispatch','receipt','finalize','restore',
 'stop','tab','before_reload','reload','navigation','freshness']);
const CODES=new Set(('OPENING CHECKING CAPTURING SENDING IMPORTED_UNVERIFIED NEEDS_USER TAB_TIMEOUT '+
 'WB_HTTP_BLOCKED WB_CAPTURE_TIMEOUT WB_HEADERS_NOT_EXPOSED WB_DEBUGGER_UNAVAILABLE TAB_CHANGED '+
 'COOKIES_MISSING_OR_TOO_MANY PERMISSION_DENIED INCOGNITO_REQUIRED PROFILE_REQUIRED BROWSER_SOURCE_INVALID '+
 'SHARED_SOURCE_CHANGED JOURNAL_INVALID JOURNAL_FULL UNKNOWN_RESULT IMPORT_REJECTED IMPORTED_NOT_READY '+
 'CANCELLED FAILED COURIER_ADDRESS_UNVERIFIED DISABLED SCHEDULED DEGRADED RETRY_SCHEDULED STARTING RUNNING '+
 'SKIPPED_BUSY CONFIG_CHANGED CONFIG_INVALID INTERRUPTED LEGACY_AUTO_ENABLED ENABLED '+
 'SESSION_SYNC_OUTCOME_UNKNOWN TAB_UNAVAILABLE CAPTURE_FAILED RESELECT_REQUIRED HOURLY_AUTO_ENABLED '+
 'IMPORTED FENCE_CLEAR STOPPED CHALLENGE_REQUIRED BROWSER_CATALOG_CHECK_PENDING BROWSER_CATALOG_DOCUMENT_CHANGED BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED '+
 'BROWSER_CATALOG_CLOCK_INVALID BROWSER_CATALOG_RELOAD_TIMEOUT BROWSER_CATALOG_SEARCH_PAGE_REQUIRED '+
 'BROWSER_CATALOG_PRODUCTS_MISSING BROWSER_CATALOG_LAYOUT_UNSUPPORTED BROWSER_CATALOG_CAPTURE_FAILED '+
 'BROWSER_CATALOG_QUERY_INVALID BROWSER_CATALOG_QUERY_MISMATCH NATIVE_TIMEOUT BROWSER_CATALOG_REFRESH_FAILED '+
 'NATIVE_HELPER_UNAVAILABLE NATIVE_RECEIPT_INVALID UNCLASSIFIED BROWSER_CATALOG_FENCE_PENDING BROWSER_CATALOG_FENCE_UNAVAILABLE '+
 'LENTA_SEARCH_INPUT_UNAVAILABLE LENTA_CAPTURE_TIMEOUT LENTA_HEADERS_NOT_EXPOSED LENTA_HTTP_BLOCKED '+
 'LENTA_DEBUGGER_UNAVAILABLE LENTA_RESPONSE_INVALID').split(' '));
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const number=(x,max=8640000000000000)=>Number.isSafeInteger(x)&&x>=0&&x<=max;
const clock=options=>typeof options.now==='function'?options.now():Date.now();
export function timerFailureGroup(code){
 if(['UNKNOWN_RESULT','SESSION_SYNC_OUTCOME_UNKNOWN','NATIVE_TIMEOUT','NATIVE_RECEIPT_INVALID',
     'WB_NATIVE_INVALID_RECEIPT','NATIVE_IMPORT_OUTCOME_UNKNOWN'].includes(code))return 'unknown_outcome';
 if(['NEEDS_USER','CHALLENGE_REQUIRED','WB_HTTP_BLOCKED','LENTA_HTTP_BLOCKED'].includes(code))return 'user_action';
 if(['PERMISSION_DENIED','INCOGNITO_REQUIRED','PROFILE_REQUIRED','WB_DEBUGGER_UNAVAILABLE','LENTA_DEBUGGER_UNAVAILABLE'].includes(code))return 'permission';
 if(['TAB_CHANGED','TAB_UNAVAILABLE','RESELECT_REQUIRED','BROWSER_CATALOG_DOCUMENT_CHANGED',
     'BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED','BROWSER_CATALOG_CLOCK_INVALID'].includes(code))return 'browser_context';
 if(['TAB_TIMEOUT','BROWSER_CATALOG_RELOAD_TIMEOUT','RETRY_SCHEDULED','LENTA_CAPTURE_TIMEOUT'].includes(code))return 'navigation_timeout';
 if(['COOKIES_MISSING_OR_TOO_MANY','WB_TOKEN_EXPIRED','WB_SESSION_EXPIRED','NO_LIVE_COOKIES',
     'CAPTURE_TIME_INVALID'].includes(code))return 'session_required';
 if(['CAPTURE_FAILED','LENTA_RESPONSE_INVALID','LENTA_HEADERS_NOT_EXPOSED','BROWSER_CATALOG_LAYOUT_UNSUPPORTED','BROWSER_CATALOG_PRODUCTS_MISSING',
     'BROWSER_CATALOG_CAPTURE_FAILED'].includes(code))return 'capture_or_schema';
 if(code==='NATIVE_HELPER_UNAVAILABLE')return 'native_transport';
 if(['COURIER_ADDRESS_UNVERIFIED','WB_DESTINATION_CHANGED'].includes(code))return 'delivery_context';
 if(['SKIPPED_BUSY','LEGACY_AUTO_ENABLED','HOURLY_AUTO_ENABLED','SESSION_IMPORT_BUSY','ADDRESS_STATE_LOCK_TIMEOUT'].includes(code))return 'concurrency';
 if(['CONFIG_CHANGED','CONFIG_INVALID','BROWSER_SOURCE_INVALID','JOURNAL_INVALID','JOURNAL_FULL',
     'SHARED_SOURCE_CHANGED'].includes(code))return 'configuration';
 if(code==='INTERRUPTED')return 'runtime_interrupted';
 if(['OPENING','CHECKING','CAPTURING','SENDING','IMPORTED','FENCE_CLEAR','IMPORTED_UNVERIFIED','SCHEDULED','RUNNING','STARTING','ENABLED','DISABLED','STOPPED'].includes(code))return 'none';
 return 'unclassified';
}
export function safeTimerEvent(value){
 if(!object(value)||!UUID.test(value.event_id)||!number(value.timestamp)||!ENGINES.has(value.engine)||
  !EVENTS.has(value.event)||!TRIGGERS.has(value.trigger)||!STAGES.has(value.stage)||
  !(value.store==='all'||Object.hasOwn(STORES,value.store))||!['catalog','account','mixed'].includes(value.scope)||
  !['profile','incognito'].includes(value.browser_source))return null;
 const code=CODES.has(value.code)||safeImportCode(value.code)?value.code:'UNCLASSIFIED';
 const out={event_id:value.event_id,timestamp:value.timestamp,engine:value.engine,event:value.event,
  trigger:value.trigger,stage:value.stage,code,store:value.store,scope:value.scope,
  browser_source:value.browser_source,failure_group:timerFailureGroup(
   ['IMPORT_REJECTED','RETRY_SCHEDULED','DEGRADED'].includes(code)&&safeImportCode(value.cause_code)?value.cause_code:code)};
 if(CODES.has(value.cause_code)||safeImportCode(value.cause_code))out.cause_code=value.cause_code;
 for(const k of ['generation_id','run_id','request_id','capture_id'])if(typeof value[k]==='string'&&UUID.test(value[k]))out[k]=value[k];
 for(const k of ['scheduled_at','started_at','finished_at'])if(number(value[k]))out[k]=value[k];
 if(number(value.duration_ms,3*3600000))out.duration_ms=value.duration_ms;
 if(number(value.lag_ms,TIMER_RETENTION_MS))out.lag_ms=value.lag_ms;
 if(typeof value.context_is_home==='boolean')out.context_is_home=value.context_is_home;
 return out;
}
const sort=(a,b)=>a.timestamp-b.timestamp||a.event_id.localeCompare(b.event_id);
function settings(options){
 return {now:clock(options),max:Math.min(MAX_TIMER_EVENTS,number(options.maxEvents,MAX_TIMER_EVENTS)&&options.maxEvents>0?options.maxEvents:MAX_TIMER_EVENTS),
  age:Math.min(TIMER_RETENTION_MS,number(options.retentionMs,TIMER_RETENTION_MS)&&options.retentionMs>0?options.retentionMs:TIMER_RETENTION_MS)};
}
function entries(data){
 if(!object(data))return [];
 return Object.entries(data).filter(([k])=>k.startsWith(TIMER_PREFIX)&&UUID.test(k.slice(TIMER_PREFIX.length)))
  .map(([key,value])=>({key,value:safeTimerEvent(value)}));
}
async function append(storage,event,options){
 const {now,max,age}=settings(options),event_id=(options.uuid??(()=>crypto.randomUUID()))();
 const safe=safeTimerEvent({...event,event_id,timestamp:event.timestamp??now});if(!safe)return null;
 // Each append owns a unique key. Cleanup only removes keys already observed,
 // never replaces a shared event array with a stale read from another context.
 const key=TIMER_PREFIX+event_id;await storage.set({[key]:safe});
 const data=await storage.get(null),all=entries(data);
 const valid=all.filter(e=>e.value&&e.value.timestamp>=now-age).sort((a,b)=>sort(a.value,b.value));
 const keep=new Set(valid.slice(-max).map(e=>e.key)),remove=all.filter(e=>!keep.has(e.key)).map(e=>e.key);
 if(remove.length){
  await storage.set({[TIMER_RETENTION]:{version:1,pruned:true}});
  await storage.remove(remove);
 }
 return safe;
}
export async function recordTimerEvent(storage,event,options={}){
 let timer;
 try{return await Promise.race([append(storage,event,options),new Promise(resolve=>{
  timer=setTimeout(()=>resolve(null),500);
 })]);}catch{return null;}finally{clearTimeout(timer);}
}
export function summarizeTimerEvents(events){
 const runs=new Set(),incidents=new Map();
 for(const e of events){
  if(e.run_id)runs.add(e.run_id);
  if(!['paused','failed','finished','skipped'].includes(e.event)||e.failure_group==='none')continue;
  const key=[e.engine,e.store,e.browser_source,e.code].join('/');
  if(!incidents.has(key))incidents.set(key,{engine:e.engine,store:e.store,browser_source:e.browser_source,
   code:e.code,failure_group:e.failure_group,count:0,latest_at:0,seen:new Set()});
  const row=incidents.get(key),identity=e.run_id??e.event_id;
  if(!row.seen.has(identity)){row.count++;row.seen.add(identity);}
  row.latest_at=Math.max(row.latest_at,e.timestamp);
 }
 return {scope:'retained_events_only',runs_observed:runs.size,
  incidents:[...incidents.values()].map(({seen,...r})=>r).sort((a,b)=>b.count-a.count||b.latest_at-a.latest_at)};
}
export function safeTimerJournal(value,options={}){
 const {now,max,age}=settings(options);
 if(!object(value)||!Array.isArray(value.events))return null;
 const input=value.events.slice(-MAX_TIMER_EVENTS),safe=input.map(safeTimerEvent).filter(Boolean);
 const fresh=safe.filter(e=>e.timestamp>=now-age).sort(sort).slice(-max);
 return {format:'localcart.timer.diagnostics',version:1,
  status:input.length===safe.length?'ok':'partial',events:fresh,
  truncated:value.truncated===true||value.events.length>max||safe.length!==fresh.length,
  invalid_records:input.length-safe.length,max_events:max,retention_ms:age,
  coverage:{oldest_at:fresh[0]?.timestamp??null,newest_at:fresh.at(-1)?.timestamp??null,events_retained:fresh.length},
  summary:summarizeTimerEvents(fresh)};
}
export async function loadTimerJournal(storage,options={}){
 try{
  const data=await storage.get(null),all=entries(data);
  return safeTimerJournal({events:all.map(e=>e.value),
   truncated:data[TIMER_RETENTION]?.pruned===true},options);
 }catch{return {format:'localcart.timer.diagnostics',version:1,status:'unavailable',events:[],truncated:false,
  invalid_records:0,summary:{scope:'retained_events_only',runs_observed:0,incidents:[]}};}
}
