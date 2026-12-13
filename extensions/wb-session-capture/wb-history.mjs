/** One explicitly armed, fresh WB purchases response. Never fetches or reads storage. */
import {parseJSON,decodeResponse,sha256} from './browser-history.mjs';
export {parseJSON,decodeResponse,sha256};
export const SOURCE_PATH='/api/v1/shopper/api/v2/purchases/list';
export const ENDPOINT='https://astro.wildberries.ru'+SOURCE_PATH;
export const SOURCE_URL='https://www.wildberries.ru/lk/myorders/archive';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX=/^[a-f0-9]{64}$/;
const validID=value=>typeof value==='string'&&value.length>0&&value.length<=128&&!/[\x00-\x1f\x7f]/.test(value);
const UID=/^[1-9][0-9]{0,19}$/;
const MAX_RESPONSE=2*1024*1024,MAX_SNAPSHOT=256*1024;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===keys.slice().sort().join(',');
const bytes=v=>new TextEncoder().encode(v).length;
const fail=code=>{throw Error(code);};
const invalid=()=>fail('BROWSER_HISTORY_RESPONSE_INVALID');
const SAFE=new Set(['INCOGNITO_REQUIRED','BROWSER_HISTORY_DEVTOOLS_REQUIRED','BROWSER_HISTORY_PAGE_REQUIRED',
 'BROWSER_HISTORY_ACCOUNT_INVALID','BROWSER_HISTORY_PREPARE_FAILED','BROWSER_HISTORY_REQUEST_INVALID',
 'BROWSER_HISTORY_IDENTITY_MISMATCH','BROWSER_HISTORY_RESPONSE_INVALID','BROWSER_HISTORY_CAPTURE_EXPIRED',
 'BROWSER_HISTORY_CAPTURE_TIMEOUT','BROWSER_HISTORY_CANCELLED','BROWSER_HISTORY_RECEIPT_NOT_FOUND',
 'TAB_CHANGED','SESSION_SYNC_OUTCOME_UNKNOWN']);
export function isHistoryURL(value){return typeof value==='string'&&/^https:\/\/(?:www\.)?wildberries\.ru\/lk\/myorders\/archive$/.test(value);}

/** The only evaluated page code: observed official buyer getters, URL and document identity. */
export function projectBuyer(){
 try{
  if(!/^https:\/\/(?:www\.)?wildberries\.ru\/lk\/myorders\/archive$/.test(location.href))return {error:'BROWSER_HISTORY_PAGE_REQUIRED'};
  const user=window.wb?.user,id=user?.getId(),info=user?.getUserInfo();
  if(typeof id!=='string'||!/^[1-9][0-9]{0,19}$/.test(id)||info?.isAuth!==true||info.t!==id)
   return {error:'BROWSER_HISTORY_IDENTITY_MISMATCH'};
  if(!Number.isFinite(performance.timeOrigin)||performance.timeOrigin<=0)return {error:'TAB_CHANGED'};
  return {uid:id,source_url:location.href,document_time_origin_ms:performance.timeOrigin};
 }catch{return {error:'BROWSER_HISTORY_IDENTITY_MISMATCH'};}
}

