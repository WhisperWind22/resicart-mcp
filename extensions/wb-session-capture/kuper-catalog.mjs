/** Explicit normal-profile Kuper product projection. No cookies, headers, HTTP replay or account data. */
import {bounded} from './oneclick.mjs';
import {decodeResponseBody} from './capture.mjs';
export const KUPER_SOURCE='https://web.kuper.ru/api/v3/mweb/multisearch-products';
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,ID=/^[1-9][0-9]{0,19}$/,LIMIT=4*1024*1024;
const queryOK=q=>typeof q==='string'&&q.trim().length>0&&q.length<=200&&!/[\x00-\x1f\x7f]/.test(q);
const invalid=()=>{throw Error('KUPER_RESPONSE_INVALID');};
function imageForSku(raw,sku){
 if(typeof raw!=='string'||raw.length>2048||!/^https:\/\/imgproxy\.kuper\.ru\/imgproxy\/width-auto\/[A-Za-z0-9_-]+={0,2}$/.test(raw))invalid();
 try{const s=raw.split('/').at(-1),decoded=atob(s.replace(/-/g,'+').replace(/_/g,'/'));
  if(!new RegExp('^s3://sb-obs-prod-content-images01/products/'+sku+'/original/[1-9][0-9]?/[A-Za-z0-9%:.+_-]{1,160}/[A-Za-z0-9_-]{1,160}\\.jpe?g$').test(decoded))invalid();
 }catch{invalid();}return raw;
}
export function projectKuper(value){
 const stores=value?.data?.stores,products=value?.data?.products;
 if(!Array.isArray(stores)||!stores.length||stores.length>16||!products||typeof products!=='object'||Array.isArray(products))invalid();
 const storeIDs=new Set(),seen=new Set(),out=[];
 for(const s of stores){
  if(!s||!UUID.test(s.uuid)||storeIDs.has(s.uuid)||typeof s.id!=='string'||!ID.test(s.id)||!s.retailer||typeof s.retailer.id!=='string'||!ID.test(s.retailer.id)||
   typeof s.retailer.name!=='string'||!s.retailer.name.trim()||s.retailer.name.length>150||/[\x00-\x1f\x7f]/.test(s.retailer.name))invalid();
  storeIDs.add(s.uuid);const rows=products[s.uuid];if(!Array.isArray(rows)||rows.length>100)invalid();
  for(const r of rows){
   if(!r||typeof r.id!=='string'||r.id!==r.retailer_sku||!ID.test(r.id)||typeof r.sku!=='string'||!ID.test(r.sku)||typeof r.name!=='string'||!r.name.trim()||r.name.length>300||/[\x00-\x1f\x7f]/.test(r.name)||
    typeof r.slug!=='string'||!/^[a-z0-9][a-z0-9-]{0,499}$/.test(r.slug)||r.canonical_url!==`https://sbermarket.ru/products/${r.sku}-${r.slug}`||
    typeof r.price!=='number'||!Number.isFinite(r.price)||r.price<0||r.price>99999999||Math.abs(r.price*100-Math.round(r.price*100))>0.000001||typeof r.available!=='boolean'||r.price_type!=='per_item'||
    !Array.isArray(r.image_urls)||r.image_urls.length>8)invalid();
   const id=s.uuid+':'+r.sku;if(seen.has(id)||out.length>=100)invalid();seen.add(id);
   const images=r.image_urls.map(url=>imageForSku(url,r.sku));if(new Set(images).size!==images.length)invalid();
   out.push({id,name:r.name.trim(),url:r.canonical_url,price_rub:(Math.round(r.price*100)/100).toFixed(2),images,
    store_uuid:s.uuid,store_id:s.id,retailer_id:s.retailer.id,retailer_name:s.retailer.name.trim(),sku:r.sku,retailer_sku:r.retailer_sku,available_observed:r.available});
  }
 }
 if(!out.length||Object.keys(products).length!==storeIDs.size||Object.keys(products).some(k=>!storeIDs.has(k)))invalid();
 return out;
}
export function kuperPage(tab,query){try{const u=new URL(tab.url);return tab.incognito===false&&queryOK(query)&&u.origin==='https://web.kuper.ru'&&!u.username&&!u.password&&!u.hash&&u.pathname==='/multisearch'&&
 [...u.searchParams.keys()].join(',')==='q'&&u.searchParams.getAll('q').length===1&&u.searchParams.get('q')===query;}catch{return false;}}
