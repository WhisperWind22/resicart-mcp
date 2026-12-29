import {STORES,fail,safeCode} from './schema.mjs';
import {pricePerBaseMinor} from './observations.mjs';

// Compare only one unambiguous visible amount in the chosen payment class.
// Even a clean caption does not prove a checkout price.
export function comparisonPrice(item,payment='ordinary'){
 const amounts=new Set();
 for(const price of item.prices??[]){
  if(price.source!=='visible_dom'||price.currency!=='RUB'||!(price.amount>0)||price.unit)continue;
  const ordinary=price.kind==='regular'||price.kind==='unknown'&&!price.condition_text;
  if(payment==='ordinary'?ordinary:price.kind===payment)amounts.add(price.amount);
 }
 return amounts.size===1?amounts.values().next().value:null;
}

function groceryUnitMinor(offer,payment){
 if(!offer.price_text)return null;
 let visible;
 for(const price of offer.prices??[]){
  if(price.source!=='visible_dom')continue;
  if(visible)return null;
  visible=price;
 }
 if(!visible||visible.currency!=='RUB'||visible.unit||!(visible.amount>0))return null;
 if(payment==='store_card'){
  if(visible.kind!=='store_card'||visible.condition_text!=='С Картой №1')return null;
 }else if(visible.condition_text||(visible.kind!=='regular'&&visible.kind!=='unknown'))return null;
 // Normalization round-trips through decimal text; don't multiply fractional rubles.
 const [whole,fraction='']=String(visible.amount).split('.');
 const minor=Number(whole+fraction.padEnd(2,'0'));
 return fraction.length<=2&&Number.isSafeInteger(minor)?minor:null;
}

export async function planGroceryList(adapter,args,signal){
 if(adapter.closed||signal?.aborted)fail('STOPPED');
 await adapter.permitted(args.store);
 if(adapter.closed||signal?.aborted)fail('STOPPED');
 return groceryEstimate(adapter,args);
}

function groceryEstimate(adapter,{store,items,max_goods_minor,payment='ordinary'}){
 if(payment==='store_card'&&store!=='lenta')fail('INVALID_ARGUMENTS');
 let known_goods_minor=0,allKnown=true;
 const seen=new Set();
 const lines=items.map(({url,quantity})=>{
  if(seen.has(url))fail('INVALID_ARGUMENTS');
  seen.add(url);
  const offer=adapter.groceryOffers.get(store+'|'+url);
  if(!offer||adapter.resolveProduct(store,url)!==url)fail('PRODUCT_REFERENCE_EXPIRED');
  const {name,price_text}=offer;
  let unit_minor=groceryUnitMinor(offer,payment),line_minor=null;
  if(unit_minor!==null){
   const subtotal=unit_minor*quantity;
   if(Number.isSafeInteger(known_goods_minor+subtotal)){
    line_minor=subtotal;
    known_goods_minor+=subtotal;
   }else unit_minor=null;
  }
  if(line_minor===null)allKnown=false;
  const {pack,storefront}=offer;
  const shortage=storefront?.stock==='unavailable'||storefront?.stock==='count'&&storefront.units<quantity;
  return {url,name,quantity,price_text,unit_minor,line_minor,
   ...(pack?{pack:{...pack},price_per_base_minor:unit_minor===null?null:pricePerBaseMinor(unit_minor,pack)}:{}),
   ...(storefront?{storefront:{...storefront}}:{}),...(shortage?{stock_warning:'insufficient_displayed'}:{})};
 });
 return {store,items:lines,currency:'RUB',payment,known_goods_minor,goods_minor:allKnown?known_goods_minor:null,
  within_budget:allKnown&&max_goods_minor!==undefined?known_goods_minor<=max_goods_minor:null,
  delivery_minor:null,stock_verified:false,cart_changed:false,checkout_verified:false};
}

