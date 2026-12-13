/** One successful WB catalog request via a temporary, visible Chrome debugger attachment.
 * No DevTools UI, remote debugging port, Runtime.evaluate, request replay or CAPTCHA solver.
 */
import {PATHS,capture,decodeResponseBody,bodyCaptureError} from './capture.mjs';
import {validateReceipt,NativeImportError} from './native-bridge.mjs';
import {validateBrowserSource} from './stores.mjs';
const LIMIT=4*1024*1024;
const HEADERS=new Set(['authorization','deviceid','x-userid','x-spa-version','user-agent','cookie','accept',
 'accept-language','sec-ch-ua','sec-ch-ua-mobile','sec-ch-ua-platform','x-requested-with','sec-fetch-dest','sec-fetch-mode','sec-fetch-site']);
const LEASE_FAILURES=new Set(['sender_id','sender_url','request_invalid','lease_mismatch','worker_profile','active_lease','owner_id','target_id','owner_profile','target_profile','owner_window','owner_url','target_page','internal_read','internal_cleanup','internal_lookup','internal_write','internal_alarm','internal_other']);
const SEARCH='https://www.wildberries.ru/catalog/0/search.aspx?search=%D1%84%D1%83%D1%82%D0%B1%D0%BE%D0%BB%D0%BA%D0%B0';
const ROUTE_KINDS=new Map([
 ['/__internal/u-search/exactmatch/ru/common/v18/search','current_search'],
 ['/__internal/u-card/cards/v4/detail','current_card'],
 ['/__internal/search/exactmatch/ru/common/v18/search','legacy_search'],
 ['/__internal/card/cards/v4/detail','legacy_card']
]);
function route(url){try{const u=new URL(url);return u.origin==='https://www.wildberries.ru'&&!u.username&&!u.password&&!u.hash&&PATHS.has(u.pathname);}catch{return false;}}
function pageOK(tab,incognito=true){try{const u=new URL(tab.url);return tab.incognito===incognito&&u.origin==='https://www.wildberries.ru'&&!u.username&&!u.password&&!u.hash&&
 (u.pathname==='/'||/^\/catalog\/(?:0\/search\.aspx|[0-9]+\/detail\.aspx)$/.test(u.pathname));}catch{return false;}}
