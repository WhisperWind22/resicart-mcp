/** Explicit normal-profile Samokat product projection. No cookies, headers, HTTP replay or account data. */
import {bounded} from './oneclick.mjs';
import {decodeResponseBody} from './capture.mjs';
export const SAMOKAT_SOURCE='https://api-web.samokat.ru/search/products';
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,LIMIT=4*1024*1024;
const queryOK=q=>typeof q==='string'&&q.trim().length>0&&q.length<=200&&!/[\x00-\x1f\x7f]/.test(q);
const invalid=()=>{throw Error('SAMOKAT_RESPONSE_INVALID');};
function imageURL(raw){
 if(typeof raw!=='string'||!/^https:\/\/damcdn\.samokat\.ru\/dam-storage-ext-env-prod\/20[0-9]{2}\/(?:0[1-9]|1[0-2])\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\?resolution=480x480$/.test(raw))invalid();return raw;
}
export function samokatRequest(raw,query){
 try{if(typeof raw!=='string'||raw.length>4096)return null;const b=JSON.parse(raw);
  // The observed site serializes this bounded body canonically; reject duplicate keys too.
  return raw===JSON.stringify(b)&&b&&Object.keys(b).sort().join(',')==='query,showcaseIds'&&b.query===query&&Array.isArray(b.showcaseIds)&&b.showcaseIds.length===1&&typeof b.showcaseIds[0]==='string'&&UUID.test(b.showcaseIds[0])?b.showcaseIds[0]:null;
 }catch{return null;}
}
export function projectSamokat(value,query,showcase){
 const results=value?.result;if(!queryOK(query)||!UUID.test(showcase)||!Array.isArray(results)||results.length!==1)invalid();
 const result=results[0],rows=result?.items;if(result?.showcaseId!==showcase||result?.queryCorrection!==query||!Array.isArray(rows)||rows.length<1||rows.length>1000)invalid();
 const seen=new Set(),out=[];
 for(const r of rows){
  if(!r||r.type!=='PRODUCT'||typeof r.id!=='string'||!UUID.test(r.id)||seen.has(r.id)||typeof r.name!=='string'||!r.name.trim()||r.name.length>300||/[\x00-\x1f\x7f]/.test(r.name)||
    typeof r.slug!=='string'||!/^[a-z0-9][a-z0-9-]{0,499}$/.test(r.slug)||!Number.isSafeInteger(r.prices?.current)||r.prices.current<0||r.prices.current>9999999999||
    !Number.isSafeInteger(r.quantity)||r.quantity<0||r.quantity>1000000||!Array.isArray(r.media)||r.media.length>8)invalid();
  const images=r.media.map(m=>{if(!m||Object.keys(m).sort().join(',')!=='type,url'||m.type!=='IMAGE')invalid();return imageURL(m.url);});if(new Set(images).size!==images.length)invalid();seen.add(r.id);
  if(out.length<100)out.push({id:r.id,name:r.name.trim(),url:'https://samokat.ru/product/'+r.slug,price_rub:Math.floor(r.prices.current/100)+'.'+String(r.prices.current%100).padStart(2,'0'),images,showcase_uuid:showcase,quantity_observed:r.quantity});
 }
 return {items:out,source_items:rows.length};
}
export function samokatPage(tab,query){try{const u=new URL(tab.url);return tab.incognito===false&&queryOK(query)&&u.origin==='https://samokat.ru'&&!u.username&&!u.password&&!u.hash&&u.pathname==='/search'&&
 [...u.searchParams.keys()].join(',')==='value'&&u.searchParams.getAll('value').length===1&&u.searchParams.get('value')===query;}catch{return false;}}
