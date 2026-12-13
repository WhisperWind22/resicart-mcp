/** Explicit one-order normal-profile capture. No fetch, replay, timers or credentials exported. */
import {parseJSON,decodeResponse,sha256} from './browser-history.mjs';
import {snapshotDigest} from './wb-history.mjs';
export const PENDING='localcart.orderHistory.pending.v1';
const HOST='com.localcart.wb_session',UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,HEX=/^[a-f0-9]{64}$/;
const CONFIG={ozon:{version:8,kind:'ozon_browser_rendered_snapshot',host:'www.ozon.ru',list:'/my/orderlist/',detail:'/my/orderdetails/'},
 lamoda:{version:9,kind:'lamoda_orders',host:'www.lamoda.ru',list:'/sales/order/history/',detail:'/sales/order/view/order_id/'}};
const META=['snapshot_version','browser_source','source_kind','source_requested_at','document_time_origin_ms','captured_at','config_revision','source_server_freshness','source_cache'];
const BASE=['version','request_id','store','account','capture_id','snapshot_sha256','rows','orders','source','imported','live_verified','authenticated_verified'];
const CACHES=new Set(['network','service_worker','disk_cache','memory_cache','unknown']);
const ERRORS=new Set(['NATIVE_REQUEST_INVALID','BROWSER_HISTORY_TOO_LARGE','BROWSER_HISTORY_INVALID','BROWSER_HISTORY_BINDING_CHANGED','BROWSER_HISTORY_DISABLED',
 'BROWSER_HISTORY_IDENTITY_EVAL_EXCEPTION','BROWSER_HISTORY_IDENTITY_EVAL_ERROR','BROWSER_HISTORY_IDENTITY_EVAL_CALLBACK',
 'BROWSER_HISTORY_IDENTITY_SHAPE_INVALID','BROWSER_HISTORY_IDENTITY_URL_MISMATCH','BROWSER_HISTORY_IDENTITY_TIME_INVALID',
 'BROWSER_HISTORY_PREPARE_EXPIRED','BROWSER_HISTORY_NONCE_INVALID','BROWSER_HISTORY_CAPTURE_CONFLICT','BROWSER_HISTORY_RECEIPT_NOT_FOUND','BROWSER_HISTORY_NOT_PREPARED',
 'BROWSER_HISTORY_SOURCE_EXPIRED','BUYER_BINDING_CONFLICT','SESSION_IMPORT_BUSY','SESSION_EXPIRED']);
const fail=(s='BROWSER_HISTORY_RESPONSE_INVALID')=>{throw Error(s);};
const object=o=>o&&typeof o==='object'&&!Array.isArray(o);
const exact=(o,keys)=>object(o)&&Object.keys(o).sort().join(',')===keys.slice().sort().join(',');
const text=(v,n)=>{if(typeof v!=='string'||!v.trim()||v.length>n||/[\x00-\x1f\x7f]/.test(v))fail();return v;};
const arr=(v,n,empty=false)=>{if(!Array.isArray(v)||v.length>n||(!empty&&!v.length))fail();return v;};
const bounded=o=>{if(new TextEncoder().encode(JSON.stringify(o)).length>256*1024)fail();return o;};
const request=(operation,store,account,more={})=>({version:1,operation,request_id:crypto.randomUUID(),store,account,...more});
const fp=(store,account,buyer)=>sha256({account,basis:store==='ozon'?'bound_http_history_identity':'bound_browser_history_identity',buyer,store});
const validAccount=(store,account)=>{if(!Object.hasOwn(CONFIG,store)||account!=='primary')fail('BROWSER_HISTORY_ACCOUNT_INVALID');};
function url(raw){let u;try{u=new URL(raw);}catch{fail('BROWSER_HISTORY_PAGE_REQUIRED');}
 if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash)fail('BROWSER_HISTORY_PAGE_REQUIRED');return u;}
