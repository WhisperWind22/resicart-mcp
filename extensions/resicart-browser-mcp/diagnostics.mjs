import {CODES,STORES,plain} from './schema.mjs';

const states=new Set([...CODES,'CONNECTING','CONNECTED','READY','READING','READ','PARTIAL_READ']);
const stages=new Set(['arguments','owned_tab','navigation','lavka_format','lavka_query','lavka_navigation','dom_read','result_validation','image_reference','image_fetch','search_cursor','search_navigation','review_reference','review_cursor','reviews_ready','reviews_reveal']);
for(const step of ['observe','open','wizard','courier','input','candidate','select','continue','commit','verify_named','map_open','map_input','map_list','map_select','map_ready','map_accept'])stages.add('address_'+step);
const bool=value=>typeof value==='boolean'?value:null;
const known=(set,value)=>typeof value==='string'&&set.has(value)?value:null;

function storageMode(r){
 if(!plain(r)||r.code==='SAVED_CONNECTION_INVALID')return null;
 if(r.storage==='browser')return 'local';
 if(r.storage==='system')return 'vault';
 return r.storage===null&&r.saved===false&&r.can_forget===false&&r.code===null?'memory':null;
}

function retryScheduled(r,now){
 if(!plain(r)||typeof r.enabled!=='boolean')return null;
 if(!r.enabled)return false;
 if(r.retry_at===null)return false;
 if(!Number.isSafeInteger(now)||!Number.isSafeInteger(r.retry_at)||r.retry_at<0||r.retry_at>now+86400000)return null;
 return r.retry_at>now;
}


function transportDiagnostics(value){
 if(!plain(value)||value.schema_version!==1)return null;
 const result={schema_version:1};
 for(const key of ['polls_started','polls_ok','polls_empty','commands_received','dispatcher_started','dispatcher_completed','dispatcher_failed','responses_attempted','responses_confirmed','responses_gone'])
  result[key]=Number.isSafeInteger(value[key])&&value[key]>=0&&value[key]<=999999?value[key]:null;
 result.last_stage=known(new Set(['idle','poll','dispatch','respond','poll_wait','stopped']),value.last_stage);
 result.last_failure_stage=known(new Set(['none','poll','dispatch','response']),value.last_failure_stage);
 result.last_error=known(CODES,value.last_error);
 result.last_response=known(new Set(['none','ok','gone','auth','conflict','retryable','rejected','network']),value.last_response);
 result.last_command=known(new Set(['none','termination','initialize','tools_list','tools_call','ping','notification','other']),value.last_command);
 return result;
}

/** A bounded projection, not a raw status export. Callers supply the observation clock. */
export function diagnosticSummary(status,{version,now}={}){
 const s=plain(status)?status:{},r=plain(s.remembered)?s.remembered:null,stores=[],seen=new Set();
 const rows=Array.isArray(s.stores_status?.stores)?s.stores_status.stores:[];
 for(const row of rows.slice(0,Object.keys(STORES).length)){
  if(!plain(row)||typeof row.store!=='string'||!Object.hasOwn(STORES,row.store)||seen.has(row.store))continue;
  seen.add(row.store);
  stores.push({store:row.store,tab_open:bool(row.tab_open),state:known(states,row.state),failure_stage:known(stages,row.failure_stage)});
 }
 return {
  version:typeof version==='string'&&/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)?version:null,
  active:bool(s.active),code:known(states,s.code),storage_mode:storageMode(r),
  autostart_enabled:bool(r?.enabled),retry_scheduled:retryScheduled(r,now),stores,
  ...(Object.hasOwn(s,'transport_diagnostics')?{transport_diagnostics:transportDiagnostics(s.transport_diagnostics)}:{})
 };
}
