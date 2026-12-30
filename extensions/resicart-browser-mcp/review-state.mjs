/** Bounded, ephemeral references to reviews actually observed in one document. */
import {text,store as knownStore,productURL as canonicalProduct,fail,groceryReaderStores} from './schema.mjs';
import {normalizeReview} from './observations.mjs';
const TTL=600000,MAX_PAGES=20,MAX_REFS=500,MAX_ROWS=500,MAX_CURSORS=500;
const limits=new Set(['REVIEW_NO_NEW_ITEMS','REVIEW_BUFFER_LIMIT','REVIEW_LOAD_LIMIT','REVIEW_SCAN_LIMIT']);
const reviewSorts=new Set(['observed','rating_asc','rating_desc','photos_first']);
const clone=value=>structuredClone(value);
const identity=review=>review.review_id?'id:'+review.review_id:'text:'+JSON.stringify([review.text,review.date_text??null]);
function normalized(store,review){
 const row=normalizeReview(store,review);
 return row?{...row,review_id:row.review_id?.trim()?row.review_id:null,review_ref:null}:null;
}

export function localReviewOptions({sort='observed',photos_only=false}){
 if(!reviewSorts.has(sort)||typeof photos_only!=='boolean')fail('INVALID_ARGUMENTS');
 return sort!=='observed'||photos_only;
}

function sortReviews(rows,sort){
 if(sort==='observed')return;
 if(sort==='photos_first'){
  rows.sort((a,b)=>Number(b.image_urls.length>0)-Number(a.image_urls.length>0));
  return;
 }
 const direction=sort==='rating_asc'?1:-1;
 rows.sort((a,b)=>a.rating===b.rating?0:a.rating===null?1:b.rating===null?-1:direction*(a.rating-b.rating));
}

