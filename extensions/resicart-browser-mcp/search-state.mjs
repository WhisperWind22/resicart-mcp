/** Bounded observations and opaque cursors. Navigation remains the adapter's job. */
import {plain,text,store as knownStore,productURL,productIdentity,fail} from './schema.mjs';
import {productFields,productName} from './observations.mjs';
import {publicImageURL} from './product-image.mjs';
import {normalizeSearchFilter,matchesSearchFilter} from './search-filters.mjs';
const TTL=600000,MAX_SEARCHES=20,MAX_ITEMS=500,MAX_CURSORS=500;
const steps=new Set(['next_page','load_more']);
const reasons=new Set(['SEARCH_NO_NEW_ITEMS','SEARCH_SCAN_LIMIT']);
const clone=value=>structuredClone(value);
const validLimit=value=>Number.isSafeInteger(value)&&value>=1&&value<=30;
// Compare all returned price evidence, not just the amount used by a filter.
const samePrice=(a,b)=>a.price_text===b.price_text&&a.price_source===b.price_source&&
 !!a.lavka_catalog_discount===!!b.lavka_catalog_discount&&
 (a.price_variant_id??null)===(b.price_variant_id??null)&&a.price_candidates.length===b.price_candidates.length&&
 a.price_candidates.every((candidate,i)=>candidate.text===b.price_candidates[i].text&&candidate.source===b.price_candidates[i].source);
