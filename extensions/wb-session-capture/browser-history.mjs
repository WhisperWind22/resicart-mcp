/** Explicit, short-lived recording of one Lavka history response. No fetch or page code. */
export const SOURCE_URL='https://lavka.yandex.ru/history';
export const SOURCE_PATH='/api/v1/providers/order-log/v1/retrieve';
const ENDPOINT='https://lavka.yandex.ru'+SOURCE_PATH;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX=/^[a-f0-9]{64}$/;
const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PRODUCT_ID=/^[A-Za-z0-9][A-Za-z0-9_-]*(?::[A-Za-z0-9][A-Za-z0-9_-]*)?$/;
const LABEL=/^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_RESPONSE=2*1024*1024,MAX_SNAPSHOT=256*1024;
const SSR_KIND='lavka_ssr_initial';
const NETWORK_KIND='lavka_history_response';
const SSR_RECEIPT=['snapshot_version','source_kind','captured_at','source_updated_at_ms','document_time_origin_ms'];
const SAFE=new Set(['INCOGNITO_REQUIRED','BROWSER_HISTORY_DEVTOOLS_REQUIRED','BROWSER_HISTORY_PAGE_REQUIRED',
 'BROWSER_HISTORY_ACCOUNT_INVALID','BROWSER_HISTORY_PREPARE_FAILED','BROWSER_HISTORY_REQUEST_INVALID',
 'BROWSER_HISTORY_IDENTITY_MISMATCH','BROWSER_HISTORY_RESPONSE_INVALID','BROWSER_HISTORY_CAPTURE_EXPIRED',
 'BROWSER_HISTORY_CAPTURE_TIMEOUT','BROWSER_HISTORY_CANCELLED','BROWSER_HISTORY_RECEIPT_NOT_FOUND',
 'BROWSER_HISTORY_SSR_UNAVAILABLE','BROWSER_HISTORY_SOURCE_EXPIRED','TAB_CHANGED','SESSION_SYNC_OUTCOME_UNKNOWN']);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).sort().join(',')===keys.slice().sort().join(',');
const bytes=value=>new TextEncoder().encode(value).length;
const fail=code=>{throw Error(code);};
export async function sha256(value){
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))))]
  .map(b=>b.toString(16).padStart(2,'0')).join('');
}

/** Parse bounded JSON without silently accepting duplicate object keys. */
export function parseJSON(text,maxBytes=MAX_RESPONSE){
 if(typeof text!=='string'||text.length>maxBytes||bytes(text)>maxBytes)fail('BROWSER_HISTORY_RESPONSE_INVALID');
 let index=0,nodes=0;
 const invalid=()=>fail('BROWSER_HISTORY_RESPONSE_INVALID');
 const space=()=>{while(/[\x20\t\r\n]/.test(text[index]||'\0'))index++;};
 function string(){
  const start=index++;let escaped=false;
  while(index<text.length){
   const c=text[index++];
   if(c==='"'&&!escaped){try{return JSON.parse(text.slice(start,index));}catch{return invalid();}}
   if(c==='\\'&&!escaped)escaped=true;else escaped=false;
  }
  return invalid();
 }
 function value(depth){
  if(depth>32||++nodes>50000)invalid();space();const c=text[index];
  if(c==='"')return string();
  if(c==='{'||c==='['){
   const object=c==='{',out=object?Object.create(null):[],seen=new Set(),end=object?'}':']';index++;space();
   if(text[index]===end){index++;return out;}
   for(;;){
    let key;
    if(object){if(text[index]!== '"')invalid();key=string();if(seen.has(key))invalid();seen.add(key);space();if(text[index++]!==':')invalid();}
    const item=value(depth+1);if(object)out[key]=item;else out.push(item);space();
    if(text[index]===end){index++;return out;}if(text[index++]!==',')invalid();space();
   }
  }
  const m=text.slice(index).match(/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/);
  if(!m)invalid();index+=m[0].length;const result=JSON.parse(m[0]);
  if(typeof result==='number'&&!Number.isFinite(result))invalid();return result;
 }
 const result=value(0);space();if(index!==text.length)invalid();return result;
}