export function orderId(raw){
 let u;try{u=new URL(raw,'https://www.ozon.ru');}catch{fail();}
 const keys=[...u.searchParams.keys()];if(u.origin!=='https://www.ozon.ru'||u.pathname!=='/my/orderdetails/'||u.hash||u.username||u.password||
  keys.some(k=>!['order','selectedTab'].includes(k))||new Set(keys).size!==keys.length||!/^\d{6,20}-\d{3,20}$/.test(u.searchParams.get('order')||'')||
  (u.searchParams.has('selectedTab')&&u.searchParams.get('selectedTab')!=='archive'))fail();return u.searchParams.get('order');
}
function page(store,raw){
 const u=url(raw),c=CONFIG[store];if(u.hostname!==c.host)fail('BROWSER_HISTORY_PAGE_REQUIRED');
 if(u.pathname===c.list||store==='ozon'&&u.pathname==='/my/orderlist'){if(store==='lamoda'&&u.search||store==='ozon'&&([...u.searchParams.keys()].some(k=>k!=='selectedTab')||u.searchParams.getAll('selectedTab').length>1||u.searchParams.has('selectedTab')&&u.searchParams.get('selectedTab')!=='archive'))fail('BROWSER_HISTORY_PAGE_REQUIRED');return 'list';}
 if(store==='ozon'){orderId(raw);return 'detail';}
 if(u.search||!/^\/sales\/order\/view\/order_id\/[A-Za-z0-9_-]{1,128}\/?$/.test(u.pathname))fail('BROWSER_HISTORY_PAGE_REQUIRED');return 'detail';
}
export function cacheClass(entry){
 const r=entry?.response;if(r?._fromServiceWorker===true)return 'service_worker';if(r?._fromDiskCache===true)return 'disk_cache';
 if(r?._fromMemoryCache===true)return 'memory_cache';return 'unknown';
}
export function projectLamodaList(raw){
 const orders=arr(raw?.orders,10,true).map(o=>({order_number:text(o?.order_number,128)}));
 if(orders.some(o=>!/^[A-Za-z0-9_-]+$/.test(o.order_number))||new Set(orders.map(o=>o.order_number)).size!==orders.length||
  !Number.isInteger(raw.total)||raw.total<orders.length||raw.total>1e7||!Number.isInteger(raw.active_total)||raw.active_total<0||raw.active_total>raw.total||orders.length<10&&orders.length!==raw.total)fail();
 return {orders,total:raw.total,active_total:raw.active_total};
}
export function projectLamodaDetail(raw){
 const sku=v=>{if(typeof v!=='string'||!/^[A-Za-z]{2}[A-Za-z0-9]{6,30}$/.test(v))fail();return v;};
 const result={order_number:text(raw?.order_number,128),status_code:raw.status_code??null,cart_info:{items:arr(raw.cart_info?.items,1000).map(i=>{
  if(!Number.isInteger(i.quantity)||i.quantity<1||i.quantity>1000)fail();return {product:{sku:sku(i.product?.sku),title:text(i.product?.title,512)},
   size:i.size==null?null:{sku:sku(i.size.sku)},quantity:i.quantity};})}};
 if(!/^[A-Za-z0-9_-]+$/.test(result.order_number)||result.status_code!==null&&(typeof result.status_code!=='string'||result.status_code.length>128))fail();return bounded(result);
}
export function projectOzonList(raw){
 const states=object(raw?.widgetStates)?raw.widgetStates:fail(),keys=Object.keys(states).filter(k=>k.startsWith('orderList-'));
 if(keys.length!==1)fail();const o=parseJSON(states[keys[0]]),links=arr(o.ordersV2,100).map(x=>text(x?.common?.action?.link,4096));
 for(const link of links)orderId(link);return links;
}
export function projectOzonDocument(body,orderURL,listed,Parser=globalThis.DOMParser){
 orderId(orderURL);arr(listed,100);if(!listed.some(x=>orderId(x)===orderId(orderURL)))fail();
 if(typeof body!=='string'||new TextEncoder().encode(body).length>2*1024*1024||typeof Parser!=='function')fail();
 const doc=new Parser().parseFromString(body,'text/html'),nodes=[...doc.querySelectorAll('div[id^="state-shipmentWidget-"]')];
 const seen=new Set();let count=0;const shipments=arr(nodes,100).map(node=>{
  const s=parseJSON(node.getAttribute('data-state'));const id=text(s.shipmentId,40);
  if(!/^\d+$/.test(id)||seen.has(id))fail();seen.add(id);
  const headers=arr(s.header,100).filter(x=>x?.type==='textIcon');if(headers.length!==1)fail();
  const products=[];for(const item of arr(s.items,100))for(const seller of arr(item.sellers,100))for(const p of arr(seller.products,1000)){
   const pid=text(p.title?.common?.action?.id,20);if(p.addToCartButton?.action?.id!==undefined&&p.addToCartButton.action.id!==pid)fail();if(!/^\d+$/.test(pid)||++count>1000||products.some(x=>x.product_id===pid))fail();
   products.push({product_id:pid,title:text(p.title?.name?.text,512),display_prices:arr(p.price?.price,10,true).map(x=>text(x?.text,2048))});
  }
  if(!products.length)fail();return {shipment_id:id,status_display:text(headers[0].textIcon?.text?.text,512),products};
 });return bounded({order_url:orderURL,listed_order_urls:listed,shipments});
}
/** Fixed identity/time projection only; never a caller-supplied expression. */
export function profileWitness(){
 try{const r={url:location.href,document_time_origin_ms:performance.timeOrigin,captured_at:Date.now()/1000};
  if(location.hostname==='www.lamoda.ru'){
   const c=window.__NUXT__?.payload?.state?.user?.customer;
   if(!Number.isSafeInteger(c?.id)||c.id<=0||c.is_active!==true)return {error:'BROWSER_HISTORY_IDENTITY_MISMATCH'};
   r.buyer=String(c.id);
  }return r;
 }catch{return {error:'BROWSER_HISTORY_IDENTITY_MISMATCH'};}
}
function prepareReply(r,q,clock){
 return exact(r,['version','request_id','store','account','nonce','session_sha256','buyer_fingerprint','prepared_at','valid_until','live_verified','authenticated_verified','config_revision','snapshot_version','browser_source'])&&
  r.version===1&&r.request_id===q.request_id&&r.store===q.store&&r.account===q.account&&UUID.test(r.nonce)&&HEX.test(r.session_sha256)&&HEX.test(r.buyer_fingerprint)&&HEX.test(r.config_revision)&&
  r.snapshot_version===CONFIG[q.store].version&&r.browser_source==='profile'&&r.live_verified===false&&r.authenticated_verified===false&&
  Number.isFinite(r.prepared_at)&&r.prepared_at>0&&r.prepared_at<=clock+30&&r.valid_until>clock&&r.valid_until>r.prepared_at&&r.valid_until<=r.prepared_at+120;
}
function knownRejection(r,q,capture){return exact(r,['version','request_id','store','account','imported','live_verified','authenticated_verified','error',...(capture?['capture_id']:[])])&&
 r.version===1&&r.request_id===q.request_id&&r.store===q.store&&r.account===q.account&&r.imported===false&&r.live_verified===false&&r.authenticated_verified===false&&ERRORS.has(r.error)&&(!capture||r.capture_id===capture);}
