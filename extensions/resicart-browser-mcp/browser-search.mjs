import {text,plain,fail,CODES,productIdentity} from './schema.mjs';
import {scrollOzonSearch,scrollMarketSearch,scrollStores,bufferedStores} from './search-navigation.mjs';
import {groceryScrollStore,grocerySearchProof,groceryNavigationTail,grocerySearchAction,preservesSearchOrder} from './search-grocery-navigation.mjs';
import {pageScript} from './catalog-reader.mjs';
import {readFreshContinuation} from './fresh-continuation.mjs';
import {imageList} from './observations.mjs';
import {abort,lavkaFormat,validatePageResult} from './browser-observations.mjs';

export function searchNavigation(id,r,items,documentId){
  const value=r?.search_navigation,ids=items.map(row=>productIdentity(id,row.url));
  const scan_limited=scrollStores.has(id)&&value?.scan_limited===true;
  let tail_sku=null;
  const bound=!groceryScrollStore(id)||!!documentId;
  if(bound&&scrollStores.has(id)&&value?.root_present===true&&!scan_limited&&text(value.tail_sku,100)){
   if(groceryScrollStore(id))tail_sku=groceryNavigationTail(id,r,items,ids);
   else if(id==='ozon'?/^\d+$/.test(value.tail_sku)&&ids.includes(value.tail_sku):ids.at(-1)===value.tail_sku)tail_sku=value.tail_sku;
  }
  const nextPage=bound&&id==='ozon_fresh'&&value?.native_next===true&&r.fresh_channel_verified===true&&text(r.search_query,200)&&!scan_limited;
  return {tail_sku,next_step:nextPage?'next_page':tail_sku?'load_more':null,continuation_limited:scan_limited?'SEARCH_SCAN_LIMIT':null,document_visibility:['visible','hidden'].includes(value?.document_visibility)?value.document_visibility:'unknown'};
 }
function searchRows(adapter,id,snapshot,result){
  if(snapshot.until<=adapter.clock())fail('SEARCH_CURSOR_EXPIRED');
  // Returning a buffered item cannot extend its original observation lifetime.
  for(const row of result.items){const key=id+'|'+row.url,old=adapter.refs.get(key);adapter.refs.set(key,Number.isFinite(old)?Math.max(old,snapshot.until):snapshot.until);}
  adapter.pruneProductReferences(id);
  adapter.state(id,'READ');return {...result,...snapshot.lavkaMetadata};
 }
function observeSearchItems(adapter,id,snapshot,items,signal,{detached=false,delivery_hint}={}){
  abort(signal);if(adapter.closed)fail('STOPPED');
  if(snapshot.until<=adapter.clock())fail('SEARCH_CURSOR_EXPIRED');
  for(const row of items){
   const key=id+'|'+row.url,until=snapshot.until,old=adapter.refs.get(key);adapter.refs.set(key,Number.isFinite(old)?Math.max(old,until):until);
   // A temporary Fresh grid is gone; explicit photos must re-read the exact PDP.
   if(detached){adapter.images.delete(key);continue;}
   const urls=imageList(id,[row.image_url,...row.image_urls]);
   if(urls.length)adapter.images.set(key,{url:urls[0],urls,until,snapshot:{tabID:snapshot.tabID,documentURL:snapshot.documentURL,documentId:snapshot.documentId,kind:'catalog',fingerprint:JSON.stringify(urls)}});else adapter.images.delete(key);
  }
  adapter.rememberGroceryOffers(id,items,delivery_hint);
  adapter.pruneProductReferences(id);
 }