export function decodeResponse(body,encoding){
 if(encoding===undefined||encoding===null||encoding===''){
  if(typeof body!=='string'||body.length>MAX_RESPONSE||bytes(body)>MAX_RESPONSE)fail('BROWSER_HISTORY_RESPONSE_INVALID');
  return body;
 }
 if(encoding!=='base64'||typeof body!=='string'||body.length>Math.ceil(MAX_RESPONSE/3)*4||
  body.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(body))fail('BROWSER_HISTORY_RESPONSE_INVALID');
 try{
  const binary=atob(body);if(binary.length>MAX_RESPONSE||btoa(binary)!==body)throw Error();
  return new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(binary,c=>c.charCodeAt(0)));
 }catch{fail('BROWSER_HISTORY_RESPONSE_INVALID');}
}

export function requestIdentity(entry){
 const request=entry?.request;
 if(request?.method!=='POST'||request.url!==ENDPOINT||!/^application\/json(?:\s*;|$)/i.test(request.postData?.mimeType||'')||
  entry.response?.status!==200||!/^application\/json(?:\s*;|$)/i.test(entry.response?.content?.mimeType||''))
  fail('BROWSER_HISTORY_REQUEST_INVALID');
 const body=parseJSON(request.postData.text,16384);
 if(!exact(body,['range','userIdentity','includeServiceMetadata'])||body.includeServiceMetadata!==false||
  !exact(body.userIdentity,['yandexUid','boundYandexUids'])||!Array.isArray(body.userIdentity.boundYandexUids)||body.userIdentity.boundYandexUids.length||
  !body.range||!['count','count,olderThan'].includes(Object.keys(body.range).sort().join(','))||
  !Number.isInteger(body.range.count)||body.range.count<2||body.range.count>21||
  ('olderThan' in body.range&&(!ID.test(body.range.olderThan)||typeof body.range.olderThan!=='string')))
  fail('BROWSER_HISTORY_REQUEST_INVALID');
 const uid=body.userIdentity.yandexUid;
 if((typeof uid!=='string'&&!(typeof uid==='number'&&Number.isSafeInteger(uid)))||!/^[1-9][0-9]{0,19}$/.test(String(uid)))
  fail('BROWSER_HISTORY_REQUEST_INVALID');
 return {uid:String(uid),count:body.range.count};
}

export async function normalizeOrders(raw,count){
 if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&Object.hasOwn(raw,'data')){
  if(Object.hasOwn(raw,'orders'))fail('BROWSER_HISTORY_RESPONSE_INVALID');raw=raw.data;
 }
 const orders=raw?.orders;
 if(!Array.isArray(orders)||orders.length>count||orders.length>21)fail('BROWSER_HISTORY_RESPONSE_INVALID');
 const rows=[],seen=new Set();
 for(const order of orders){
  if(!order||typeof order!=='object'||typeof order.orderId!=='string'||!ID.test(order.orderId)||seen.has(order.orderId)||
   order.calculation?.currencyCode!=='RUB'||!Array.isArray(order.calculation.items)||
   !order.calculation.items.length||order.calculation.items.length>200)fail('BROWSER_HISTORY_RESPONSE_INVALID');
  seen.add(order.orderId);
  for(const [index,item]of order.calculation.items.entries()){
   if(!item||typeof item.productId!=='string'||item.productId.length>128||!PRODUCT_ID.test(item.productId)||typeof item.name!=='string'||
    !item.name.length||item.name.length>512||/[\x00-\x1f\x7f]/.test(item.name)||rows.length>=1000)fail('BROWSER_HISTORY_RESPONSE_INVALID');
   const q=item.count,qtext=String(q);
   const quantity=typeof q==='number'&&Number.isFinite(q)&&q>0&&q<=1000&&/^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,3})?$/.test(qtext)?qtext:null;
   rows.push({order_id:order.orderId,line_id:`${index}:${(await sha256(item.productId)).slice(0,32)}`,
    product_id:item.productId,title:item.name,quantity,paid_minor:null,currency:'RUB',status:'unknown',occurred_at:null,date_kind:'unknown'});
  }
 }
 return {orders:orders.length,rows};
}