function receiptReply(r,q,p){return exact(r,[...BASE,...META])&&r.version===1&&r.request_id===q.request_id&&r.store===p.store&&r.account===p.account&&r.capture_id===p.capture_id&&r.snapshot_sha256===p.snapshot_sha256&&
 r.imported===true&&r.source==='browser_export'&&r.live_verified===false&&r.authenticated_verified===false&&Number.isInteger(r.rows)&&r.rows>=0&&r.rows<=1000&&Number.isInteger(r.orders)&&r.orders>=0&&r.orders<=r.rows&&r.rows===p.expected_rows&&r.orders===p.expected_orders&&
 META.every(k=>r[k]===p.metadata[k]);}
const pendingValid=p=>exact(p,['version','kind','store','account','capture_id','snapshot_sha256','metadata','expected_rows','expected_orders'])&&p.version===1&&p.kind==='import'&&Number.isInteger(p.expected_rows)&&p.expected_rows>0&&p.expected_rows<=1000&&p.expected_orders===1&&Object.hasOwn(CONFIG,p.store)&&p.account==='primary'&&UUID.test(p.capture_id)&&HEX.test(p.snapshot_sha256)&&exact(p.metadata,META)&&
 p.metadata.snapshot_version===CONFIG[p.store].version&&p.metadata.browser_source==='profile'&&p.metadata.source_kind===CONFIG[p.store].kind&&p.metadata.source_server_freshness==='unknown'&&CACHES.has(p.metadata.source_cache)&&HEX.test(p.metadata.config_revision)&&['captured_at','source_requested_at','document_time_origin_ms'].every(k=>Number.isFinite(p.metadata[k])&&p.metadata[k]>0);