const packageSize=/(?<![\p{L}\d])(\d+(?:[.,]\d+)?)\s*(кг|мл|г|л)(?![\p{L}\d])/gu;
const stopWords=new Set(['и','или','в','из','на','для','по','от','до','с','со','без']);
const relatedCategories=['корм','крем','косметика','парник','теплица','семена','удобрение','агар','желатин','пектин'];
const words=value=>value.toLowerCase().replaceAll('ё','е').match(/\p{L}+/gu)??[];
function sizeOf(match){
 const unit=match[2];
 return (unit.endsWith('г')?'g:':'ml:')+Math.round(Number(match[1].replace(',','.'))*(unit==='кг'||unit==='л'?1000:1)*1000);
}
function titleGroups(store,query){
 if(!['ozon','ozon_fresh'].includes(store))return null;
 query=query.toLowerCase();
 const sizes=[...query.matchAll(packageSize)];
 if(!sizes.length)return null;
 const terms=part=>[...new Set(words(part).filter(word=>word.length>2&&!stopWords.has(word)))];
 let start=0;
 const groups=sizes.map(match=>{
  const group={terms:terms(query.slice(start,match.index)),size:sizeOf(match)};
  start=match.index+match[0].length;return group;
 }).filter(group=>group.terms.length);
 if(groups.length>1){
  const suffix=terms(query.slice(start));groups.at(-1).terms.push(...suffix.filter(term=>!groups.at(-1).terms.includes(term)));
  return groups;
 }
 const single=terms(query.replace(packageSize,' '));
 return single.length>=3?[{terms:single,size:sizes.length===1?sizeOf(sizes[0]):null}]:null;
}
function sameTitleTerm(word,term){
 if(word===term)return true;
 if(!/^[а-я]{5,}$/.test(word)||!/^[а-я]{5,}$/.test(term))return false;
 const prefix=Math.max(4,Math.max(word.length,term.length)-2);
 return prefix<Math.min(word.length,term.length)&&word.slice(0,prefix)===term.slice(0,prefix);
}
function matchesTitle(name,groups,queryHasPurpose){
 const terms=words(name),purpose=terms.indexOf('для');
 // Titles such as «агар-агар для желе» mention the requested item as a purpose.
 const primary=purpose>=0&&!queryHasPurpose?terms.slice(0,purpose):terms;
 // Related categories are kept when the query explicitly names the category.
 const category=primary.slice(0,3).find(word=>relatedCategories.some(term=>sameTitleTerm(word,term)));
 const titleSizes=[...name.toLowerCase().matchAll(packageSize)].map(sizeOf);
 const hasRange=/\d\s*[-–—]\s*\d/.test(name);
 const produce=['морковь','помидор','томат','огурец','яблоко'];
 const preparations=/^(?:суш[её]н|вялен|маринован|солен|заморожен)/u;
 return groups.some(({terms:group,size})=>{
  if(category&&!group.some(term=>sameTitleTerm(term,category)))return false;
  if(group.some(term=>produce.some(kind=>sameTitleTerm(term,kind)))&&primary.slice(0,5).some(term=>preparations.test(term))&&!group.some(term=>preparations.test(term)))return false;
  if(size&&titleSizes.length&&!hasRange&&!titleSizes.includes(size))return false;
  const matched=group.filter(term=>primary.some(word=>sameTitleTerm(word,term)));
  return matched.length>=Math.min(2,group.length)&&group.slice(0,2).some(term=>matched.includes(term));
 });
}
function metadata(value){
 if(!plain(value)||value.source!=='browser_dom'||!text(value.observed_at,30)||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value.observed_at)||!Number.isFinite(Date.parse(value.observed_at)))fail('INVALID_ARGUMENTS');
 return {source:'browser_dom',observed_at:value.observed_at,...(text(value.note,1000)?{note:value.note}:{}),address_verified:false,complete:false};
}
function observation(store,{items,metadata:source,next_step=null,observed_end=false,continuation_limited=null}){
 if(continuation_limited!==null&&!reasons.has(continuation_limited)||continuation_limited!==null&&(next_step!==null||observed_end)||!Array.isArray(items)||items.length>MAX_ITEMS||next_step!==null&&!steps.has(next_step)||typeof observed_end!=='boolean'||observed_end&&next_step!==null)fail('INVALID_ARGUMENTS');
 const rows=items.map(row=>{
  if(!plain(row)||!productName(row.name))fail('INVALID_ARGUMENTS');
  const url=productURL(store,row.url),identity=productIdentity(store,url);
  return {identity,row:{url,name:row.name,price_text:text(row.price_text,180)?row.price_text:null,
   image_url:publicImageURL(store,row.image_url),...productFields(store,{...row,url}),available:null,price_verified:false}};
 });
 return {rows,metadata:metadata(source),next_step,observed_end,continuation_limited};
}
export class SearchState{
 constructor({clock=Date.now,tokenFactory=()=>crypto.randomUUID()}={}){this.clock=clock;this.tokenFactory=tokenFactory;this.searches=new Map();this.cursors=new Map();}
 token(prefix){const value=this.tokenFactory();if(!text(value,160))fail('INVALID_ARGUMENTS');const token=prefix+value;if(this.searches.has(token)||this.cursors.has(token))fail('INVALID_ARGUMENTS');return token;}
 drop(ref){this.searches.delete(ref);for(const [key,value] of this.cursors)if(value.search_ref===ref)this.cursors.delete(key);}
 purge(){const now=this.clock();for(const [ref,value] of this.searches)if(now>=value.until)this.drop(ref);}
 invalidate(store){knownStore(store);for(const [ref,value] of this.searches)if(value.store===store)this.drop(ref);}
 create({store,query,contextKey,limit=10,filter}){
  knownStore(store);if(!text(query,200)||!text(contextKey,2000)||!validLimit(limit))fail('INVALID_ARGUMENTS');
  filter=normalizeSearchFilter(store,filter);
  this.purge();
  while(this.searches.size>=MAX_SEARCHES)this.drop(this.searches.keys().next().value);
  const search_ref=this.token('search_');
  this.searches.set(search_ref,{store,query,contextKey,limit,filter,until:this.clock()+TTL,titleGroups:titleGroups(store,query),queryHasPurpose:words(query).includes('для'),seen:new Map(),batches:[],metadata:null,next_step:null,observed_end:false,limited:null,initial:null,pending:null,issued:0});
  return search_ref;
 }
 binding(ref,{store,query,contextKey,limit,filter},code='SEARCH_REFERENCE_EXPIRED'){
  knownStore(store);if(!text(ref,200)||!text(query,200)||!text(contextKey,2000)||limit!==undefined&&!validLimit(limit))fail('INVALID_ARGUMENTS');this.purge();
  const search=this.searches.get(ref);
  if(!search||search.store!==store||search.query!==query||search.contextKey!==contextKey||limit!==undefined&&limit!==search.limit)fail(code);
  if(filter!==undefined&&!this.matchesFilter(search,filter))fail(code);
  return search;
 }
 matchesFilter(search,filter){
  const candidate=normalizeSearchFilter(search.store,filter);
  return JSON.stringify(candidate)===JSON.stringify(search.filter);
 }
 pricesMatch(search,items,parentItems){
  // A detached Fresh page may overlap new cards that surfaced in its parent
  // while it was loading, before those cards could enter the buffer.
  const parent=parentItems&&new Map(parentItems.map(row=>[row.sku,row]));
  for(const row of items){
   const prior=search.seen.get(row.sku),concurrent=parent?.get(row.sku);
   if(prior&&!samePrice(prior,row)||concurrent&&!samePrice(concurrent,row))return false;
  }
  return true;
 }
 appendRows(search,observed){
  if(search.limited)return {accepted:0,continuation_limited:search.limited};
  const unique=new Map();
  for(const {identity,row} of observed.rows){
   if(search.seen.has(identity))continue;
   const prior=unique.get(identity);
   if(prior){
    if(!samePrice(prior,row))fail(search.metadata?'SEARCH_CURSOR_EXPIRED':'CATALOG_NOT_READY');
   }else unique.set(identity,row);
  }
  const filterScope=search.filter?{filter_scope:'observed_search_cards',filters:search.filter}:null;
  if(search.seen.size+unique.size>MAX_ITEMS){search.limited='SEARCH_BUFFER_LIMIT';search.next_step=null;search.metadata={...observed.metadata,...filterScope};search.observed_end=false;return {accepted:0,continuation_limited:search.limited};}
  for(const [sku,{price_text,price_source,price_candidates,price_variant_id,lavka_catalog_discount}] of unique)
   search.seen.set(sku,{price_text,price_source,price_candidates,price_variant_id,lavka_catalog_discount});
  const rawRows=[...unique.values()];
  const relevant=search.titleGroups?rawRows.filter(row=>matchesTitle(row.name,search.titleGroups,search.queryHasPurpose)):rawRows;
  const rows=search.filter?relevant.filter(row=>matchesSearchFilter(row,search.filter)):relevant;
  const batchMetadata=search.titleGroups||filterScope?{...observed.metadata,
   ...(search.titleGroups?{relevance_scope:'title_terms',relevance_filtered:rawRows.length-relevant.length}:{}),
   ...filterScope}:observed.metadata;
  if(rows.length)search.batches.push({rows,offset:0,metadata:batchMetadata});
  search.metadata=batchMetadata;search.next_step=observed.next_step;search.observed_end=observed.observed_end;search.limited=observed.continuation_limited;
  return {accepted:rows.length,continuation_limited:null};
 }
 append({search_ref,...args}){
  const search=this.binding(search_ref,args);if(search.pending)fail('SEARCH_CURSOR_PENDING');
  return this.appendRows(search,observation(search.store,args));
 }
 chunk(ref,search){
  if(!search.metadata)fail('CATALOG_NOT_READY');
  const batch=search.batches[0],items=batch?batch.rows.slice(batch.offset,batch.offset+search.limit):[];
  const source=batch?.metadata??search.metadata;
  if(batch){batch.offset+=items.length;if(batch.offset>=batch.rows.length)search.batches.shift();}
  const buffered=search.batches.length>0;
  // An exact capacity does not discard buffered rows, but cannot commission
  // another retailer step after those rows have been consumed.
  if(!buffered&&search.seen.size>=MAX_ITEMS&&search.next_step!==null){search.limited='SEARCH_BUFFER_LIMIT';search.next_step=null;}
  const canContinue=buffered||!search.limited&&search.next_step!==null;
  let next_cursor=null;
  if(canContinue){
   if(search.issued>=MAX_CURSORS){search.limited='SEARCH_BUFFER_LIMIT';search.next_step=null;}
   else{next_cursor=this.token('search_cursor_');search.issued++;this.cursors.set(next_cursor,{search_ref:ref,result:null,pending:false,oldContext:null,newContext:null});}
  }
  return clone({...source,store:search.store,search_ref:ref,items,returned:items.length,next_cursor,
   has_more:buffered||next_cursor!==null?true:search.observed_end?false:null,
   observed_end:search.observed_end&&!buffered,complete:false,address_verified:false,
   continuation_limited:search.limited});
 }
 page({search_ref,...args}){
  const search=this.binding(search_ref,args);if(search.pending)fail('SEARCH_CURSOR_PENDING');
  if(!search.initial)search.initial=this.chunk(search_ref,search);
  return clone(search.initial);
 }
 cursorBinding({cursor,...args}){
  if(!text(cursor,200))fail('INVALID_ARGUMENTS');this.purge();const entry=this.cursors.get(cursor);
  if(!entry)fail('SEARCH_CURSOR_EXPIRED');
  return {entry,search:this.binding(entry.search_ref,args,'SEARCH_CURSOR_EXPIRED')};
 }
 next(args){
  const {entry,search}=this.cursorBinding(args);
  if(entry.result)return clone(entry.result);
  if(entry.pending||search.pending)fail('SEARCH_CURSOR_PENDING');
  if(search.batches.length){entry.result=this.chunk(entry.search_ref,search);return clone(entry.result);}
  if(search.limited||search.next_step===null){entry.result=this.chunk(entry.search_ref,search);return clone(entry.result);}
  entry.pending=true;entry.oldContext=search.contextKey;search.pending=args.cursor;
  return {needs_navigation:true,next_step:search.next_step,search_ref:entry.search_ref};
 }
 complete({cursor,store,query,contextKey,nextContextKey=contextKey,limit,filter,...batch}){
  knownStore(store);if(!text(cursor,200)||!text(contextKey,2000)||!text(nextContextKey,2000)||!text(query,200)||limit!==undefined&&!validLimit(limit))fail('INVALID_ARGUMENTS');this.purge();
  const entry=this.cursors.get(cursor),search=entry&&this.searches.get(entry.search_ref);
  if(!search||search.store!==store||search.query!==query||limit!==undefined&&limit!==search.limit||entry.oldContext!==contextKey)fail('SEARCH_CURSOR_EXPIRED');
  if(filter!==undefined&&!this.matchesFilter(search,filter))fail('SEARCH_CURSOR_EXPIRED');
  if(entry.result){if(entry.newContext!==nextContextKey)fail('SEARCH_CURSOR_EXPIRED');return clone(entry.result);}
  if(!entry.pending||search.pending!==cursor||search.contextKey!==contextKey)fail('SEARCH_CURSOR_EXPIRED');
  const observed=observation(store,batch); // Validate everything before accepting a document transition.
  this.appendRows(search,observed);search.contextKey=nextContextKey;entry.newContext=nextContextKey;
  entry.result=this.chunk(entry.search_ref,search);search.pending=null;entry.pending=false;
  return clone(entry.result);
 }
}