/** Validate only the observed endpoint and bounded, typed source filters. */
export function requestIdentity(entry){
 const request=entry?.request;let url;
 try{url=new URL(request?.url);}catch{fail('BROWSER_HISTORY_REQUEST_INVALID');}
 if(!(request.url===ENDPOINT||request.url.startsWith(ENDPOINT+'?'))||url.origin+url.pathname!==ENDPOINT||url.username||url.password||url.hash||request.method!=='GET'||
  entry.response?.status!==200||!/^application\/json(?:\s*;|$)/i.test(entry.response?.content?.mimeType||''))
  fail('BROWSER_HISTORY_REQUEST_INVALID');
 const seen=new Set();
 for(const [name,value]of url.searchParams){
  if(seen.has(name))fail('BROWSER_HISTORY_REQUEST_INVALID');seen.add(name);
  let valid=false;
  if(name==='limit')valid=/^[1-9][0-9]{0,3}$/.test(value)&&Number(value)<=1000;
  if(name==='offset')valid=/^(?:0|[1-9][0-9]{0,6})$/.test(value)&&Number(value)<=1000000;
  if(name==='status'||name==='include_mode')valid=/^(?:0|[1-9][0-9]{0,9})$/.test(value)&&Number(value)<=4294967295;
  if(name==='df'||name==='dt')valid=/^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,13})$/.test(value);
  if(name==='search')valid=value.length<=256&&!/[\x00-\x1f\x7f]/.test(value);
  if(['exclude_b2b','is_egrocery'].includes(name))valid=/^(?:true|false|0|1)$/.test(value);
  if(name==='legal_old_id')valid=/^(?:0|[1-9][0-9]{0,19})$/.test(value);
  if(!valid)fail('BROWSER_HISTORY_REQUEST_INVALID');
 }
 if(request.url.length>2048||!Array.isArray(request.headers))fail('BROWSER_HISTORY_REQUEST_INVALID');
 const auth=request.headers.filter(h=>typeof h?.name==='string'&&h.name.toLowerCase()==='authorization');
 if(auth.length!==1||typeof auth[0].value!=='string'||auth[0].value.length>16384||
  !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(auth[0].value))fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
 const payload=auth[0].value.split('.')[1];
 let claims;
 try{
  if(payload.length%4===1)throw Error();
  const encoded=payload.replace(/-/g,'+').replace(/_/g,'/'),binary=atob(encoded+'='.repeat((4-encoded.length%4)%4));
  if(btoa(binary).replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_')!==payload)throw Error();
  claims=parseJSON(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(binary,c=>c.charCodeAt(0))),8192);
 }catch{fail('BROWSER_HISTORY_IDENTITY_MISMATCH');}
 if(typeof claims?.user!=='string'||!UID.test(claims.user))fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
 // JWT claims are an identity consistency check, never signature verification.
 return {uid:claims.user};
}

export function normalizePurchases(raw){
 const items=raw?.data?.purchases?.data?.Items;
 if(!Array.isArray(items)||items.length>1000)invalid();
 const rows=[],seen=new Set(),orders=new Set();
 for(const item of items){
  if(!item||(item.OrderId!==''&&!validID(item.OrderId))||!validID(item.Rid)||
   seen.has(item.Rid)||typeof item.GoodsName!=='string'||!item.GoodsName.length||item.GoodsName.length>512||
   /[\x00-\x1f\x7f]/.test(item.GoodsName))invalid();
  const nm=item.NmId;
  if(!(typeof nm==='number'&&Number.isSafeInteger(nm)&&nm>0)&&!(typeof nm==='string'&&/^[1-9][0-9]{0,19}$/.test(nm)))invalid();
  seen.add(item.Rid);if(item.OrderId)orders.add(item.OrderId);
  rows.push({order_id:item.OrderId||null,line_id:item.Rid,product_id:String(nm),title:item.GoodsName,quantity:null,
   paid_minor:null,currency:item.CurrencyCode==='RUB'||item.CurrencyCode===643||item.CurrencyCode==='643'?'RUB':null,
   status:'unknown',occurred_at:null,date_kind:'unknown'});
 }
 const normalized={orders:orders.size,unknown_order_lines:rows.filter(row=>row.order_id===null).length,rows};if(bytes(JSON.stringify(normalized))>MAX_SNAPSHOT)invalid();return normalized;
}

const SOURCE_KEYS=['snapshot_version','captured_at','source_kind','source_requested_at','document_time_origin_ms','config_revision'];
const sourceReceipt=r=>Object.fromEntries([...SOURCE_KEYS,...([4,7].includes(r.snapshot_version)?['unknown_order_lines']:[]),...(r.snapshot_version===7?['browser_source']:[])].map(key=>[key,r[key]]));
// Match the host's sorted-key, UTF-8 canonical JSON for this fixed snapshot schema.
const sorted=value=>Array.isArray(value)?value.map(sorted):value&&typeof value==='object'?
 Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])])):value;