/** Fixed read-only projection of the observed initial history query, never arbitrary page code. */
export function projectInitialHistory(){
 const invalid=()=>({error:'BROWSER_HISTORY_SSR_UNAVAILABLE'});
 try{
  if(location.href!=='https://lavka.yandex.ru/history')return {error:'BROWSER_HISTORY_PAGE_REQUIRED'};
  const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
  const bounded=value=>{const raw=JSON.stringify(value);return typeof raw==='string'&&raw.length<=2*1024*1024&&new TextEncoder().encode(raw).length<=2*1024*1024;};
  const read=(key,id)=>{
   let value=window[key];
   if(value===undefined||value===null)value=document.getElementById(id)?.textContent;
   if(typeof value==='string'){
    if(value.length>2*1024*1024||new TextEncoder().encode(value).length>2*1024*1024)throw Error();
    value=JSON.parse(value);
   }
   return value;
  };
  const state=read('__REACT_QUERY_STATE__','__react_query_state__-data');
  const props=read('__PAGE_PROPS__','__page_props__-data');
  if(!object(state)||!bounded(state)||!Array.isArray(state.queries)||state.queries.length>256)return invalid();
  const candidates=state.queries.filter(q=>Array.isArray(q?.queryKey)&&q.queryKey[0]==='OrderHistoryList');
  if(candidates.length!==1)return invalid();
  const query=candidates[0],key=query.queryKey,data=query.state?.data;
  if(key.length!==2||!object(key[1])||Object.keys(key[1]).join(',')!=='count'||key[1].count!==20||
   !object(data)||!Array.isArray(data.pages)||data.pages.length!==1||
   !Array.isArray(data.pageParams)||data.pageParams.length!==1)return invalid();
  const page=data.pages[0];
  if(!object(page)||Object.keys(page).sort().join(',')!=='isEnd,orderTypes,orders'||
   !Array.isArray(page.orders)||page.orders.length>20)return invalid();
  const uid=props?.pageData?.passportInfo?.uid;
  if((typeof uid!=='string'&&!(typeof uid==='number'&&Number.isSafeInteger(uid)))||
   !/^[1-9][0-9]{0,19}$/.test(String(uid)))return {error:'BROWSER_HISTORY_IDENTITY_MISMATCH'};
  const orders=page.orders.map(order=>{
   const c=order?.calculation;
   if(!object(order?.deliveryInfo)||!object(c)||!Array.isArray(c.items)||c.items.length>200)throw Error();
   return {orderId:order.deliveryInfo.orderId,calculation:{currencyCode:c.currencyCode,
    items:c.items.map(item=>({productId:item?.productId,name:item?.name,count:item?.count}))}};
  });
  const updated=query.state.dataUpdatedAt,origin=performance.timeOrigin;
  if(!Number.isFinite(updated)||updated<=0||!Number.isFinite(origin)||origin<=0)return invalid();
  const result={uid:String(uid),orders,source_url:location.href,captured_at:Date.now()/1000,
   source_updated_at_ms:updated,document_time_origin_ms:origin};
  return bounded(result)?result:invalid();
 }catch{return invalid();}
}

