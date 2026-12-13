/** Short-lived WB request recorder for the shared session dashboard. No storage. */
import {matches} from './stores.mjs';
export function createWBRecorder(api,policy){
 let active=null;
 const stopListeners=r=>{
  clearTimeout(r.timer);
  api.devtools?.network.onRequestFinished.removeListener(r.listener);
  api.devtools?.network.onNavigated.removeListener(r.navigation);
 };
 function discard(r,code){
  if(!r)return;
  stopListeners(r);r.error=code;r.snapshot=null;r.sender?.invalidate();r.reject?.(new Error(code));
 }
 function dispose(){discard(active,'BATCH_CANCELLED');active=null;}
 function arm(row,{timeoutMs=60000}={}){
  dispose();
  if(api.extension?.inIncognitoContext!==true)throw new Error('INCOGNITO_REQUIRED');
  if(row.store!=='wildberries'||row.scope!=='catalog')throw new Error('WB_REQUEST_CAPTURE_REQUIRED');
  if(!api.devtools?.network||api.devtools.inspectedWindow?.tabId!==row.tabId)throw new Error('WB_WRONG_INSPECTED_TAB');
  if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>60000)throw new Error('WB_CAPTURE_TIMEOUT');
  const r={context:row.context,tabId:row.tabId,armedAt:Date.now(),busy:false,attempted:false,snapshot:null};
  r.ready=new Promise((resolve,reject)=>{r.resolve=resolve;r.reject=reject;});
  r.ready.catch(()=>{}); // It may expire while earlier store imports are running.
  r.listener=entry=>{
   if(active!==r||r.error||r.busy||r.snapshot||!policy.eligible(entry))return;
   r.busy=true;
   try{entry.getContent((body,encoding)=>{
    if(active!==r||r.error)return;
    try{
     const snapshot=policy.capture(entry,policy.decodeResponseBody(body,encoding),{armedAt:r.armedAt});
     const stamp=policy.makeStamp(snapshot);
     if(!Number.isFinite(stamp.valid_until)||stamp.valid_until<=Date.now()/1000)throw new Error('WB_CAPTURE_EXPIRED');
     r.snapshot=snapshot;r.stamp=stamp;r.resolve();
     clearTimeout(r.timer);
     // Continue watching navigation; expiry never exceeds original request expiry.
     r.timer=setTimeout(()=>discard(r,'WB_CAPTURE_EXPIRED'),Math.max(1,stamp.valid_until*1000-Date.now()));
    }catch(error){
     r.busy=false;
     if(!policy.bodyCaptureError(error?.message))discard(r,'WB_HEADERS_NOT_EXPOSED');
    }
   });}catch{discard(r,'WB_REQUEST_CAPTURE_REQUIRED');}
  };
  r.navigation=url=>{
   try{if(new URL(url).origin==='https://www.wildberries.ru')return;}catch{}
   discard(r,'TAB_CHANGED');
  };
  r.timer=setTimeout(()=>discard(r,'WB_CAPTURE_TIMEOUT'),timeoutMs);
  active=r;
  api.devtools.network.onRequestFinished.addListener(r.listener);
  api.devtools.network.onNavigated.addListener(r.navigation);
 }
 async function provide(row,tab,signal,markDispatched=()=>{}){
  const r=active;
  if(!r)throw new Error('WB_REQUEST_CAPTURE_REQUIRED');
  if(r.error)throw new Error(r.error);
  if(r.attempted)throw new Error('WB_CAPTURE_ALREADY_ATTEMPTED');
  if(row.context!==r.context||tab.id!==r.tabId)throw new Error('CONTEXT_INVALID');
  r.attempted=true; // Claim this capture before await: two callers cannot dispatch it.
  const abort=()=>discard(r,'BATCH_CANCELLED');
  if(signal?.aborted)abort();
  signal?.addEventListener('abort',abort,{once:true});
  try{
   await r.ready;
   if(r.error)throw new Error(r.error);
   const current=await api.tabs.get(r.tabId);
   if(active!==r||!matches(current,'wildberries')||current.id!==r.tabId)throw new Error('TAB_CHANGED');
   if(r.error)throw new Error(r.error);
   if(r.stamp.valid_until<=Date.now()/1000)throw new Error('WB_CAPTURE_EXPIRED');
   r.sender=policy.createSender(api.runtime);
   r.sender.setCapture(r.snapshot,r.context,r.stamp);
   r.attempted=true;
   markDispatched();
   const result=await r.sender.send();
   const receipt=result?.receipt;
   if(!receipt||receipt.imported!==true||receipt.error||receipt.live_verified!==false||
     receipt.auth_context_valid!==true||receipt.reload_strategy!=='new_reader_per_request')throw new Error('SESSION_SYNC_OUTCOME_UNKNOWN');
   return {imported:true,live_verified:false,authenticated_verified:false,
    reload_strategy:'new_reader_per_request',valid_until:r.stamp.valid_until};
  }finally{
   signal?.removeEventListener('abort',abort);
   stopListeners(r);r.snapshot=null;r.sender?.invalidate();
  }
 }
 return {arm,provide,dispose};
}