export function snapshotDigest(snapshot){
 // These ranges keep JSON numbers out of divergent exponent/float representations.
 for(const key of ['captured_at','source_requested_at'])if(!Number.isFinite(snapshot[key])||snapshot[key]<1e9||snapshot[key]>=1e12)invalid();
 if(!Number.isFinite(snapshot.document_time_origin_ms)||snapshot.document_time_origin_ms<1e12||snapshot.document_time_origin_ms>=1e15)invalid();
 return sha256(sorted(snapshot));
}
function prepareReply(r,q,now){
 const profile=q.snapshot_version===7&&q.browser_source==='profile';
 return exact(r,['version','request_id','store','account','nonce','session_sha256','buyer_fingerprint','prepared_at','valid_until','live_verified','authenticated_verified','config_revision',...(profile?['snapshot_version','browser_source']:[])])&&
  (!profile||(r.snapshot_version===7&&r.browser_source==='profile'))&&
  r.version===1&&r.request_id===q.request_id&&r.store==='wildberries'&&r.account===q.account&&UUID.test(r.nonce)&&
  HEX.test(r.session_sha256)&&HEX.test(r.buyer_fingerprint)&&HEX.test(r.config_revision)&&
  r.live_verified===false&&r.authenticated_verified===false&&Number.isFinite(r.prepared_at)&&r.prepared_at>0&&
  r.prepared_at<=now+30&&Number.isFinite(r.valid_until)&&r.valid_until>now&&r.valid_until>r.prepared_at&&r.valid_until<=r.prepared_at+120;
}
function receiptReply(r,q,captureID,browserSource='incognito'){
 const profile=r?.snapshot_version===7;
 return (browserSource==='profile'?profile&&r.browser_source==='profile':!profile)&&exact(r,['version','request_id','store','account','capture_id','snapshot_sha256','rows','orders','source','imported','live_verified','authenticated_verified',...SOURCE_KEYS,...([4,7].includes(r?.snapshot_version)?['unknown_order_lines']:[]),...(profile?['browser_source']:[])])&&
  r.version===1&&r.request_id===q.request_id&&r.store==='wildberries'&&r.account===q.account&&r.capture_id===captureID&&
  HEX.test(r.snapshot_sha256)&&Number.isInteger(r.rows)&&r.rows>=0&&r.rows<=1000&&Number.isInteger(r.orders)&&r.orders>=0&&r.orders<=r.rows&&
  r.source==='browser_export'&&r.imported===true&&r.live_verified===false&&r.authenticated_verified===false&&
  (r.snapshot_version===3||[4,7].includes(r.snapshot_version)&&Number.isInteger(r.unknown_order_lines)&&r.unknown_order_lines>=0&&r.unknown_order_lines<=r.rows)&&r.source_kind==='wb_purchases'&&HEX.test(r.config_revision)&&
  ['captured_at','source_requested_at','document_time_origin_ms'].every(k=>Number.isFinite(r[k])&&r[k]>0);
}