function requestURL(raw,query){try{const u=new URL(raw),keys=new Set(['lat','lon','verticals','q','sku_per_store','ads_identity_ads_promo_identity_site_uid','ads_identity_ads_promo_identity_placement_uid']);
 return u.origin==='https://web.kuper.ru'&&!u.username&&!u.password&&!u.hash&&u.pathname==='/api/v3/mweb/multisearch-products'&&u.href.length<=12000&&
 [...u.searchParams.keys()].every(k=>keys.has(k)&&u.searchParams.getAll(k).length===1)&&u.searchParams.get('q')===query;
 }catch{return false;}}
export function createKuperPairer({query,armedAt,now=Date.now}={}){
 const rows=new Map();let refusal=null;
 return {get refusal(){return refusal;},clear(){rows.clear();},feed(method,p){
  if(!p||typeof p.requestId!=='string'||p.requestId.length>128)return;const id=p.requestId;let row=rows.get(id);
  if(method==='Network.requestWillBeSent'){
   if(p.redirectResponse&&row){refusal='KUPER_HTTP_BLOCKED';rows.delete(id);return;}
   rows.delete(id);
   if(!requestURL(p.request?.url,query)||p.request?.method!=='GET'){rows.delete(id);return;}
   if(p.redirectResponse){refusal='KUPER_HTTP_BLOCKED';rows.delete(id);return;}
   if(!Number.isFinite(p.wallTime)||p.wallTime*1000<armedAt||p.wallTime*1000>now()+30000||rows.size>=4)return;
   rows.set(id,{captured_at:p.wallTime});return;
  }
  if(!row)return;
  if(method==='Network.requestServedFromCache'){rows.delete(id);return;}
  if(method==='Network.responseReceived'){
   const r=p.response;if(!requestURL(r?.url,query)){rows.delete(id);return;}
   if(r.status!==200){refusal='KUPER_HTTP_BLOCKED';rows.delete(id);return;}
   if(r.fromDiskCache||r.fromServiceWorker||r.fromPrefetchCache){rows.delete(id);return;}
   if(r.mimeType!=='application/json'){refusal='KUPER_RESPONSE_INVALID';rows.delete(id);return;}row.response=true;
  }else if(method==='Network.responseReceivedExtraInfo'){
   if(p.statusCode!==200){refusal='KUPER_HTTP_BLOCKED';rows.delete(id);}
  }else if(method==='Network.loadingFinished'){
   if(!Number.isFinite(p.encodedDataLength)||p.encodedDataLength<0||p.encodedDataLength>LIMIT){rows.delete(id);refusal='KUPER_RESPONSE_INVALID';return;}row.finished=true;
  }else if(method==='Network.loadingFailed')rows.delete(id);
 },take(){for(const [id,r] of rows)if(r.response&&r.finished){rows.delete(id);if(now()-r.captured_at*1000<=60000)return {id,captured_at:r.captured_at};}return null;}};
}
export async function captureKuper(api,tabId,query,{signal,timeout=45000,now=Date.now}={}){
 if(api.extension?.inIncognitoContext!==false)throw Error('PROFILE_REQUIRED');
 if(!queryOK(query)||!Number.isFinite(timeout)||timeout<=0||timeout>45000)throw Error('KUPER_CAPTURE_INVALID');
 const tab=await api.tabs.get(tabId),owner=await api.tabs.getCurrent();
 if(tab.id!==tabId||!kuperPage(tab,query)||owner?.windowId!==tab.windowId||owner?.incognito!==false)throw Error('TAB_CHANGED');
 if(signal?.aborted)throw Error('CANCELLED');
 const target={tabId},leaseId=crypto.randomUUID(),pairs=createKuperPairer({query,armedAt:now(),now});
 let attached=false,leased=false,settled=false,busy=false,resolve,reject;
 const outcome=new Promise((a,b)=>{resolve=a;reject=b;});outcome.catch(()=>{});
 const fail=code=>{if(!settled){settled=true;reject(Error(code));}};
 const cancel=()=>fail('CANCELLED'),detach=s=>{if(s.tabId===tabId)fail('KUPER_DEBUGGER_UNAVAILABLE');};
 const changed=(id,change,current)=>{if(id===tabId&&(!kuperPage(current??{...tab,...change},query)||(current?.windowId??tab.windowId)!==tab.windowId))fail('TAB_CHANGED');};
 async function consume(){
  if(settled)return;if(pairs.refusal){fail(pairs.refusal);return;}if(busy)return;const row=pairs.take();if(!row)return;busy=true;
  try{
   const body=await api.debugger.sendCommand(target,'Network.getResponseBody',{requestId:row.id});if(settled)return;
   if(typeof body?.body!=='string'||body.body.length>6*1024*1024)throw Error('KUPER_RESPONSE_INVALID');
   const text=decodeResponseBody(body.body,body.base64Encoded?'base64':'');if(new TextEncoder().encode(text).length>LIMIT)throw Error('KUPER_RESPONSE_INVALID');
   const items=projectKuper(JSON.parse(text)),current=await api.tabs.get(tabId);
   if(settled)return;if(pairs.refusal){fail(pairs.refusal);return;}
   if(current.id!==tabId||current.windowId!==tab.windowId||!kuperPage(current,query))throw Error('TAB_CHANGED');
   if(now()/1000-row.captured_at>60)throw Error('KUPER_CAPTURE_TIMEOUT');
   const snapshot={version:2,store:'kuper',context_id:'home',incognito:false,query,source_url:KUPER_SOURCE,captured_at:row.captured_at,capture_id:crypto.randomUUID(),browser_login_observed:false,
    source_kind:'browser_network_projection',source_method:'GET',source_status:200,content_type:'application/json',items};
   if(new TextEncoder().encode(JSON.stringify(snapshot)).length>256*1024)throw Error('KUPER_RESPONSE_INVALID');
   if(!settled){settled=true;resolve(snapshot);}
  }catch(e){fail(['TAB_CHANGED','KUPER_CAPTURE_TIMEOUT'].includes(e.message)?e.message:'KUPER_RESPONSE_INVALID');}finally{busy=false;}
 }
 const event=(s,m,p)=>{if(s.tabId!==tabId||settled)return;pairs.feed(m,p);void consume();};
 const timer=setTimeout(()=>fail('KUPER_CAPTURE_TIMEOUT'),timeout);
 signal?.addEventListener('abort',cancel,{once:true});api.debugger.onEvent.addListener(event);api.debugger.onDetach.addListener(detach);api.tabs.onUpdated.addListener(changed);
 try{
  await Promise.race([api.debugger.attach(target,'1.3').then(async()=>{attached=true;if(settled)try{await api.debugger.detach(target);}catch{}}),outcome]);
  const ack=await Promise.race([api.runtime.sendMessage({operation:'localcart_kuper_watch',leaseId,ownerTabId:owner.id,tabId,browserSource:'profile'}).then(async ack=>{if(settled&&ack?.ok===true)try{await api.runtime.sendMessage({operation:'localcart_kuper_unwatch',leaseId});}catch{}return ack;}),outcome]);
  if(ack?.ok!==true)throw Error('KUPER_DEBUGGER_UNAVAILABLE');leased=true;
  await Promise.race([api.debugger.sendCommand(target,'Network.enable',{maxResourceBufferSize:LIMIT,maxTotalBufferSize:LIMIT}),outcome]);
  if(signal?.aborted)throw Error('CANCELLED');
  await Promise.race([api.tabs.reload(tabId),outcome]);return await outcome;
 }finally{
  settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);api.debugger.onEvent.removeListener(event);api.debugger.onDetach.removeListener(detach);api.tabs.onUpdated.removeListener(changed);pairs.clear();
  if(attached)try{await api.debugger.detach(target);}catch{}
  if(leased)try{await api.runtime.sendMessage({operation:'localcart_kuper_unwatch',leaseId});}catch{}
 }
}
export async function sendKuper(api,snapshot,request_id=crypto.randomUUID()){
 let r;try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:'import_kuper_browser_catalog',request_id,context_id:'home',snapshot}),55000);}catch{throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');}
 const keys='capture_id,captured_at,context_id,imported,items,live_verified,request_id,snapshot_sha256,store,valid_until,version';
 if(!r||Object.keys(r).sort().join(',')!==keys||r.version!==1||r.request_id!==request_id||r.imported!==true||r.store!=='kuper'||r.context_id!=='home'||r.live_verified!==false||r.capture_id!==snapshot.capture_id||r.captured_at!==snapshot.captured_at||r.valid_until!==snapshot.captured_at+600||r.items!==snapshot.items.length||! /^[a-f0-9]{64}$/.test(r.snapshot_sha256))throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');
 return r;
}
export async function readKuperReceipt(api,pending){
 const request_id=crypto.randomUUID();let r;
 try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:'kuper_browser_catalog_receipt',request_id,context_id:'home',capture_id:pending.capture_id}),55000);}catch{throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');}
 const keys='capture_id,captured_at,context_id,imported,items,live_verified,request_id,snapshot_sha256,store,valid_until,version';
 if(!r||Object.keys(r).sort().join(',')!==keys||r.version!==1||r.request_id!==request_id||r.imported!==true||r.store!=='kuper'||r.context_id!=='home'||r.live_verified!==false||r.capture_id!==pending.capture_id||r.captured_at!==pending.captured_at||r.valid_until!==pending.captured_at+600||!Number.isInteger(r.items)||r.items<1||r.items>100||! /^[a-f0-9]{64}$/.test(r.snapshot_sha256))throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');
 return r;
}