// Align explicitly selected lines by position, never by a fuzzy name or SKU.
export async function compareGroceryLists(adapter,{lists,max_goods_minor,detail},signal){
 const stores=new Set();
 for(const list of lists){
  if(stores.has(list.store)||list.items.length!==lists[0].items.length)fail('INVALID_ARGUMENTS');
  stores.add(list.store);
  if(adapter.closed||signal?.aborted)fail('STOPPED');
  await adapter.permitted(list.store);
 }
 if(adapter.closed||signal?.aborted)fail('STOPPED');
 // No awaits between estimates: one price snapshot across all selected stores.
 const estimates=lists.map(list=>groceryEstimate(adapter,{...list,max_goods_minor}));
 const issues=new Set();
 for(const estimate of estimates){
  if(estimate.goods_minor===null)issues.add('unknown_price');
  for(const [i,line] of estimate.items.entries()){
   const original=estimates[0].items[i];
   if(line.stock_warning)issues.add('insufficient_displayed');
   if(line.storefront?.needs_address)issues.add('address_required');
   if(!line.pack||!original.pack)issues.add('unknown_pack');
   else if(line.pack.unit!==original.pack.unit||line.pack.amount*line.quantity!==original.pack.amount*original.quantity)issues.add('different_pack_totals');
  }
 }
 const best=issues.size?null:Math.min(...estimates.map(e=>e.goods_minor));
 return {currency:'RUB',delivery_minor:null,stock_verified:false,checkout_verified:false,cart_changed:false,
  matching:'user_aligned_positions',product_equivalence_verified:false,issues:[...issues],
  lowest_goods_stores:best===null?[]:estimates.filter(e=>e.goods_minor===best).map(e=>e.store),
  lists:estimates.map(({store,payment,goods_minor,known_goods_minor,within_budget,items})=>({
   store,payment,goods_minor,known_goods_minor,within_budget,
   ...(best!==null?{above_lowest_minor:goods_minor-best}:{}),
   ...(detail==='full'?{items}:{warnings:items.flatMap((item,i)=>item.stock_warning||item.storefront?.needs_address||!item.pack||item.unit_minor===null?
    [{position:i+1,...(item.stock_warning?{stock_warning:item.stock_warning}:{}),...(item.storefront?.needs_address?{needs_address:true}:{}),
      ...(!item.pack?{unknown_pack:true}:{}),...(item.unit_minor===null?{unknown_price:true}:{})}]:[])})
  }))};
}

export async function searchMarkets(adapter,args,signal){
 if(args.cursor!==undefined)return continueMarkets(adapter,args,signal);
 const {stores,query,limit=5,sort='relevance',payment='ordinary',max_price,min_price,min_rating,min_reviews,brand,pack_unit}=args;
 const terms=query.toLowerCase().trim().split(/\s+/);
 if(!terms[0]||new Set(stores).size!==stores.length||min_price>max_price||
    sort==='unit_price'&&(payment!=='ordinary'||!['g','ml'].includes(pack_unit)))fail('INVALID_ARGUMENTS');
 await permitMarkets(adapter,stores,signal);
 const items=[],errors=[],seen=new Set(),matchBrand=brand?.toLowerCase();
 const started=adapter.clock(),deadline=started+45000;
 for(const store of stores){
  if(signal?.aborted||adapter.closed)fail('STOPPED');
  if(adapter.clock()>=deadline){errors.push({store,error:'BROWSER_TIMEOUT'});continue;}
  try{
   const local=!STORES[store].search&&store!=='lavka';
   const data=await adapter.execute(local?'read_browser_catalog':'search_browser_products',local?{store,limit:30}:{store,query,limit:30},{signal,operationDeadline:deadline});
   let rank=0; // Positions count eligible rows, not filtered-out offers.
   for(let i=0;i<Math.min(data.items.length,30);i++){
    const item=data.items[i];
    if(local&&!terms.every(term=>item.name.toLowerCase().includes(term)))continue;
    const key=store+'|'+item.sku;
    if(seen.has(key))continue;
    seen.add(key);
    if(matchBrand!==undefined&&item.brand?.toLowerCase()!==matchBrand)continue;
    if(min_rating!==undefined&&!(item.rating?.value>=min_rating))continue;
    if(min_reviews!==undefined&&!(Number.isSafeInteger(item.rating?.count)&&item.rating.count>=min_reviews))continue;
    if(sort==='unit_price'&&(item.pack?.unit!==pack_unit||!Number.isSafeInteger(item.price_per_base_minor)||item.price_per_base_minor<0))continue;
    const price=comparisonPrice(item,payment);
    if(max_price!==undefined&&(price===null||price>max_price)||min_price!==undefined&&(price===null||price<min_price))continue;
    const offer={...item,store,comparison_price_rub:price,available:null,stock_verified:false};
    if(sort==='relevance')(items[rank++]??=[]).push(offer);
    else items.push(offer);
   }
  }catch(error){
   const code=safeCode(error);
   if(['STOPPED','STORE_PERMISSION_REQUIRED','STORE_NOT_CONNECTED','INVALID_ARGUMENTS'].includes(code))throw error;
   errors.push({store,error:code});
  }
 }
 if(adapter.closed||signal?.aborted)fail('STOPPED');
 if(sort==='price')items.sort((a,b)=>(a.comparison_price_rub??Infinity)-(b.comparison_price_rub??Infinity));
 if(sort==='price_desc')items.sort((a,b)=>(b.comparison_price_rub??-Infinity)-(a.comparison_price_rub??-Infinity));
 if(sort==='rating')items.sort((a,b)=>(b.rating?.value??-1)-(a.rating?.value??-1));
 if(sort==='popularity')items.sort((a,b)=>(b.rating?.count??-1)-(a.rating?.count??-1));
 if(sort==='unit_price')items.sort((a,b)=>a.price_per_base_minor-b.price_per_base_minor);
 const ranked=sort==='relevance'?items.flat():items;
 const status={errors,sort,payment,observed_match_count:ranked.length};
 const binding={stores,query,limit,sort,payment,max_price,min_price,min_rating,min_reviews,brand,pack_unit};
 const next_cursor=ranked.length>limit?keepMarkets(adapter,binding,ranked,status,started):null;
 return marketPage(ranked.slice(0,limit),status,next_cursor);
}

