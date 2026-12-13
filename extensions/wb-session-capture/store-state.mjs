/** Local metadata only. Never save cookies, tokens, headers or receiver configuration. */
import {STORES,validReloadStrategy} from './stores.mjs';
const FIELDS=['version','store','scope','context_id','captured_at','valid_until','imported_at','reload_strategy','remote_authenticated'];
export function key(store,scope,context){
 if(!Object.hasOwn(STORES,store)||!['catalog','account'].includes(scope)||typeof context!=='string'||!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context))throw new Error('SESSION_STATE_INVALID');
 return `localcart.session.v1.${store}.${scope}.${context}`;
}
export function fromReceipt(snapshot,receipt,now=Date.now()/1000){
 key(snapshot.store,snapshot.scope,snapshot.context_id);
 if(!receipt||receipt.imported!==true||receipt.live_verified!==false||receipt.authenticated_verified!==false||
 ['store','scope','context_id'].some(k=>receipt[k]!==snapshot[k])||!validReloadStrategy(receipt.reload_strategy,snapshot.scope)||
 !Number.isFinite(snapshot.captured_at)||snapshot.captured_at<=0||snapshot.captured_at>now+30||!Number.isFinite(now))throw new Error('SESSION_RECEIPT_INVALID');
 return {version:1,store:snapshot.store,scope:snapshot.scope,context_id:snapshot.context_id,captured_at:snapshot.captured_at,
  valid_until:snapshot.captured_at+3600,imported_at:now,reload_strategy:receipt.reload_strategy,remote_authenticated:false};
}
function valid(r){
 try{
  if(!r||Object.keys(r).length!==FIELDS.length||Object.keys(r).some(k=>!FIELDS.includes(k))||r.version!==1||r.remote_authenticated!==false)return false;
  key(r.store,r.scope,r.context_id);
  return Number.isFinite(r.captured_at)&&r.captured_at>0&&Number.isFinite(r.valid_until)&&r.valid_until===r.captured_at+3600&&
   Number.isFinite(r.imported_at)&&r.imported_at>=r.captured_at-30&&validReloadStrategy(r.reload_strategy,r.scope);
 }catch{return false;}
}
export function describe(record,now=Date.now()/1000){
 if(!valid(record)||!Number.isFinite(now)||record.captured_at>now+30)return {state:'unknown',expired:null,remaining_seconds:null};
 const remaining=Math.max(0,Math.floor(record.valid_until-now));
 return {state:remaining?'imported_unverified':'expired',expired:remaining===0,remaining_seconds:remaining,
  restart_required:record.reload_strategy==='restart_required',remote_authenticated:false};
}
export async function save(api,record){if(!valid(record))throw new Error('SESSION_STATE_INVALID');await api.storage.local.set({[key(record.store,record.scope,record.context_id)]:record});}
export async function load(api,store,scope,context){const k=key(store,scope,context),r=(await api.storage.local.get(k))[k];return valid(r)?r:null;}
export async function forget(api,store,scope,context){await api.storage.local.remove(key(store,scope,context));}
