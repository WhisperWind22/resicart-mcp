import {productURL,text,plain,fail,CODES,sameProductURL,ozonReviewProduct,groceryReaderStores} from './schema.mjs';
import {readPage} from './page-reader.mjs';
import {groceryScript} from './grocery-details.mjs';
import {supplementalResult} from './observations.mjs';
import {abort} from './browser-observations.mjs';
import {checkDeliverySnapshot} from './browser-delivery.mjs';
import {localReviewOptions} from './review-state.mjs';
export {localReviewOptions};

function reviewDocumentURL(){return location.href;}
async function reviewSnapshot(adapter,id,code,signal){
  const snapshot=adapter.reviewSnapshots.get(id);if(!snapshot)fail(code);
  try{
   abort(signal);await adapter.permitted(id);const before=await adapter.tab(id);
   if(before.id!==snapshot.tabID||before.url!==snapshot.documentURL||before.pendingUrl)fail(code);
   const grocery=groceryReaderStores.includes(id);
   const script=grocery?groceryScript(id,'reviews',before.url,snapshot.readLimit):
    {func:snapshot.documentId?reviewDocumentURL:readPage,args:snapshot.documentId?[]:[{store:id,kind:'reviews',limit:snapshot.readLimit??(snapshot.navigation?150:30),expectedURL:before.url,...(snapshot.navigation?{reviewCollection:true}:{})}]};
   const check=await adapter.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',...script});
   abort(signal);const frame=check?.find(x=>x.frameId===0),after=await adapter.tab(id);
   if(after.id!==snapshot.tabID||after.url!==snapshot.documentURL||after.pendingUrl)fail(code);
   if(snapshot.documentId&&frame?.documentId!==snapshot.documentId)fail(code);
   if(snapshot.documentId&&!grocery){if(frame.result!==snapshot.documentURL)fail(code);}
   else if(frame?.result?.page_url!==snapshot.documentURL||JSON.stringify(frame.result.reviews)!==snapshot.fingerprint)fail(code);
   if(grocery){
    await adapter.permitted(id);abort(signal);if(adapter.closed)fail('STOPPED');
    const issued=adapter.resolveProduct(id,snapshot.metadata.product_url);
    if(id==='lavka')adapter.bindLavkaSKU(issued,frame.result.sku);
   }
   await checkDeliverySnapshot(adapter,id,after,snapshot.documentId,signal,code);
   return snapshot;
  }catch(e){if(['STOPPED','STORE_PERMISSION_REQUIRED','STORE_NOT_CONNECTED'].includes(e?.message))throw e;adapter.invalidateReviews(id);fail(code);}
 }