function prepareReply(r,request,now){
 const profile=[5,6].includes(request.snapshot_version)&&request.browser_source==='profile';
 return exact(r,['version','request_id','store','account','nonce','session_sha256','buyer_fingerprint','prepared_at','valid_until','live_verified','authenticated_verified',...(profile?['snapshot_version','browser_source']:[])])&&
  (!profile||(r.snapshot_version===request.snapshot_version&&r.browser_source==='profile'))&&
  r.version===1&&r.request_id===request.request_id&&r.store==='lavka'&&r.account===request.account&&UUID.test(r.nonce)&&
  HEX.test(r.session_sha256)&&HEX.test(r.buyer_fingerprint)&&r.live_verified===false&&r.authenticated_verified===false&&
  Number.isFinite(r.prepared_at)&&r.prepared_at>0&&r.prepared_at<=now+30&&Number.isFinite(r.valid_until)&&
  r.valid_until>now&&r.valid_until>r.prepared_at&&r.valid_until<=r.prepared_at+120;
}
function receiptReply(r,request,captureID,account,browserSource='incognito'){
 const profile=[5,6].includes(r?.snapshot_version),ssr=[2,5].includes(r?.snapshot_version),network=r?.snapshot_version===6;
 return (browserSource==='profile'?profile&&r.browser_source==='profile':!profile)&&
  exact(r,['version','request_id','store','account','capture_id','snapshot_sha256','rows','orders','source','imported','live_verified','authenticated_verified',...(ssr?SSR_RECEIPT:network?['snapshot_version','source_kind','captured_at']:[]),...(profile?['browser_source']:[])])&&
  r.version===1&&r.request_id===request.request_id&&r.store==='lavka'&&r.account===account&&r.capture_id===captureID&&
  HEX.test(r.snapshot_sha256)&&Number.isInteger(r.rows)&&r.rows>=0&&r.rows<=1000&&Number.isInteger(r.orders)&&r.orders>=0&&r.orders<=21&&
  r.source==='browser_export'&&r.imported===true&&r.live_verified===false&&r.authenticated_verified===false&&
  (!network||(r.source_kind===NETWORK_KIND&&Number.isFinite(r.captured_at)&&r.captured_at>0))&&
  (!ssr||(r.source_kind===SSR_KIND&&r.orders<=20&&Number.isFinite(r.captured_at)&&r.captured_at>0&&
   Number.isFinite(r.source_updated_at_ms)&&r.source_updated_at_ms>0&&Number.isFinite(r.document_time_origin_ms)&&r.document_time_origin_ms>0));
}
const receiptSource=r=>[2,5,6].includes(r?.snapshot_version)?Object.fromEntries(
 [...(r.snapshot_version===6?['snapshot_version','source_kind','captured_at']:SSR_RECEIPT),...([5,6].includes(r.snapshot_version)?['browser_source']:[])].map(key=>[key,r[key]])):{};

