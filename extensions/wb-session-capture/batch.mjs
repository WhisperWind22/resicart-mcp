/** One explicit, sequential update; credentials never enter results or storage. */
import {STORES, permissions, collect, send, matches} from './stores.mjs';
export const ACCOUNT_STORES=new Set(['ozon','wildberries','lavka','lamoda']);
const LABEL=/^[a-z0-9][a-z0-9_-]{0,31}$/;
const FIELDS=new Set(['store','scope','context','tabId','accountConsent','ssoConsent']);
const SAFE=new Set(['STORE_SCOPE_INVALID','CONTEXT_INVALID','ACCOUNT_CONSENT_REQUIRED','SSO_CONSENT_INVALID',
 'INCOGNITO_REQUIRED','TAB_ID_INVALID','STORE_TAB_MISMATCH','TAB_CHANGED','COOKIE_STORE_AMBIGUOUS','COOKIE_STORE_CHANGED',
 'COOKIE_PARTITION_DENIED','COOKIE_CHANGED_DURING_CAPTURE','COOKIES_MISSING_OR_TOO_MANY','SNAPSHOT_TOO_LARGE',
 'SESSION_IMPORT_BUSY','WB_REQUEST_CAPTURE_REQUIRED','WB_CAPTURE_EXPIRED','WB_DEST_REQUIRED','WB_HEADERS_NOT_EXPOSED',
 'WB_REQUEST_NOT_FRESH','WB_CAPTURE_TIMEOUT','WB_WRONG_INSPECTED_TAB','WB_CAPTURE_ALREADY_ATTEMPTED',
 'BATCH_CANCELLED','PERMISSION_DENIED','BATCH_TAB_MISSING','BATCH_TAB_AMBIGUOUS']);
function fail(code){throw new Error(code);}
export function selections(rows){
 if(!Array.isArray(rows)||!rows.length||rows.length>13)fail('BATCH_SELECTION_INVALID');
 const seen=new Set();
 return rows.map(row=>{
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(k=>!FIELDS.has(k))||
   !Object.hasOwn(STORES,row.store)||!['catalog','account'].includes(row.scope)||typeof row.context!=='string'||!LABEL.test(row.context)||
   (row.tabId!==undefined&&(!Number.isInteger(row.tabId)||row.tabId<0))||
   ['accountConsent','ssoConsent'].some(k=>row[k]!==undefined&&typeof row[k]!=='boolean'))fail('BATCH_SELECTION_INVALID');
  if(seen.has(row.store))fail('BATCH_DUPLICATE_STORE');seen.add(row.store);
  return Object.freeze({...row});
 });
}
export function batchPermissions(rows){
 const origins=new Set();let needsCookies=false;
 for(const row of selections(rows)){
  if(row.store==='wildberries'&&row.scope==='catalog'){origins.add('https://*.wildberries.ru/*');continue;}
  needsCookies=true;
  for(const origin of permissions(row.store,row.ssoConsent===true).origins)origins.add(origin);
 }
 return {permissions:needsCookies?['cookies']:[],origins:[...origins]};
}
export function preferences(rows){
 return {version:1,profiles:selections(rows).map(({store,scope,context})=>({store,scope,context}))};
}
export function restorePreferences(value){
 if(!value||Object.keys(value).sort().join(',')!=='profiles,version'||value.version!==1||
   !Array.isArray(value.profiles)||value.profiles.some(r=>!r||Object.keys(r).sort().join(',')!=='context,scope,store'))fail('BATCH_PREFERENCES_INVALID');
 return selections(value.profiles);
}
export function chooseTab(tabs,row){
 const candidates=tabs.filter(t=>matches(t,row.store));
 if(row.tabId!==undefined){const tab=candidates.find(t=>t.id===row.tabId);if(!tab)fail('BATCH_TAB_MISSING');return tab;}
 if(!candidates.length)fail('BATCH_TAB_MISSING');
 if(candidates.length!==1)fail('BATCH_TAB_AMBIGUOUS');
 return candidates[0];
}
const metadata=row=>({store:row.store,scope:row.scope,context_id:row.context,
 credential_kind:row.store==='wildberries'&&row.scope==='catalog'?'request_snapshot':'cookie_snapshot',
 imported:false,live_verified:false,authenticated_verified:false});
