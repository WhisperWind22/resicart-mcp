/** Shared public X5 collector with brand-scoped observed store routes. No credentials or HTTP replay. */
import {bounded} from './oneclick.mjs';
import {decodeResponseBody} from './capture.mjs';
const LIMIT=4*1024*1024;
const queryOK=q=>typeof q==='string'&&q.trim().length>0&&q.length<=200&&!/[\x00-\x1f\x7f]/.test(q);
const PROFILES=Object.freeze({
 perekrestok:Object.freeze({store:'perekrestok',storeCode:'B505',source:'https://x5m.x5.ru/tcx/api/catalog/v3/stores/B505/search',origins:Object.freeze(['https://perekrestok.ru','https://www.perekrestok.ru']),searchPath:'/search',prefix:'PEREKRESTOK',genitive:'Перекрёстка',dative:'Перекрёстку'}),
 pyaterochka:Object.freeze({store:'pyaterochka',storeCode:'5413',source:'https://5d.5ka.ru/api/catalog/v3/stores/5413/search',origins:Object.freeze(['https://5ka.ru']),searchPath:'/search/',prefix:'PYATEROCHKA',genitive:'Пятёрочки',dative:'Пятёрочке'})
});
export function x5Profile(store){if(typeof store!=='string'||!Object.hasOwn(PROFILES,store))throw Error('X5_STORE_UNSUPPORTED');return PROFILES[store];}
export function createX5Catalog(store){
 const profile=x5Profile(store),SOURCE=profile.source,sourceURL=new URL(SOURCE),code=value=>profile.prefix+'_'+value;
 const invalid=()=>{throw Error(code('RESPONSE_INVALID'));};
 const storeCodeOK=value=>store==='pyaterochka'?typeof value==='string'&&/^[A-Z0-9]{4}$/.test(value)&&value!=='B505':value===profile.storeCode;
 function descriptor(raw){
  try{const u=new URL(raw),match=store==='pyaterochka'?/^\/api\/catalog\/v3\/stores\/([A-Z0-9]{4})\/search$/.exec(u.pathname):null;
   const storeCode=store==='pyaterochka'?match?.[1]:profile.storeCode;
   return u.origin===sourceURL.origin&&!u.username&&!u.password&&!u.hash&&storeCodeOK(storeCode)&&
    (store==='pyaterochka'||u.pathname===sourceURL.pathname)?{store_code:storeCode,source_url:u.origin+u.pathname}:null;
  }catch{return null;}
 }
function imageURL(raw){
 if(typeof raw!=='string'||raw.length>2048||!/^https:\/\/catalog-images\.x5static\.net\/product\/(?:[1-9][0-9]{0,15}|[a-f0-9]{32})-(?:main|additional)\/800x800\.jpeg(?:\?updated_at=20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z)?$/.test(raw))invalid();return raw;
}
function request(raw,query){
 try{const u=new URL(raw);return queryOK(query)&&Boolean(descriptor(raw))&&
  [...u.searchParams.keys()].sort().join(',')==='include_restrict,limit,mode,q'&&u.searchParams.get('mode')==='delivery'&&u.searchParams.get('include_restrict')==='true'&&u.searchParams.get('q')===query&&u.searchParams.get('limit')==='12';}catch{return false;}
}
function project(value,query,storeCode=profile.storeCode){
 const rows=value?.products;if(!queryOK(query)||!storeCodeOK(storeCode)||!Array.isArray(rows)||rows.length<1||rows.length>1000)invalid();
 const seen=new Set(),out=[],price=p=>typeof p==='string'&&/^(?:0|[1-9][0-9]{0,7})\.[0-9]{2}$/.test(p);
 for(const r of rows){
  if(!r||!Number.isSafeInteger(r.plu)||r.plu<1||r.plu>999999999999999||seen.has(r.plu)||typeof r.name!=='string'||!r.name.trim()||r.name.length>300||/[\x00-\x1f\x7f]/.test(r.name)||!price(r.prices?.regular)||r.prices.discount!==null&&!price(r.prices.discount)||!Array.isArray(r.image_links?.normal)||r.image_links.normal.length>8)invalid();
  const images=r.image_links.normal.map(imageURL);if(new Set(images).size!==images.length)invalid();seen.add(r.plu);
  if(out.length<100)out.push({id:String(r.plu),name:r.name.trim(),url:null,price_rub:r.prices.discount??r.prices.regular,images});
 }
 return {items:out,source_items:rows.length,store_code:storeCode};
}
function page(tab,query){try{const u=new URL(tab.url);return tab.incognito===false&&queryOK(query)&&profile.origins.includes(u.origin)&&!u.username&&!u.password&&!u.hash&&u.pathname===profile.searchPath&&
 [...u.searchParams.keys()].join(',')==='text'&&u.searchParams.get('text')===query;}catch{return false;}}
function createPairer({query,armedAt,now=Date.now}={}){
 const rows=new Map();let refusal=null;
 return {get refusal(){return refusal;},clear(){rows.clear();},valid(pair){return rows.get(pair.id)===pair.token;},feed(method,p){
  if(!p||typeof p.requestId!=='string'||p.requestId.length>128)return;const id=p.requestId;let row=rows.get(id);
  if(method==='Network.requestWillBeSent'){
   if(p.redirectResponse&&row){refusal=code('HTTP_BLOCKED');rows.delete(id);return;}
   // Replace the identity before validating new input; an old complete pair cannot survive reuse.
   rows.delete(id);
   if(!request(p.request?.url,query)||p.request?.method!=='GET')return;
   if(p.redirectResponse){refusal=code('HTTP_BLOCKED');return;}
   if(!Number.isFinite(p.wallTime)||p.wallTime*1000<armedAt||p.wallTime*1000>now()+30000||rows.size>=4)return;
   rows.set(id,{captured_at:p.wallTime,url:p.request.url,descriptor:descriptor(p.request.url)});return;
  }
  if(!row)return;
  if(method==='Network.requestServedFromCache'){rows.delete(id);return;}
  if(method==='Network.responseReceived'){
   const r=p.response;if(r?.url!==row.url||!request(r?.url,query)){rows.delete(id);return;}
   if(r.status!==200){refusal=code('HTTP_BLOCKED');rows.delete(id);return;}
   if(r.fromDiskCache||r.fromServiceWorker||r.fromPrefetchCache){rows.delete(id);return;}
   if(r.mimeType!=='application/json'){refusal=code('RESPONSE_INVALID');rows.delete(id);return;}row.response=true;
  }else if(method==='Network.responseReceivedExtraInfo'){
   if(p.statusCode!==200){refusal=code('HTTP_BLOCKED');rows.delete(id);}
  }else if(method==='Network.loadingFinished'){
   if(!Number.isFinite(p.encodedDataLength)||p.encodedDataLength<0||p.encodedDataLength>LIMIT){rows.delete(id);refusal=code('RESPONSE_INVALID');return;}row.finished=true;
  }else if(method==='Network.loadingFailed')rows.delete(id);
 },take(){for(const [id,r] of rows)if(r.response&&r.finished&&!r.taken){r.taken=true;if(now()-r.captured_at*1000<=60000)return {id,captured_at:r.captured_at,descriptor:r.descriptor,token:r};}return null;}};
}
async function capture(api,tabId,query,{signal,timeout=45000,now=Date.now,onReady=()=>{}}={}){
 if(api.extension?.inIncognitoContext!==false)throw Error('PROFILE_REQUIRED');
 if(typeof onReady!=='function'||!queryOK(query)||!Number.isFinite(timeout)||timeout<=0||timeout>45000)throw Error(code('CAPTURE_INVALID'));
 const tab=await api.tabs.get(tabId),owner=await api.tabs.getCurrent();
 if(tab.id!==tabId||!page(tab,query)||owner?.windowId!==tab.windowId||owner?.incognito!==false)throw Error('TAB_CHANGED');
 if(signal?.aborted)throw Error('CANCELLED');
 const target={tabId},leaseId=crypto.randomUUID(),pairs=createPairer({query,armedAt:now(),now});
 let attached=false,leased=false,settled=false,busy=false,resolve,reject;
 const outcome=new Promise((a,b)=>{resolve=a;reject=b;});outcome.catch(()=>{});
 const fail=code=>{if(!settled){settled=true;reject(Error(code));}};
 const cancel=()=>fail('CANCELLED'),detach=s=>{if(s.tabId===tabId)fail(code('DEBUGGER_UNAVAILABLE'));};
 const changed=(id,change,current)=>{if(id===tabId&&(!page(current??{...tab,...change},query)||(current?.windowId??tab.windowId)!==tab.windowId))fail('TAB_CHANGED');};
 async function consume(){
  if(settled)return;if(pairs.refusal){fail(pairs.refusal);return;}if(busy)return;const row=pairs.take();if(!row)return;busy=true;
  try{
   const body=await api.debugger.sendCommand(target,'Network.getResponseBody',{requestId:row.id});if(settled)return;if(pairs.refusal){fail(pairs.refusal);return;}
   if(typeof body?.body!=='string'||body.body.length>6*1024*1024)throw Error(code('RESPONSE_INVALID'));
   const text=decodeResponseBody(body.body,body.base64Encoded?'base64':'');if(new TextEncoder().encode(text).length>LIMIT)throw Error(code('RESPONSE_INVALID'));
   if(!pairs.valid(row))throw Error(code('RESPONSE_INVALID'));
   const projection=project(JSON.parse(text),query,row.descriptor.store_code),current=await api.tabs.get(tabId);
   if(!pairs.valid(row))throw Error(code('RESPONSE_INVALID'));
   if(current.id!==tabId||current.windowId!==tab.windowId||!page(current,query))throw Error('TAB_CHANGED');
   if(now()/1000-row.captured_at>60)throw Error(code('CAPTURE_TIMEOUT'));
   const snapshot={version:2,store,context_id:'home',incognito:false,query,source_url:row.descriptor.source_url,captured_at:row.captured_at,capture_id:crypto.randomUUID(),browser_login_observed:false,
    source_kind:'browser_network_projection',source_method:'GET',source_status:200,content_type:'application/json',...projection};
   if(new TextEncoder().encode(JSON.stringify(snapshot)).length>256*1024)throw Error(code('RESPONSE_INVALID'));
   if(pairs.refusal){fail(pairs.refusal);return;}if(!pairs.valid(row))throw Error(code('RESPONSE_INVALID'));if(!settled){settled=true;resolve(snapshot);}
  }catch(e){fail(['TAB_CHANGED',code('CAPTURE_TIMEOUT')].includes(e.message)?e.message:code('RESPONSE_INVALID'));}finally{busy=false;}
 }
 const event=(s,m,p)=>{if(s.tabId!==tabId||settled)return;pairs.feed(m,p);if(pairs.refusal){fail(pairs.refusal);return;}void consume();};
 const timer=setTimeout(()=>fail(code('CAPTURE_TIMEOUT')),timeout);
 signal?.addEventListener('abort',cancel,{once:true});api.debugger.onEvent.addListener(event);api.debugger.onDetach.addListener(detach);api.tabs.onUpdated.addListener(changed);
 try{
  await Promise.race([api.debugger.attach(target,'1.3').then(async()=>{attached=true;if(settled)try{await api.debugger.detach(target);}catch{}}),outcome]);
  const ack=await Promise.race([api.runtime.sendMessage({operation:'localcart_'+store+'_watch',leaseId,ownerTabId:owner.id,tabId,browserSource:'profile'}).then(async ack=>{if(settled&&ack?.ok===true)try{await api.runtime.sendMessage({operation:'localcart_'+store+'_unwatch',leaseId});}catch{}return ack;}),outcome]);
  if(ack?.ok!==true)throw Error(code('DEBUGGER_UNAVAILABLE'));leased=true;
  await Promise.race([api.debugger.sendCommand(target,'Network.enable',{maxResourceBufferSize:LIMIT,maxTotalBufferSize:LIMIT}),outcome]);
  if(signal?.aborted)throw Error('CANCELLED');
  // Observe the user's ordinary search; never replay an API request or reload the page.
  onReady();return await outcome;
 }finally{
  settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);api.debugger.onEvent.removeListener(event);api.debugger.onDetach.removeListener(detach);api.tabs.onUpdated.removeListener(changed);pairs.clear();
  if(attached)try{await api.debugger.detach(target);}catch{}
  if(leased)try{await api.runtime.sendMessage({operation:'localcart_'+store+'_unwatch',leaseId});}catch{}
 }
}
async function send(api,snapshot,request_id=crypto.randomUUID()){
 let r;try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:'import_'+store+'_browser_catalog',request_id,context_id:'home',snapshot}),55000);}catch{throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');}
 const keys='capture_id,captured_at,context_id,imported,items,live_verified,request_id,snapshot_sha256,store,valid_until,version';
 if(!r||Object.keys(r).sort().join(',')!==keys||r.version!==1||r.request_id!==request_id||r.imported!==true||r.store!==store||r.context_id!=='home'||r.live_verified!==false||r.capture_id!==snapshot.capture_id||r.captured_at!==snapshot.captured_at||r.valid_until!==snapshot.captured_at+600||r.items!==snapshot.items.length||! /^[a-f0-9]{64}$/.test(r.snapshot_sha256))throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');
 return r;
}
async function readReceipt(api,pending){
 const request_id=crypto.randomUUID();let r;
 try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{version:1,operation:store+'_browser_catalog_receipt',request_id,context_id:'home',capture_id:pending.capture_id}),55000);}catch{throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');}
 const keys='capture_id,captured_at,context_id,imported,items,live_verified,request_id,snapshot_sha256,store,valid_until,version';
 if(!r||Object.keys(r).sort().join(',')!==keys||r.version!==1||r.request_id!==request_id||r.imported!==true||r.store!==store||r.context_id!=='home'||r.live_verified!==false||r.capture_id!==pending.capture_id||r.captured_at!==pending.captured_at||r.valid_until!==pending.captured_at+600||!Number.isInteger(r.items)||r.items<1||r.items>100||! /^[a-f0-9]{64}$/.test(r.snapshot_sha256))throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');
 return r;
}
return Object.freeze({source:SOURCE,imageURL,request,project,page,createPairer,capture,send,readReceipt});
}
