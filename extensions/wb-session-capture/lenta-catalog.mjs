/** Public Lenta catalogue fields only; no headers, cookies, account or HTTP replay. */
import {bounded} from './oneclick.mjs';
export const LENTA_SOURCE='https://lenta.com/api-gateway/v1/catalog/items';
export const LENTA_QUERY='хлеб';
export const validLentaQuery=q=>typeof q==='string'&&q.trim().length>0&&q.length<=200&&!/[\x00-\x1f\x7f]/.test(q);
const flags=['isLoyaltyCardPrice','isPromoactionPrice','isQuantPrice','isSubscriptionPrice'];
const money=['price','priceRegular','cost','costRegular'];
const invalid=()=>{throw Error('LENTA_RESPONSE_INVALID');};
export function projectLentaCatalog(data){
 if(!Array.isArray(data?.items)||data.items.length<1||data.items.length>40||!Number.isSafeInteger(data.total)||data.total<data.items.length||data.total>1e9)invalid();
 const seen=new Set();return data.items.map(row=>{
  if(!row||!Number.isSafeInteger(row.id)||row.id<1||row.id>=1e12||seen.has(row.id)||typeof row.name!=='string'||!row.name.trim()||row.name.length>2000||/[\x00-\x1f\x7f]/.test(row.name)||
   typeof row.slug!=='string'||!/^[a-z0-9][a-z0-9-]{0,399}$/.test(row.slug)||!Number.isSafeInteger(row.storeId)||row.storeId<1||row.storeId>=1e12||
   !row.prices||money.some(k=>!Number.isSafeInteger(row.prices[k])||row.prices[k]<0||row.prices[k]>1e10)||flags.some(k=>typeof row.prices[k]!=='boolean')||!Array.isArray(row.images)||row.images.length>32)invalid();
  seen.add(row.id);const positions=new Set();const images=row.images.map(image=>{
   if(!image||image.id!==row.id||!Number.isInteger(image.position)||!(image.position>=1&&image.position<=32||[99,100].includes(image.position))||positions.has(image.position)||typeof image.medium!=='string'||
    !new RegExp('^https://cdn\\.api\\.lenta\\.com/resample/webp/500x500/photo/'+row.id+'/(?:(?:catalog-image/)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{16})\\.png$').test(image.medium))invalid();
   positions.add(image.position);return {id:image.id,position:image.position,medium:image.medium};
  });
  return {id:row.id,name:row.name,slug:row.slug,storeId:row.storeId,prices:Object.fromEntries([...money,...flags].map(k=>[k,row.prices[k]])),images};
 });
}
const validReceipt=(r,id,capture)=>r&&Object.keys(r).sort().join(',')==='capture_id,captured_at,context_id,imported,items,live_verified,request_id,snapshot_sha256,store,valid_until,version'&&r.version===1&&r.request_id===id&&r.imported===true&&r.store==='lenta'&&r.context_id==='home'&&r.live_verified===false&&r.capture_id===capture.capture_id&&r.captured_at===capture.captured_at&&r.valid_until===capture.captured_at+600&&Number.isInteger(r.items)&&r.items>=1&&r.items<=40&&typeof r.snapshot_sha256==='string'&&/^[a-f0-9]{64}$/.test(r.snapshot_sha256);
export async function sendLentaCatalog(api,snapshot,request_id){
 let r;try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:'import_lenta_browser_catalog',request_id,context_id:'home',snapshot}),55000);}catch{throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');}
 if(!validReceipt(r,request_id,snapshot)||r.items!==snapshot.items.length)throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');return r;
}
export async function readLentaCatalogReceipt(api,pending){
 const request_id=crypto.randomUUID();let r;
 try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:'lenta_browser_catalog_receipt',request_id,context_id:'home',capture_id:pending.capture_id}),55000);}catch{throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');}
 if(!validReceipt(r,request_id,pending))throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');return r;
}
