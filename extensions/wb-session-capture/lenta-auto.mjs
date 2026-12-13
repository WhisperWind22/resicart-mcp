/** Explicit Lenta catalog-only observation. No API replay, eval, account or cookie CDP access. */
import {bounded} from './oneclick.mjs';
import {collect,validateBrowserSource} from './stores.mjs';
import {decodeResponseBody} from './capture.mjs';
import {projectLentaCatalog,validLentaQuery} from './lenta-catalog.mjs';
export const LENTA_HEADERS=Object.freeze(['sessiontoken','deviceid','client','app-version','x-delivery-mode',
 'x-organization-id','x-domain','x-platform','x-retail-brand','x-query-host','x-device-brand','x-device-id',
 'x-device-name','x-device-os','x-device-os-version','x-device-web-platform']);
const ALLOWED=new Set([...LENTA_HEADERS,'user-agent']),EMPTY=new Set(['x-organization-id','x-device-brand','x-device-name']);
const SOURCE='https://lenta.com/api-gateway/v1/catalog/items',QUERY='хлеб';
const SOURCES=new Set([SOURCE]);
export function lentaSearchDriver(query='хлеб'){
 if(typeof query!=='string'||!query.trim()||query.length>200||/[\x00-\x1f\x7f]/.test(query))return 'WRONG_PAGE';
 if(window!==window.top||location.origin!=='https://lenta.com'||location.pathname!=='/'||location.search||location.hash)return 'WRONG_PAGE';
 if(document.readyState!=='complete')return 'DOM_LOADING';
 const matches=document.querySelectorAll('input[automation-id="header-search-input"]');
 if(matches.length!==1)return 'INPUT_UNAVAILABLE';
 const input=matches[0];if(input.disabled||input.readOnly||input.type!=='text')return 'INPUT_UNAVAILABLE';
 input.focus();input.value=query;input.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
 input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));
 return 'SEARCH_STARTED';
}
function searchPage(tab,incognito,query=QUERY){try{const u=new URL(tab.url);return tab.incognito===incognito&&u.origin==='https://lenta.com'&&!u.username&&!u.password&&!u.search&&!u.hash&&['/search/'+encodeURIComponent(query),'/search/'+encodeURIComponent(query)+'/'].includes(u.pathname);}catch{return false;}}
function searchRequest(text,query=QUERY){
 if(typeof text!=='string'||text.length>16384)return false;
 try{const value=JSON.parse(text),keys=(v,w)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===w.split(',').sort().join(',');
  return keys(value,'query,filters,sort,limit,offset')&&value.query===query&&value.limit===40&&value.offset===0&&
   keys(value.filters,'checkbox,multicheckbox,range')&&Object.values(value.filters).every(v=>Array.isArray(v)&&v.length===0)&&
   keys(value.sort,'type,order')&&value.sort.type==='popular'&&value.sort.order==='desc';
 }catch{return false;}
}
const LIMIT=4*1024*1024;
const completeHeaders=value=>value&&LENTA_HEADERS.every(key=>Object.hasOwn(value,key))&&!!value['user-agent'];
const conflict=(a,b)=>a&&b&&Object.keys(a).some(key=>Object.hasOwn(b,key)&&a[key]!==b[key]);
export const LENTA_COUNTS=Object.freeze(['requests','exact_posts','extra_unmatched','extra_early_matched','extra_matched','response_ok','response_unpaired','cached','service_worker','prefetch','loading_failed','finished','stale_request','future_request','row_limit','paired','wire_missing','wire_conflict','headers_invalid','body_invalid','oversize']);
export function lentaErrorKind(error){
 const text=typeof error?.message==='string'&&error.message.length<=8192?error.message:'';
 if(/^(?:Frame with ID [0-9]+ was removed\b|No frame with id [0-9]+ in tab [0-9]+\b|The frame was removed\b)/i.test(text))return 'frame_removed';
 if(/^(?:Execution context was destroyed\b|Cannot find context with (?:specified )?id\b)/i.test(text))return 'context_destroyed';
 if(/^Cannot access contents of /i.test(text)&&/Extension manifest must request permission/i.test(text)||/^Cannot access a (?:chrome|chrome-extension):\/\//i.test(text))return 'access_denied';
 return 'other';
}
export function lentaPage(tab,incognito){try{const u=new URL(tab.url);return tab.incognito===incognito&&u.origin==='https://lenta.com'&&
 !u.username&&!u.password&&!u.search&&!u.hash&&(u.pathname==='/'||/^\/search\/[^/]{1,1200}\/$/.test(u.pathname));}catch{return false;}}
function headers(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length>128)throw Error('LENTA_HEADERS_NOT_EXPOSED');
 const out=Object.create(null);let size=0;
 for(const name of Object.keys(raw)){
  const key=name.toLowerCase();if(!ALLOWED.has(key))continue;const value=raw[name];
  if(Object.hasOwn(out,key)||typeof value!=='string'||(!value.length&&!EMPTY.has(key))||value.length>2048||/[^\x20-\x7e]/.test(value))throw Error('LENTA_HEADERS_NOT_EXPOSED');
  size+=value.length;if(size>16384)throw Error('LENTA_HEADERS_NOT_EXPOSED');out[key]=value;
 }
 return out;
}
export function createLentaPairer({now=Date.now,armedAt=now(),observe=()=>{},acceptAfter=()=>armedAt,catalogOnly=false,query=QUERY}={}){
 const rows=new Map(),early=new Map();let refusal=null,routeKind=null;
 const count=name=>{try{observe(name);}catch{}};
 const discard=id=>rows.delete(id);
 return {
  clear(){rows.clear();early.clear();refusal=null;routeKind=null;},get refusal(){return refusal;},get routeKind(){return routeKind;},
  valid:pair=>Boolean(pair?.token&&!refusal&&rows.get(pair.id)===pair.token&&
   (catalogOnly||!conflict(pair.token.headers,pair.token.extra)&&!conflict(pair.token.headers,pair.token.responseHeaders)&&!conflict(pair.token.extra,pair.token.responseHeaders))),
  feed(method,p){
   if(!p||typeof p.requestId!=='string'||p.requestId.length>128)return;
   for(const [id,row] of rows)if(now()-row.captured>60000){count('stale_request');discard(id);}
   for(const [id,time] of early)if(now()-time>60000)early.delete(id);
   const id=p.requestId;let row=rows.get(id);
   if(method==='Network.requestWillBeSent'){
    count('requests');
    // Do not inspect headers/postData until this exact public catalog route is known.
    if(p.redirectResponse&&(row||SOURCES.has(p.request?.url))){refusal='LENTA_HTTP_BLOCKED';discard(id);return;}
    discard(id); // Reuse invalidates even when the replacement is not our query.
    if(!SOURCES.has(p.request?.url)||p.request?.method!=='POST'){discard(id);return;}
    if(!searchRequest(p.request.postData,query))return;
    count('exact_posts');routeKind=p.request.url.endsWith('/selections')?'catalog_selections':'catalog_items';
    if(early.has(id)){count('extra_early_matched');early.delete(id);}
    if(row||p.redirectResponse){refusal='LENTA_HTTP_BLOCKED';discard(id);return;}
    if(!Number.isFinite(p.wallTime)||p.wallTime*1000<Math.max(armedAt,acceptAfter())){count('stale_request');return;}
    if(p.wallTime*1000>now()+30000){count('future_request');return;}
    if(rows.size>=16){count('row_limit');return;}
    try{rows.set(id,{url:p.request.url,captured:p.wallTime*1000,...(catalogOnly?{}:{headers:headers(p.request.headers)})});}catch{count('headers_invalid');refusal='LENTA_HEADERS_NOT_EXPOSED';}
    return;
   }
   // An early ExtraInfo must be discarded without even enumerating its headers.
   // Holding it before route matching could retain account/cart/SSO credentials.
   if(!row){if(method==='Network.requestWillBeSentExtraInfo'){count('extra_unmatched');if(early.size>=128)early.delete(early.keys().next().value);early.set(id,now());}return;}
   if(method==='Network.requestServedFromCache'){count('cached');discard(id);return;}
   try{
    if(method==='Network.requestWillBeSentExtraInfo'){
     if(catalogOnly)return;
     if(row.extra){discard(id);return;}row.extra=headers(p.headers);count('extra_matched');
    }else if(method==='Network.responseReceived'){
     const r=p.response;
     if(r?.url!==row.url){count('response_unpaired');discard(id);return;}
     if(r.fromDiskCache||r.fromServiceWorker||r.fromPrefetchCache){if(r.fromDiskCache)count('cached');if(r.fromServiceWorker)count('service_worker');if(r.fromPrefetchCache)count('prefetch');discard(id);return;}
     if(r.status!==200){refusal='LENTA_HTTP_BLOCKED';discard(id);return;}
     if(r.mimeType!=='application/json'){refusal='LENTA_RESPONSE_INVALID';discard(id);return;}// CDP Network.Response.requestHeaders is explicitly the refined headers
     // actually transmitted over the network; never use provisional fallback.
     if(!catalogOnly&&Object.hasOwn(r,'requestHeaders')&&r.requestHeaders!==undefined){count('response_wire_headers');row.responseHeaders=headers(r.requestHeaders);}
     row.response=true;count('response_ok');
    }else if(method==='Network.responseReceivedExtraInfo'){
     if(p.statusCode!==200){refusal='LENTA_HTTP_BLOCKED';discard(id);}
    }else if(method==='Network.loadingFinished'){
     if(!Number.isFinite(p.encodedDataLength)||p.encodedDataLength<0||p.encodedDataLength>6*1024*1024){count('oversize');discard(id);return;}row.finished=true;count('finished');
    }else if(method==='Network.loadingFailed'){count('loading_failed');discard(id);}
   }catch{count('headers_invalid');refusal='LENTA_HEADERS_NOT_EXPOSED';discard(id);}
  },
  take(){
   for(const [id,row] of rows){
    if(!row.response||!row.finished||row.taken)continue;row.taken=true;
    if(now()-row.captured>60000){count('stale_request');continue;}
    if(catalogOnly)return {id,token:row,proof:{captured_at:row.captured/1000}};
    if(conflict(row.extra,row.responseHeaders)||conflict(row.headers,row.extra)||conflict(row.headers,row.responseHeaders)){count('wire_conflict');refusal='LENTA_HEADERS_NOT_EXPOSED';return null;}
    // Request.headers is the canonical observed application header set. It is
    // not wire attestation; optional wire data can corroborate or contradict it.
    const all=row.headers;
    if(!completeHeaders(all)){count('request_headers_missing');refusal='LENTA_HEADERS_NOT_EXPOSED';return null;}
    count('paired');return {id,token:row,userAgent:all['user-agent'],proof:{version:2,header_source:'request_event',wire_verified:false,captured_at:row.captured/1000,source_method:'POST',source_url:row.url,
     status:200,content_type:'application/json',headers:Object.fromEntries(LENTA_HEADERS.map(key=>[key,all[key]]))}};
   }
   return null;
  }
 };
}
export const captureLentaSession=(api,tabId,options={})=>captureLenta(api,tabId,options,false);
export const captureLentaCatalog=(api,tabId,options={})=>captureLenta(api,tabId,options,true);
async function captureLenta(api,tabId,{signal,timeout=45000,now=Date.now,browserSource='profile',context='home',scope='catalog',userAgent=globalThis.navigator?.userAgent,query=QUERY}={},catalogOnly=false){
 if(scope!=='catalog'||context!=='home'||!validLentaQuery(query)||!catalogOnly&&query!==QUERY)throw Error('LENTA_HEADERS_NOT_EXPOSED');
 if(signal?.aborted)throw Error('CANCELLED');
 const incognito=validateBrowserSource(browserSource)==='incognito';
 if(incognito)throw Error('PROFILE_REQUIRED');
 if(api.extension?.inIncognitoContext!==incognito)throw Error(incognito?'INCOGNITO_REQUIRED':'PROFILE_REQUIRED');
 if(!Number.isFinite(timeout)||timeout<=0||timeout>45000)throw Error('LENTA_CAPTURE_TIMEOUT');
 const metrics=Object.fromEntries([...LENTA_COUNTS,'reload_requested','reload_loading','reload_complete','input_attempts','response_wire_headers','request_headers_missing'].map(key=>[key,0]));let phase='preflight',routeKind=null,reloadPhase='not_requested',inputTabStatus=null,headerSource=null;
 const observe=key=>{if(Object.hasOwn(metrics,key))metrics[key]=Math.min(9999,metrics[key]+1);};
 const failure=(code,cause)=>{const error=Error(code);error.lenta_observation={phase,...metrics,...(headerSource?{header_source:headerSource,wire_verified:false}:{}),reload_phase:reloadPhase,...(inputTabStatus?{input_tab_status:inputTabStatus}:{}),...(cause?{error_kind:lentaErrorKind(cause)}:{}),...(routeKind?{route_kind:routeKind}:{})};return error;};
 const deadline=Date.now()+timeout;
 const remaining=()=>Math.max(1,deadline-Date.now());
 const initial=promise=>bounded(promise,remaining()).catch(e=>{throw failure(e?.message==='NATIVE_TIMEOUT'?'LENTA_CAPTURE_TIMEOUT':'TAB_CHANGED',e);});
 const tab=await initial(api.tabs.get(tabId));
 if(tab?.id!==tabId||!lentaPage(tab,incognito)||new URL(tab.url).pathname!=='/')throw Error('TAB_CHANGED');
 if(!api.debugger?.attach)throw Error('LENTA_DEBUGGER_UNAVAILABLE');
 const jar=async()=>{const jars=(await api.cookies.getAllCookieStores()).filter(j=>j.tabIds.includes(tabId));if(jars.length!==1)throw Error('TAB_CHANGED');return jars[0].id;};
 let searchArmedAt=null,driverConfirmed=false,transitioned=false;
 const cookieStore=catalogOnly?null:await initial(jar()),target={tabId},leaseId=crypto.randomUUID(),pairs=createLentaPairer({now,armedAt:now(),observe,acceptAfter:()=>searchArmedAt??Infinity,catalogOnly,query});
 let attached=false,leased=false,finished=false,settled=false,busy=false,resolve,reject;
 const outcome=new Promise((a,b)=>{resolve=a;reject=b;});outcome.catch(()=>{});
 const fail=code=>{if(!settled){settled=true;reject(Error(code));}};
 const unwatch=()=>api.runtime.sendMessage({operation:'localcart_lenta_unwatch',leaseId}).catch(()=>{});
 const cancel=()=>fail('CANCELLED'),detach=source=>{if(source.tabId===tabId)fail('LENTA_DEBUGGER_UNAVAILABLE');};
 const planned=t=>t?.id===tabId&&t.windowId===tab.windowId&&t.incognito===incognito&&(transitioned?searchPage(t,incognito,query):t.url===tab.url||searchArmedAt!==null&&searchPage(t,incognito,query));
 const changed=(id,change,current)=>{if(id!==tabId)return;
  if((change.url??current?.url??tab.url)===tab.url&&reloadPhase!=='not_requested'&&change.status==='loading'){observe('reload_loading');reloadPhase='loading';}
  if((change.url??current?.url??tab.url)===tab.url&&reloadPhase==='loading'&&change.status==='complete'){observe('reload_complete');reloadPhase='complete';}const next=current??{...tab,...(change.url?{url:change.url}:{})};if(!planned(next)){fail('TAB_CHANGED');return;}if(searchPage(next,incognito,query))transitioned=true;};
 async function consume(){
  if(busy||settled||!driverConfirmed)return;const row=pairs.take();if(pairs.refusal){fail(pairs.refusal);return;}if(!row)return;headerSource=row.proof.header_source;busy=true;
  try{
   phase='body';const body=await api.debugger.sendCommand(target,'Network.getResponseBody',{requestId:row.id});if(settled)return;
   if(!pairs.valid(row))throw Error('LENTA_RESPONSE_INVALID');
   if(typeof body?.body!=='string'||body.body.length>6*1024*1024)throw Error('LENTA_RESPONSE_INVALID');
   const text=decodeResponseBody(body.body,body.base64Encoded?'base64':'');
   if(new TextEncoder().encode(text).length>LIMIT)throw Error('LENTA_RESPONSE_INVALID');
   const data=JSON.parse(text);
   if(!data||typeof data!=='object'||!Array.isArray(data.items)||data.items.length>1000||!Number.isSafeInteger(data.total)||data.total<0)throw Error('LENTA_RESPONSE_INVALID');
   if(catalogOnly){
    const items=projectLentaCatalog(data),current=await api.tabs.get(tabId);
    if(!pairs.valid(row))throw Error('LENTA_RESPONSE_INVALID');
    if(current.id!==tabId||!searchPage(current,false,query)||current.windowId!==tab.windowId)throw Error('TAB_CHANGED');
    if(now()/1000-row.proof.captured_at>60)throw Error('LENTA_CAPTURE_TIMEOUT');
    const snapshot={version:2,store:'lenta',context_id:'home',incognito:false,query,source_url:SOURCE,
     captured_at:row.proof.captured_at,capture_id:crypto.randomUUID(),browser_login_observed:false,
     source_kind:'browser_network_projection',source_method:'POST',source_status:200,content_type:'application/json',items,reported_total:data.total};
    if(new TextEncoder().encode(JSON.stringify(snapshot)).length>256*1024)throw Error('LENTA_RESPONSE_INVALID');
    if(!settled){settled=true;resolve(snapshot);}return;
   }
   if(row.userAgent!==userAgent)throw Error('LENTA_HEADERS_NOT_EXPOSED');
   phase='cookies';const current=await api.tabs.get(tabId);
   if(current.id!==tabId||!searchPage(current,incognito,query)||current.windowId!==tab.windowId||await jar()!==cookieStore)throw Error('TAB_CHANGED');
   const snapshot=await collect(api,'lenta',{context,scope,browserSource,tabId,userAgent});
   if(snapshot.captured_at<row.proof.captured_at||snapshot.captured_at-row.proof.captured_at>60||await jar()!==cookieStore)throw Error('TAB_CHANGED');
   phase='finalize';const final=await api.tabs.get(tabId);
   if(final.id!==tabId||final.windowId!==tab.windowId||!searchPage(final,incognito,query))throw Error('TAB_CHANGED');
   if(!pairs.valid(row))throw Error('LENTA_RESPONSE_INVALID');
   if(!settled){const result={...snapshot,lenta_catalog:row.proof};if(new TextEncoder().encode(JSON.stringify(result)).length>512*1024)throw Error('LENTA_RESPONSE_INVALID');settled=true;resolve(result);}
  }catch(e){if(phase==='body')observe('body_invalid');fail(['TAB_CHANGED','LENTA_HEADERS_NOT_EXPOSED'].includes(e?.message)?e.message:'LENTA_RESPONSE_INVALID');}
  finally{busy=false;}
 }
 const event=(source,method,p)=>{if(settled||source.tabId!==tabId||source.sessionId)return;pairs.feed(method,p);routeKind=pairs.routeKind??routeKind;if(pairs.refusal)fail(pairs.refusal);else void consume();};
 const timer=setTimeout(()=>fail('LENTA_CAPTURE_TIMEOUT'),remaining());
 signal?.addEventListener('abort',cancel,{once:true});api.debugger.onEvent.addListener(event);api.debugger.onDetach.addListener(detach);api.tabs.onUpdated.addListener(changed);
 try{
  phase='owner';const owner=await Promise.race([api.tabs.getCurrent(),outcome]);
  if(!Number.isInteger(owner?.id)||owner.id===tabId||owner.incognito!==incognito||owner.windowId!==tab.windowId)throw Error('TAB_CHANGED');
  phase='lease';const watching=api.runtime.sendMessage({operation:'localcart_lenta_watch',leaseId,ownerTabId:owner.id,tabId,browserSource}).then(r=>{if(r?.ok!==true)throw Error('LENTA_DEBUGGER_UNAVAILABLE');leased=true;if(finished)return unwatch();});
  await Promise.race([watching,outcome]);
  phase='attach';const attaching=api.debugger.attach(target,'1.3').then(()=>{attached=true;if(finished)return api.debugger.detach(target).catch(()=>{});});
  await Promise.race([attaching,outcome]);
  phase='network_enable';await Promise.race([api.debugger.sendCommand(target,'Network.enable',{maxTotalBufferSize:8*1024*1024,maxResourceBufferSize:LIMIT}),outcome]);
  if(signal?.aborted)throw Error('CANCELLED');
  phase='reload';reloadPhase='requested';observe('reload_requested');await Promise.race([api.tabs.reload(tabId),outcome]);
  let inputMissingAt=null;
  while(!settled&&Date.now()<deadline){
   // reload() acknowledges the command, not replacement of the old document.
   // Only this root's observed loading -> complete after our request arms input.
   if(reloadPhase!=='complete'){phase='reload';await Promise.race([new Promise(r=>setTimeout(r,25)),outcome]);continue;}
   const current=await Promise.race([api.tabs.get(tabId),outcome]);
   if(current.id!==tabId||current.url!==tab.url||current.windowId!==tab.windowId||!lentaPage(current,incognito)||!catalogOnly&&await Promise.race([jar(),outcome])!==cookieStore)throw Error('TAB_CHANGED');
   if(reloadPhase!=='complete'||current.status!=='complete'){phase='reload';await Promise.race([new Promise(r=>setTimeout(r,25)),outcome]);continue;}
   if(settled||Date.now()>=deadline)break;
   phase='input';searchArmedAt=now();observe('input_attempts');inputTabStatus=['complete','loading'].includes(current.status)?current.status:null;
   const results=await Promise.race([api.scripting.executeScript({target:{tabId,frameIds:[0]},func:lentaSearchDriver,...(catalogOnly?{args:[query]}:{})}),outcome]);
   const result=results?.length===1&&results[0].frameId===0?results[0].result:null;
   if(result==='SEARCH_STARTED'){driverConfirmed=true;void consume();break;}
   searchArmedAt=null;
   if(!['DOM_LOADING','INPUT_UNAVAILABLE'].includes(result))throw Error('TAB_CHANGED');
   if(result==='INPUT_UNAVAILABLE'){inputMissingAt??=Date.now();if(Date.now()-inputMissingAt>=5000||Date.now()+100>=deadline)throw Error('LENTA_SEARCH_INPUT_UNAVAILABLE');}
   await Promise.race([new Promise(r=>setTimeout(r,100)),outcome]);
  }
  if(!driverConfirmed){fail('LENTA_CAPTURE_TIMEOUT');return await outcome;}
  if(!busy)phase='observe';return await outcome;
 }catch(e){throw failure(['CANCELLED','TAB_CHANGED','PROFILE_REQUIRED','INCOGNITO_REQUIRED','LENTA_CAPTURE_TIMEOUT','LENTA_HEADERS_NOT_EXPOSED','LENTA_HTTP_BLOCKED','LENTA_RESPONSE_INVALID','LENTA_SEARCH_INPUT_UNAVAILABLE'].includes(e?.message)?e.message:'LENTA_DEBUGGER_UNAVAILABLE',e);}
 finally{finished=true;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);api.debugger.onEvent.removeListener(event);api.debugger.onDetach.removeListener(detach);api.tabs.onUpdated.removeListener(changed);pairs.clear();if(attached)try{await api.debugger.detach(target);}catch{}if(leased)await unwatch();}
}