/** wbProvider is a local, explicitly armed DevTools capture, never a remote URL. */
export async function runBatch(api,rows,{userAgent,wbProvider,signal,onResult=()=>{}}={}){
 const selected=selections(rows); // Freeze consent/targets BEFORE the first await.
 const options={userAgent,wbProvider,signal,onResult};
 const results=[];
 // Cookie stores do not wait for a browser request needed by WB.
 const ordered=[...selected.filter(r=>!(r.store==='wildberries'&&r.scope==='catalog')),
                ...selected.filter(r=>r.store==='wildberries'&&r.scope==='catalog')];
 for(const row of ordered){
  let result=metadata(row),snapshot=null,dispatched=false;
  const cancelled=()=>{if(options.signal?.aborted)fail('BATCH_CANCELLED');};
  try{
   cancelled();
   if(api.extension?.inIncognitoContext!==true)fail('INCOGNITO_REQUIRED');
   if(row.scope==='account'&&(!ACCOUNT_STORES.has(row.store)||row.accountConsent!==true))fail('ACCOUNT_CONSENT_REQUIRED');
   if(row.ssoConsent&&(row.scope!=='account'||row.store!=='lavka'))fail('SSO_CONSENT_INVALID');
   const tab=chooseTab(row.tabId===undefined?await api.tabs.query({}):[await api.tabs.get(row.tabId)],row);
   if(row.store==='wildberries'&&row.scope==='catalog'){
    if(typeof options.wbProvider!=='function')fail('WB_REQUEST_CAPTURE_REQUIRED');
    // The provider marks dispatch itself; preflight/capture errors remain no-write.
    const receipt=await options.wbProvider(row,tab,options.signal,()=>{dispatched=true;});
    if(!receipt||receipt.imported!==true||receipt.live_verified!==false||receipt.authenticated_verified!==false||
      receipt.reload_strategy!=='new_reader_per_request'||!Number.isFinite(receipt.valid_until)||receipt.valid_until<=Date.now()/1000)fail('NATIVE_RECEIPT_INVALID');
    result={...result,imported:true,code:'IMPORTED_UNVERIFIED',reload_strategy:receipt.reload_strategy,valid_until:receipt.valid_until};
   }else{
    if(!await api.permissions.contains(permissions(row.store,row.ssoConsent===true)))fail('PERMISSION_DENIED');
    snapshot=await collect(api,row.store,{...row,tabId:tab.id,userAgent:options.userAgent});
    cancelled();
    // collect rechecks its tab and cookie store; no second unbounded lookup here.
    dispatched=true;
    const receipt=await send(api,snapshot);
    result={...result,imported:true,code:'IMPORTED_UNVERIFIED',reload_strategy:receipt.reload_strategy,
     address_verification_required:receipt.address_verification_required===true,
     captured_at:snapshot.captured_at,valid_until:snapshot.captured_at+3600};
   }
  }catch(error){
   const code=typeof error?.message==='string'?error.message:'';
   if(SAFE.has(code)){result.code=code;}
   else if(dispatched){result.imported=null;result.code='SESSION_SYNC_OUTCOME_UNKNOWN';}
   else result.code='SESSION_CAPTURE_FAILED';
   // A revoked/disappeared native host may have already written the file.
   if(dispatched&&['BATCH_CANCELLED','WB_CAPTURE_EXPIRED'].includes(code)){result.imported=null;result.code='SESSION_SYNC_OUTCOME_UNKNOWN';}
  }finally{snapshot=null;}
  results.push(result);
  try{options.onResult(structuredClone(result));}catch{/* UI failure never repeats an import. */}
 }
 // Present rows in the user's order, not the internal scheduling order.
 results.sort((a,b)=>selected.findIndex(r=>r.store===a.store)-selected.findIndex(r=>r.store===b.store));
 return {results,imported:results.filter(r=>r.imported===true).length,
  unknown:results.filter(r=>r.imported===null).length,complete:results.every(r=>r.imported===true),
  live_verified:false,authenticated_verified:false};
}