function headers(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length>128)throw Error('WB_HEADERS_NOT_EXPOSED');
 const out=Object.create(null);let bytes=0;
 for(const [name,value] of Object.entries(raw)){
  const k=name.toLowerCase();if(!HEADERS.has(k))continue;
  if(Object.hasOwn(out,k)||typeof value!=='string'||!value.length||value.length>(k==='cookie'?65536:8192)||/[^\x20-\x7e]/.test(value))throw Error('WB_HEADERS_NOT_EXPOSED');
  bytes+=value.length;if(bytes>98304)throw Error('WB_HEADERS_NOT_EXPOSED');out[k]=value;
 }
 return out;
}
export function createPairer({now=Date.now,armedAt=now(),observe=()=>{}}={}){
 const rows=new Map(),denied=new Set();let refusal=null;
 function discard(id){rows.delete(id);denied.add(id);if(denied.size>128)denied.delete(denied.values().next().value);}
 return {
  clear(){rows.clear();denied.clear();refusal=null;},
  get refusal(){return refusal;},
  feed(method,p){
   if(!p||typeof p.requestId!=='string'||p.requestId.length>128||denied.has(p.requestId))return;
   const id=p.requestId;
   if(!['Network.requestWillBeSent','Network.requestWillBeSentExtraInfo','Network.responseReceived',
    'Network.responseReceivedExtraInfo','Network.loadingFinished','Network.loadingFailed'].includes(method))return;
   for(const [k,r] of rows)if(now()-r.first>60000)rows.delete(k);
   if(!rows.has(id)){
    if(rows.size>=16){
     // Unclassified ExtraInfo may precede its request; never let unrelated
     // traffic evict an already identified catalog request.
     const pending=[...rows].find(([,row])=>!row.request);
     if(pending){rows.delete(pending[0]);observe('evicted');}
     else if(method==='Network.requestWillBeSent'&&p.request?.method==='GET'&&route(p.request.url)&&!p.redirectResponse)
      {rows.delete(rows.keys().next().value);observe('evicted');observe('evicted_matched');}
     else return;
    }
    rows.set(id,{first:now()});
   }
   const r=rows.get(id);
   try{
    if(method==='Network.requestWillBeSent'){
     if(r.request||p.redirectResponse||p.request?.method!=='GET'||!route(p.request.url)||!Number.isFinite(p.wallTime)||
      p.wallTime*1000<armedAt||p.wallTime*1000>now()+30000){if(route(p.request?.url))observe('request_rejected');discard(id);return;}
     r.request={url:p.request.url,method:'GET',headers:headers(p.request.headers)};r.captured=p.wallTime*1000;observe('matched');
    }else if(method==='Network.requestWillBeSentExtraInfo'){
     // CDP explicitly permits this event before requestWillBeSent. Hold only a
     // bounded allowlisted header map briefly; export only after exact-route matching.
     if(r.extra){discard(id);return;}r.extra=headers(p.headers);if(r.request)observe('extra_matched');
    }else if(method==='Network.responseReceived'){
     if(!r.request||p.response?.url!==r.request.url){if(route(p.response?.url))observe('response_unpaired');discard(id);return;}
     if(p.response.fromDiskCache||p.response.fromServiceWorker||p.response.fromPrefetchCache){observe('cached');discard(id);return;}
     if([401,403,429,498].includes(p.response.status)){refusal='WB_HTTP_BLOCKED';discard(id);return;}
     if(p.response.status!==200){observe('http_other');discard(id);return;}
     const mime=String(p.response.mimeType??'').toLowerCase();
     if(!['application/json','text/plain'].includes(mime)){observe('mime_other');discard(id);return;}
     r.response={status:200,content:{mimeType:mime}};observe('response_ok');
    }else if(method==='Network.responseReceivedExtraInfo'){
     if(p.statusCode!==200){discard(id);return;}
    }else if(method==='Network.loadingFinished'){
     if(!Number.isFinite(p.encodedDataLength)||p.encodedDataLength<0||p.encodedDataLength>6*1024*1024){discard(id);return;}
     r.finished=true;if(r.request)observe('finished');
    }else discard(id);
   }catch{observe('invalid_event');discard(id);}
  },
  take(){
   for(const [id,r] of rows){
    if(!r.request||!r.response||!r.extra||!r.finished)continue;
    rows.delete(id);
    if(now()-r.captured>60000){observe('stale');continue;}
    if(!Object.hasOwn(r.extra,'cookie')){observe('no_wire_cookie');continue;}
    observe('paired');
    const h={...r.request.headers,...r.extra};
    return {id,entry:{startedDateTime:new Date(r.captured).toISOString(),
     request:{url:r.request.url,method:'GET',headers:Object.entries(h).map(([name,value])=>({name,value}))},response:r.response}};
   }
   return null;
  }
 };
}
export async function captureWB(api,tabId,{signal,timeout=45000,now=Date.now,browserSource='incognito'}={}){
 if(signal?.aborted)throw Error('CANCELLED');
 const incognito=validateBrowserSource(browserSource)==='incognito';
 if(api.extension?.inIncognitoContext!==incognito)throw Error(incognito?'INCOGNITO_REQUIRED':'PROFILE_REQUIRED');
 const tab=await api.tabs.get(tabId);if(tab?.id!==tabId||!pageOK(tab,incognito))throw Error('TAB_CHANGED');
 const metrics={requests:0,exact_requests:0,unknown_catalog:0,extra:0,extra_matched:0,matched:0,request_rejected:0,
  response_ok:0,response_unpaired:0,finished:0,cached:0,http_other:0,mime_other:0,invalid_event:0,stale:0,
  no_wire_cookie:0,paired:0,evicted:0,evicted_matched:0,body_invalid:0};
 if(!api.debugger?.attach){const error=Error('WB_DEBUGGER_UNAVAILABLE');error.wb_observation={phase:'attach',...metrics,reason:'api_missing'};throw error;}
 const observe=key=>{if(Object.hasOwn(metrics,key))metrics[key]=Math.min(9999,metrics[key]+1);};
 let phase='owner',bodyError=null,routeKind=null,mimeKind=null,reason=null,leaseReason=null;
 const target={tabId},armedAt=now(),pairs=createPairer({now,armedAt,observe});
 let attached=false,leased=false,finished=false,settled=false,busy=false,timer,resolve,reject;
 const leaseId=crypto.randomUUID();
 const unwatch=()=>api.runtime.sendMessage({operation:'localcart_wb_unwatch',leaseId}).catch(()=>{});
 const outcome=new Promise((a,b)=>{resolve=a;reject=b;});outcome.catch(()=>{});
 const fail=code=>{if(!settled){settled=true;reject(Error(code));}};
 const cancel=()=>fail('CANCELLED');
 const onDetach=s=>{if(s.tabId===tabId){reason='debugger_detached';fail('WB_DEBUGGER_UNAVAILABLE');}};
 const onTab=(id,change,current)=>{
  if(id!==tabId)return;
  if(current&&(current.incognito!==incognito||current.windowId!==tab.windowId)){fail('TAB_CHANGED');return;}
  if(change.url&&!pageOK({...tab,url:change.url},incognito))fail('NEEDS_USER');
 };
 async function consume(){
  if(busy||settled)return;const row=pairs.take();if(!row)return;busy=true;
  routeKind=ROUTE_KINDS.get(new URL(row.entry.request.url).pathname)??null;
  mimeKind=row.entry.response.content.mimeType==='text/plain'?'text':row.entry.response.content.mimeType==='application/json'?'json':null;
  try{
   phase='body';const result=await api.debugger.sendCommand(target,'Network.getResponseBody',{requestId:row.id});
   if(settled)return;
   if(typeof result?.body!=='string'||result.body.length>6*1024*1024)throw Error('WB_RESPONSE_TOO_LARGE');
   const body=decodeResponseBody(result.body,result.base64Encoded?'base64':'');
   if(new TextEncoder().encode(body).length>LIMIT)throw Error('WB_RESPONSE_TOO_LARGE');
   const snapshot=capture(row.entry,body,{now:now(),armedAt});
   const current=await api.tabs.get(tabId);
   if(current.id!==tabId||!pageOK(current,incognito)||current.windowId!==tab.windowId)throw Error('TAB_CHANGED');
   if(!settled){settled=true;resolve(snapshot);}
  }catch(e){
   if(e?.message==='WB_HEADERS_NOT_EXPOSED'||e?.message==='TAB_CHANGED')fail(e.message);
   else {observe('body_invalid');if(['WB_RESPONSE_EMPTY','WB_RESPONSE_NON_JSON','WB_RESPONSE_TOO_LARGE','WB_RESPONSE_ENCODING','WB_PRODUCTS_UNVERIFIED','WB_DEST_REQUIRED','WB_REQUEST_NOT_ELIGIBLE','WB_REQUEST_NOT_FRESH','WB_HEADERS_INVALID'].includes(e?.message))bodyError=e.message;if(!bodyCaptureError(e?.message))fail('WB_CAPTURE_TIMEOUT');}
  }finally{busy=false;if(!settled){phase='observe';void consume();}}
 }
 const onEvent=(source,method,params)=>{
  if(settled||source.tabId!==tabId||source.sessionId)return;
  if(method==='Network.requestWillBeSent'){
   observe('requests');
   if(route(params?.request?.url))observe('exact_requests');
   else try{const u=new URL(params?.request?.url);if(u.origin==='https://www.wildberries.ru'&&/^\/__internal\/(?:u-)?(?:search\/exactmatch\/ru\/common|card\/cards)\/v[0-9]+\/(?:search|detail)$/.test(u.pathname))observe('unknown_catalog');}catch{}
  }else if(method==='Network.requestWillBeSentExtraInfo')observe('extra');
  pairs.feed(method,params);if(pairs.refusal)fail(pairs.refusal);else void consume();
 };
 timer=setTimeout(()=>fail('WB_CAPTURE_TIMEOUT'),timeout);
 signal?.addEventListener('abort',cancel,{once:true});
 api.debugger.onEvent.addListener(onEvent);api.debugger.onDetach.addListener(onDetach);api.tabs.onUpdated.addListener(onTab);
 try{
  const owner=await Promise.race([api.tabs.getCurrent(),outcome]);
  if(!Number.isInteger(owner?.id)||owner.id===tabId||owner.incognito!==incognito||owner.windowId!==tab.windowId)throw Error('TAB_CHANGED');
  phase='lease';const watching=api.runtime.sendMessage({operation:'localcart_wb_watch',leaseId,ownerTabId:owner.id,tabId,browserSource}).then(r=>{
   if(r?.ok!==true){reason='lease_rejected';if(LEASE_FAILURES.has(r?.reason))leaseReason=r.reason;throw Error('WB_DEBUGGER_UNAVAILABLE');}leased=true;if(finished)return unwatch();
  });
  await Promise.race([watching,outcome]);
  phase='attach';const attaching=api.debugger.attach(target,'1.3').then(()=>{attached=true;if(finished)return api.debugger.detach(target).catch(()=>{});});
  await Promise.race([attaching,outcome]);
  phase='network_enable';await Promise.race([api.debugger.sendCommand(target,'Network.enable',{maxTotalBufferSize:8*1024*1024,maxResourceBufferSize:LIMIT}),outcome]);
  if(signal?.aborted)throw Error('CANCELLED');
  // One ordinary navigation triggers the site's own request; never replay its API.
  phase='navigation';await Promise.race([api.tabs.update(tabId,{url:SEARCH,active:false}),outcome]);
  if(!busy)phase='observe';
  return await outcome;
 }catch(e){
  const safe=new Set(['CANCELLED','NEEDS_USER','TAB_CHANGED','WB_CAPTURE_TIMEOUT','WB_HTTP_BLOCKED','WB_HEADERS_NOT_EXPOSED']);
  const error=Error(safe.has(e?.message)?e.message:'WB_DEBUGGER_UNAVAILABLE');
  if(error.message==='WB_CAPTURE_TIMEOUT')error.wb_observation={phase,...metrics,...(bodyError?{body_error:bodyError}:{}),
   ...(routeKind?{route_kind:routeKind}:{}),...(mimeKind?{mime_kind:mimeKind}:{})};
  if(error.message==='WB_DEBUGGER_UNAVAILABLE')error.wb_observation={phase,...metrics,reason:reason??({owner:'owner_lookup_failed',lease:'lease_transport_error',attach:'attach_failed',network_enable:'network_enable_failed',navigation:'navigation_failed'}[phase]??'other'),...(leaseReason?{lease_reason:leaseReason}:{})};
  throw error;
 }finally{
  finished=true;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);
  api.debugger.onEvent.removeListener(onEvent);api.debugger.onDetach.removeListener(onDetach);api.tabs.onUpdated.removeListener(onTab);
  pairs.clear();if(attached)try{await api.debugger.detach(target);}catch{}
  if(leased)await unwatch();
 }
}
export async function sendWBCapture(api,snapshot,context,{onRequest=()=>{}}={}){
 if(!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context))throw Error('CONNECTIONS_INVALID');
 const request_id=crypto.randomUUID();
 try{Promise.resolve(onRequest(request_id)).catch(()=>{});}catch{/* Metadata only. */}
 const request={version:1,operation:'import_wb',request_id,context_id:context,snapshot};
 let raw;
 try{raw=await api.runtime.sendNativeMessage('com.localcart.wb_session',request);}
 catch{throw Error('NATIVE_HELPER_UNAVAILABLE');}
 const r=validateReceipt(raw,request);
 if(!r)throw Error('WB_NATIVE_INVALID_RECEIPT');
 if(r.imported!==true||r.error)throw new NativeImportError(r);
 return {imported:true,reload_strategy:r.reload_strategy};
}