const MARKET_TTL=600000,MAX_MARKET_SNAPSHOTS=20;
const marketCursor=(id,offset)=>`market_cursor_${id}_${offset}`;

async function permitMarkets(adapter,stores,signal){
 for(const store of stores){
  if(signal?.aborted)fail('STOPPED');
  await adapter.permitted(store);
 }
 if(signal?.aborted)fail('STOPPED');
}

function marketPage(items,status,next_cursor){
 return {items,...status,returned:items.length,next_cursor,has_more:next_cursor!==null,
  complete:false,source:'browser_dom',price_verified:false,address_verified:false,stock_verified:false,
  note:'Local ranking of up to 30 observed cards per store. Continuations replay only these observations, not live stock or the rest of the catalog. Samokat: matches names in the open catalog only. Popularity means review count, not sales. Missing values sort last or are excluded for unit price. Ordinary means no visible payment restriction, not verified at checkout.'};
}

function keepMarkets(adapter,binding,ranked,status,started){
 const now=adapter.clock(),refs=[];
 let until=started+MARKET_TTL;
 for(const {store,url} of ranked){
  const key=store+'|'+url,expires=adapter.refs?.get(key);
  if(!Number.isFinite(expires)||expires<=now)return null;
  until=Math.min(until,expires);
  refs.push(key);
 }
 const snapshots=adapter.marketSnapshots;
 for(const [id,snapshot] of snapshots)if(snapshot.until<=now)snapshots.delete(id);
 if(snapshots.size>=MAX_MARKET_SNAPSHOTS)snapshots.delete(snapshots.keys().next().value);
 const id=crypto.randomUUID();
 const buffer=ranked.slice(binding.limit);
 for(const item of buffer){
  // Do not retain delivery captions or a native purchase-capacity claim in a replay.
  delete item.fresh_offer;
  if(item.delivery?.status==='observed')item.delivery={status:'not_observed',available:null,address_verified:false,stock_verified:false,selection_verified:false};
 }
 snapshots.set(id,{binding:{...binding,stores:[...binding.stores]},buffer,status:structuredClone(status),refs,until,issued:0});
 return marketCursor(id,0);
}

async function continueMarkets(adapter,args,signal){
 if(signal?.aborted)fail('STOPPED');
 const cursor=/^market_cursor_([0-9a-f-]{36})_(0|[1-9]\d{0,2})$/.exec(args.cursor);
 const id=cursor?.[1],offset=Number(cursor?.[2]);
 const snapshots=adapter.marketSnapshots,snapshot=snapshots.get(id);
 if(!snapshot||adapter.closed||snapshot.until<=adapter.clock()){
  snapshots.delete(id);
  fail('SEARCH_CURSOR_EXPIRED');
 }
 const {binding,buffer,refs,status}=snapshot;
 if(offset>snapshot.issued||offset%binding.limit||args.query!==binding.query||
    args.stores.length!==binding.stores.length||binding.stores.some((store,i)=>store!==args.stores[i]))
  fail('SEARCH_CURSOR_EXPIRED');
 for(const key of ['limit','sort','payment','max_price','min_price','min_rating','min_reviews','brand','pack_unit'])
  if(args[key]!==undefined&&args[key]!==binding[key])fail('SEARCH_CURSOR_EXPIRED');
 await permitMarkets(adapter,binding.stores,signal);
 const now=adapter.clock();
 if(adapter.closed||snapshot.until<=now||snapshots.get(id)!==snapshot||
    refs.some(key=>{const expires=adapter.refs.get(key);return !Number.isFinite(expires)||expires<=now;})){
  snapshots.delete(id);
  fail('SEARCH_CURSOR_EXPIRED');
 }
 const end=offset+binding.limit;
 const next_cursor=end<buffer.length?marketCursor(id,end):null;
 if(next_cursor)snapshot.issued=Math.max(snapshot.issued,end);
 return structuredClone(marketPage(buffer.slice(offset,end),status,next_cursor));
}
