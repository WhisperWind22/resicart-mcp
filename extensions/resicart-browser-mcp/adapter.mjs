import {scrollStores,bufferedStores} from './search-navigation.mjs';
import {searchFilters} from './search-filters.mjs';
import {discoverControls,applyControl} from './ozon-controls.mjs';
import {STORES,catalogURL,selected,permissions,storeURL,productURL,searchURL,samePageURL,challengeURL,text,plain,fail,CODES,sameProductURL,productIdentity,aliReviewProduct,ozonReviewProduct,guestGroceryStores,groceryReaderStores,groceryGalleryStores,groceryListStores,VERSION} from './schema.mjs';
import {ReviewState} from './review-state.mjs';
import {DeliveryContext} from './delivery-context.mjs';
import {SearchState} from './search-state.mjs';
import {readPage} from './page-reader.mjs';
import {pageScript} from './catalog-reader.mjs';
import {groceryScript,groceryResult} from './grocery-details.mjs';
import {revealGroceryReviews as revealVkusvill} from './grocery-vv.mjs';
import {revealGroceryReviews as revealMagnit} from './grocery-ml.mjs';
import {productName,imageList,supplementalResult} from './observations.mjs';
import {setLavkaQuery} from './lavka-search.mjs';
import {addressQuery,addressUI,canonicalDeliveryBuilding,matchDeliveryBuilding} from './address-selection.mjs';
import {fetchProductImage,imagePermissions} from './product-image.mjs';
import {abort,lavkaFormat,lavkaSearchFormat,pageClass,validatePageResult} from './browser-observations.mjs';
import {inspectDeliveryAddress,changeAddress} from './browser-delivery.mjs';
import {BrowserTabs,tabAcquisitions,expireIdleTab} from './browser-tabs.mjs';
import {nextSearch,searchNavigation} from './browser-search.mjs';
import {nextReviews,readReviewImages,collectReviews,localReviewOptions} from './browser-reviews.mjs';