function requestURL(raw){return raw===SAMOKAT_SOURCE;}
export function createSamokatPairer({query,armedAt,now=Date.now}={}){
 const rows=new Map();let refusal=null;
 return {get refusal(){return refusal;},clear(){rows.clear();},feed(method,p){
  if(!p||typeof p.requestId!=='string'||p.requestId.length>128)return;const id=p.requestId;let row=rows.get(id);
  if(method==='Network.requestWillBeSent'){
   if(p.redirectResponse&&row){refusal='SAMOKAT_HTTP_BLOCKED';rows.delete(id);return;}
   rows.delete(id);
   if(!requestURL(p.request?.url)||p.request?.method!=='POST'){rows.delete(id);return;}
   if(p.redirectResponse){refusal='SAMOKAT_HTTP_BLOCKED';rows.delete(id);return;}
   const showcase=samokatRequest(p.request.postData,query);if(!showcase){rows.delete(id);refusal='SAMOKAT_RESPONSE_INVALID';return;}
   if(!Number.isFinite(p.wallTime)||p.wallTime*1000<armedAt||p.wallTime*1000>now()+30000||rows.size>=4)return;
   rows.set(id,{captured_at:p.wallTime,showcase});return;
  }
  if(!row)return;
  if(method==='Network.requestServedFromCache'){rows.delete(id);return;}
  if(method==='Network.responseReceived'){
   const r=p.response;if(!requestURL(r?.url)){rows.delete(id);return;}
   if(r.status!==200){refusal='SAMOKAT_HTTP_BLOCKED';rows.delete(id);return;}
   if(r.fromDiskCache||r.fromServiceWorker||r.fromPrefetchCache){rows.delete(id);return;}
   if(r.mimeType!=='application/json'){refusal='SAMOKAT_RESPONSE_INVALID';rows.delete(id);return;}row.response=true;
  }else if(method==='Network.responseReceivedExtraInfo'){
   if(p.statusCode!==200){refusal='SAMOKAT_HTTP_BLOCKED';rows.delete(id);}
  }else if(method==='Network.loadingFinished'){
   if(!Number.isFinite(p.encodedDataLength)||p.encodedDataLength<0||p.encodedDataLength>LIMIT){rows.delete(id);refusal='SAMOKAT_RESPONSE_INVALID';return;}row.finished=true;
  }else if(method==='Network.loadingFailed')rows.delete(id);
 },take(){for(const [id,r] of rows)if(r.response&&r.finished){rows.delete(id);if(now()-r.captured_at*1000<=60000)return {id,captured_at:r.captured_at,showcase:r.showcase};}return null;}};
}
export async function captureSamokat(api,tabId,query,{signal,timeout=45000,now=Date.now}={}){
 if(api.extension?.inIncognitoContext!==false)throw Error('PROFILE_REQUIRED');
 if(!queryOK(query)||!Number.isFinite(timeout)||timeout<=0||timeout>45000)throw Error('SAMOKAT_CAPTURE_INVALID');
 const tab=await api.tabs.get(tabId),owner=await api.tabs.getCurrent();
 if(tab.id!==tabId||!samokatPage(tab,query)||owner?.windowId!==tab.windowId||owner?.incognito!==false)throw Error('TAB_CHANGED');
 if(signal?.aborted)throw Error('CANCELLED');
 const target={tabId},leaseId=crypto.randomUUID(),pairs=createSamokatPairer({query,armedAt:now(),now});
 let attached=false,leased=false,settled=false,busy=false,resolve,reject;
 const outcome=new Promise((a,b)=>{resolve=a;reject=b;});outcome.catch(()=>{});
 const fail=code=>{if(!settled){settled=true;reject(Error(code));}};
 const cancel=()=>fail('CANCELLED'),detach=s=>{if(s.tabId===tabId)fail('SAMOKAT_DEBUGGER_UNAVAILABLE');};
 const changed=(id,change,current)=>{if(id===tabId&&(!samokatPage(current??{...tab,...change},query)||(current?.windowId??tab.windowId)!==tab.windowId))fail('TAB_CHANGED');};
 async function consume(){
  if(settled)return;if(pairs.refusal){fail(pairs.refusal);return;}if(busy)return;const row=pairs.take();if(!row)return;busy=true;
  try{
   const body=await api.debugger.sendCommand(target,'Network.getResponseBody',{requestId:row.id});if(settled)return;if(pairs.refusal){fail(pairs.refusal);return;}
   if(typeof body?.body!=='string'||body.body.length>6*1024*1024)throw Error('SAMOKAT_RESPONSE_INVALID');
   const text=decodeResponseBody(body.body,body.base64Encoded?'base64':'');if(new TextEncoder().encode(text).length>LIMIT)throw Error('SAMOKAT_RESPONSE_INVALID');
   const projection=projectSamokat(JSON.parse(text),query,row.showcase),current=await api.tabs.get(tabId);
   if(current.id!==tabId||current.windowId!==tab.windowId||!samokatPage(current,query))throw Error('TAB_CHANGED');
   if(now()/1000-row.captured_at>60)throw Error('SAMOKAT_CAPTURE_TIMEOUT');
   const snapshot={version:2,store:'samokat',context_id:'home',incognito:false,query,source_url:SAMOKAT_SOURCE,captured_at:row.captured_at,capture_id:crypto.randomUUID(),browser_login_observed:false,
    source_kind:'browser_network_projection',source_method:'POST',source_status:200,content_type:'application/json',...projection};
   if(new TextEncoder().encode(JSON.stringify(snapshot)).length>256*1024)throw Error('SAMOKAT_RESPONSE_INVALID');
   if(pairs.refusal){fail(pairs.refusal);return;}if(!settled){settled=true;resolve(snapshot);}
  }catch(e){fail(['TAB_CHANGED','SAMOKAT_CAPTURE_TIMEOUT'].includes(e.message)?e.message:'SAMOKAT_RESPONSE_INVALID');}finally{busy=false;}
 }
 const event=(s,m,p)=>{if(s.tabId!==tabId||settled)return;pairs.feed(m,p);if(pairs.refusal){fail(pairs.refusal);return;}void consume();};
 const timer=setTimeout(()=>fail('SAMOKAT_CAPTURE_TIMEOUT'),timeout);
 signal?.addEventListener('abort',cancel,{once:true});api.debugger.onEvent.addListener(event);api.debugger.onDetach.addListener(detach);api.tabs.onUpdated.addListener(changed);
 try{
  await Promise.race([api.debugger.attach(target,'1.3').then(async()=>{attached=true;if(settled)try{await api.debugger.detach(target);}catch{}}),outcome]);
  const ack=await Promise.race([api.runtime.sendMessage({operation:'localcart_samokat_watch',leaseId,ownerTabId:owner.id,tabId,browserSource:'profile'}).then(async ack=>{if(settled&&ack?.ok===true)try{await api.runtime.sendMessage({operation:'localcart_samokat_unwatch',leaseId});}catch{}return ack;}),outcome]);
  if(ack?.ok!==true)throw Error('SAMOKAT_DEBUGGER_UNAVAILABLE');leased=true;
  await Promise.race([api.debugger.sendCommand(target,'Network.enable',{maxResourceBufferSize:LIMIT,maxTotalBufferSize:LIMIT}),outcome]);
  if(signal?.aborted)throw Error('CANCELLED');
  await Promise.race([api.tabs.reload(tabId),outcome]);return await outcome;
 }finally{
  settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);api.debugger.onEvent.removeListener(event);api.debugger.onDetach.removeListener(detach);api.tabs.onUpdated.removeListener(changed);pairs.clear();
  if(attached)try{await api.debugger.detach(target);}catch{}
  if(leased)try{await api.runtime.sendMessage({operation:'localcart_samokat_unwatch',leaseId});}catch{}
 }
}
export async function sendSamokat(api,snapshot,request_id=crypto.randomUUID()){
 let r;try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:'import_samokat_browser_catalog',request_id,context_id:'home',snapshot}),55000);}catch{throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');}
 const keys='capture_id,captured_at,context_id,imported,items,live_verified,request_id,snapshot_sha256,store,valid_until,version';
 if(!r||Object.keys(r).sort().join(',')!==keys||r.version!==1||r.request_id!==request_id||r.imported!==true||r.store!=='samokat'||r.context_id!=='home'||r.live_verified!==false||r.capture_id!==snapshot.capture_id||r.captured_at!==snapshot.captured_at||r.valid_until!==snapshot.captured_at+600||r.items!==snapshot.items.length||! /^[a-f0-9]{64}$/.test(r.snapshot_sha256))throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');
 return r;
}
export async function readSamokatReceipt(api,pending){
 const request_id=crypto.randomUUID();let r;
 try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:'samokat_browser_catalog_receipt',request_id,context_id:'home',capture_id:pending.capture_id}),55000);}catch{throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');}
 const keys='capture_id,captured_at,context_id,imported,items,live_verified,request_id,snapshot_sha256,store,valid_until,version';
 if(!r||Object.keys(r).sort().join(',')!==keys||r.version!==1||r.request_id!==request_id||r.imported!==true||r.store!=='samokat'||r.context_id!=='home'||r.live_verified!==false||r.capture_id!==pending.capture_id||r.captured_at!==pending.captured_at||r.valid_until!==pending.captured_at+600||!Number.isInteger(r.items)||r.items<1||r.items>100||! /^[a-f0-9]{64}$/.test(r.snapshot_sha256))throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');
 return r;
}