export function createHistoryRecorder(api,{now=()=>Date.now()/1000,onStatus=()=>{}}={}){
 let active=null;
 const notify=r=>{const result={code:r.code,capture_id:r.captureID,account:r.account};
  if(r.receipt)Object.assign(result,{rows:r.receipt.rows,orders:r.receipt.orders,snapshot_sha256:r.receipt.snapshot_sha256,...receiptSource(r.receipt)});
  if(active===r)try{onStatus(result);}catch{}return result;};
 function stop(r){clearTimeout(r.timer);if(r.listener)api.devtools?.network?.onRequestFinished.removeListener(r.listener);if(r.navigation)api.devtools?.network?.onNavigated.removeListener(r.navigation);}
 function refuse(r,code){stop(r);r.error=code;r.code=code;return notify(r);}
 function fresh(r,entry){
  const start=Date.parse(entry?.startedDateTime)/1000,clock=now();
  if(!Number.isFinite(start)||start<r.armedAt||start<r.prepared.prepared_at-(r.prepared.snapshot_version===6?30:0)||start>clock+1||clock-start>=120||
   clock>=r.prepared.valid_until||start>=r.prepared.valid_until)fail('BROWSER_HISTORY_CAPTURE_EXPIRED');
  return start;
 }
 async function metadata(browserSource='incognito'){
  const incognito=browserSource==='incognito';
  const tabId=api.devtools?.inspectedWindow?.tabId;
  if(!Number.isInteger(tabId))fail('BROWSER_HISTORY_DEVTOOLS_REQUIRED');
  const tab=await api.runtime.sendMessage({operation:incognito?'lavka_history_tab':'lavka_history_profile_tab',tabId});
  if(!exact(tab,['id','windowId','incognito','url'])||tab.id!==tabId||!Number.isInteger(tab.windowId)||
   api.extension?.inIncognitoContext!==incognito||tab.incognito!==incognito||tab.url!==SOURCE_URL)fail('BROWSER_HISTORY_PAGE_REQUIRED');return tab;
 }
 function bound(r){if(active!==r||r.epoch!==0)fail('TAB_CHANGED');if(r.error)fail(r.error);}
 function freshInitial(r,projection){
  const clock=now(),captured=projection.captured_at;
  const preparedLower=r.prepared.prepared_at-(r.prepared.snapshot_version===5?30:0);
  if(!Number.isFinite(captured)||captured<r.armedAt||captured<preparedLower||
   captured>clock+30||clock-captured>=120||clock>=r.prepared.valid_until||captured>=r.prepared.valid_until)
   fail('BROWSER_HISTORY_CAPTURE_EXPIRED');
  for(const key of ['source_updated_at_ms','document_time_origin_ms']){
   const source=projection[key]/1000;
   if(!Number.isFinite(projection[key])||projection[key]<=0||clock-source>120||
    source>Math.min(clock,captured)+30)fail('BROWSER_HISTORY_SOURCE_EXPIRED');
  }
  return captured;
 }
 async function captureEntry(r,entry){
  try{
   const identity=requestIdentity(entry);fresh(r,entry);
   if(Number.isFinite(entry.response?.content?.size)&&entry.response.content.size>MAX_RESPONSE)fail('BROWSER_HISTORY_RESPONSE_INVALID');
   if(await sha256(['lavka',identity.uid])!==r.prepared.buyer_fingerprint)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
   bound(r);fresh(r,entry); // Before even asking DevTools for response content.
   const content=await new Promise((resolve,reject)=>{try{entry.getContent((body,encoding)=>resolve({body,encoding}));}catch{reject(Error());}});
   bound(r);fresh(r,entry);
   const normalized=await normalizeOrders(parseJSON(decodeResponse(content.body,content.encoding)),identity.count);
   bound(r);const after=await metadata(r.browserSource);bound(r);
   if(after.id!==r.tab.id||after.windowId!==r.tab.windowId||after.url!==r.tab.url)fail('TAB_CHANGED');
   const captured=fresh(r,entry);
   const profile=r.browserSource==='profile';
   const snapshot={version:profile?6:1,store:'lavka',account:r.account,capture_id:r.captureID,nonce:r.prepared.nonce,
    session_sha256:r.prepared.session_sha256,buyer_fingerprint:r.prepared.buyer_fingerprint,captured_at:captured,
    source_url:SOURCE_URL,source_path:SOURCE_PATH,incognito:!profile,
    ...(profile?{browser_source:'profile',source_kind:NETWORK_KIND}:{}),...normalized};
   if(bytes(JSON.stringify(snapshot))>MAX_SNAPSHOT)fail('BROWSER_HISTORY_RESPONSE_INVALID');
   const request={version:1,operation:'history_browser_import',request_id:crypto.randomUUID(),snapshot};
   // No async boundary remains between final navigation/expiry checks and dispatch.
   bound(r);fresh(r,entry);stop(r);r.attempted=true;r.code='IMPORTING';
   let pending;try{pending=api.runtime.sendNativeMessage('com.localcart.wb_session',request);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   notify(r);
   let receipt;try{receipt=await pending;}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   if(!receiptReply(receipt,request,r.captureID,r.account,r.browserSource)||
    (profile&&(receipt.snapshot_version!==6||receipt.captured_at!==captured))||receipt.rows!==normalized.rows.length||receipt.orders!==normalized.orders)
    fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   r.receipt=receipt;r.code='IMPORTED';notify(r);
  }catch(error){refuse(r,r.attempted?'SESSION_SYNC_OUTCOME_UNKNOWN':SAFE.has(error?.message)?error.message:'BROWSER_HISTORY_RESPONSE_INVALID');}
 }
 return {
  arm:async({account='primary',timeoutMs=120000,browserSource='incognito'}={})=>{
   const profile=browserSource==='profile';
   if(!['incognito','profile'].includes(browserSource)||api.extension?.inIncognitoContext!==!profile)fail('INCOGNITO_REQUIRED');
   if(typeof account!=='string'||!LABEL.test(account))fail('BROWSER_HISTORY_ACCOUNT_INVALID');
   if(!api.devtools?.network||!Number.isInteger(api.devtools?.inspectedWindow?.tabId))fail('BROWSER_HISTORY_DEVTOOLS_REQUIRED');
   if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>120000)fail('BROWSER_HISTORY_CAPTURE_TIMEOUT');
   if(active?.attempted&&!active.receipt)fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   if(active)refuse(active,'BROWSER_HISTORY_CANCELLED');
   const r={account,browserSource,captureID:crypto.randomUUID(),epoch:0,attempted:false,busy:false,code:'PREPARING'};active=r;notify(r);
   r.navigation=()=>{r.epoch++;if(!r.attempted)refuse(r,'TAB_CHANGED');};
   api.devtools.network.onNavigated.addListener(r.navigation);
   try{
    r.tab=await metadata(browserSource);bound(r);
    const request={version:1,operation:'history_browser_prepare',request_id:crypto.randomUUID(),store:'lavka',account,...(profile?{snapshot_version:6,browser_source:'profile'}:{})};
    const prepared=await api.runtime.sendNativeMessage('com.localcart.wb_session',request);bound(r);
    if(!prepareReply(prepared,request,now()))fail('BROWSER_HISTORY_PREPARE_FAILED');
    r.prepared=prepared;r.armedAt=now();const after=await metadata(browserSource);bound(r);
    if(after.id!==r.tab.id||after.windowId!==r.tab.windowId||after.url!==r.tab.url)fail('TAB_CHANGED');
    r.listener=entry=>{
     if(active!==r||r.error||r.busy||r.attempted||entry?.request?.url!==ENDPOINT)return;
     r.busy=true;captureEntry(r,entry);
    };
    r.timer=setTimeout(()=>refuse(r,'BROWSER_HISTORY_CAPTURE_TIMEOUT'),Math.max(1,Math.min(timeoutMs,(prepared.valid_until-now())*1000)));
    api.devtools.network.onRequestFinished.addListener(r.listener);r.code='ARMED';return notify(r);
   }catch(error){refuse(r,SAFE.has(error?.message)?error.message:'BROWSER_HISTORY_PREPARE_FAILED');throw Error(r.code);}
  },
  captureInitial:async({account='primary',browserSource='incognito'}={})=>{
   const profile=browserSource==='profile';
   if(!['profile','incognito'].includes(browserSource)||api.extension?.inIncognitoContext!==!profile)fail('INCOGNITO_REQUIRED');
   if(typeof account!=='string'||!LABEL.test(account))fail('BROWSER_HISTORY_ACCOUNT_INVALID');
   if(!api.devtools?.network?.onNavigated||!Number.isInteger(api.devtools?.inspectedWindow?.tabId)||
    typeof api.devtools.inspectedWindow.eval!=='function')fail('BROWSER_HISTORY_DEVTOOLS_REQUIRED');
   if(active?.attempted&&!active.receipt)fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   if(active)refuse(active,'BROWSER_HISTORY_CANCELLED');
   const r={account,browserSource,captureID:crypto.randomUUID(),epoch:0,attempted:false,busy:false,code:'PREPARING'};active=r;notify(r);
   r.navigation=()=>{r.epoch++;if(!r.attempted)refuse(r,'TAB_CHANGED');};
   api.devtools.network.onNavigated.addListener(r.navigation);
   try{
    r.tab=await metadata(browserSource);bound(r);
    const prepare={version:1,operation:'history_browser_prepare',request_id:crypto.randomUUID(),store:'lavka',account,
     ...(profile?{snapshot_version:5,browser_source:'profile'}:{})};
    r.prepared=await api.runtime.sendNativeMessage('com.localcart.wb_session',prepare);bound(r);
    if(!prepareReply(r.prepared,prepare,now()))fail('BROWSER_HISTORY_PREPARE_FAILED');
    r.armedAt=now();const before=await metadata(browserSource);bound(r);
    if(before.id!==r.tab.id||before.windowId!==r.tab.windowId||before.url!==r.tab.url)fail('TAB_CHANGED');
    r.code='CAPTURING_INITIAL';notify(r);
    const projection=await new Promise((resolve,reject)=>{
     const timer=setTimeout(()=>reject(Error('BROWSER_HISTORY_CAPTURE_TIMEOUT')),
      Math.max(1,Math.min(120000,(r.prepared.valid_until-now())*1000)));
     try{api.devtools.inspectedWindow.eval(`(${projectInitialHistory.toString()})()`,(value,error)=>{
      clearTimeout(timer);if(error)reject(Error('BROWSER_HISTORY_SSR_UNAVAILABLE'));else resolve(value);
     });}catch{clearTimeout(timer);reject(Error('BROWSER_HISTORY_SSR_UNAVAILABLE'));}
    });
    bound(r);
    if(projection?.error)fail(SAFE.has(projection.error)?projection.error:'BROWSER_HISTORY_SSR_UNAVAILABLE');
    if(!exact(projection,['uid','orders','source_url','captured_at','source_updated_at_ms','document_time_origin_ms'])||
     projection.source_url!==SOURCE_URL||typeof projection.uid!=='string'||!/^[1-9][0-9]{0,19}$/.test(projection.uid)||
     bytes(JSON.stringify(projection))>MAX_RESPONSE)fail('BROWSER_HISTORY_SSR_UNAVAILABLE');
    freshInitial(r,projection);
    if(await sha256(['lavka',projection.uid])!==r.prepared.buyer_fingerprint)fail('BROWSER_HISTORY_IDENTITY_MISMATCH');
    bound(r);freshInitial(r,projection);
    const normalized=await normalizeOrders({orders:projection.orders},20);bound(r);
    const after=await metadata(browserSource);bound(r);
    if(after.id!==r.tab.id||after.windowId!==r.tab.windowId||after.url!==r.tab.url)fail('TAB_CHANGED');
    const snapshot={version:profile?5:2,store:'lavka',account,capture_id:r.captureID,nonce:r.prepared.nonce,
     session_sha256:r.prepared.session_sha256,buyer_fingerprint:r.prepared.buyer_fingerprint,
     captured_at:projection.captured_at,source_url:SOURCE_URL,source_path:'/history',source_kind:SSR_KIND,
     source_updated_at_ms:projection.source_updated_at_ms,document_time_origin_ms:projection.document_time_origin_ms,
     incognito:!profile,...(profile?{browser_source:'profile'}:{}),...normalized};
    if(bytes(JSON.stringify(snapshot))>MAX_SNAPSHOT)fail('BROWSER_HISTORY_RESPONSE_INVALID');
    const request={version:1,operation:'history_browser_import',request_id:crypto.randomUUID(),snapshot};
    bound(r);freshInitial(r,projection);stop(r);r.attempted=true;r.code='IMPORTING';
    let pending;try{pending=api.runtime.sendNativeMessage('com.localcart.wb_session',request);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
    notify(r);let receipt;try{receipt=await pending;}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
    if(!receiptReply(receipt,request,r.captureID,r.account,browserSource)||receipt.snapshot_version!==snapshot.version||
     receipt.rows!==normalized.rows.length||receipt.orders!==normalized.orders||
     ['captured_at','source_updated_at_ms','document_time_origin_ms'].some(key=>receipt[key]!==snapshot[key]))fail('SESSION_SYNC_OUTCOME_UNKNOWN');
    r.receipt=receipt;r.code='IMPORTED';return notify(r);
   }catch(error){refuse(r,r.attempted?'SESSION_SYNC_OUTCOME_UNKNOWN':SAFE.has(error?.message)?error.message:'BROWSER_HISTORY_SSR_UNAVAILABLE');throw Error(r.code);}
  },
  status:()=>active?notify(active):{code:'IDLE'},
  dispose:()=>{if(active&&!active.attempted)refuse(active,'BROWSER_HISTORY_CANCELLED');else if(active)stop(active);},
  receipt:async({account='primary',captureID=active?.captureID,browserSource='incognito'}={})=>{
   if(!['profile','incognito'].includes(browserSource)||api.extension?.inIncognitoContext!==(browserSource==='incognito'))fail('INCOGNITO_REQUIRED');
   if(typeof account!=='string'||!LABEL.test(account)||typeof captureID!=='string'||!UUID.test(captureID))fail('BROWSER_HISTORY_ACCOUNT_INVALID');
   const request={version:1,operation:'history_browser_receipt',request_id:crypto.randomUUID(),store:'lavka',account,capture_id:captureID};
   let r;try{r=await api.runtime.sendNativeMessage('com.localcart.wb_session',request);}catch{fail('SESSION_SYNC_OUTCOME_UNKNOWN');}
   if(r?.error==='BROWSER_HISTORY_RECEIPT_NOT_FOUND')fail('BROWSER_HISTORY_RECEIPT_NOT_FOUND');
   if(!receiptReply(r,request,captureID,account,browserSource))fail('SESSION_SYNC_OUTCOME_UNKNOWN');
   if(active?.captureID===captureID&&active.account===account){active.receipt=r;active.code='IMPORTED';active.error=null;notify(active);}
   return {code:'IMPORTED',capture_id:captureID,account,rows:r.rows,orders:r.orders,snapshot_sha256:r.snapshot_sha256,...receiptSource(r)};
  }
 };
}
