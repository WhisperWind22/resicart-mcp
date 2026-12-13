/** A manual receipt can supersede an observed legacy UNKNOWN for scheduling only.
 * The original legacy state remains untouched and its outcome remains unknown. */
import {jsonEqual} from './json-equal.mjs';
export const LEGACY_KEYS=['localcart.lavka.auto.incognito.v1','localcart.ozon.auto.incognito.v1','localcart.ozon.auto.normal.v1'];
const JOURNAL='localcart.oneclick.results.v1';
const ACK='localcart.oneclick.legacy-ack.v1.';
const FIELDS=['version','session','enabled','tab_id','window_id','phase','code','next_at','captured_at','valid_until'];
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const name=i=>['lavka_incognito','ozon_incognito','ozon_profile'][i];
const store=i=>i===0?'lavka':'ozon';
const exactUnknown=v=>v&&typeof v==='object'&&!Array.isArray(v)&&
 Object.keys(v).length===FIELDS.length&&FIELDS.every(k=>Object.hasOwn(v,k))&&v.version===1&&
 typeof v.session==='string'&&/^[a-z0-9-]{1,64}$/i.test(v.session)&&v.enabled===false&&
 v.phase==='unknown'&&v.code==='SESSION_SYNC_OUTCOME_UNKNOWN'&&v.next_at===null&&
 [v.tab_id,v.window_id].every(x=>x===null||Number.isInteger(x)&&x>=0)&&
 [v.captured_at,v.valid_until].every(x=>x===null||Number.isFinite(x)&&x>0)&&
 (v.captured_at===null?v.valid_until===null:v.valid_until===v.captured_at+3600);
async function fingerprint(value){
 const bytes=new TextEncoder().encode(JSON.stringify(FIELDS.map(k=>value[k])));
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 return [...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('');
}
const target=job=>job?.scope==='catalog'&&job.context==='home'&&['ozon','ozon_fresh','lavka'].includes(job.store)
 ?job.store==='ozon_fresh'?'ozon':job.store:null;
const receiptMatches=(row,job,receipt)=>row&&target(row)===target(job)&&row.code==='IMPORTED_UNVERIFIED'&&
 row.imported===true&&row.run_id===receipt.run_id&&row.updated_at===receipt.updated_at;
const ackName=i=>ACK+name(i);

/** Observe the exact unresolved states before starting a user-requested capture. */
export async function observeLegacy(storage,job,{acknowledgedOnly=false}={}){
 const wanted=target(job);if(!wanted)return [];
 const journal=acknowledgedOnly?(await storage.get(JOURNAL))[JOURNAL]:null;
 const rows=Array.isArray(journal?.rows)?journal.rows:[];
 const out=[];
 for(let i=0;i<LEGACY_KEYS.length;i++)if(store(i)===wanted){
  const old=(await storage.get(LEGACY_KEYS[i]))[LEGACY_KEYS[i]];
  if(!exactUnknown(old))continue;
  if(acknowledgedOnly){
   const before=(await storage.get(ackName(i)))[ackName(i)];
   if(!await legacyAcknowledged(storage,i,old,rows))continue;
   const ack=(await storage.get(ackName(i)))[ackName(i)];
   if(!jsonEqual(before,ack))continue;
   // The later write must still match this previously validated chain head.
   out.push({index:i,hash:await fingerprint(old),ack});
  }else out.push({index:i,hash:await fingerprint(old)});
 }
 return out;
}
/** Prepare acknowledgement metadata for the same storage write as its receipt. */
export async function legacyAcknowledgements(storage,job,observed,receipt,rows,{automatic=false}={}){
 const updates={};
 if(!target(job)||!UUID.test(receipt?.run_id??'')||!Number.isFinite(receipt.updated_at)||
  !Array.isArray(rows)||!rows.some(row=>receiptMatches(row,job,receipt)))return updates;
 for(const item of observed){
  if(!Number.isInteger(item.index)||store(item.index)!==target(job)||!/^[a-f0-9]{64}$/.test(item.hash))continue;
  const old=(await storage.get(LEGACY_KEYS[item.index]))[LEGACY_KEYS[item.index]];
  if(!exactUnknown(old)||await fingerprint(old)!==item.hash)continue;
  let manualRun=receipt.run_id,manualUpdated=receipt.updated_at;
  if(automatic){
   const ack=(await storage.get(ackName(item.index)))[ackName(item.index)];
   if(!item.ack||!jsonEqual(ack,item.ack))continue;
   manualRun=ack.manual_run_id;manualUpdated=ack.manual_updated_at;
  }
  updates[ackName(item.index)]={version:1,legacy_hash:item.hash,manual_run_id:manualRun,manual_updated_at:manualUpdated,
   run_id:receipt.run_id,updated_at:receipt.updated_at};
 }
 return updates;
}
export async function legacyAcknowledged(storage,index,old,rows){
 if(!exactUnknown(old)||!Number.isInteger(index)||index<0||index>=LEGACY_KEYS.length)return false;
 const ack=(await storage.get(ackName(index)))[ackName(index)];
 if(!ack||Object.keys(ack).sort().join(',')!=='legacy_hash,manual_run_id,manual_updated_at,run_id,updated_at,version'||ack.version!==1||
  !/^[a-f0-9]{64}$/.test(ack.legacy_hash)||!UUID.test(ack.run_id??'')||!Number.isFinite(ack.updated_at)||
  !UUID.test(ack.manual_run_id??'')||!Number.isFinite(ack.manual_updated_at))return false;
 if(await fingerprint(old)!==ack.legacy_hash)return false;
 return rows.some(row=>receiptMatches(row,{store:store(index),scope:'catalog',context:'home'},ack));
}