export class ReviewState{
 constructor({clock=Date.now,tokenFactory=()=>crypto.randomUUID()}={}){
  this.clock=clock;this.tokenFactory=tokenFactory;this.contexts=new Map();this.pages=new Map();this.refs=new Map();this.cursors=new Map();
 }
 token(prefix){const raw=this.tokenFactory();if(!text(raw,160))fail('INVALID_ARGUMENTS');const token=prefix+raw;if(this.refs.has(token)||this.cursors.has(token)||this.pages.has(token))fail('INVALID_ARGUMENTS');return token;}
 invalidate(store){
  knownStore(store);this.contexts.delete(store);
  for(const [key,page] of this.pages)if(page.store===store)this.dropPage(key);
  for(const [key,row] of this.refs)if(row.store===store)this.refs.delete(key);
 }
 dropPage(key){this.pages.delete(key);for(const [cursor,row] of this.cursors)if(row.page===key)this.cursors.delete(cursor);for(const [ref,row] of this.refs)if(row.page===key)this.refs.delete(ref);}
 purge(){const now=this.clock();for(const [store,c] of this.contexts)if(now>=c.until)this.invalidate(store);}
 binding(store,productURL,context,limit){
  knownStore(store);if(!text(context,2000)||!Number.isInteger(limit)||limit<1||limit>30)fail('INVALID_ARGUMENTS');
  return {store,productURL:canonicalProduct(store,productURL),context,limit};
 }
 registerPage({store,productURL,context,reviews,limit,canLoadMore=false,continuation_limited=null,sort='observed',photos_only=false}){
  const local=localReviewOptions({sort,photos_only});
  const b=this.binding(store,productURL,context,limit);if(!Array.isArray(reviews)||reviews.length>MAX_ROWS||typeof canLoadMore!=='boolean'||continuation_limited!==null&&!limits.has(continuation_limited)||continuation_limited!==null&&canLoadMore)fail('INVALID_ARGUMENTS');this.purge();
  const native=!local&&(canLoadMore||continuation_limited!==null),buffered=local||native;
  let state=this.contexts.get(store);
  if(state&&(state.productURL!==b.productURL||state.context!==context)){this.invalidate(store);state=null;}
  if(!state){state={productURL:b.productURL,context,until:this.clock()+TTL,seen:new Set()};this.contexts.set(store,state);}
  while(this.pages.size>=MAX_PAGES)this.dropPage(this.pages.keys().next().value);
  const pageKey=this.token('review_page_'),rows=[],initialSeen=new Set();
  for(const review of reviews){
   const row=normalized(store,review);if(!row||photos_only&&!row.image_urls.length)continue;const {review_id}=row;
   if(review_id&&state.seen.has(review_id)||native&&initialSeen.has(identity(row)))continue;
   if(native)initialSeen.add(identity(row));
   if(review_id){
    state.seen.add(review_id);while(state.seen.size>MAX_REFS)state.seen.delete(state.seen.values().next().value);
   }
   // Guest rows without a merchant ID are bound to the entire revalidated DOM snapshot.
   if(review_id||groceryReaderStores.includes(store)&&row.image_urls.length){
    row.review_ref=this.token('review_');
    this.refs.set(row.review_ref,{store,productURL:b.productURL,context,review_id,image_urls:row.image_urls,page:pageKey,until:state.until});
    while(this.refs.size>MAX_REFS)this.refs.delete(this.refs.keys().next().value);
   }
   rows.push(row);
  }
  if(local)sortReviews(rows,sort);
  if(buffered){
   let total=[...this.pages.values()].reduce((sum,page)=>sum+page.rows.length,0);
   for(const [key,page] of this.pages){if(total+rows.length<=MAX_ROWS)break;total-=page.rows.length;this.dropPage(key);}
  }
  const page={...b,rows,until:state.until,sort,photos_only,local,...(native?{native:true,canLoadMore,limited:continuation_limited,pending:null,seen:initialSeen}:{})};this.pages.set(pageKey,page);
  return this.chunk(pageKey,0);
 }
 chunk(pageKey,offset){
  const page=this.pages.get(pageKey),reviews=page.rows.slice(offset,offset+page.limit);let next_cursor=null;
  const buffered=offset+reviews.length<page.rows.length;
  if(buffered||page.native&&page.canLoadMore){
   for(const [key] of this.pages){if(this.cursors.size<MAX_CURSORS)break;if(key!==pageKey)this.dropPage(key);}
   if(this.cursors.size>=MAX_CURSORS){page.canLoadMore=false;page.limited='REVIEW_BUFFER_LIMIT';}
   else{next_cursor=this.token('review_cursor_');this.cursors.set(next_cursor,{page:pageKey,offset:offset+reviews.length,result:null,pending:false});}
  }
  return clone({reviews,returned:reviews.length,next_cursor,complete:false,scope:'loaded_reviews_variant_unknown',
   ...(page.native?{has_more:next_cursor!==null?true:null,continuation_limited:page.limited}:{}),
   ...(page.local?{sort:page.sort,photos_only:page.photos_only,
    note:'Sort and filter apply only to the bounded snapshot of loaded review blocks; no further reviews are loaded. No full-history, exact-SKU, or purchase claim.'+
     (page.photos_only?' No matching photos in this snapshot does not mean there are no reviews or review photos on the site.':'')}:{} )});
 }
 cursorBinding({store,productURL,cursor,limit,context,sort,photos_only}){
  localReviewOptions({sort,photos_only});
  knownStore(store);if(!text(cursor,200)||!text(context,2000)||limit!==undefined&&(!Number.isInteger(limit)||limit<1||limit>30))fail('INVALID_ARGUMENTS');this.purge();
  const entry=this.cursors.get(cursor),page=entry&&this.pages.get(entry.page);
  if(!page||page.store!==store||page.context!==context||limit!==undefined&&page.limit!==limit||
   sort!==undefined&&sort!==page.sort||photos_only!==undefined&&photos_only!==page.photos_only||
   productURL!==undefined&&canonicalProduct(store,productURL)!==page.productURL)fail('REVIEW_CURSOR_EXPIRED');
  return {entry,page};
 }
 next(args){
  const {entry,page}=this.cursorBinding(args);
  if(entry.result)return clone(entry.result);
  if(entry.pending||page.pending)fail('REVIEW_CURSOR_PENDING');
  if(entry.offset>=page.rows.length&&page.native&&page.canLoadMore){
   entry.pending=true;page.pending=args.cursor;return {needs_load_more:true};
  }
  entry.result=this.chunk(entry.page,entry.offset);return clone(entry.result);
 }
 completeLoad({reviews,canLoadMore,continuation_limited=null,...args}){
  const {entry,page}=this.cursorBinding(args);
  if(entry.result)return clone(entry.result);
  if(!page.native||!entry.pending||page.pending!==args.cursor)fail('REVIEW_CURSOR_EXPIRED');
  // Validate before touching the buffer; an uncertain/malformed completion leaves
  // the cursor pending so another caller cannot dispatch the retailer step twice.
  if(!Array.isArray(reviews)||reviews.length>MAX_ROWS||typeof canLoadMore!=='boolean'||continuation_limited!==null&&!limits.has(continuation_limited)||continuation_limited!==null&&canLoadMore)fail('INVALID_ARGUMENTS');
  const rows=[],seen=new Set(page.seen);
  for(const review of reviews){
   const row=normalized(page.store,review);if(!row)continue;
   const key=identity(row);if(seen.has(key))continue;seen.add(key);rows.push(row);
  }
  if(page.rows.length+rows.length>MAX_ROWS){page.canLoadMore=false;page.limited='REVIEW_BUFFER_LIMIT';}
  else{
   // Keep all accepted rows. Evict whole older snapshots instead of truncating
   // a native batch and silently skipping its remaining reviews.
   let total=[...this.pages.values()].reduce((sum,value)=>sum+value.rows.length,0);
   for(const [key,value] of this.pages){
    if(total+rows.length<=MAX_ROWS)break;
    if(key===entry.page)continue;total-=value.rows.length;this.dropPage(key);
   }
   for(const row of rows){
    if(row.review_id){
     row.review_ref=this.token('review_');
     this.refs.set(row.review_ref,{store:page.store,productURL:page.productURL,context:page.context,review_id:row.review_id,image_urls:row.image_urls,page:entry.page,until:page.until});
     while(this.refs.size>MAX_REFS)this.refs.delete(this.refs.keys().next().value);
    }
    page.rows.push(row);
   }
   page.seen=seen;page.canLoadMore=canLoadMore&&rows.length>0&&page.rows.length<MAX_ROWS;
   page.limited=continuation_limited??(!rows.length?'REVIEW_NO_NEW_ITEMS':canLoadMore&&page.rows.length>=MAX_ROWS?'REVIEW_BUFFER_LIMIT':null);
  }
  entry.result=this.chunk(entry.page,entry.offset);entry.pending=false;page.pending=null;return clone(entry.result);
 }
 resolveImages({store,reviewRef,context}){
  knownStore(store);if(!text(reviewRef,200)||context!==undefined&&!text(context,2000))fail('INVALID_ARGUMENTS');this.purge();
  const row=this.refs.get(reviewRef);if(!row||row.store!==store||context!==undefined&&row.context!==context)fail('REVIEW_REFERENCE_EXPIRED');
  return clone({productURL:row.productURL,review_id:row.review_id,image_urls:row.image_urls});
 }
}