export function createWBHistoryRecorder(api,{now=()=>Date.now()/1000,onStatus=()=>{}}={}){
 let active=null;
 const notify=r=>{
  const result={code:r.code,capture_id:r.captureID,account:r.account};
  if(r.snapshotHash)result.snapshot_sha256=r.snapshotHash;
  if(r.receipt)Object.assign(result,{rows:r.receipt.rows,orders:r.receipt.orders,snapshot_sha256:r.receipt.snapshot_sha256,...sourceReceipt(r.receipt)});
  if(active===r)try{onStatus(result);}catch{}return result;
 };
 const stop=r=>{clearTimeout(r.timer);if(r.listener)api.devtools.network.onRequestFinished.removeListener(r.listener);if(r.navigation)api.devtools.network.onNavigated.removeListener(r.navigation);};
 const refuse=(r,code)=>{stop(r);r.error=code;r.code=code;return notify(r);};
 const bound=r=>{if(active!==r||r.epoch!==0)fail('TAB_CHANGED');if(r.error)fail(r.error);};
 function prerequisites(account,browserSource){
  if(!['profile','incognito'].includes(browserSource)||api.extension?.inIncognitoContext!==(browserSource==='incognito'))fail('INCOGNITO_REQUIRED');
  if(account!=='primary')fail('BROWSER_HISTORY_ACCOUNT_INVALID');
  if(!api.devtools?.network?.onNavigated||!api.devtools.network.onRequestFinished||
   !Number.isInteger(api.devtools.inspectedWindow?.tabId)||typeof api.devtools.inspectedWindow.eval!=='function')fail('BROWSER_HISTORY_DEVTOOLS_REQUIRED');
  if(active?.attempted&&!active.receipt)fail('SESSION_SYNC_OUTCOME_UNKNOWN');
 }
 function start(account,browserSource){
  prerequisites(account,browserSource);if(active)refuse(active,'BROWSER_HISTORY_CANCELLED');
  const r={account,browserSource,captureID:crypto.randomUUID(),epoch:0,attempted:false,code:'PREPARING'};active=r;
  r.navigation=()=>{r.epoch++;if(!r.attempted)refuse(r,'TAB_CHANGED');};api.devtools.network.onNavigated.addListener(r.navigation);notify(r);return r;
 }
 async function metadata(r){
  const tabId=api.devtools.inspectedWindow.tabId;
  const tab=await api.runtime.sendMessage({operation:r.browserSource==='profile'?'wb_history_profile_tab':'wb_history_tab',tabId});bound(r);
  if(!exact(tab,['id','windowId','incognito','url'])||tab.id!==tabId||!Number.isInteger(tab.windowId)||tab.incognito!==(r.browserSource==='incognito')||api.extension?.inIncognitoContext!==(r.browserSource==='incognito')||!isHistoryURL(tab.url))
   fail('BROWSER_HISTORY_PAGE_REQUIRED');
  if(r.tab&&(tab.id!==r.tab.id||tab.windowId!==r.tab.windowId||tab.url!==r.tab.url))fail('TAB_CHANGED');return tab;
 }
 async function buyer(r){
  await metadata(r);bound(r);
  const projection=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('BROWSER_HISTORY_CAPTURE_TIMEOUT')),5000);
   try{api.devtools.inspectedWindow.eval(`(${projectBuyer.toString()})()`,(value,error)=>{
    clearTimeout(timer);if(error)reject(Error('BROWSER_HISTORY_IDENTITY_MISMATCH'));else resolve(value);
   });}catch{clearTimeout(timer);reject(Error('BROWSER_HISTORY_IDENTITY_MISMATCH'));}
  });bound(r);
  if(projection?.error)fail(SAFE.has(projection.error)?projection.error:'BROWSER_HISTORY_IDENTITY_MISMATCH');
  if(!exact(projection,['uid','source_url','document_time_origin_ms'])||typeof projection.uid!=='string'||!UID.test(projection.uid)||
   projection.source_url!==r.tab.url||!Number.isFinite(projection.document_time_origin_ms)||projection.document_time_origin_ms<=0)
   fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
  if(r.origin!==undefined&&r.origin!==projection.document_time_origin_ms)fail('TAB_CHANGED');
  r.origin=projection.document_time_origin_ms;
  const fingerprint=await sha256(['wildberries',projection.uid]);bound(r);
  if(r.fingerprint&&r.fingerprint!==fingerprint||r.prepared&&r.prepared.buyer_fingerprint!==fingerprint)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
  r.fingerprint=fingerprint;return {uid:projection.uid,fingerprint};
 }
 function fresh(r,entry){
  const start=Date.parse(entry?.startedDateTime)/1000,clock=now();
  if(!Number.isFinite(start)||start<r.armedAt||start<r.prepared.prepared_at-(r.prepared.snapshot_version===7?30:0)||start>clock+1||clock-start>=120||
   clock>=r.prepared.valid_until||start>=r.prepared.valid_until)fail('BROWSER_HISTORY_CAPTURE_EXPIRED');return start;
 }
 async function capture(r,entry){
  try{
   const identity=requestIdentity(entry);fresh(r,entry);
   if(Number.isFinite(entry.response?.content?.size)&&entry.response.content.size>MAX_RESPONSE)invalid();
   const before=await buyer(r);bound(r);fresh(r,entry);
   if(identity.uid!==before.uid)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
   const content=await new Promise((resolve,reject)=>{try{entry.getContent((body,encoding)=>resolve({body,encoding}));}catch{reject(Error());}});
   bound(r);fresh(r,entry);await buyer(r);bound(r);fresh(r,entry);
   const normalized=normalizePurchases(parseJSON(decodeResponse(content.body,content.encoding)));
   const profile=r.browserSource==='profile';
   const snapshot={version:profile?7:4,store:'wildberries',account:r.account,capture_id:r.captureID,nonce:r.prepared.nonce,
    session_sha256:r.prepared.session_sha256,buyer_fingerprint:r.prepared.buyer_fingerprint,config_revision:r.prepared.config_revision,
    captured_at:now(),source_url:SOURCE_URL,source_path:SOURCE_PATH,source_kind:'wb_purchases',source_requested_at:fresh(r,entry),
    document_time_origin_ms:r.origin,incognito:!profile,...(profile?{browser_source:'profile'}:{}),...normalized};
   if(bytes(JSON.stringify(snapshot))>MAX_SNAPSHOT)invalid();
   // Hash binds receipt recovery to this exact snapshot, without retaining the JWT or UID.
   r.snapshotHash=await snapshotDigest(snapshot);bound(r);fresh(r,entry);
   await buyer(r);bound(r);fresh(r,entry);
   const request={version:1,operation:'history_browser_import',request_id:crypto.randomUUID(),snapshot};
   stop(r);r.attempted=true;r.code='IMPORTING';
   let pending;try{pending=api.runtime.sendNativeMessage('com.localcart.wb_session',request);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   notify(r);let receipt;try{receipt=await pending;}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   if(!receiptReply(receipt,{...request,account:r.account},r.captureID,r.browserSource)||receipt.snapshot_sha256!==r.snapshotHash||receipt.rows!==normalized.rows.length||receipt.orders!==normalized.orders||receipt.unknown_order_lines!==normalized.unknown_order_lines||
    ['captured_at','source_requested_at','document_time_origin_ms','config_revision'].some(k=>receipt[k]!==snapshot[k]))fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   r.receipt=receipt;r.code='IMPORTED';notify(r);
  }catch(e){refuse(r,r.attempted?'SESSION_SYNC_OUTCOME_UNKNOWN':SAFE.has(e?.message)?e.message:'BROWSER_HISTORY_RESPONSE_INVALID');}
 }
 return {
  bind:async({account='primary',browserSource='incognito'}={})=>{
   const r=start(account,browserSource);
   try{
    r.tab=await metadata(r);await buyer(r);await buyer(r);bound(r);
    const q={version:1,operation:'history_browser_bind',request_id:crypto.randomUUID(),store:'wildberries',account,buyer_fingerprint:r.fingerprint};
    const reply=await api.runtime.sendNativeMessage('com.localcart.wb_session',q);bound(r);stop(r);
    if(!exact(reply,['version','request_id','store','account','buyer_fingerprint','config_revision','bound','live_verified','authenticated_verified'])||
     reply.version!==1||reply.request_id!==q.request_id||reply.store!=='wildberries'||reply.account!==account||reply.buyer_fingerprint!==r.fingerprint||
     !HEX.test(reply.config_revision)||reply.bound!==true||reply.live_verified!==false||reply.authenticated_verified!==false)fail('BROWSER_HISTORY_PREPARE_FAILED');
    r.code='BOUND';return notify(r);
   }catch(e){refuse(r,SAFE.has(e?.message)?e.message:'BROWSER_HISTORY_PREPARE_FAILED');throw Error(r.code);}
  },
  arm:async({account='primary',timeoutMs=120000,browserSource='incognito'}={})=>{
   if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>120000)fail('BROWSER_HISTORY_CAPTURE_TIMEOUT');
   const r=start(account,browserSource);
   try{
    r.tab=await metadata(r);await buyer(r);bound(r);
    const q={version:1,operation:'history_browser_prepare',request_id:crypto.randomUUID(),store:'wildberries',account,...(browserSource==='profile'?{snapshot_version:7,browser_source:'profile'}:{})};
    r.prepared=await api.runtime.sendNativeMessage('com.localcart.wb_session',q);bound(r);
    if(!prepareReply(r.prepared,q,now()))fail('BROWSER_HISTORY_PREPARE_FAILED');
    await buyer(r);bound(r);if(now()>=r.prepared.valid_until)fail('BROWSER_HISTORY_CAPTURE_EXPIRED');
    r.armedAt=now();r.listener=entry=>{
     if(active!==r||r.error||r.busy||r.attempted||typeof entry?.request?.url!=='string')return;
     let url;try{url=new URL(entry.request.url);}catch{return;}
     // Chrome reports the CORS preflight separately; it is not a purchases response.
     if(url.origin+url.pathname!==ENDPOINT||entry.request.method==='OPTIONS')return;
     r.busy=true;capture(r,entry);
    };
    r.timer=setTimeout(()=>refuse(r,'BROWSER_HISTORY_CAPTURE_TIMEOUT'),Math.max(1,Math.min(timeoutMs,(r.prepared.valid_until-now())*1000)));
    api.devtools.network.onRequestFinished.addListener(r.listener);r.code='ARMED';return notify(r);
   }catch(e){refuse(r,SAFE.has(e?.message)?e.message:'BROWSER_HISTORY_PREPARE_FAILED');throw Error(r.code);}
  },
  receipt:async({account='primary',captureID=active?.captureID,browserSource='incognito'}={})=>{
   if(!['profile','incognito'].includes(browserSource)||api.extension?.inIncognitoContext!==(browserSource==='incognito'))fail('INCOGNITO_REQUIRED');
   if(account!=='primary'||typeof captureID!=='string'||!UUID.test(captureID))fail('BROWSER_HISTORY_ACCOUNT_INVALID');
   const q={version:1,operation:'history_browser_receipt',request_id:crypto.randomUUID(),store:'wildberries',account,capture_id:captureID};
   let reply;try{reply=await api.runtime.sendNativeMessage('com.localcart.wb_session',q);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   if(reply?.error==='BROWSER_HISTORY_RECEIPT_NOT_FOUND')fail('BROWSER_HISTORY_RECEIPT_NOT_FOUND');
   if(!receiptReply(reply,q,captureID,browserSource)||active?.captureID===captureID&&active.snapshotHash&&reply.snapshot_sha256!==active.snapshotHash)fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   if(active?.captureID===captureID){active.receipt=reply;active.error=null;active.code='IMPORTED';return notify(active);}
   return {code:'IMPORTED',capture_id:captureID,account,rows:reply.rows,orders:reply.orders,snapshot_sha256:reply.snapshot_sha256,...sourceReceipt(reply)};
  },
  status:()=>active?notify(active):{code:'IDLE'},
  dispose:()=>{if(active&&!active.attempted)refuse(active,'BROWSER_HISTORY_CANCELLED');else if(active)stop(active);}
 };
}