function requireCurrentPrices(adapter,search,items,parentItems){
 if(adapter.searches.pricesMatch(search,items,parentItems))return;
 // A rejected page must not leave the old quote usable by a grocery list
 // or a cached multi-store comparison.
 adapter.invalidateDeliveryReferences(search.store);
 fail('SEARCH_CURSOR_EXPIRED');
}
 async function collectSearch(adapter,id,snapshot,search,signal,deadline){
  abort(signal);await adapter.permitted(id);if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');
  const before=await adapter.tab(id);
  if(before.id!==snapshot.tabID||before.url!==snapshot.documentURL||before.pendingUrl)fail('SEARCH_CURSOR_EXPIRED');
  const max=bufferedStores.has(id)?500:30;
  let evaluated;try{evaluated=await adapter.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',...pageScript({store:id,kind:'catalog',limit:max,expectedURL:before.url,...(scrollStores.has(id)?{searchCollection:true}:{}),...(groceryScrollStore(id)||id==='samokat'?{expectedQuery:snapshot.query}:{})})});}catch{fail('BROWSER_REQUEST_FAILED');}
  abort(signal);if(adapter.closed)fail('STOPPED');await adapter.permitted(id);if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');
  const frame=evaluated?.find(x=>x.frameId===0),after=await adapter.tab(id);
  abort(signal);if(adapter.closed)fail('STOPPED');
  if(!plain(frame?.result))fail('BROWSER_REQUEST_FAILED');
  if(after.id!==snapshot.tabID||after.url!==snapshot.documentURL||after.pendingUrl||snapshot.documentId&&frame?.documentId!==snapshot.documentId)fail('SEARCH_CURSOR_EXPIRED');
  if(adapter.observeDeliveryResult(id,frame.result,before.url)?.changed)fail('SEARCH_CURSOR_EXPIRED');
  const data=validatePageResult(id,frame.result,before.url,max,max);
  if(groceryScrollStore(id))grocerySearchProof(id,frame.result,snapshot.query,snapshot.lavkaMetadata.lavka_format);
  if(id==='samokat'&&frame.result.search_query!==snapshot.query)fail('SEARCH_CURSOR_EXPIRED');
  if(id==='ozon_fresh')adapter.checkFreshOffers(data.items);
  requireCurrentPrices(adapter,search,data.items);
  adapter.observeNavigationTargets(id,frame.result.items,data.items);
  const navigation=searchNavigation(id,frame.result,data.items,snapshot.documentId);
  if(snapshot.nativePageConsumed)navigation.next_step=null;
  return {data,ids:data.items.map(row=>productIdentity(id,row.url)),navigation,tab:after};
 }
export async function nextSearch(adapter,id,args,signal,deadline,filter){
  adapter.stage(id,'search_cursor');const snapshot=adapter.searchSnapshots.get(id);if(!snapshot)fail('SEARCH_CURSOR_EXPIRED');
  if(id==='lavka'&&lavkaFormat(args.lavka_format)&&args.lavka_format!==snapshot.lavkaMetadata.lavka_format)fail('SEARCH_CURSOR_EXPIRED');
  const binding={store:id,query:args.query,contextKey:snapshot.contextKey,limit:args.limit,filter};
  const {entry,search}=adapter.searches.cursorBinding({cursor:args.cursor,...binding});
  if(entry.search_ref!==snapshot.search_ref)fail('SEARCH_CURSOR_EXPIRED');
  if(entry.pending||search.pending)fail('SEARCH_CURSOR_PENDING');
  const diagnostic=adapter.readDiagnostics.get(id);
  try{
   let current=await collectSearch(adapter,id,snapshot,search,signal,deadline);
   if(!preservesSearchOrder(JSON.parse(snapshot.fingerprint),current.ids))fail('SEARCH_CURSOR_EXPIRED');
   observeSearchItems(adapter,id,snapshot,current.data.items,signal,current.data);
   adapter.searches.append({search_ref:snapshot.search_ref,...binding,items:current.data.items,metadata:current.data,...current.navigation});
   snapshot.fingerprint=JSON.stringify(current.ids);snapshot.navigation=current.navigation;
   if(entry.result||search.batches.length||search.limited||search.next_step===null)return searchRows(adapter,id,snapshot,adapter.searches.next({cursor:args.cursor,...binding}));
   if(id==='ozon_fresh'&&search.next_step==='next_page'){
    const pending=adapter.searches.next({cursor:args.cursor,...binding});
    if(!pending.needs_navigation)return searchRows(adapter,id,snapshot,pending);
    const page=await readFreshContinuation(adapter,snapshot,signal,Math.min(deadline,adapter.clock()+15000));
    const parent=await collectSearch(adapter,id,snapshot,search,signal,deadline);
    if(!preservesSearchOrder(current.ids,parent.ids))fail('SEARCH_CURSOR_EXPIRED');
    adapter.checkFreshOffers(page.items);
    requireCurrentPrices(adapter,search,page.items,parent.ids.length>current.ids.length?parent.data.items:undefined);
    const additions=page.items.filter(row=>!search.seen.has(row.sku));
    const nextContextKey=crypto.randomUUID();
    const completed=adapter.searches.complete({cursor:args.cursor,...binding,nextContextKey,items:additions,metadata:page,
     next_step:null,continuation_limited:additions.length?null:'SEARCH_NO_NEW_ITEMS'});
    snapshot.contextKey=nextContextKey;snapshot.nativePageConsumed=true;
    if(!completed.continuation_limited)observeSearchItems(adapter,id,snapshot,additions,signal,{detached:true});
    return searchRows(adapter,id,snapshot,completed);
   }
   if(!scrollStores.has(id)||search.next_step!=='load_more'||!snapshot.navigation.tail_sku)fail('SEARCH_CURSOR_EXPIRED');
   const stepDeadline=Math.min(adapter.clock()+15000,deadline);
   if(current.tab.active!==true){
    adapter.stage(id,'search_navigation');abort(signal);await adapter.permitted(id);if(adapter.clock()>=stepDeadline)fail('BROWSER_TIMEOUT');
    try{await adapter.api.tabs.update(current.tab.id,{active:true});}catch{fail('BROWSER_REQUEST_FAILED');}
    current=await collectSearch(adapter,id,snapshot,search,signal,stepDeadline);
    if(!preservesSearchOrder(JSON.parse(snapshot.fingerprint),current.ids))fail('SEARCH_CURSOR_EXPIRED');
   }
   if(current.navigation.document_visibility==='hidden'){
    adapter.stage(id,'search_navigation');
    if(await adapter.focusOwnedWindow(id,current.tab,signal,stepDeadline)!=='requested')fail('CATALOG_NOT_READY');
    for(let ready=0;ready<16&&current.navigation.document_visibility==='hidden'&&adapter.clock()<stepDeadline;ready++){
     await adapter.sleep(200,signal);current=await collectSearch(adapter,id,snapshot,search,signal,stepDeadline);
    }
   }
   if(!preservesSearchOrder(JSON.parse(snapshot.fingerprint),current.ids))fail('SEARCH_CURSOR_EXPIRED');
   if(current.navigation.document_visibility!=='visible'||current.tab.active!==true)fail('CATALOG_NOT_READY');
   observeSearchItems(adapter,id,snapshot,current.data.items,signal,current.data);
   adapter.searches.append({search_ref:snapshot.search_ref,...binding,items:current.data.items,metadata:current.data,...current.navigation});
   snapshot.fingerprint=JSON.stringify(current.ids);snapshot.navigation=current.navigation;
   const result=adapter.searches.next({cursor:args.cursor,...binding});
   if(!result.needs_navigation)return searchRows(adapter,id,snapshot,result);
   let observed=current;
   const unseen=value=>value.ids.some(identity=>!search.seen.has(identity));
   if(!unseen(current)){
    if(!current.navigation.tail_sku||current.navigation.continuation_limited)fail('CATALOG_NOT_READY');
    adapter.stage(id,'search_navigation');abort(signal);await adapter.permitted(id);if(adapter.clock()>=stepDeadline)fail('BROWSER_TIMEOUT');
    if(diagnostic)diagnostic.search_action={dispatch_started:true,attempted:null,outcome:'unknown'};
    // Registry.next marked this cursor pending before the sole browser action.
    const target=snapshot.documentId?{tabId:current.tab.id,documentIds:[snapshot.documentId]}:{tabId:current.tab.id,frameIds:[0]};
    const func=id==='ozon'?scrollOzonSearch:scrollMarketSearch;
    const tail=id==='ozon'?{expectedTailSKU:current.navigation.tail_sku}:{tailURL:current.data.items.at(-1).url};
    const action=groceryScrollStore(id)?grocerySearchAction(id,snapshot,current.navigation.tail_sku):
     {func,args:[{store:id,expectedURL:snapshot.documentURL,...tail}]};
    let response;try{response=await adapter.api.scripting.executeScript({target,world:'ISOLATED',...action});}catch{fail('BROWSER_REQUEST_FAILED');}
    abort(signal);if(adapter.closed)fail('STOPPED');await adapter.permitted(id);
    const frame=response?.find(row=>row.frameId===0),ack=frame?.result,after=await adapter.tab(id);
    if(groceryScrollStore(id)&&frame?.documentId!==snapshot.documentId)fail('SEARCH_CURSOR_EXPIRED');
    const attempted=typeof ack?.attempted==='boolean'?ack.attempted:null,outcome=['dispatched','not_ready','unknown'].includes(ack?.outcome)?ack.outcome:'unknown';
    const refusal=['url_changed','tail_changed'].includes(ack?.refusal)?ack.refusal:null;
    if(diagnostic)diagnostic.search_action={dispatch_started:true,attempted,outcome,refusal};
    const tailChanged=ack?.error==='PAGE_CHANGED'&&attempted===false&&outcome==='not_ready'&&refusal==='tail_changed'&&ack.page_url===snapshot.documentURL;
    if(ack?.error&&!tailChanged)fail(CODES.has(ack.error)?ack.error:'BROWSER_REQUEST_FAILED');
    if(!tailChanged&&(attempted!==true||outcome!=='dispatched'||ack.page_url!==snapshot.documentURL))fail('BROWSER_REQUEST_FAILED');
    if(after.id!==snapshot.tabID||after.url!==snapshot.documentURL||after.pendingUrl)fail('SEARCH_CURSOR_EXPIRED');
    if(tailChanged){
     // Nothing was scrolled. Accept only a proven passive append in this exact
     // document; an uncertain acknowledgement never enters this branch.
     observed=await collectSearch(adapter,id,snapshot,search,signal,stepDeadline);
     if(!preservesSearchOrder(current.ids,observed.ids))fail('SEARCH_CURSOR_EXPIRED');
     if(!unseen(observed))fail('CATALOG_NOT_READY');
    }else{
    let postRead=false;
    for(let attempt=0;attempt<32&&adapter.clock()<stepDeadline;attempt++){
     try{observed=await collectSearch(adapter,id,snapshot,search,signal,stepDeadline);postRead=true;}
     catch(e){if(e?.message!=='CATALOG_NOT_READY')throw e;}
     if(postRead&&unseen(observed))break;
     if(attempt<31)await adapter.sleep(400,signal);
    }
    if(!postRead)fail('CATALOG_NOT_READY');
    }
   }
   if(groceryScrollStore(id)&&!preservesSearchOrder(current.ids,observed.ids))fail('SEARCH_CURSOR_EXPIRED');
   const changed=unseen(observed),nextContextKey=crypto.randomUUID();
   observeSearchItems(adapter,id,snapshot,observed.data.items,signal,observed.data);
   const completed=adapter.searches.complete({cursor:args.cursor,...binding,nextContextKey,items:changed?observed.data.items:[],metadata:observed.data,
    next_step:changed?observed.navigation.next_step:null,continuation_limited:changed?observed.navigation.continuation_limited:'SEARCH_NO_NEW_ITEMS'});
   snapshot.contextKey=nextContextKey;snapshot.fingerprint=JSON.stringify(observed.ids);snapshot.navigation=observed.navigation;
   return searchRows(adapter,id,snapshot,completed);
  }catch(e){
   if(signal?.aborted||adapter.closed)fail('STOPPED');
   if(['STOPPED','STORE_PERMISSION_REQUIRED','STORE_NOT_CONNECTED'].includes(e?.message))throw e;
   adapter.invalidateSearch(id);
   if(['CHALLENGE_REQUIRED','LOGIN_REQUIRED','BROWSER_REQUEST_FAILED','BROWSER_TIMEOUT','CATALOG_NOT_READY','SEARCH_BUFFER_LIMIT','FRESH_CHANNEL_UNVERIFIED','FRESH_OFFER_UNVERIFIED'].includes(e?.message))throw e;
   fail('SEARCH_CURSOR_EXPIRED');
  }
 }