const bindValid=p=>exact(p,['version','kind','store','account','request_id','buyer_fingerprint'])&&p.version===1&&p.kind==='bind'&&Object.hasOwn(CONFIG,p.store)&&p.account==='primary'&&UUID.test(p.request_id)&&HEX.test(p.buyer_fingerprint);
// Chrome storage may reorder dictionary keys. Compare the complete validated
// protocol values, including receipt metadata, rather than serialization order.
function samePending(a,b){
 if(bindValid(a)&&bindValid(b))return Object.keys(a).every(k=>a[k]===b[k]);
 return pendingValid(a)&&pendingValid(b)&&Object.keys(a).every(k=>k==='metadata'?META.every(m=>a.metadata[m]===b.metadata[m]):a[k]===b[k]);
}

export function createOrderHistoryRecorder(api,{now=()=>Date.now()/1000,onStatus=()=>{},locks=globalThis.navigator?.locks}={}){
 let active=null;
 const emit=(code,extra={})=>{if(active)active.code=code;const result={code,...(active?{store:active.store,account:active.account,capture_id:active.captureID}:{}),...extra};try{onStatus(result);}catch{}return result;};
 const pending=async()=>{const p=(await api.storage.local.get(PENDING))[PENDING];if(p!==undefined&&!pendingValid(p)&&!bindValid(p))fail('SESSION_SYNC_OUTCOME_UNKNOWN');return p;};
 async function acquire(){
  if(!locks?.request)fail('BROWSER_HISTORY_BUSY');let done,enter;
  const ready=new Promise(resolve=>enter=resolve);
  void locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{if(!lock){enter(null);return;}
   const waiting=new Promise(resolve=>done=resolve);enter(()=>done());await waiting;
  }).catch(()=>enter(null));const release=await ready;if(!release)fail('BROWSER_HISTORY_BUSY');return release;
 }
 function stop(r){clearTimeout(r.timer);if(r.listener)api.devtools.network.onRequestFinished.removeListener(r.listener);if(r.navigation)api.devtools.network.onNavigated.removeListener(r.navigation);}
 function release(r){stop(r);r.release?.();r.release=null;}
 function abort(r,code){if(active!==r)return;release(r);r.error=code;emit(code);}
 function bound(r){if(active!==r||r.error)fail(r?.error||'TAB_CHANGED');}
 async function metadata(store){
  if(api.extension?.inIncognitoContext!==false||!Number.isInteger(api.devtools?.inspectedWindow?.tabId))fail('BROWSER_HISTORY_DEVTOOLS_REQUIRED');
  const tabId=api.devtools.inspectedWindow.tabId,r=await api.runtime.sendMessage({operation:store+'_order_history_profile_tab',tabId});
  if(!exact(r,['id','windowId','incognito','url'])||r.id!==tabId||!Number.isInteger(r.windowId)||r.incognito!==false)fail('BROWSER_HISTORY_PAGE_REQUIRED');page(store,r.url);return r;
 }
 async function witness(store,account,tab){
  const w=await new Promise((resolve,reject)=>{let t=setTimeout(()=>reject(Error('BROWSER_HISTORY_CAPTURE_TIMEOUT')),5000);
   try{api.devtools.inspectedWindow.eval(`(${profileWitness.toString()})()`,(v,e)=>{clearTimeout(t);if(e)reject(Error(e.isException===true?'BROWSER_HISTORY_IDENTITY_EVAL_EXCEPTION':e.isError===true?'BROWSER_HISTORY_IDENTITY_EVAL_ERROR':'BROWSER_HISTORY_IDENTITY_EVAL_CALLBACK'));else resolve(v);});}catch{clearTimeout(t);reject(Error('BROWSER_HISTORY_IDENTITY_EVAL_ERROR'));}});
  const keys=['url','document_time_origin_ms','captured_at',...(store==='lamoda'?['buyer']:[])];
  if(exact(w,['error'])&&w.error==='BROWSER_HISTORY_IDENTITY_MISMATCH')fail(w.error);
  if(!exact(w,keys))fail('BROWSER_HISTORY_IDENTITY_SHAPE_INVALID');
  if(w.url!==tab.url)fail('BROWSER_HISTORY_IDENTITY_URL_MISMATCH');
  if(!Number.isFinite(w.captured_at)||w.captured_at<=0||!Number.isFinite(w.document_time_origin_ms)||w.document_time_origin_ms<=0)fail('BROWSER_HISTORY_IDENTITY_TIME_INVALID');
  let buyer=w.buyer;
  if(store==='ozon'){
   const jars=(await api.cookies.getAllCookieStores()).filter(x=>Array.isArray(x.tabIds)&&x.tabIds.includes(tab.id));if(jars.length!==1)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
   const found=(await api.cookies.getAll({domain:'ozon.ru',name:'__Secure-user-id',storeId:jars[0].id})).filter(c=>c.name==='__Secure-user-id');
   if(found.length!==1)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');const c=found[0];
   if(c.path!=='/'||c.secure!==true||Object.hasOwn(c,'partitionKey')||
    !((['ozon.ru','.ozon.ru'].includes(c.domain)&&c.hostOnly===false)||['www.ozon.ru','.www.ozon.ru'].includes(c.domain))||
    c.expirationDate!==undefined&&(!Number.isFinite(c.expirationDate)||c.expirationDate<=now()))fail('BROWSER_HISTORY_IDENTITY_MISMATCH');buyer=c.value;
   const after=(await api.cookies.getAllCookieStores()).filter(x=>x.tabIds?.includes(tab.id));if(after.length!==1||after[0].id!==jars[0].id)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
  }
  if(typeof buyer!=='string'||!/^[1-9][0-9]{0,19}$/.test(buyer))fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
  return {...w,fingerprint:await fp(store,account,buyer)};
 }
 function fresh(r,start,captured=now(),origin){
  const clock=now();if(!Number.isFinite(start)||start<r.armedAt||start<r.prepared.prepared_at-30||start>clock+1||clock-start>=120||
   clock>=r.prepared.valid_until||captured<start||captured>clock+1||clock-captured>=120||captured>=r.prepared.valid_until)fail('BROWSER_HISTORY_CAPTURE_EXPIRED');
  if(origin!==undefined&&(!Number.isFinite(origin)||origin<=0||origin/1000>Math.min(clock,start,captured)+1||r.store==='lamoda'&&(clock-origin/1000>120||origin/1000<r.prepared.prepared_at-30||origin/1000<r.armedAt)))fail('BROWSER_HISTORY_SOURCE_EXPIRED');
 }
 const checkTab=(r,t)=>{if(t.id!==r.tab.id||t.windowId!==r.tab.windowId||t.incognito!==false)fail('TAB_CHANGED');};
 async function removeExpected(p){const current=await pending();if(!samePending(current,p))fail('SESSION_SYNC_OUTCOME_UNKNOWN');await api.storage.local.remove(PENDING);if(await pending()!==undefined)fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
 async function native(q){let timer;try{return await Promise.race([api.runtime.sendNativeMessage(HOST,q),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(q.operation==='history_browser_prepare'?'BROWSER_HISTORY_PREPARE_FAILED':'SESSION_SYNC_OUTCOME_UNKNOWN')),30000);})]);}finally{clearTimeout(timer);}}
 const prepare=(store,account)=>request('history_browser_prepare',store,account,{snapshot_version:CONFIG[store].version,browser_source:'profile'});
 async function ensureIdle(){if(await pending()!==undefined)fail('SESSION_SYNC_OUTCOME_UNKNOWN');if(active?.attempted&&!active.receipt)fail('SESSION_SYNC_OUTCOME_UNKNOWN');if(active&&['PREPARING','ARMED','LIST_READY','IMPORTING'].includes(active.code))fail('BROWSER_HISTORY_BUSY');}
 async function binding({store,account='primary'},reconcile=false){
  validAccount(store,account);const unlock=await acquire();let p;
  try{
   p=await pending();if(reconcile?(!bindValid(p)||p.store!==store||p.account!==account):p!==undefined)fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   const tab=await metadata(store),w=await witness(store,account,tab),after=await metadata(store);if(after.url!==tab.url||after.id!==tab.id||after.windowId!==tab.windowId)fail('TAB_CHANGED');
   if(store==='lamoda'&&(now()-w.document_time_origin_ms/1000>120||w.document_time_origin_ms/1000>now()+1))fail('BROWSER_HISTORY_SOURCE_EXPIRED');
   const q=reconcile?prepare(store,account):request('history_browser_bind',store,account,{buyer_fingerprint:w.fingerprint});
   if(reconcile&&w.fingerprint!==p.buyer_fingerprint)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
   if(!reconcile){p={version:1,kind:'bind',store,account,request_id:q.request_id,buyer_fingerprint:w.fingerprint};await api.storage.local.set({[PENDING]:p});if(!samePending(await pending(),p))fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   let r;try{r=await native(q);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   if(!reconcile&&knownRejection(r,q)){await removeExpected(p);fail(r.error);}
   const valid=reconcile?prepareReply(r,q,now())&&r.buyer_fingerprint===p.buyer_fingerprint:
    exact(r,['version','request_id','store','account','buyer_fingerprint','config_revision','bound','live_verified','authenticated_verified'])&&r.version===1&&r.request_id===q.request_id&&r.store===store&&r.account===account&&r.buyer_fingerprint===w.fingerprint&&HEX.test(r.config_revision)&&r.bound===true&&r.live_verified===false&&r.authenticated_verified===false;
   if(!valid)fail('SESSION_SYNC_OUTCOME_UNKNOWN');const final=await metadata(store),last=await witness(store,account,final);if(final.id!==tab.id||final.windowId!==tab.windowId||final.url!==tab.url||last.fingerprint!==w.fingerprint||store==='lamoda'&&(now()-last.document_time_origin_ms/1000>120||last.document_time_origin_ms!==w.document_time_origin_ms))fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   await removeExpected(p);if(reconcile&&active?.kind==='bind'&&active.store===store&&active.account===account)active=null;return emit('BOUND',{store,account});
  }finally{unlock();}
 }
 async function content(entry){if(Number.isFinite(entry?.response?.content?.size)&&entry.response.content.size>2*1024*1024)fail();return new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(Error('BROWSER_HISTORY_CAPTURE_TIMEOUT')),5000);try{entry.getContent((body,encoding)=>{clearTimeout(t);try{resolve(decodeResponse(body,encoding));}catch(e){reject(e);}});}catch{clearTimeout(t);reject(Error('BROWSER_HISTORY_RESPONSE_INVALID'));}});}
 function entryKind(r,e){
  let u;try{u=url(e?.request?.url);}catch{return null;}if(u.hostname!==CONFIG[r.store].host||e.response?.status!==200)return null;
  if(r.store==='lamoda'){
   if(e.request.method!=='GET')return null;const keys=[...u.searchParams.keys()];
   if(u.pathname==='/api/v1/orders/list'&&keys.length===3&&new Set(keys).size===3&&keys.every(k=>['offset','limit','is_active_only'].includes(k))&&u.searchParams.get('offset')==='0'&&u.searchParams.get('limit')==='10'&&u.searchParams.get('is_active_only')==='false')return 'list';
   if(u.pathname==='/api/v1/orders/details'&&keys.length===1&&keys[0]==='order_number'&&r.list?.orders.some(x=>x.order_number===u.searchParams.get('order_number')))return 'detail';return null;
  }
  if(u.pathname==='/api/entrypoint-api.bx/page/json/v2'&&e.request.method==='POST'&&[...u.searchParams.keys()].join(',')==='url'){
   let target;try{target=new URL(u.searchParams.get('url'),'https://www.ozon.ru');}catch{return null;}
   if(target.origin!=='https://www.ozon.ru'||target.pathname!=='/my/orderlist'||[...target.searchParams.keys()].sort().join(',')!=='page_changed,selectedTab'||target.searchParams.get('selectedTab')!=='archive'||target.searchParams.get('page_changed')!=='true'||
    !/^application\/json(?:\s*;|$)/i.test(e.request.postData?.mimeType||'')||!exact(parseJSON(e.request.postData.text,1024),[]))return null;return 'list';
  }
  if(e.request.method==='GET'&&u.pathname==='/my/orderdetails/'&&r.list?.some(x=>orderId(x)===orderId(u.href)))return 'detail';return null;
 }
 async function capture(r,entry,kind){
  try{
   const start=Date.parse(entry.startedDateTime)/1000;bound(r);fresh(r,start);
   if(!new RegExp(kind==='detail'&&r.store==='ozon'?'^text/html(?:\\s*;|$)':'^application/json(?:\\s*;|$)','i').test(entry.response?.content?.mimeType||''))fail();
   const body=await content(entry);bound(r);fresh(r,start);
   if(kind==='list'){
    if(r.list)fail();r.list=r.store==='ozon'?projectOzonList(parseJSON(body)):projectLamodaList(parseJSON(body));
    const tab=await metadata(r.store);checkTab(r,tab);if(page(r.store,tab.url)!=='list')fail('TAB_CHANGED');
    const w=await witness(r.store,r.account,tab);bound(r);if(w.fingerprint!==r.prepared.buyer_fingerprint)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
    fresh(r,start,w.captured_at,w.document_time_origin_ms);r.busy=false;emit('LIST_READY');return;
   }
   const tab=await metadata(r.store);checkTab(r,tab);if(page(r.store,tab.url)!=='detail')fail('TAB_CHANGED');
   let projection;if(r.store==='ozon'){if(tab.url!==entry.request.url)fail('TAB_CHANGED');projection=projectOzonDocument(body,entry.request.url,r.list);}
   else{const detail=projectLamodaDetail(parseJSON(body));const expected=new URL(entry.request.url).searchParams.get('order_number');
    const pageOrder=url(tab.url).pathname.split('/').filter(Boolean).at(-1);if(detail.order_number!==expected||pageOrder!==expected||!r.list.orders.some(o=>o.order_number===expected))fail();projection={list:r.list,details:[detail]};}
   const epoch=r.epoch,w=await witness(r.store,r.account,tab);bound(r);if(w.fingerprint!==r.prepared.buyer_fingerprint)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
   fresh(r,start,w.captured_at,w.document_time_origin_ms);
   const snapshot=bounded({version:CONFIG[r.store].version,store:r.store,account:r.account,capture_id:r.captureID,nonce:r.prepared.nonce,
    session_sha256:r.prepared.session_sha256,buyer_fingerprint:r.prepared.buyer_fingerprint,config_revision:r.prepared.config_revision,
    captured_at:w.captured_at,source_kind:CONFIG[r.store].kind,source_requested_at:start,document_time_origin_ms:w.document_time_origin_ms,
    browser_source:'profile',incognito:false,source_server_freshness:'unknown',source_cache:cacheClass(entry),projection});
   const digest=await snapshotDigest(snapshot),p={version:1,kind:'import',store:r.store,account:r.account,capture_id:r.captureID,snapshot_sha256:digest,expected_rows:r.store==='ozon'?projection.shipments.reduce((n,s)=>n+s.products.length,0):projection.details[0].cart_info.items.length,expected_orders:1,
    metadata:Object.fromEntries(META.map(k=>[k,k==='snapshot_version'?snapshot.version:snapshot[k]]))};
   if(await pending()!==undefined)fail('SESSION_SYNC_OUTCOME_UNKNOWN');await api.storage.local.set({[PENDING]:p});r.pending=p;
   if(!samePending(await pending(),p))fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   const lastTab=await metadata(r.store),last=await witness(r.store,r.account,lastTab);bound(r);checkTab(r,lastTab);
   if(r.epoch!==epoch||lastTab.url!==tab.url||last.fingerprint!==w.fingerprint||last.document_time_origin_ms!==w.document_time_origin_ms)fail('TAB_CHANGED');fresh(r,start,w.captured_at,w.document_time_origin_ms);
   const q={version:1,operation:'history_browser_import',request_id:crypto.randomUUID(),snapshot};stop(r);r.attempted=true;emit('IMPORTING');
   let receipt;try{receipt=await native(q);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   if(knownRejection(receipt,{...q,store:r.store,account:r.account},r.captureID)){await removeExpected(p);r.pending=null;r.attempted=false;fail(receipt.error);}
   const rows=r.store==='ozon'?projection.shipments.reduce((n,s)=>n+s.products.length,0):projection.details[0].cart_info.items.length;
   if(!receiptReply(receipt,q,p)||receipt.rows!==rows||receipt.orders!==1)fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   await removeExpected(p);r.pending=null;r.receipt=receipt;release(r);emit('IMPORTED',{rows:receipt.rows,orders:receipt.orders,snapshot_sha256:receipt.snapshot_sha256});
  }catch(e){if(r.pending&&!r.attempted){try{await removeExpected(r.pending);r.pending=null;}catch{}}
   abort(r,r.attempted||r.pending?'SESSION_SYNC_OUTCOME_UNKNOWN':ERRORS.has(e?.message)||['TAB_CHANGED','BROWSER_HISTORY_CAPTURE_EXPIRED','BROWSER_HISTORY_SOURCE_EXPIRED','BROWSER_HISTORY_IDENTITY_MISMATCH'].includes(e?.message)?e.message:'BROWSER_HISTORY_RESPONSE_INVALID');}
 }
 return {
  restore:async()=>{const p=await pending();if(p){active={store:p.store,account:p.account,captureID:p.capture_id,kind:p.kind,code:'SESSION_SYNC_OUTCOME_UNKNOWN',attempted:true};return emit('SESSION_SYNC_OUTCOME_UNKNOWN',{kind:p.kind});}return emit('IDLE');},
  bind:args=>binding(args),checkBinding:args=>binding(args,true),
  arm:async({store,account='primary'}={})=>{
   validAccount(store,account);const unlock=await acquire();let r;
   try{await ensureIdle();r={store,account,captureID:crypto.randomUUID(),release:unlock,epoch:0,attempted:false,busy:false};active=r;emit('PREPARING');
    r.tab=await metadata(store);if(page(store,r.tab.url)!=='list')fail('BROWSER_HISTORY_PAGE_REQUIRED');const initial=await witness(store,account,r.tab);
    const q=prepare(store,account),prepared=await native(q);if(!prepareReply(prepared,q,now()))fail('BROWSER_HISTORY_PREPARE_FAILED');
    if(prepared.buyer_fingerprint!==initial.fingerprint)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');r.prepared=prepared;r.armedAt=now();
    const after=await metadata(store);checkTab(r,after);if(after.url!==r.tab.url)fail('TAB_CHANGED');
    r.navigation=raw=>{if(active!==r||r.error||r.attempted)return;try{const type=page(store,raw);if(type==='list'&&!r.detailURL){r.epoch++;return;}
     if(type!=='detail'||!r.list)fail();const id=store==='ozon'?orderId(raw):url(raw).pathname.split('/').filter(Boolean).at(-1);
     if(store==='ozon'?!r.list.some(x=>orderId(x)===id):!r.list.orders.some(x=>x.order_number===id))fail();
     if(r.detailURL&&r.detailURL!==raw)fail();r.detailURL=raw;r.epoch++;
    }catch{abort(r,'TAB_CHANGED');}};
    r.listener=e=>{if(active!==r||r.error||r.busy||r.attempted)return;let kind;try{kind=entryKind(r,e);}catch{abort(r,'BROWSER_HISTORY_REQUEST_INVALID');return;}if(!kind)return;r.busy=true;void capture(r,e,kind);};
    api.devtools.network.onNavigated.addListener(r.navigation);api.devtools.network.onRequestFinished.addListener(r.listener);
    r.timer=setTimeout(()=>abort(r,'BROWSER_HISTORY_CAPTURE_TIMEOUT'),Math.max(1,Math.min(120000,(prepared.valid_until-now())*1000)));return emit('ARMED');
   }catch(e){if(r)abort(r,e?.message||'BROWSER_HISTORY_PREPARE_FAILED');else unlock();throw e;}
  },
  receipt:async()=>{const unlock=await acquire();try{const p=await pending();if(!pendingValid(p))fail('SESSION_SYNC_OUTCOME_UNKNOWN');const q=request('history_browser_receipt',p.store,p.account,{capture_id:p.capture_id});
   let r;try{r=await native(q);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}if(!receiptReply(r,q,p))fail('SESSION_SYNC_OUTCOME_UNKNOWN');await removeExpected(p);
   if(active){active.receipt=r;active.attempted=false;}return emit('IMPORTED',{store:p.store,account:p.account,capture_id:p.capture_id,rows:r.rows,orders:r.orders,snapshot_sha256:r.snapshot_sha256});
  }finally{unlock();}},
  status:()=>active?{code:active.code,store:active.store,account:active.account,capture_id:active.captureID}:{code:'IDLE'},
  dispose:()=>{if(active){release(active);if(!active.attempted)active.error='BROWSER_HISTORY_CANCELLED';}}
 };
}
