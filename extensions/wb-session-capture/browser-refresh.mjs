/** Optional native browser-bootstrap. No cookies, URL or command accepted here. */
import {selections,ACCOUNT_STORES} from './batch.mjs';
const HOST='com.localcart.wb_session';
const CODES=new Set(['IMPORTED_UNVERIFIED','BROWSER_CANCELLED','BROWSER_SKIPPED','BROWSER_TIMEOUT',
 'BROWSER_DISABLED','BROWSER_CONFIG_INVALID','BROWSER_REQUEST_INVALID','BROWSER_BUSY',
 'BROWSER_START_FAILED','BROWSER_CAPTURE_FAILED','BROWSER_HELPER_UNAVAILABLE','BROWSER_ROOT_DENIED',
 'BROWSER_DEPENDENCY_MISSING','BROWSER_CLOSED','BROWSER_SESSION_UNAVAILABLE',
 'BROWSER_WRONG_PAGE','BROWSER_COOKIE_INVALID','BROWSER_WB_REQUEST_REQUIRED',
 'SESSION_SYNC_OUTCOME_UNKNOWN','SESSION_IMPORT_REJECTED','BROWSER_WORKER_FAILED']);
const RELOAD=new Set(['restart_required','new_account_reader_per_call','new_reader_per_request']);
const validReload = (strategy,scope) => RELOAD.has(strategy)||
 (scope==='catalog'&&strategy==='native_live_reload');
export function makeRequest(rows,id=crypto.randomUUID()){
 const jobs=selections(rows).map(r=>{
  if(r.scope==='account'&&(!ACCOUNT_STORES.has(r.store)||r.accountConsent!==true))throw Error('ACCOUNT_CONSENT_REQUIRED');
  if(r.ssoConsent&&(r.store!=='lavka'||r.scope!=='account'))throw Error('SSO_CONSENT_INVALID');
  if(['ozon','ozon_fresh'].includes(r.store)&&r.scope==='catalog'&&r.context!=='home')throw Error('BROWSER_REQUEST_INVALID');
  return {store:r.store,scope:r.scope,context_id:r.context,account_consent:r.scope==='account',yandex_sso_consent:r.ssoConsent===true};
 });
 const targets=jobs.map(r=>JSON.stringify([r.store==='ozon_fresh'?'ozon':r.store,r.scope,r.context_id]));
 if(new Set(targets).size!==targets.length)throw Error('BROWSER_REQUEST_INVALID');
 if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))throw Error('BROWSER_REQUEST_INVALID');
 return {version:1,operation:'browser_refresh',request_id:id,jobs};
}
export function unknown(q){return {version:1,request_id:q.request_id,browser_closed:false,results:q.jobs.map(j=>({
 store:j.store,scope:j.scope,context_id:j.context_id,imported:null,code:'SESSION_SYNC_OUTCOME_UNKNOWN',
 live_verified:false,authenticated_verified:false,reload_strategy:null}))};}
export function checkReport(r,q){
 if(!r||Object.keys(r).sort().join(',')!=='browser_closed,request_id,results,version'||r.version!==1||
 r.request_id!==q.request_id||typeof r.browser_closed!=='boolean'||!Array.isArray(r.results)||r.results.length!==q.jobs.length)return null;
 for(let i=0;i<r.results.length;i++){
  const a=r.results[i],b=q.jobs[i];
  if(!a||Object.keys(a).sort().join(',')!=='authenticated_verified,code,context_id,imported,live_verified,reload_strategy,scope,store'||
   a.store!==b.store||a.scope!==b.scope||a.context_id!==b.context_id||![true,false,null].includes(a.imported)||
   a.live_verified!==false||a.authenticated_verified!==false||!CODES.has(a.code)||
   (a.reload_strategy!==null&&!validReload(a.reload_strategy,a.scope))||
   (a.imported===true&&(a.code!=='IMPORTED_UNVERIFIED'||!validReload(a.reload_strategy,a.scope)))||
   (a.code==='IMPORTED_UNVERIFIED'&&a.imported!==true))return null;
 }
 return structuredClone(r);
}
export async function run(runtime,request){
 let timer;
 try{
  // Timeout is only a UI bound. The native supervisor owns browser cleanup.
  const reply=await Promise.race([runtime.sendNativeMessage(HOST,request),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),925000);})]);
  return checkReport(reply,request)??unknown(request);
 }catch{return unknown(request);}finally{clearTimeout(timer);}
}