export async function collectReviews(adapter,id,{frame,tab,limit,seen=new Set(),signal,deadline,sort,photos_only}){
  const local=localReviewOptions({sort,photos_only});
  const documentId=frame?.documentId??null,url=tab.url,rows=new Map();let result=frame?.result,navigation=null,limited=null,scrolls=0;
  const key=row=>row.review_id||JSON.stringify([row.text,row.date_text]);
  const read=async()=>{
   abort(signal);if(adapter.closed)fail('STOPPED');await adapter.permitted(id);if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');
   const before=await adapter.tab(id);if(before.id!==tab.id||before.url!==url||before.pendingUrl)fail('PAGE_CHANGED');
   const value=await adapter.api.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:readPage,args:[{store:id,kind:'reviews',limit:150,expectedURL:url,diagnostics:true,reviewCollection:true}]});
   const current=value?.find(x=>x.frameId===0),after=await adapter.tab(id);
   abort(signal);if(after.id!==tab.id||after.url!==url||after.pendingUrl||documentId&&current?.documentId!==documentId)fail('PAGE_CHANGED');
   if(adapter.observeDeliveryResult(id,current?.result,url)?.changed)fail('PAGE_CHANGED');
   return current?.result;
  };
  while(true){
   const data=supplementalResult(id,result,url,'reviews',150);
   if(!sameProductURL(id,data.product_url,id==='ozon'?(ozonReviewProduct(url)??url):url))fail('PAGE_CHANGED');
   for(const row of data.reviews){
    const id=local&&!row.review_id?row:key(row);
    if(!seen.has(id)&&!rows.has(id))rows.set(id,row);
   }
   const nav=result.review_navigation;
   navigation=plain(nav)&&typeof nav.can_load_more==='boolean'&&typeof nav.scan_limited==='boolean'&&Number.isSafeInteger(nav.mounted_count)&&nav.mounted_count>=0&&nav.mounted_count<=150&&(nav.tail_id===null||text(nav.tail_id,128))?nav:null;
   if(local||!navigation?.can_load_more)break;
   if(navigation.scan_limited){limited='REVIEW_SCAN_LIMIT';break;}
   if(!documentId){limited='REVIEW_LOAD_LIMIT';break;}
   if(rows.size>=limit)break;
   if(scrolls>=12){limited='REVIEW_LOAD_LIMIT';break;}
   const before=await adapter.tab(id);abort(signal);await adapter.permitted(id);
   if(before.id!==tab.id||before.url!==url||before.pendingUrl)fail('PAGE_CHANGED');
   if(before.active!==true)await adapter.api.tabs.update(tab.id,{active:true});
   if(result.review_ui?.document_visibility==='hidden')await adapter.focusOwnedWindow(id,await adapter.tab(id),signal,deadline);
   const oldTail=navigation.tail_id,oldSize=rows.size;
   adapter.stage(id,'reviews_load');scrolls++;
   const values=await adapter.api.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:readPage,args:[{store:id,kind:'reviews',limit:150,expectedURL:url,reviewCollection:true,advanceReviews:true,expectedReviewTail:oldTail}]});
   const action=values?.find(x=>x.frameId===0),ack=action?.result,after=await adapter.tab(id);abort(signal);
   if(after.id!==tab.id||after.url!==url||after.pendingUrl||documentId&&action?.documentId!==documentId)fail('PAGE_CHANGED');
   if(ack?.error)fail(CODES.has(ack.error)?ack.error:'BROWSER_REQUEST_FAILED');
   if(ack?.page_url!==url||!(ack.review_advance?.attempted===true&&ack.review_advance.outcome==='dispatched'||ack.review_advance?.attempted===false&&ack.review_advance.outcome==='tail_changed'))fail('BROWSER_REQUEST_FAILED');
   let changed=false;
   for(let poll=0;poll<8;poll++){
    if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');await adapter.sleep(250,signal);result=await read();
    const observed=supplementalResult(id,result,url,'reviews',150);
    for(const row of observed.reviews)if(!seen.has(key(row))&&!rows.has(key(row)))rows.set(key(row),row);
    if(result.review_navigation?.tail_id!==oldTail||rows.size>oldSize){changed=true;break;}
   }
   if(!changed){limited='REVIEW_NO_NEW_ITEMS';break;}
  }
  return {result:{...result,reviews:[...rows.values()]},navigation,documentId,fingerprint:JSON.stringify(result.reviews),canLoadMore:!local&&!!navigation?.can_load_more&&!limited,limited};
 }
export async function nextReviews(adapter,id,args,signal,deadline){
  adapter.stage(id,'review_cursor');const snapshot=await reviewSnapshot(adapter,id,'REVIEW_CURSOR_EXPIRED',signal);
  const binding={store:id,productURL:args.url,cursor:args.cursor,limit:args.limit,context:snapshot.context,sort:args.sort,photos_only:args.photos_only};
  const page=adapter.reviews.next(binding);
  if(!page.needs_load_more)return {...snapshot.metadata,...page};
  const before=await adapter.tab(id);
  const values=await adapter.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',func:readPage,args:[{store:id,kind:'reviews',limit:150,expectedURL:before.url,reviewCollection:true,diagnostics:true}]});
  const frame=values?.find(x=>x.frameId===0);
  if(snapshot.documentId&&frame?.documentId!==snapshot.documentId)fail('REVIEW_CURSOR_EXPIRED');
  const batch=await collectReviews(adapter,id,{frame,tab:before,limit:snapshot.limit,seen:snapshot.seen,signal,deadline});
  await reviewSnapshot(adapter,id,'REVIEW_CURSOR_EXPIRED',signal);
  const data=batch.result.reviews.length?supplementalResult(id,batch.result,before.url,'reviews',500,500):{reviews:[]};
  const result=adapter.reviews.completeLoad({...binding,reviews:data.reviews,canLoadMore:batch.canLoadMore,continuation_limited:batch.limited});
  snapshot.navigation=batch.navigation;snapshot.fingerprint=batch.fingerprint;
  for(const row of data.reviews)snapshot.seen.add(row.review_id||JSON.stringify([row.text,row.date_text]));
  return {...snapshot.metadata,...result};
 }
export async function readReviewImages(adapter,id,args,signal){
  adapter.stage(id,'review_reference');const snapshot=await reviewSnapshot(adapter,id,'REVIEW_REFERENCE_EXPIRED',signal);
  const reference=adapter.reviews.resolveImages({store:id,reviewRef:args.review_ref,context:snapshot.context});
  const count=args.limit??4;if(!Number.isInteger(count)||count<1||count>4)fail('INVALID_ARGUMENTS');
  return adapter.fetchImages(id,reference.productURL,reference.image_urls,count,false,signal,async()=>{
   await reviewSnapshot(adapter,id,'REVIEW_REFERENCE_EXPIRED',signal);adapter.reviews.resolveImages({store:id,reviewRef:args.review_ref,context:snapshot.context});
  },{review_id:reference.review_id,review_ref:args.review_ref,scope:'unknown',purchase_verified:false});
 }