export {expireIdleTab,validatePageResult};
const wait=(ms,signal)=>new Promise((resolve,reject)=>{
 if(signal?.aborted){reject(new Error('STOPPED'));return;}
 const end=()=>{signal?.removeEventListener('abort',cancel);resolve();};
 const timer=setTimeout(end,ms);const cancel=()=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);reject(new Error('STOPPED'));};signal?.addEventListener('abort',cancel,{once:true});
});
function reviewUIView(value,tab){
 if(!plain(value))return null;
 const view={document_ready:['loading','interactive','complete','unknown'].includes(value.document_ready)?value.document_ready:null,
  document_visibility:['visible','hidden','prerender','unknown'].includes(value.document_visibility)?value.document_visibility:null,
  score_separator:['none','bullet','middot','mixed'].includes(value.score_separator)?value.score_separator:null,
  tab_active:typeof tab.active==='boolean'?tab.active:null};
 for(const key of ['score_widget_count','score_anchor_count','score_visible_anchor_count','score_raw_href_match_count','score_same_sku_count','score_target_self_count','score_label_present_count','score_label_newline_count','score_label_pattern_count','score_label_review_noun_count','score_candidate_count','review_widget_count','review_section_count','review_section_candidate_count','review_uuid_count','review_node_count','review_visible_node_count','review_generic_body_count','review_fallback_body_count','review_nonempty_body_count'])
  view[key]=Number.isSafeInteger(value[key])&&value[key]>=0?Math.min(100,value[key]):null;
 return view;
}
function stopOnChallenge(id,tab){
 if(challengeURL(id,tab.url)||tab.pendingUrl&&challengeURL(id,tab.pendingUrl))fail('CHALLENGE_REQUIRED');
}
function navigationView(id,target,tab,matchesTarget=url=>samePageURL(id,target,url)){
 const view={status:['loading','complete'].includes(tab.status)?tab.status:'unknown',pending:!!tab.pendingUrl,
  url_class:pageClass(id,tab.url),target_matches_url:target?matchesTarget(tab.url):null,
  target_matches_pending:target&&tab.pendingUrl?matchesTarget(tab.pendingUrl):null};
 if(id==='aliexpress'){
  // Chrome can expose pendingUrl before the new tab has a committed URL.
  // Diagnostic parsing must never turn that normal transition into a failure.
  let url=null,expected=null;try{url=new URL(tab.url);}catch{}
  try{if(target)expected=new URL(target).searchParams;}catch{}
  const params=url?.searchParams??new URLSearchParams(),keys=['SearchText','g','page','searchInfo'];
  const count=key=>Math.min(100,params.getAll(key).length);let unknown_count=0;
  for(const key of params.keys())if(!keys.includes(key)&&++unknown_count>=100)break;
  view.search_shape={origin:url?.origin==='https://aliexpress.ru'?'canonical':url?.origin==='https://www.aliexpress.ru'?'www':'other',
   search_path:url?.pathname==='/wholesale',trailing_slash:url?.pathname==='/wholesale/',
   search_text_count:count('SearchText'),g_count:count('g'),
   page_count:count('page'),search_info_count:count('searchInfo'),unknown_count,
   expected_query_matches:!!expected&&expected.getAll('SearchText').length===1&&params.getAll('SearchText').length===1&&params.get('SearchText')===expected.get('SearchText'),
   g_y:params.get('g')==='y',page_one:params.get('page')==='1',search_info_valid:text(params.get('searchInfo'),4096)};
 }
 return view;
}
export class BrowserAdapter extends BrowserTabs{
 constructor(api,stores,{onState=()=>{},sleep=wait,clock=()=>performance.now(),imageFetcher=globalThis.fetch}={}){
  super();
  if(api.extension?.inIncognitoContext!==false)fail('WRONG_PAGE');
  this.api=api;this.stores=selected(stores);this.onState=onState;this.sleep=sleep;this.clock=clock;
  this.imageFetcher=imageFetcher;this.navigationTargets=new Map();this.deliveryContexts=new DeliveryContext();this.deliveryObserved=new Set();this.images=new Map();this.reviews=new ReviewState({clock});this.reviewSnapshots=new Map();this.searches=new SearchState({clock});this.searchSnapshots=new Map();
  this.marketSnapshots=new Map();this.tabs=new Map();this.states=new Map();this.refs=new Map();this.groceryOffers=new Map();this.busy=false;this.closed=false;this.stages=new Map();this.failures=new Map();this.readDiagnostics=new Map();this.lavkaQuery=null;
 }
 state(id,code){this.states.set(id,code);try{this.onState({store:id,code});}catch{}}
 async permitted(id){if(this.closed)fail('STOPPED');if(!this.stores.includes(id))fail('STORE_NOT_CONNECTED');if(!await this.api.permissions.contains(permissions([id])))fail('STORE_PERMISSION_REQUIRED');}
 async focusOwnedWindow(id,before,signal,deadline){
  abort(signal);await this.permitted(id);if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
  if(before.id!==this.tabs.get(id)||before.incognito!==false||!Number.isSafeInteger(before.windowId)||before.windowId<0)fail('WRONG_PAGE');
  if(typeof this.api.windows?.get!=='function'||typeof this.api.windows?.update!=='function')return 'unavailable';
  let window;try{window=await this.api.windows.get(before.windowId);}catch{fail('BROWSER_REQUEST_FAILED');}
  abort(signal);await this.permitted(id);if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
  if(window?.id!==before.windowId||window.incognito!==false)fail('WRONG_PAGE');
  const unchanged=tab=>tab.id===before.id&&tab.windowId===before.windowId&&tab.url===before.url&&!tab.pendingUrl;
  if(!unchanged(await this.tab(id)))fail('PAGE_CHANGED');
  let focused;try{focused=await this.api.windows.update(before.windowId,{focused:true,...(window.state==='minimized'?{state:'normal'}:{})});}catch{fail('BROWSER_REQUEST_FAILED');}
  abort(signal);await this.permitted(id);if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
  if(focused?.id!==before.windowId||!unchanged(await this.tab(id)))fail('PAGE_CHANGED');
  return 'requested';
 }
 async revealOzonDetails(id,{before,frame,kind,signal,deadline}){
  const documentId=frame?.documentId;
  if(!text(documentId,200))fail('PAGE_CHANGED');
  const unchanged=tab=>tab.id===before.id&&tab.url===before.url&&!tab.pendingUrl&&tab.active===true;
  abort(signal);await this.permitted(id);
  const current=await this.tab(id);
  abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
  if(!unchanged(current))fail('PAGE_CHANGED');
  let evaluated;
  try{evaluated=await this.api.scripting.executeScript({target:{tabId:before.id,documentIds:[documentId]},world:'ISOLATED',
   func:readPage,args:[{store:id,kind,expectedURL:before.url,revealDetails:true}]});}
  catch{fail('BROWSER_REQUEST_FAILED');}
  abort(signal);await this.permitted(id);
  const action=evaluated?.find(x=>x.frameId===0),after=await this.tab(id);
  abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
  if(!unchanged(after)||action?.documentId!==documentId)fail('PAGE_CHANGED');
  const ack=action.result;
  if(ack?.error)fail(CODES.has(ack.error)?ack.error:'BROWSER_REQUEST_FAILED');
  if(ack?.page_url!==before.url)fail('PAGE_CHANGED');
  if(ack.details_action?.attempted===true&&ack.details_action.outcome==='dispatched')return true;
  if(ack.details_action?.attempted===false&&ack.details_action.outcome==='not_ready')return false;
  fail('BROWSER_REQUEST_FAILED');
 }
 async status({full=true}={}){
  const stores=[];
  for(const id of this.stores){
   let tab_open=false,state=this.states.get(id)??'READY';
   try{if(await this.ownedTabId(id)!==undefined){await this.tab(id,{pending:true});tab_open=true;}}
   catch(e){state=CODES.has(e?.message)?e.message:'BROWSER_REQUEST_FAILED';}
   stores.push({store:id,tab_open,state,authenticated_verified:false,address_verified:false,failure_stage:this.failures.get(id)??null,
    read_diagnostics:(full||this.failures.has(id)||!['READY','READ','READING','PARTIAL_READ'].includes(state))&&this.readDiagnostics.has(id)?structuredClone(this.readDiagnostics.get(id)):null});
  }
  return {stores,mode:'browser_with_opt_in_actions',parser_version:VERSION};
 }
 stage(id,value){this.stages.set(id,value);}
 failureStage(id){return this.failures.get(id)??null;}
 resolveProduct(id,value){
  if(!text(value,2000))fail('INVALID_ARGUMENTS');
  let identity;
  if(/^https:\/\//.test(value)){
   if(id==='ozon_fresh'){if(productURL(id,value)!==value)fail('INVALID_ARGUMENTS');}
   else if(new URL(value).search)fail('INVALID_ARGUMENTS');
   identity=productIdentity(id,value);
  }else if(id==='lavka'&&/^\/(?:(?:supermarket\/)?good|product|products|item|goods)\/[a-zA-Z0-9_-]+$/.test(value))identity=value;
  else if(/^[a-zA-Z0-9_-]{1,100}$/.test(value))identity=value.toLowerCase();else fail('INVALID_ARGUMENTS');
  let best=null,bestUntil=-Infinity;
  const now=this.clock();
  for(const [key,until] of this.refs){
   if(!key.startsWith(id+'|'))continue;
   if(!Number.isFinite(until)||until<=now){this.#deleteProductReference(key);continue;}
   const url=key.slice(id.length+1);if(productIdentity(id,url)===identity&&until>=bestUntil){best=url;bestUntil=until;}
  }
  if(best)return best;fail('PRODUCT_REFERENCE_EXPIRED');
 }
 rememberVariantLinks(variants){
  const until=this.clock()+600000;
  for(const option of variants)if(option.url)this.refs.set('ozon|'+option.url,until);
  this.pruneProductReferences('ozon');
 }
 // A Lavka slug can outlive the JSON-LD product it named. The first verified
 // PDP binds this reference; a later replacement requires a new search.
 bindLavkaSKU(url,sku){
  const key='lavka|'+url,prior=this.groceryOffers.get(key);
  if(typeof sku!=='string'||!/^[0-9a-f]{44}$/.test(sku)||prior?.sku&&prior.sku!==sku){
   this.#deleteProductReference(key);
   this.invalidateReviews('lavka');this.invalidateSearch('lavka');
   fail('PRODUCT_REFERENCE_EXPIRED');
  }
  if(prior)prior.sku=sku;
  else this.groceryOffers.set(key,{sku});
 }
 checkFreshOffers(items,issuedURL){
  for(const {url,fresh_offer,fresh_membership_source} of items){
   const key='ozon_fresh|'+(issuedURL??url),prior=this.groceryOffers.get(key);
   // PDP freeRest and the catalog's maxItems need not coincide.
   if(prior&&this.refs.get(key)>this.clock()&&(prior.delivery_schema!==fresh_offer.delivery_schema||
    prior.source===fresh_membership_source&&prior.purchase_capacity!==fresh_offer.purchase_capacity)){
    // The cursor still holds the previous offer. Never silently substitute
    // the re-read schema or capacity in a subsequent cart request.
    this.invalidateDeliveryReferences('ozon_fresh');
    fail('FRESH_OFFER_UNVERIFIED');
   }
  }
 }
 deliveryHints=new Map();
 rememberGroceryOffers(id,items,delivery_hint){
  if(id==='ozon_fresh'){
   for(const {url,fresh_offer,fresh_membership_source} of items)this.groceryOffers.set(id+'|'+url,{
    delivery_schema:fresh_offer.delivery_schema,purchase_capacity:fresh_offer.purchase_capacity,source:fresh_membership_source});
   return;
  }
  if(!groceryListStores.includes(id))return;
  // A later page without the notice revokes it even if the original SKU stays fresh.
  if(delivery_hint)this.deliveryHints.set(id,{hint:{...delivery_hint,observed_at:new Date().toISOString(),applied:false},until:this.clock()+600000});
  else this.deliveryHints.delete(id);
  // Preserve the PDP identity across catalog rereads, not the previous price.
  for(const {url,name,brand,characteristics,price_text,price_source,price_candidates,prices,pack,storefront,guest_catalog} of items){
   const key=id+'|'+url,sku=id==='lavka'?this.groceryOffers.get(key)?.sku:null;
   // Normalization can drop a second, unparseable amount. Check the visible
   // caption before using normalized prices for a whole-pack estimate.
   let visible=0,matched=false;
   for(const candidate of price_candidates){
    if(candidate.source!=='visible_dom')continue;
    visible++;matched=candidate.text.trim()===price_text?.trim();
   }
   const reliable=price_source==='visible_dom'&&visible===1&&matched;
   this.groceryOffers.set(key,{name,price_text,prices:reliable?prices.map(price=>({...price})):[],
    ...(guest_catalog?{guest_catalog:true}:{}),
    ...(brand?{brand}:{}),...(characteristics?.length?{characteristics}:{}),
    ...(sku?{sku}:{}),...(pack?{pack:{...pack}}:{}),...(storefront?{storefront:{...storefront}}:{})});
  }
 }
 #deleteProductReference(key){
  this.refs.delete(key);this.images.delete(key);this.navigationTargets.delete(key);this.groceryOffers.delete(key);
 }
 pruneProductReferences(id){
  const prefix=id+'|',now=this.clock(),live=[];
  for(const [key,until] of this.refs){
   if(!key.startsWith(prefix))continue;
   if(Number.isFinite(until)&&until>now){live.push([key,until]);continue;}
   this.#deleteProductReference(key);
  }
  // An Ozon read can buffer 500 rows; leave room for earlier searches in that channel.
  const capacity=id==='ozon'||id==='ozon_fresh'?2000:500;
  if(live.length>capacity){
   live.sort((a,b)=>a[1]-b[1]);
   for(let i=0;i<live.length-capacity;i++)this.#deleteProductReference(live[i][0]);
  }
 }
 navigationTarget(id,url){
  const key=id+'|'+url,value=this.navigationTargets.get(key),until=this.refs.get(key);
  if(!value||!Number.isFinite(until)||until<=this.clock()||value.until<=this.clock()){this.navigationTargets.delete(key);return url;}
  return value.url;
 }
 observeNavigationTargets(id,rows,items){
  if(id!=='aliexpress')return;
  const native=(base,value)=>{
   if(typeof value!=='string'||value.length>2000)return null;
   try{
    const target=new URL(value),sku=target.searchParams.get('sku_id');
    if(productURL(id,value)!==base||target.searchParams.size!==1||target.searchParams.getAll('sku_id').length!==1||
     !/^[1-9][0-9]{0,19}$/.test(sku)||value!==base+'?sku_id='+sku)return null;
    return value;
   }catch{return null;}
  };
  for(const item of items){
   const key=id+'|'+item.url,until=this.refs.get(key),matching=rows.filter(row=>{try{return plain(row)&&productURL(id,row.url)===item.url;}catch{return false;}});
   const values=matching.map(row=>native(item.url,row.navigation_url));
   if(Number.isFinite(until)&&until>this.clock()&&values.length&&values.every(Boolean)&&new Set(values).size===1)
    this.navigationTargets.set(key,{url:values[0],until:Math.min(until,this.clock()+600000)});
   else this.navigationTargets.delete(key);
  }
 }
 invalidateReviews(id){this.reviews.invalidate(id);this.reviewSnapshots.delete(id);}
 invalidateSearch(id){if(id==='ozon')this.filterSnapshot=null;this.searches.invalidate(id);this.searchSnapshots.delete(id);}
 invalidateDeliveryReferences(id){
  this.deliveryHints.delete(id);
  for(const [key,snapshot] of this.marketSnapshots)if(snapshot.binding.stores.includes(id))this.marketSnapshots.delete(key);
  for(const map of [this.refs,this.images,this.navigationTargets,this.groceryOffers])for(const key of map.keys())if(key.startsWith(id+'|'))map.delete(key);
  this.invalidateSearch(id);this.invalidateReviews(id);
  if(id==='lavka'){this.lavkaQuery=null;this.lavkaTerms=null;}
 }
 observeDeliveryResult(id,result,expectedURL){
  // Older/synthetic readers without this observation cannot establish or revoke
  // a delivery context. Malformed evidence is an error, never a missing label.
  if(!plain(result)||!Object.hasOwn(result,'delivery_context'))return null;
  if(result.error&&result.error!=='DELIVERY_NOT_OBSERVED')return null;
  if(result.page_url!==expectedURL||!storeURL(id,result.page_url))fail('PAGE_CHANGED');
  if(!plain(result.delivery_context)||!Object.hasOwn(result.delivery_context,'label')||result.delivery_context.label!==null&&typeof result.delivery_context.label!=='string')fail('BROWSER_REQUEST_FAILED');
  const hasFormat=id==='lavka'&&Object.hasOwn(result,'lavka_format');
  const format=hasFormat?lavkaFormat(result.lavka_format):null;
  const formatChanged=hasFormat&&this.lavkaFormat!==undefined&&this.lavkaFormat!==format;
  if(formatChanged)this.deliveryContexts.invalidate(id);
  let context;try{context=this.deliveryContexts.observe({store:id,label:result.delivery_context.label});}catch{fail('BROWSER_REQUEST_FAILED');}
  this.deliveryObserved.add(id);
  if(hasFormat)this.lavkaFormat=format;
  if(formatChanged)context.changed=true;
  if(context.changed)this.invalidateDeliveryReferences(id);
  return context;
 }
 close(){for(const id of this.stores){this.invalidateReviews(id);this.invalidateSearch(id);}this.closed=true;this.marketSnapshots.clear();this.refs.clear();this.images.clear();this.navigationTargets.clear();this.groceryOffers.clear();this.deliveryHints.clear();this.lavkaTerms=null;this.readDiagnostics.clear();this.deliveryContexts.close();this.deliveryObserved.clear();}
 // Preview the rows of this exact observation, without opening PDPs or extending references.
 async previews(data,signal){
  const timeout=AbortSignal.timeout(3500),bound=signal?AbortSignal.any([signal,timeout]):timeout;
  return Promise.all(data.items.slice(0,4).map(async row=>{
   const id=row.store??data.store,key=id+'|'+row.url,ref=this.images.get(key);
   const current=()=>ref&&ref.until>this.clock()&&this.images.get(key)===ref&&!this.closed&&!bound.aborted;
   if(!current()||ref.url!==imageList(id,[row.image_url,...row.image_urls])[0])return null;
   const allowed=async()=>await this.api.permissions.contains(imagePermissions([id],ref.url.includes('.geobasket.ru/')))&&current();
   if(!await allowed())return null;
   let photo;
   try{photo=await fetchProductImage(id,ref.url,{fetcher:this.imageFetcher,signal:bound,preview:true});}
   catch(e){
    if(bound.aborted||['IMAGE_NOT_AVAILABLE','IMAGE_TOO_LARGE','IMAGE_TYPE_UNSUPPORTED','BROWSER_TIMEOUT'].includes(e.message))return null;
    throw e;
   }
   return await allowed()?photo:null;
  }));
 }
 async selectLavkaFormat(requested,tabID,signal,deadline){
  const id='lavka',root=STORES.lavka.root;
  this.stage(id,'lavka_format');
  let dispatched=false,documentId,initialLabel,dismissed=false;
  for(let attempt=0;attempt<24;attempt++){
   abort(signal);await this.permitted(id);
   const before=await this.tab(id);
   abort(signal);if(this.closed)fail('STOPPED');
   if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
   if(before.id!==tabID||before.url!==root||before.pendingUrl)fail('PAGE_CHANGED');
   const target=documentId?{tabId:tabID,documentIds:[documentId]}:{tabId:tabID,frameIds:[0]};
   let frame;
   try{
    [frame]=await this.api.scripting.executeScript({target,world:'ISOLATED',func:readPage,
     args:[{store:id,kind:'lavka_format',expectedURL:root,...(!dispatched?{requestedFormat:requested}:{})}]});
   }catch{this.invalidateDeliveryReferences(id);fail('BROWSER_REQUEST_FAILED');}
   const r=frame?.result;
   // An interrupted switch must never leave the old catalogue authorised.
   if(!dispatched&&r?.attempted!==false)this.invalidateDeliveryReferences(id);
   abort(signal);await this.permitted(id);
   const after=await this.tab(id);
   if(after.id!==tabID||after.url!==root||after.pendingUrl||frame?.frameId!==0||documentId&&documentId!==frame.documentId)fail('PAGE_CHANGED');
   documentId=frame.documentId;
   if(!dispatched&&!dismissed&&documentId&&r?.error==='LAVKA_FORMAT_BLOCKED'&&r.attempted===false){
    const [panel]=await this.api.scripting.executeScript({target:{tabId:tabID,documentIds:[documentId]},world:'ISOLATED',
     func:addressUI,args:[{store:id,step:'dismiss_terms',expectedURL:root}]});
    if(panel?.result?.state==='dismissed'){
     dismissed=true;await this.sleep(1200,signal);continue;
    }
   }
   if(r?.error==='LAVKA_FORMAT_UNVERIFIED'&&r.attempted===false){await this.sleep(200,signal);continue;}
   if(r?.error)fail(CODES.has(r.error)?r.error:'BROWSER_REQUEST_FAILED');
   if(r?.page_url!==root||!lavkaFormat(r.lavka_format)||typeof r.attempted!=='boolean')fail('LAVKA_FORMAT_UNVERIFIED');
   const context=this.observeDeliveryResult(id,r,root);
   if(!context)fail('LAVKA_FORMAT_UNVERIFIED');
   if(dispatched&&r.delivery_context.label!==initialLabel)fail('PAGE_CHANGED');
   if(!r.attempted&&r.lavka_format===requested)return {store:id,lavka_format:requested,format_verified:true,changed:dispatched,context_revision:context.context_revision};
   if(dispatched===r.attempted)fail('LAVKA_FORMAT_UNVERIFIED');
   initialLabel=r.delivery_context.label;dispatched=true;
   await this.sleep(250,signal);
  }
  fail('LAVKA_FORMAT_UNVERIFIED');
 }
 async execute(name,args,{signal,onPreviews,operationDeadline=Infinity}={}){
  abort(signal);if(!plain(args))fail('INVALID_ARGUMENTS');
  await this.permitted(args.store);abort(signal);
  if(STORES[args.store].catalog&&!['search_browser_products','read_browser_catalog','get_browser_product','compare_browser_products'].includes(name)&&
   !(guestGroceryStores.includes(args.store)&&['get_grocery_details','get_browser_reviews','view_browser_review_images','view_browser_product_image','view_browser_product_images'].includes(name)))fail('INVALID_ARGUMENTS');
  if(args.store==='ozon_fresh'&&!['search_browser_products','read_browser_catalog','get_grocery_details','get_browser_product','view_browser_product_image','view_browser_product_images','compare_browser_products','get_browser_delivery_context','get_browser_reviews','view_browser_review_images'].includes(name))fail('FRESH_OPERATION_UNSUPPORTED');
  if(this.busy)fail('BROWSER_REQUEST_FAILED');
  if(name!=='get_browser_delivery_operation'&&['CHALLENGE_REQUIRED','LOGIN_REQUIRED'].includes(this.states.get(args.store)))fail(this.states.get(args.store));
  if(args.expected_address!==undefined&&(!['get_browser_delivery_context','get_browser_product','compare_browser_products'].includes(name)||
   !['ozon','ozon_fresh','lavka'].includes(args.store)||!addressQuery(args.expected_address)||!canonicalDeliveryBuilding(args.expected_address)))fail('INVALID_ARGUMENTS');
  if(args.limit!==undefined&&(!Number.isSafeInteger(args.limit)||args.limit<1||args.limit>30))fail('INVALID_ARGUMENTS');
  if(name==='set_lavka_format'&&(args.store!=='lavka'||!lavkaFormat(args.lavka_format)))fail('INVALID_ARGUMENTS');
  if(args.lavka_format!==undefined&&name!=='set_lavka_format'&&
   (args.store!=='lavka'||name!=='search_browser_products'||args.lavka_format!=='current'&&!lavkaFormat(args.lavka_format)))fail('INVALID_ARGUMENTS');
  const filter=name==='search_browser_products'?searchFilters(args.store,args):undefined;
  this.busy=true;const id=args.store;this.stage(id,'arguments');const deadline=Math.min(operationDeadline,this.clock()+45000);
  this.requestStores=new Set([id]);this.deferredAlarms=new Set();
  try{
   if(this.api.alarms)await tabAcquisitions.get(this.api)?.get(id)?.catch(()=>{});
   let data;
   if(name==='apply_ozon_filter')data=await applyControl(this,args,signal,deadline);
   else if(['set_browser_delivery_address','get_browser_delivery_operation'].includes(name))
    data=await changeAddress(this,id,args,{signal,deadline,readOnly:name==='get_browser_delivery_operation'});
   else if(name==='search_browser_products'&&args.cursor!==undefined)data=await nextSearch(this,id,args,signal,deadline,filter);
   else if(name==='get_browser_reviews'&&args.cursor!==undefined)data=await nextReviews(this,id,args,signal,deadline);
   else{
   if(name==='get_browser_product')args={...args,url:this.resolveProduct(id,args.url)};
   if(name==='view_browser_review_images')data=await readReviewImages(this,id,args,signal);
   else if(['view_browser_product_image','view_browser_product_images'].includes(name))data=await this.readImages(id,args,name==='view_browser_product_image',signal,deadline);
   else if(name==='compare_browser_products'||name==='compare_products'){
    if(!Array.isArray(args.urls)||!args.urls.length||args.urls.length>10)fail('INVALID_ARGUMENTS');
    const inputs=[...new Set(args.urls)],items=[],errors=[],seen=new Set(),revisions=new Map();
    const requestedStore=input=>name==='compare_products'&&typeof input==='string'&&input.startsWith('https://')&&storeURL('ozon_fresh',input)?'ozon_fresh':id;
    const sameDelivery=()=>{
     abort(signal);if(this.closed)fail('STOPPED');
     for(const [store,revision] of revisions){
      const current=this.deliveryContexts.revision(store);
      if(revision!==null&&current!==revision)fail('PRODUCT_REFERENCE_EXPIRED');
      revisions.set(store,current);
     }
    };
    for(const input of inputs){
     let store=requestedStore(input),url;
     this.stage(store,'product_reference');
     try{
      try{url=this.resolveProduct(store,input);}
      catch(e){
       if(e?.message!=='PRODUCT_REFERENCE_EXPIRED'||name!=='compare_products'||store!=='ozon'||!this.stores.includes('ozon_fresh')||!/^\d+$/.test(input))throw e;
       try{url=this.resolveProduct('ozon_fresh',input);}catch(freshError){if(freshError?.message==='PRODUCT_REFERENCE_EXPIRED')throw e;throw freshError;}
       store='ozon_fresh';
      }
      const key=store+'|'+url;
      if(seen.has(key))continue;
      seen.add(key);
      if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
      this.requestStores.add(store);
      await this.permitted(store);
      if(['CHALLENGE_REQUIRED','LOGIN_REQUIRED'].includes(this.states.get(store)))fail(this.states.get(store));
      if(!revisions.has(store))revisions.set(store,this.deliveryContexts.revision(store));
      const result=await this.read('get_browser_product',{store,url,expected_address:args.expected_address},{signal,operationDeadline:deadline});
      sameDelivery();items.push({...result.items[0],store});
     }catch(e){
      // A partial batch must never retain prices from an invalidated context.
      sameDelivery();
      if(['STOPPED','CHALLENGE_REQUIRED','LOGIN_REQUIRED','STORE_PERMISSION_REQUIRED','WRONG_PAGE','INVALID_ARGUMENTS'].includes(e?.message))throw e;
      errors.push({url:url??input,store,error:CODES.has(e?.message)?e.message:'BROWSER_REQUEST_FAILED',failure_stage:this.stages.get(store)??null});
     }
    }
    this.state(id,errors.length?'PARTIAL_READ':'READ');
    data={store:id,requested:inputs.length,items,errors,complete:false,all_requested_read:errors.length===0,source:'browser_dom',address_verified:false,price_verified:false,observed_at:new Date().toISOString(),note:'Prices may have different discount conditions; missing fields remain unknown. Not a checkout comparison.'};
   }else if(name==='get_browser_search_filters'){
    await this.read('search_browser_products',{store:id,query:args.query,limit:1},{signal,operationDeadline:deadline});
    data=await this.read('get_browser_filters',{store:id},{signal,operationDeadline:deadline});
    data=await discoverControls(this,data,signal);
   }else data=await this.read(name,args,{signal,operationDeadline:deadline,filter});
   }
   if(onPreviews&&data.items?.length)onPreviews(await this.previews(data,signal));
   abort(signal);if(this.closed)fail('STOPPED');this.failures.delete(id);return data;
  }catch(e){const code=CODES.has(e?.message)?e.message:'BROWSER_REQUEST_FAILED';this.failures.set(id,this.stages.get(id)??'arguments');this.state(id,code);throw new Error(code);}
  finally{
   if(this.api.alarms){
    for(const store of this.requestStores)await this.scheduleIdleTab(store).catch(()=>{});
   }
   this.requestStores=null;this.busy=false;
   for(const name of this.deferredAlarms)await expireIdleTab(this.api,{name},()=>this).catch(()=>{});
  }
 }
 async readImages(id,args,single,signal,operationDeadline=Infinity){
  this.stage(id,'image_reference');
  let url=this.resolveProduct(id,args.url);
  const count=single?1:args.limit??4,offset=single?0:args.offset??0;
  if(!Number.isSafeInteger(count)||count<1||count>4||!Number.isSafeInteger(offset)||offset<0||offset>=30)fail('INVALID_ARGUMENTS');
  if(!await this.api.permissions.contains(imagePermissions([id])))fail('IMAGE_PERMISSION_REQUIRED');
  let reference=this.images.get(id+'|'+url),refreshed=false;
  const validate=async()=>{
   if(this.clock()>=operationDeadline)fail('BROWSER_TIMEOUT');
   if(!reference||!Number.isFinite(reference.until)||reference.until<=this.clock())fail('IMAGE_NOT_AVAILABLE');
   await this.productImageSnapshot(id,url,reference,signal);
  };
  // Check the source first: a challenge or revoked access must stop navigation.
  // Only explicit galleries promote a search cover to a page of product shots.
  let needsPage;
  try{
   await validate();
   needsPage=!single&&(id==='lavka'&&!reference.snapshot.groceryGallery||
    reference.snapshot.kind==='catalog'&&['ozon','wildberries','lamoda'].includes(id));
  }catch(e){
   if(e?.message!=='IMAGE_NOT_AVAILABLE')throw e;
   needsPage=true;
  }
  if(needsPage){
   this.stage(id,'image_reference');abort(signal);await this.permitted(id);
   if(!await this.api.permissions.contains(imagePermissions([id])))fail('IMAGE_PERMISSION_REQUIRED');
   if(this.clock()>=operationDeadline)fail('BROWSER_TIMEOUT');
   // The caller's product reference is already fresh. Refresh that exact PDP
   // once instead of downloading photos from its obsolete source document.
   try{
    if(groceryGalleryStores.includes(id)){
     const page=await this.read('grocery_images',{store:id,url},{signal,operationDeadline});
     url=page.url;
    }else{
     const page=await this.read('get_browser_product',{store:id,url},{signal,operationDeadline});url=page.items[0].url;
    }
   }
   catch(error){if(error?.message==='CATALOG_NOT_READY')fail('IMAGE_NOT_AVAILABLE');throw error;}
   reference=this.images.get(id+'|'+url);refreshed=true;
   await validate();
  }
  const urls=reference.urls;
  if(offset>=urls.length)fail('IMAGE_NOT_AVAILABLE');
  const paging=single?{}:{offset,observed_count:urls.length,next_offset:offset+count<urls.length?offset+count:null};
  return this.fetchImages(id,url,urls,count,single,signal,validate,{refreshed,...paging,...(reference.snapshot.image_variant_id?{image_variant_id:reference.snapshot.image_variant_id}:{}),...(id==='ozon_fresh'?{fresh_channel_verified:true,fresh_membership_source:reference.snapshot.kind==='product'?'native_product_offer':'native_catalog_offer'}:{})});
 }
 async productImageSnapshot(id,url,reference,signal){
  const key=id+'|'+url,snapshot=reference.snapshot;
  if(!snapshot)fail('IMAGE_NOT_AVAILABLE');
  try{
   abort(signal);await this.permitted(id);
   if(reference.until<=this.clock())fail('PRODUCT_REFERENCE_EXPIRED');
   const before=await this.tab(id);
   if(before.id!==snapshot.tabID||before.url!==snapshot.documentURL||before.pendingUrl)fail('IMAGE_NOT_AVAILABLE');
   // Re-reading the current gallery also detects SPA variant changes for which
   // Chrome keeps both the document ID and the product URL unchanged.
   const script=snapshot.groceryGallery?groceryScript(id,'images',before.url,30):
    {func:readPage,args:[{store:id,kind:snapshot.kind,limit:30,expectedURL:before.url}]};
   let result;try{result=await this.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',...script});}catch{fail('BROWSER_REQUEST_FAILED');}
   abort(signal);if(this.closed)fail('STOPPED');await this.permitted(id);
   const frame=result?.find(x=>x.frameId===0),after=await this.tab(id);
   if(!plain(frame?.result))fail('BROWSER_REQUEST_FAILED');
   if(after.id!==snapshot.tabID||after.url!==snapshot.documentURL||after.pendingUrl||snapshot.documentId&&frame?.documentId!==snapshot.documentId)fail('IMAGE_NOT_AVAILABLE');
   if(this.observeDeliveryResult(id,frame.result,before.url)?.changed)fail('PRODUCT_REFERENCE_EXPIRED');
   if(snapshot.groceryGallery){
    const raw=frame.result;
    if(raw.error==='CHALLENGE_REQUIRED')fail(raw.error);
    if(id==='lavka'&&!raw.error)this.bindLavkaSKU(url,raw.sku);
    if(raw.error||raw.page_url!==before.url||!sameProductURL(id,url,before.url)||
       JSON.stringify(imageList(id,raw.image_urls,30))!==snapshot.fingerprint)fail('IMAGE_NOT_AVAILABLE');
    if(reference.until<=this.clock())fail('PRODUCT_REFERENCE_EXPIRED');
    return;
   }
   const page=validatePageResult(id,frame?.result,before.url,30),rows=page.items.filter(row=>sameProductURL(id,row.url,url));
   if(id==='ozon_fresh')this.checkFreshOffers(rows,url);
   if(rows.length!==1||JSON.stringify(rows[0].selected_variant??null)!==JSON.stringify(snapshot.variant??null)||
      (rows[0].image_variant_id??null)!==(snapshot.image_variant_id??null)||JSON.stringify(imageList(id,[rows[0].image_url,...rows[0].image_urls]))!==snapshot.fingerprint)fail('IMAGE_NOT_AVAILABLE');
   if(reference.until<=this.clock())fail('PRODUCT_REFERENCE_EXPIRED');
  }catch(e){
   if(signal?.aborted||this.closed)fail('STOPPED');
   if(['STOPPED','STORE_PERMISSION_REQUIRED','STORE_NOT_CONNECTED','PRODUCT_REFERENCE_EXPIRED','BROWSER_REQUEST_FAILED','BROWSER_TIMEOUT','CHALLENGE_REQUIRED','LOGIN_REQUIRED','FRESH_CHANNEL_UNVERIFIED','FRESH_OFFER_UNVERIFIED'].includes(e?.message))throw e;
   this.images.delete(key);fail('IMAGE_NOT_AVAILABLE');
  }
 }
 async fetchImages(id,url,urls,count,single,signal,validate=()=>{},extra={}){
  if(!await this.api.permissions.contains(imagePermissions([id])))fail('IMAGE_PERMISSION_REQUIRED');
  // Both callers cap the batch at four 1 MiB photos: at most 5,592,416
  // base64 characters, leaving room for metadata in the 8 MiB envelope.
  const images=[],errors=[];this.stage(id,'image_fetch');
  const offset=extra.offset??0;
  const sources=imageList(id,urls,30).slice(offset,offset+count);
  for(const imageURL of sources){
   abort(signal);if(this.closed)fail('STOPPED');await this.permitted(id);
   await validate();
   const granted=imagePermissions([id],imageURL.includes('.geobasket.ru/'));
   if(!await this.api.permissions.contains(granted))fail('IMAGE_PERMISSION_REQUIRED');
   try{
    images.push(await fetchProductImage(id,imageURL,{fetcher:this.imageFetcher,signal}));
   }
   catch(e){if(signal?.aborted||this.closed||e?.message==='STOPPED')throw e;errors.push({index:images.length+errors.length,error:CODES.has(e?.message)?e.message:'IMAGE_NOT_AVAILABLE'});if(single)throw e;}
   abort(signal);if(!await this.api.permissions.contains(granted))fail('IMAGE_PERMISSION_REQUIRED');
  }
  if(!images.length)fail('IMAGE_NOT_AVAILABLE');
  await validate();
  const metadata={...extra,store:id,product_url:url,source:'observed_public_cdn',returned:images.length,errors,complete:false,address_verified:false,stock_verified:false,authenticated_verified:false,variant_verified:false,
   warning:'Observed product photos only. Image decoding does not verify product identity, variants, selected address, stock or delivery.'};
  return single?{image:images[0],metadata}:{images,metadata};
 }
 async read(name,args,{signal,operationDeadline=Infinity,filter}={}){
   let target,reviewPageTarget=null,kind='catalog';const id=args.store;const limit=args.limit??(name==='get_browser_reviews'&&['ozon','ozon_fresh'].includes(id)?30:10);const lavkaUI=name==='search_browser_products'&&id==='lavka';
   const freshSearch=name==='search_browser_products'&&id==='ozon_fresh';
   const samokatSearch=name==='search_browser_products'&&id==='samokat';
   const pageDetails=name==='get_grocery_details'&&['ozon','ozon_fresh','samokat'].includes(id);
   const groceryKind=name==='grocery_images'&&groceryGalleryStores.includes(id)?'images':groceryReaderStores.includes(id)?
    ({get_grocery_details:'details',get_browser_reviews:'reviews'})[name]:null;
   const exactOzonSKU=name==='search_browser_products'&&id==='ozon'&&typeof args.query==='string'&&/^[1-9][0-9]{0,19}$/.test(args.query)?args.query:null;
   let lavkaState=null;
   if(lavkaUI&&!text(args.query))fail('INVALID_ARGUMENTS');
   if(name==='get_browser_delivery_context'&&id==='lavka')this.lavkaTerms=null;
   if(name==='set_lavka_format')target=STORES.lavka.root;
   else if(name==='search_browser_products')target=lavkaUI?STORES.lavka.root:searchURL(id,args.query);
   else if(name==='get_browser_product'||name==='get_browser_reviews'||pageDetails||groceryKind){
    kind=name==='get_browser_reviews'?'reviews':'product';
    let product;
    try{product=this.resolveProduct(id,args.url);}
    catch(e){
     if(e.message!=='PRODUCT_REFERENCE_EXPIRED'||kind!=='reviews'||id!=='ozon'||
      typeof args.url!=='string'||!/^[1-9][0-9]{0,19}$/.test(args.url))throw e;
     // An explicit Ozon SKU has a fixed public reviews page even without a catalog result.
     product=new URL('/product/'+args.url+'/',STORES.ozon.root).href;
     reviewPageTarget=product+'reviews/';
    }
    target=id==='aliexpress'&&kind==='reviews'?product.replace(/\.html$/,'/reviews'):this.navigationTarget(id,product);
   }else if(name==='get_browser_delivery_context')kind='delivery';
   else if(name==='get_browser_filters')kind='filters';
   else if(name!=='read_browser_catalog')fail('INVALID_ARGUMENTS');
   if(kind==='reviews'||name==='search_browser_products')this.invalidateReviews(id);
   if(name==='search_browser_products')this.invalidateSearch(id);
   const diagnostic={kind,phase:'navigation',target_class:target?pageClass(id,target):null,attempt:0,reader_error:null,
    navigation:null,before:null,after:null,document_unchanged:null,lavka_input:null,review_ui:null,review_action:null,review_window_focus:null};
   const initialURL=reviewPageTarget??target;
   const matchesReviewPage=value=>!!reviewPageTarget&&sameProductURL(id,ozonReviewProduct(value),target);
   if(reviewPageTarget){diagnostic.target_class='reviews';diagnostic.review_page_requested=true;diagnostic.review_page_reason='explicit_sku';}
   this.readDiagnostics.set(id,diagnostic);
   this.stage(id,'owned_tab');
   const owned=await this.acquireTab(id,initialURL??(kind==='delivery'&&args.expected_address!==undefined?STORES[id].root:undefined),false,signal);
   abort(signal);if(this.closed)fail('STOPPED');
   let {tab,created:navigated}=owned;
   stopOnChallenge(id,tab);
   if(navigated)this.invalidateSearch(id);
   else if(initialURL&&!(reviewPageTarget?matchesReviewPage(tab.url):samePageURL(id,target,tab.url))){
    this.invalidateReviews(id);this.invalidateSearch(id);tab=await this.api.tabs.update(tab.id,{url:initialURL,active:false});navigated=true;
   }
   // Ozon can redirect a numeric search to the product itself. Accept that
   // result only for the exact queried SKU on a normal, allowlisted PDP.
   const exactSearchPDP=value=>{
    if(!exactOzonSKU||!navigated)return false;
    try{return productIdentity(id,value)===exactOzonSKU&&samePageURL(id,productURL(id,value),value);}
    catch{return false;}
   };
   // Ozon redirects an undeliverable PDP to search and identifies its original SKU.
   // This transition only permits opening the separate reviews page, never reading the search DOM.
   const unavailableReviewSKU=id==='ozon'&&kind==='reviews'?productIdentity(id,target):null;
   const matchesUnavailableReview=value=>{
    if(!unavailableReviewSKU||!storeURL(id,value))return false;
    const u=new URL(value),keys=['product_id','text','deny_category_prediction','from_global'];
    return u.pathname==='/search/'&&u.searchParams.size===keys.length&&keys.every(k=>u.searchParams.getAll(k).length===1)&&
     u.searchParams.get('product_id')===unavailableReviewSKU&&text(u.searchParams.get('text'))&&
     u.searchParams.get('deny_category_prediction')==='true'&&u.searchParams.get('from_global')==='true';
   };
   const matchesTarget=value=>samePageURL(id,target,value)||exactSearchPDP(value)||matchesReviewPage(value)||matchesUnavailableReview(value);
   const ozonChannel=id==='ozon'||id==='ozon_fresh';
   const sameQueryPending=value=>{
    if(!ozonChannel||!target||!storeURL(id,value))return false;
    const pending=new URL(value),query=new URL(target).searchParams.get('text');
    return query!==null&&/^\/(?:search\/|category\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)?\/)$/i.test(pending.pathname)&&
     pending.searchParams.getAll('text').length===1&&pending.searchParams.get('text')===query;
   };
   const settlingTarget=(tab,tabID)=>tab.id===tabID&&target&&matchesTarget(tab.url)&&
    (!tab.pendingUrl||matchesTarget(tab.pendingUrl)||sameQueryPending(tab.pendingUrl));
   const navigationStart=this.clock();
   let deadline=Math.min(navigationStart+(kind==='reviews'?35000:15000),operationDeadline);
   this.state(id,'READING');this.stage(id,'navigation');
   const requestReviewPage=async(before,product,reason)=>{
    this.stage(id,'reviews_navigation');abort(signal);await this.permitted(id);
    const current=await this.tab(id);
    abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
    if(current.id!==before.id||current.url!==before.url||current.pendingUrl||
     reason==='hidden_product'&&current.active!==true)fail('PAGE_CHANGED');
    const page=new URL(productURL(id,product));page.pathname=page.pathname.replace(/\/?$/,'/reviews/');
    reviewPageTarget=page.href;diagnostic.review_page_requested=true;diagnostic.review_page_reason=reason;
    try{await this.api.tabs.update(before.id,{url:reviewPageTarget});}catch{fail('BROWSER_REQUEST_FAILED');}
    abort(signal);if(this.closed)fail('STOPPED');await this.permitted(id);
   };
   while(true){
    abort(signal);if(this.closed)fail('STOPPED');tab=await this.tab(id,{pending:true,waitForURL:navigated});
    if(!tab){
     if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
     await this.sleep(200,signal);continue;
    }
    diagnostic.navigation=navigationView(id,target,tab,matchesTarget);
    stopOnChallenge(id,tab);
    if(tab.pendingUrl&&target&&!matchesTarget(tab.pendingUrl)&&!(matchesTarget(tab.url)&&sameQueryPending(tab.pendingUrl)))fail('PAGE_CHANGED');
    if(target&&!tab.pendingUrl&&tab.status==='complete'&&!matchesTarget(tab.url))fail('PAGE_CHANGED');
    if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
    // Committed catalogues and delivery-label PDPs may keep loading assets.
    // A pending document, old URL or changed search must never expose old DOM.
    const committed=!tab.pendingUrl&&storeURL(id,tab.url)&&(target?matchesTarget(tab.url):catalogURL(id,tab.url)||kind==='delivery'&&pageClass(id,tab.url)==='product');
    if(!tab.pendingUrl&&(tab.status==='complete'||committed))break;
    await this.sleep(200,signal);
   }
   let formatSelection;
   if(lavkaFormat(args.lavka_format)){
    formatSelection=await this.selectLavkaFormat(args.lavka_format,tab.id,signal,deadline);
    if(name==='set_lavka_format'){this.state(id,'READ');return formatSelection;}
    // Only a confirmed switch needs extra time for the new storefront to populate.
    if(formatSelection.changed)deadline=Math.min(navigationStart+35000,operationDeadline);
   }
   if(lavkaUI){
    let r;
    while(true){
     this.stage(id,'lavka_query');abort(signal);await this.permitted(id);if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
     const before=await this.tab(id);if(before.pendingUrl||!samePageURL(id,target,before.url))fail('PAGE_CHANGED');
     abort(signal);if(this.closed)fail('STOPPED');
     let evaluated;try{evaluated=await this.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',func:setLavkaQuery,args:[{expectedURL:before.url,query:args.query}]});}catch{fail('BROWSER_REQUEST_FAILED');}
     abort(signal);if(this.closed)fail('STOPPED');
     r=evaluated?.find(x=>x.frameId===0)?.result;
     diagnostic.lavka_input=plain(r)?{
      document_ready:['loading','interactive','complete'].includes(r.document_ready)?r.document_ready:null,
      previous_query_empty:typeof r.previous_query_empty==='boolean'?r.previous_query_empty:null,
      input_connected:typeof r.input_connected==='boolean'?r.input_connected:null,
      post_input_matches_query:typeof r.post_input_matches_query==='boolean'?r.post_input_matches_query:null,
      changed:typeof r.changed==='boolean'?r.changed:null}:null;
     // Only a refusal explicitly made before input mutation can be retried.
     // An accepted or uncertain input is never dispatched a second time.
     if(r?.error==='CATALOG_NOT_READY'&&r.mutation_started===false){await this.sleep(200,signal);continue;}
     break;
    }
    const queryPage=value=>{try{const u=new URL(value);return storeURL(id,value)&&/^\/search\/?$/.test(u.pathname)&&u.searchParams.size===1&&u.searchParams.getAll('text').length===1&&u.searchParams.get('text')===args.query;}catch{return false;}};
    const queryTransition=value=>value===STORES.lavka.root||queryPage(value);
    if(r?.error)fail(CODES.has(r.error)?r.error:'SEARCH_UI_REQUIRED');
    if(!plain(r)||!queryTransition(r.page_url)||r.query!==args.query||typeof r.changed!=='boolean'||typeof r.before_signature!=='string'||r.before_signature.length>200000)fail('SEARCH_QUERY_UNVERIFIED');
    // The empty search route redirects to root. Input may synchronously or
    // asynchronously commit /search?text=query; never read root or pending DOM.
    this.stage(id,'lavka_navigation');
    while(true){
     abort(signal);if(this.closed)fail('STOPPED');const after=await this.tab(id);
     if(!queryTransition(after.url)||after.pendingUrl&&!queryPage(after.pendingUrl))fail('PAGE_CHANGED');
     if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
     if(!after.pendingUrl&&queryPage(after.url)){target=after.url;break;}
     await this.sleep(200,signal);
    }
    lavkaState={signature:r.before_signature,needsFresh:r.changed||this.lavkaQuery!==args.query};
   }
   // Fashion product pages can still hydrate after the short generic read budget.
   // Keep waiting only inside the original shared navigation deadline.
   const ozonReviews=kind==='reviews'&&['ozon','ozon_fresh'].includes(id);
   const localReviews=kind==='reviews'&&localReviewOptions(args);
   const reviewLimit=localReviews?150:30;
   const aliReviews=kind==='reviews'&&id==='aliexpress';
   const revealGroceryReviews=id==='vkusvill'?revealVkusvill:id==='magnit'?revealMagnit:null;
   let groceryRevealDocument=null;
   const lavkaReads=formatSelection?.changed?Math.ceil(35000/400):24;
   let maxReads=lavkaUI?lavkaReads:['aliexpress','lamoda'].includes(id)||id==='wildberries'&&kind==='product'||ozonReviews?32:8;
   let settleUntil=null,aliReviewSettleUntil=null,recheckedPageChange=false;
   const settleFreshSearch=freshSearch&&navigated;
   let freshSettleUntil=null,freshPendingError=null;
   diagnostic.navigation_settling={navigated,waited_reads:0,budget_exhausted:false};diagnostic.delivery_tab_activated=false;
   let reviewDispatchStarted=false,reviewDetailsRequested=false,reviewActivated=false,reviewWindowFocused=false,productTabActivated=false;
   let productDetailsStarted=false,productDetailsRevealed=false;
   let deliveryPrepareStarted=false,deliveryPreparedDocument=null,deliveryPrepareUntil=null;
   for(let attempt=0;attempt<maxReads;attempt++){
    this.stage(id,'dom_read');
    abort(signal);await this.permitted(id);const readStart=this.clock();
    if(freshPendingError&&readStart>=freshSettleUntil){
     diagnostic.navigation_settling.budget_exhausted=true;
     this.stage(id,'result_validation');fail(freshPendingError);
    }
    if(readStart>=deadline)fail('BROWSER_TIMEOUT');const before=await this.tab(id);
    diagnostic.phase='before_read';diagnostic.attempt=attempt+1;diagnostic.before=navigationView(id,target,before,matchesTarget);
    diagnostic.after=null;diagnostic.document_unchanged=null;diagnostic.reader_error=null;
    stopOnChallenge(id,before);
    if(before.pendingUrl){
     // Waiting for an already recognized document is not another DOM read.
     // The shared deadline still bounds this wait, including cancellation.
     if(settlingTarget(before,before.id)){await this.sleep(200,signal);attempt--;continue;}
     fail('PAGE_CHANGED');
    }
    if(target&&!matchesTarget(before.url))fail('PAGE_CHANGED');
    if(!reviewPageTarget&&matchesUnavailableReview(before.url)){
     await requestReviewPage(before,target,'unavailable_product');continue;
    }
    if(reviewPageTarget&&!matchesReviewPage(before.url)){
     if(attempt===maxReads-1||this.clock()>=deadline)fail('REVIEWS_NOT_OBSERVED');
     await this.sleep(Math.min(200,deadline-this.clock()),signal);continue;
    }
    const redirectedSearch=exactSearchPDP(before.url),readKind=redirectedSearch?'product':kind;
    const readTarget=redirectedSearch?before.url:target;
    if(['catalog','filters'].includes(readKind)&&!catalogURL(id,before.url))fail('WRONG_PAGE');
    if(kind==='delivery'&&!catalogURL(id,before.url)&&!sameProductURL(id,before.url,before.url))fail('WRONG_PAGE');
    let evaluated;
    try{evaluated=await this.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',...groceryKind?groceryScript(id,groceryKind,before.url,kind==='reviews'?reviewLimit:30):pageScript({store:id,kind:readKind,...(pageDetails?{groceryDetails:true}:{}),limit:redirectedSearch?1:name==='search_browser_products'&&bufferedStores.has(id)?500:kind==='reviews'?reviewLimit:name==='search_browser_products'?30:limit,expectedURL:before.url,...(name==='search_browser_products'&&scrollStores.has(id)&&!redirectedSearch?{searchCollection:true}:{}),...(lavkaUI||freshSearch||samokatSearch?{expectedQuery:args.query}:{}),...(settleFreshSearch?{settleFreshSearch}:{}),...(['product','reviews'].includes(readKind)?{diagnostics:true}:{}),...(kind==='reviews'?{...(ozonReviews?{reviewCollection:true}:{})}:{})})});}
    catch{fail('BROWSER_REQUEST_FAILED');}
    abort(signal);if(this.closed)fail('STOPPED');
    const r=evaluated?.find(x=>x.frameId===0)?.result;
    if(deliveryPreparedDocument&&evaluated?.find(x=>x.frameId===0)?.documentId!==deliveryPreparedDocument)fail('PAGE_CHANGED');
    if(groceryRevealDocument&&evaluated?.find(x=>x.frameId===0)?.documentId!==groceryRevealDocument)fail('PAGE_CHANGED');
    diagnostic.reader_error=CODES.has(r?.error)?r.error:null;
    if(kind==='product'&&id==='aliexpress'&&plain(r?.price_ui)){
     const p=r.price_ui;
     diagnostic.price_ui={candidate_count:Number.isInteger(p.candidate_count)?Math.min(100,Math.max(0,p.candidate_count)):null,visible_count:Number.isInteger(p.visible_count)?Math.min(100,Math.max(0,p.visible_count)):null,readable_count:Number.isInteger(p.readable_count)?Math.min(100,Math.max(0,p.readable_count)):null,ancestor_depth:Number.isInteger(p.ancestor_depth)?Math.min(32,Math.max(0,p.ancestor_depth)):null,ancestor_excluded:['none','hidden','struck'].includes(p.ancestor_excluded)?p.ancestor_excluded:null};
    }
    if(kind==='reviews')diagnostic.review_ui=reviewUIView(r?.review_ui,before);
    const after=await this.tab(id);
    freshPendingError=null;
    diagnostic.phase='after_read';diagnostic.after=navigationView(id,target,after,matchesTarget);diagnostic.document_unchanged=after.url===before.url;
    if(after.id!==before.id)fail('PAGE_CHANGED');
    stopOnChallenge(id,after);
    if(after.pendingUrl){
     // A same-query canonical document may start loading during extraction.
     // Discard the old result and wait; never return DOM from a pending page.
     if(target&&matchesTarget(before.url)&&settlingTarget(after,before.id)&&attempt<maxReads-1&&this.clock()<deadline){await this.sleep(200,signal);continue;}
     fail('PAGE_CHANGED');
    }
    if(after.url!==before.url){
     // A recognized canonical search redirect may commit during the read.
     // Discard that DOM result; only a fresh bounded read can be returned.
     if(target&&matchesTarget(before.url)&&matchesTarget(after.url)&&attempt<maxReads-1&&this.clock()<deadline){await this.sleep(200,signal);continue;}
     fail('PAGE_CHANGED');
    }
    // The tab snapshots can agree while the isolated script sees the end of
    // a canonical transition. Discard that result and retry only a pure read.
    if(ozonChannel&&target&&r?.error==='PAGE_CHANGED'&&!recheckedPageChange&&matchesTarget(after.url)&&
     attempt<maxReads-1&&this.clock()<deadline){
     recheckedPageChange=true;await this.sleep(Math.min(200,deadline-this.clock()),signal);continue;
    }
    // Only a new Fresh search gets a post-load window for missing widgets.
    // Keep the reader's proof error if the widgets never mount.
    if(settleFreshSearch&&r?.fresh_widgets_pending===true&&
     (r.error==='FRESH_CHANNEL_UNVERIFIED'||r.error==='FRESH_OFFER_UNVERIFIED')){
     const now=this.clock(),settling=diagnostic.navigation_settling;
     freshSettleUntil??=Math.min(deadline,now+2000);
     if(now<freshSettleUntil&&settling.waited_reads<10){
      freshPendingError=r.error;settling.waited_reads++;maxReads++;
      await this.sleep(Math.min(200,freshSettleUntil-now),signal);continue;
     }
     settling.budget_exhausted=true;
    }
    // AliExpress can mount rows before its client adds the selected sku_id
    // to the review URL. Do not register document-bound references yet.
    if(aliReviews&&!r?.error&&plain(r)){
     const now=this.clock();
     const loading=before.status!=='complete'||after.status!=='complete';
     if(!loading&&navigated&&!new URL(after.url).searchParams.has('sku_id')&&aliReviewSettleUntil===null)
      aliReviewSettleUntil=Math.min(deadline,now+1200);
     if(loading||aliReviewSettleUntil!==null&&now<aliReviewSettleUntil&&!new URL(after.url).searchParams.has('sku_id')){
      if(attempt===maxReads-1||now>=deadline)fail('CATALOG_NOT_READY');
      await this.sleep(Math.min(400,deadline-now),signal);continue;
     }
    }
    if(plain(r?.delivery_context))diagnostic.delivery_ui={label_observed:typeof r.delivery_context.label==='string'&&!!r.delivery_context.label,document_ready:['loading','interactive','complete'].includes(r.delivery_context.document_ready)?r.delivery_context.document_ready:'unknown'};
    // Native headers, delivery widgets and descriptions may mount after readyState=complete.
    // Only our navigation or one guarded product-tab activation gets this window;
    // existing-page header loss still revokes immediately. Never renew the deadline.
    const currentHeader=plain(r?.delivery_context)?r.delivery_context:null;
    const nativeReady=['loading','interactive','complete'].includes(currentHeader?.document_ready);
    const headerMissing=currentHeader?.label===null;
    const currentProduct=readKind==='product'&&Array.isArray(r?.items)&&r.items.length===1&&plain(r.items[0])&&
     productName(r.items[0].name)&&sameProductURL(id,r.items[0].url,readTarget)?r.items[0]:null;
    const deliveryMissing=currentProduct!==null&&['ozon','ozon_fresh','wildberries','lamoda','aliexpress'].includes(id)&&currentProduct.delivery==null;
    const ozonProduct=currentProduct!==null&&(id==='ozon'||id==='ozon_fresh');
    const detailsPending=ozonProduct&&r.product_details_pending===true;
    const descriptionMissing=ozonProduct&&currentProduct.description===null;
    const characteristicsMissing=ozonProduct&&Array.isArray(currentProduct.characteristics)&&!currentProduct.characteristics.length;
    const allowedRead=plain(r)&&r.page_url===before.url&&(r.error===undefined||['CATALOG_NOT_READY','DELIVERY_NOT_OBSERVED'].includes(r.error));
    // Lamoda delivery and Ozon descriptions can remain unmounted in background tabs.
    // Activate only this owned, still-matching product once, then read again.
    const activateForDelivery=id==='lamoda'&&deliveryMissing&&typeof currentHeader?.label==='string'&&currentHeader.label.trim();
    if((activateForDelivery||descriptionMissing||characteristicsMissing||detailsPending)&&allowedRead&&nativeReady&&
     before.active!==true&&!productTabActivated&&attempt<maxReads-1){
     this.stage(id,activateForDelivery?'delivery_ready':'description_ready');abort(signal);await this.permitted(id);
     abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
     if(before.id!==this.tabs.get(id))fail('WRONG_PAGE');
     const current=await this.tab(id);
     abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
     if(current.url!==before.url||current.pendingUrl){
      if(ozonChannel&&settlingTarget(current,before.id)){await this.sleep(200,signal);continue;}
      fail('PAGE_CHANGED');
     }
     if(current.id!==before.id)fail('PAGE_CHANGED');
     productTabActivated=true;
     try{await this.api.tabs.update(before.id,{active:true});}catch{fail('BROWSER_REQUEST_FAILED');}
     abort(signal);if(this.closed)fail('STOPPED');await this.permitted(id);
     const activated=await this.tab(id);
     if(activated.url!==before.url||activated.pendingUrl){
      if(ozonChannel&&settlingTarget(activated,before.id)){await this.sleep(200,signal);continue;}
      fail('PAGE_CHANGED');
     }
     if(activated.id!==before.id)fail('PAGE_CHANGED');
     if(activated.active!==true)fail('BROWSER_REQUEST_FAILED');
     if(activateForDelivery)diagnostic.delivery_tab_activated=true;
     else diagnostic.description_tab_activated=true;
     if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');continue;
    }
    if(detailsPending&&allowedRead&&currentHeader?.document_ready==='complete'&&r.product_details_visibility==='visible'&&
     before.active===true&&!productDetailsStarted&&attempt<maxReads-1){
     productDetailsStarted=true;this.stage(id,'product_details_reveal');
     productDetailsRevealed=await this.revealOzonDetails(id,{before,frame:evaluated?.find(x=>x.frameId===0),kind:readKind,signal,deadline});
     diagnostic.product_details_revealed=productDetailsRevealed;
     if(productDetailsRevealed){settleUntil=null;continue;}
    }
    const aliPriceMissing=id==='aliexpress'&&currentProduct!==null&&!currentProduct.price_text;
    const nativeSettling=allowedRead&&(navigated||productTabActivated||productDetailsRevealed)&&nativeReady&&
     (headerMissing||deliveryMissing||descriptionMissing||characteristicsMissing||detailsPending||aliPriceMissing),now=this.clock();
    if(nativeSettling&&settleUntil===null)settleUntil=Math.min(deadline,now+2500);
    if(nativeSettling&&now>=deadline)fail('BROWSER_TIMEOUT');
    const waitForNavigation=nativeSettling&&now<settleUntil;
    if(nativeSettling&&now>=settleUntil)diagnostic.navigation_settling.budget_exhausted=true;
    if(waitForNavigation){maxReads=Math.max(maxReads,32);diagnostic.navigation_settling.waited_reads=Math.min(32,diagnostic.navigation_settling.waited_reads+1);}
    const waitForHeader=allowedRead&&headerMissing&&['loading','interactive'].includes(currentHeader?.document_ready);
    if(waitForHeader||waitForNavigation){
     if(now>=deadline)fail('BROWSER_TIMEOUT');
     if(attempt===maxReads-1)fail('CATALOG_NOT_READY');
     await this.sleep(Math.min(200,(waitForHeader?deadline:settleUntil)-now),signal);continue;
    }
    const deliveryContext=this.observeDeliveryResult(id,r,before.url);
    if(formatSelection&&!r?.error&&formatSelection.context_revision!==deliveryContext?.context_revision)
     fail(r?.lavka_format===args.lavka_format?'PAGE_CHANGED':'LAVKA_FORMAT_UNVERIFIED');
    if(deliveryContext?.changed&&['product','reviews'].includes(kind))fail('PRODUCT_REFERENCE_EXPIRED');
    if(kind==='delivery'&&id==='lavka'&&!r?.error&&plain(r?.delivery)&&text(r.delivery.label,300)&&r.delivery.terms==null){
     const frame=evaluated?.find(x=>x.frameId===0),ui=r.delivery_ui;
     if(!deliveryPrepareStarted&&plain(ui)&&ui.prepare_available===true&&ui.terms_modal_open===false&&
      currentHeader?.document_ready==='complete'&&text(frame?.documentId,200)&&attempt<maxReads-1){
      this.stage(id,'delivery_prepare');abort(signal);await this.permitted(id);
      abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
      if(before.id!==this.tabs.get(id))fail('WRONG_PAGE');
      const current=await this.tab(id);
      abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
      if(current.id!==before.id||current.url!==before.url||current.pendingUrl)fail('PAGE_CHANGED');
      // A lost acknowledgement must not open the dialog twice. Bind the action
      // to the document that exposed this exact native information button.
      deliveryPrepareStarted=true;deliveryPreparedDocument=frame.documentId;
      diagnostic.delivery_action={dispatch_started:true,attempted:null,outcome:'unknown'};
      let action;
      try{action=await this.api.scripting.executeScript({target:{tabId:before.id,documentIds:[frame.documentId]},world:'ISOLATED',func:readPage,args:[{store:id,kind:'delivery_prepare',expectedURL:before.url}]});}
      catch{fail('BROWSER_REQUEST_FAILED');}
      abort(signal);if(this.closed)fail('STOPPED');await this.permitted(id);
      abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
      const actionFrame=action?.find(x=>x.frameId===0),ack=actionFrame?.result;
      const attempted=typeof ack?.delivery_action?.attempted==='boolean'?ack.delivery_action.attempted:null;
      const outcome=['dispatched','already_open','unavailable','blocked','ambiguous','unknown'].includes(ack?.delivery_action?.outcome)?ack.delivery_action.outcome:'unknown';
      diagnostic.delivery_action={dispatch_started:true,attempted,outcome};
      const unchanged=await this.tab(id);
      abort(signal);if(this.closed)fail('STOPPED');if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
      if(unchanged.id!==before.id||unchanged.url!==before.url||unchanged.pendingUrl||actionFrame?.documentId!==deliveryPreparedDocument)fail('PAGE_CHANGED');
      if(ack?.error)fail(CODES.has(ack.error)?ack.error:'BROWSER_REQUEST_FAILED');
      if(ack?.page_url!==before.url)fail('PAGE_CHANGED');
      if(attempted===null||outcome==='unknown'||attempted!==(outcome==='dispatched'))fail('BROWSER_REQUEST_FAILED');
      if(outcome==='dispatched'||outcome==='already_open'){
       deliveryPrepareUntil=Math.min(deadline,this.clock()+2500);maxReads=Math.max(maxReads,32);
      }
     }
     if(deliveryPrepareUntil!==null&&this.clock()<deliveryPrepareUntil&&attempt<maxReads-1){
      await this.sleep(Math.min(200,deliveryPrepareUntil-this.clock()),signal);continue;
     }
    }
    if(groceryKind==='reviews'&&revealGroceryReviews&&!groceryRevealDocument&&r?.error==='REVIEWS_NOT_OBSERVED'&&attempt<maxReads-1){
     const documentId=evaluated.find(x=>x.frameId===0)?.documentId;
     if(documentId){
      await this.permitted(id);abort(signal);if(this.closed)fail('STOPPED');
      if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
      this.resolveProduct(id,target);
      const action=await this.api.scripting.executeScript({target:{tabId:before.id,documentIds:[documentId]},world:'ISOLATED',
       func:revealGroceryReviews,args:[{store:id,expectedURL:before.url}]});
      if(action?.find(x=>x.frameId===0)?.documentId!==documentId)fail('PAGE_CHANGED');
      groceryRevealDocument=documentId;
     }
    }
    if(ozonReviews&&!localReviews&&r?.error==='REVIEWS_NOT_OBSERVED'&&attempt<maxReads-1){
     const ui=diagnostic.review_ui;
     if(!ui||!['loading','interactive','complete'].includes(ui.document_ready)||!['hidden','visible'].includes(ui.document_visibility))fail('REVIEWS_NOT_OBSERVED');
     if(!reviewDispatchStarted&&ui.document_ready==='complete'&&ui.score_candidate_count===1){
      if(before.active!==true&&!reviewActivated){
       this.stage(id,'reviews_ready');abort(signal);await this.permitted(id);if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
       try{await this.api.tabs.update(before.id,{active:true});}catch{fail('BROWSER_REQUEST_FAILED');}
       reviewActivated=true;abort(signal);if(this.closed)fail('STOPPED');await this.permitted(id);
       const active=await this.tab(id);if(active.id!==before.id||active.url!==before.url||active.pendingUrl)fail('PAGE_CHANGED');
       if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
      }else if(before.active===true&&ui.document_visibility==='hidden'&&!reviewWindowFocused){
       this.stage(id,'reviews_ready');reviewWindowFocused=true;diagnostic.review_window_focus='unknown';
       diagnostic.review_window_focus=await this.focusOwnedWindow(id,before,signal,deadline);
      }else if(id==='ozon'&&before.active===true&&ui.document_visibility==='hidden'&&reviewWindowFocused&&
       r.native_review_route_observed===true&&!reviewPageTarget){
       await requestReviewPage(before,before.url,'hidden_product');
      }else if(before.active===true&&ui.document_visibility==='visible'&&ui.review_section_candidate_count===1){
       this.stage(id,'reviews_reveal');abort(signal);await this.permitted(id);if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
       // Mark before injection: a lost or malformed acknowledgement is unknown,
       // so no later iteration may dispatch the action a second time.
       reviewDispatchStarted=true;diagnostic.review_action={dispatch_started:true,attempted:null,outcome:'unknown'};
       let action;
       try{action=await this.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',func:readPage,args:[{store:id,kind:'reviews',limit:30,expectedURL:before.url,diagnostics:true,revealReviews:true}]});}catch{fail('BROWSER_REQUEST_FAILED');}
       abort(signal);if(this.closed)fail('STOPPED');await this.permitted(id);
       const ack=action?.find(x=>x.frameId===0)?.result;
       const attempted=typeof ack?.review_action?.attempted==='boolean'?ack.review_action.attempted:null;
       const outcome=['not_ready','refused','dispatched','unknown','already_loaded'].includes(ack?.review_action?.outcome)?ack.review_action.outcome:'unknown';
       // Preserve the observed acknowledgement even if the subsequent tab guard
       // refuses a transition. A share-marker rewrite must never cause a replay.
       diagnostic.review_action={dispatch_started:true,attempted,outcome};
       let current=await this.tab(id);
       const knownPage=value=>samePageURL(id,target,value);
       diagnostic.review_transition={navigation:navigationView(id,target,current),
        same_tab:current.id===before.id,ack_matches_before:ack?.page_url===before.url,ack_matches_current:ack?.page_url===current.url,
        ack_matches_target:typeof ack?.page_url==='string'&&knownPage(ack.page_url),
        pending_same_sku:!!current.pendingUrl&&sameProductURL(id,target,current.pendingUrl),
        pending_shape:(()=>{try{const u=new URL(current.pendingUrl);return {same_origin:u.origin===new URL(before.url).origin,
         segments:u.pathname.split('/').filter(Boolean).slice(0,8).map(p=>['product','reviews'].includes(p)?p:/^\d+$/.test(p)?'digits':/^[a-zA-Z0-9-]+-\d+$/.test(p)?'slug_sku':'other'),query_count:u.searchParams.size,has_hash:!!u.hash};}catch{return null;}})()};
       if(current.id!==before.id||!knownPage(current.url)||current.pendingUrl&&!knownPage(current.pendingUrl))fail('PAGE_CHANGED');
       if(ack?.review_ui)diagnostic.review_ui=reviewUIView(ack.review_ui,current);
       if(ack?.error&&!ack.review_action&&CODES.has(ack.error))fail(ack.error);
       if(attempted===null||![before.url,current.url].includes(ack?.page_url)||!knownPage(ack.page_url))fail('BROWSER_REQUEST_FAILED');
       const transitioned=current.url!==before.url||!!current.pendingUrl;
       if(attempted===false&&transitioned)fail('PAGE_CHANGED');
       const canonicalAction=attempted===true&&transitioned;
       if(ack.error&&!(attempted===false&&ack.error==='REVIEWS_NOT_OBSERVED')&&!(canonicalAction&&ack.error==='PAGE_CHANGED'))fail(CODES.has(ack.error)?ack.error:'BROWSER_REQUEST_FAILED');
       if(attempted===true&&outcome!=='dispatched'&&!(canonicalAction&&outcome==='unknown'&&ack.error==='PAGE_CHANGED'))fail('BROWSER_REQUEST_FAILED');
       if(canonicalAction)diagnostic.review_action.outcome='unknown';
      }else if(before.active===true&&ui.document_visibility==='visible'&&ui.review_section_count===0&&
       r.product_details_pending===true&&!reviewDetailsRequested){
       const frame=evaluated?.find(x=>x.frameId===0);
       if(text(frame?.documentId,200)){
        reviewDetailsRequested=true;
        await this.revealOzonDetails(id,{before,frame,kind,signal,deadline});
       }
      }
     }
     if(this.clock()>=deadline)fail('BROWSER_TIMEOUT');
     await this.sleep(400,signal);continue;
    }
    if((r?.error==='CATALOG_NOT_READY'||(aliReviews||groceryKind==='reviews')&&r?.error==='REVIEWS_NOT_OBSERVED')&&attempt<maxReads-1&&this.clock()<deadline){await this.sleep(400,signal);continue;}
    this.stage(id,'result_validation');
    if(r?.error)fail(CODES.has(r.error)?r.error:'CATALOG_NOT_READY');
    if(samokatSearch&&r?.search_query!==args.query)fail('SEARCH_QUERY_UNVERIFIED');
    if(lavkaUI){
     if(r?.search_query!==args.query||typeof r.catalog_signature!=='string')fail('SEARCH_QUERY_UNVERIFIED');
     if(lavkaState.needsFresh&&r.catalog_signature===lavkaState.signature){
      if(attempt<maxReads-1&&this.clock()<deadline){await this.sleep(400,signal);continue;}
      fail('SEARCH_QUERY_UNVERIFIED');
     }
    }
    if(groceryKind){
     if(!sameProductURL(id,before.url,target))fail('PAGE_CHANGED');
     await this.permitted(id);abort(signal);if(this.closed)fail('STOPPED');
     const issued=this.resolveProduct(id,target);
     if(id==='lavka')this.bindLavkaSKU(issued,r.sku);
    }
    if(groceryKind&&kind==='product'){
     const details=groceryResult(id,r,before.url);
     // The document may canonicalize www or a trailing slash. Keep the issued reference as the cache key.
     details.url=target;
     const key=id+'|'+target,until=this.refs.get(key);
     if(groceryKind==='details'){
      const offer=this.groceryOffers.get(key);
      // A Lavka slug can be reused. Only a URL containing the observed SKU
      // independently ties catalog prices and packaging to this PDP.
      if(offer){
       if(id==='lavka'&&!new URL(target).pathname.replace(/\/$/,'').endsWith('/'+r.sku))
        offer.identity_unverified=true;
       else offer.ingredients=details.ingredients;
      }
     }
     if(groceryKind==='images'){
      const urls=imageList(id,r.image_urls,30);
      const documentId=evaluated.find(x=>x.frameId===0)?.documentId??null;
      if(!urls.length||id==='samokat'&&!documentId)fail('IMAGE_NOT_AVAILABLE');
      this.images.set(key,{url:urls[0],urls,until,snapshot:{tabID:before.id,documentURL:before.url,
       documentId,kind:'product',groceryGallery:true,fingerprint:JSON.stringify(urls)}});
     }
     this.state(id,'READ');return details;
    }
    if(['reviews','delivery','filters'].includes(kind)){
     const reviewOptions={sort:args.sort,photos_only:args.photos_only};
     const batch=ozonReviews?await collectReviews(this,id,{frame:evaluated.find(x=>x.frameId===0),tab:before,limit,signal,deadline,...reviewOptions}):null;
     const reviewResult=batch?.result??r;
     const data=supplementalResult(id,reviewResult,before.url,kind,kind==='reviews'&&ozonReviews?500:kind==='reviews'?reviewLimit:limit,ozonReviews?500:150);
     if(kind==='reviews'){
      if(!sameProductURL(id,data.product_url,id==='aliexpress'?aliReviewProduct(target):target))fail('PAGE_CHANGED');
      if(groceryKind)data.product_url=target;
      if(diagnostic.review_action?.attempted===true&&diagnostic.review_action.outcome==='unknown')diagnostic.review_action.outcome='observed';
      const context=crypto.randomUUID(),{reviews,returned,...metadata}=data;
      this.reviewSnapshots.set(id,{context,readLimit:reviewLimit,tabID:before.id,documentURL:before.url,documentId:batch?.documentId??evaluated?.find(x=>x.frameId===0)?.documentId??null,fingerprint:batch?.fingerprint??JSON.stringify(reviewResult.reviews),metadata,...(batch?{limit,navigation:batch.navigation,seen:new Set(reviews.map(x=>x.review_id).filter(Boolean))}:{})});
      const page=this.reviews.registerPage({store:id,productURL:data.product_url,context,reviews,limit,...reviewOptions,...(batch?{canLoadMore:batch.canLoadMore,continuation_limited:batch.limited}:{})});
      this.state(id,'READ');return {...metadata,...page};
     }
     if(kind==='delivery'&&['ozon','ozon_fresh','lavka'].includes(id)){
      const frame=evaluated?.find(x=>x.frameId===0);
      // A context read may open the native chooser. It never clicks a row or changes the address.
      const check=await inspectDeliveryAddress(this,id,{before,frame,label:data.delivery.label,
       expected:args.expected_address,signal,deadline});
      const selection=check.source==='native_selected_courier';
      const pageMatch=check.status==='match';
      data.delivery={...data.delivery,address_check:check,
       selection_state:selection?'selected':check.status==='not_selected'?'not_selected':data.delivery.selection_state,
       ...(selection?{fulfillment_mode:'courier',selection_evidence:check.source,selection_verified:true,courier_mode_verified:true,address_verified:pageMatch}:{})};
      data.selection_verified=selection;
      data.page_address_verified=pageMatch;
      data.address_verified=selection&&pageMatch;
      if(selection){data.scope='selected_courier_building';data.mode='courier';}
      data.note='Building comparison and native courier selection are reported separately. Product availability and checkout are unverified. No address was changed.';
     }
     if(kind==='delivery'&&id==='lavka'){
      data.lavka_format=lavkaFormat(r.lavka_format);data.format_verified=!!data.lavka_format;
      if(data.format_verified&&deliveryContext&&data.delivery.terms&&r.delivery_context.label===data.delivery.label&&
         (args.expected_address===undefined||data.delivery.address_check.status==='match'))
       this.lavkaTerms={revision:deliveryContext.context_revision,until:this.clock()+600000,
        observed_at:data.observed_at,terms:structuredClone(data.delivery.terms)};
     }
     this.state(id,'READ');return kind==='delivery'&&deliveryContext?{...data,context_revision:deliveryContext.context_revision}:data;
    }
    const collectionMax=name==='search_browser_products'&&bufferedStores.has(id)?500:30;
    if(redirectedSearch&&!currentProduct)fail('PAGE_CHANGED');
    const data=validatePageResult(id,r,before.url,readKind==='product'?1:name==='search_browser_products'?collectionMax:limit,collectionMax);
    if(readKind==='product'&&!sameProductURL(id,data.items[0].url,readTarget))fail('PAGE_CHANGED');
    if(id==='ozon_fresh'&&name!=='search_browser_products')this.checkFreshOffers(data.items,readKind==='product'?target:undefined);
    if(pageDetails){
     await this.permitted(id);abort(signal);if(this.closed)fail('STOPPED');
     const item=data.items[0],url=this.resolveProduct(id,args.url);
     if(!sameProductURL(id,url,item.url))fail('PAGE_CHANGED');
     const details=groceryResult(id,r,before.url);
     const offer=id==='samokat'&&this.groceryOffers.get(id+'|'+url);
     if(offer)offer.ingredients=details.ingredients;
     this.state(id,'READ');
     // Samokat's separate gallery is not inspected by the food reader.
     return {...details,url,rating:item.rating,photo_count:id==='samokat'?null:item.image_urls.length,
      ...(id==='ozon_fresh'?{fresh_channel_verified:true}:{})};
    }
    if(readKind==='product'&&data.items[0].delivery.status==='observed')data.items[0].delivery.context_revision=typeof currentHeader?.label==='string'&&currentHeader.label.trim()?deliveryContext?.context_revision??null:null;
    if(name==='get_browser_product'&&args.expected_address!==undefined){
     const item=data.items[0],option=item.delivery;
     const check=await inspectDeliveryAddress(this,id,{before,frame:evaluated?.find(x=>x.frameId===0),label:currentHeader?.label,
      expected:args.expected_address,signal,deadline});
     const selection=check.source==='native_selected_courier';
     const destination=matchDeliveryBuilding(args.expected_address,option.to_text);
     const courier=option.options.filter(x=>x.fulfillment_mode==='courier');
     const matchesQuote=selection&&check.status==='match'&&destination==='match'&&courier.length===1;
     const freshAvailable=matchesQuote&&id==='ozon_fresh'&&item.fresh_membership_source==='native_product_offer'&&
      item.fresh_offer?.sku===item.sku&&item.fresh_offer.purchase_capacity>0&&/^Курьером Ozon Fresh$/i.test(courier[0].method_text)&&!!courier[0].when_text;
     item.delivery={...option,address_check:check,
      quote_address_status:matchesQuote?'match':destination==='mismatch'?'mismatch':'unverified',
      address_verified:matchesQuote,selection_verified:selection,
      ...(freshAvailable?{available:true,stock_verified:true,availability_source:'native_fresh_offer_and_addressed_courier'}:{})};
     data.address_verified=matchesQuote;
     if(freshAvailable){item.available=true;item.stock_verified=true;}
    }
    if(lavkaUI){
     data.lavka_format=lavkaSearchFormat(r,args.lavka_format);
     data.format_verified=!!data.lavka_format;
     this.lavkaQuery=args.query;
    }
    abort(signal);if(this.closed)fail('STOPPED');
    for(const x of data.items){
     const key=id+'|'+x.url,until=this.clock()+600000;this.refs.set(key,until);
     const urls=imageList(id,[x.image_url,...x.image_urls]);
     if(urls.length)this.images.set(key,{url:urls[0],urls,until,snapshot:{tabID:before.id,documentURL:before.url,
      documentId:evaluated?.find(frame=>frame.frameId===0)?.documentId??null,kind:readKind,variant:x.selected_variant??null,image_variant_id:x.image_variant_id??null,fingerprint:JSON.stringify(urls)}});else this.images.delete(key);
    }
    this.rememberGroceryOffers(id,data.items,data.delivery_hint);
    this.pruneProductReferences(id);
    if(readKind==='catalog')this.observeNavigationTargets(id,r.items,data.items);
    if(name==='search_browser_products'){
     const contextKey=crypto.randomUUID(),binding={store:id,query:args.query,contextKey,limit,filter};
     const search_ref=this.searches.create(binding),{items,...metadata}=data;
     const lavkaMetadata=id==='lavka'?{search_query:args.query,freshness_scope:'query_echo_and_changed_product_links',lavka_format:data.lavka_format,format_verified:data.format_verified}:id==='ozon_fresh'?{fresh_channel_verified:true}:{};
     const navigation=searchNavigation(id,redirectedSearch?null:r,items,evaluated.find(x=>x.frameId===0)?.documentId);
     this.searches.append({search_ref,...binding,items,metadata,...navigation});
     this.searchSnapshots.set(id,{search_ref,contextKey,query:args.query,tabID:before.id,documentURL:before.url,documentId:evaluated?.find(x=>x.frameId===0)?.documentId??null,fingerprint:JSON.stringify(data.items.map(row=>productIdentity(id,row.url))),lavkaMetadata,navigation,until:Math.min(...items.map(row=>this.refs.get(id+'|'+row.url)))});
     this.state(id,'READ');return {...this.searches.page({search_ref,...binding}),...lavkaMetadata};
    }
    this.state(id,'READ');return data;
   }
   fail(ozonReviews?'REVIEWS_NOT_OBSERVED':'CATALOG_NOT_READY');
 }
}
