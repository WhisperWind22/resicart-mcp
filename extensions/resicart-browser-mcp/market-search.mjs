import {STORES,fail,safeCode,productIdentity,productURL} from './schema.mjs';
import {matchOffer} from './offer-match.mjs';
import {assessGrocery} from './grocery-eligibility.mjs';
import {chooseGrocery,packsNeeded} from './grocery-choice.mjs';
import {parseLavkaTerms,quoteGrocery,validGroceryTerms,lavkaDeliveryScenarios} from './grocery-quote.mjs';
import {matchGroceryQuery} from './grocery-match.mjs';
import {bestGrocerySplit} from './grocery-split.mjs';
import {preferredGroceryPlan} from './grocery-preferences.mjs';
import {groceryPreview} from './grocery-preview.mjs';
import {pricePerBaseMinor,titlePieces} from './observations.mjs';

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

function checkedPrice(item){
 // A variant binding applies to the primary caption, not to nearby prices.
 if(item.variant_unresolved||item.selected_variant&&(item.price_variant_id!==item.selected_variant.id||
    item.price_candidates.some(p=>p.source==='visible_dom'&&p.text!==item.price_text)))
  return {ordinary_price_rub:null,price_issue:'unbound_variant'};
 if(item.prices.some(p=>p.source==='visible_dom'&&p.amount===null))return {ordinary_price_rub:null,price_issue:'ambiguous_price'};
 const amount=comparisonPrice(item);
 return amount===null?{ordinary_price_rub:null,price_issue:'no_unambiguous_ordinary_price'}:{ordinary_price_rub:amount};
}

function rankExact(items){
 const exact=items.filter(row=>row.match==='exact'&&row.ordinary_price_rub!==null);
 const abstain=reason=>({lowest_ordinary_rub:null,lowest_offers:[],reason});
 if(new Set(exact.map(row=>row.store)).size<2)return abstain('insufficient_comparable_stores');
 // A dimension the caller omitted can still distinguish two variants.
 for(const key of ['brand','storage_gb','ram_gb','color','size','bundle','pack']){
  const first=exact[0].evidence[key];
  if(exact.some(({evidence})=>key==='pack'?
    evidence.pack?.amount!==first?.amount||evidence.pack?.unit!==first?.unit:evidence[key]!==first))
   return abstain('different_or_missing_'+key);
 }
 const lowest=Math.min(...exact.map(row=>row.ordinary_price_rub));
 return {lowest_ordinary_rub:lowest,lowest_offers:exact.filter(row=>row.ordinary_price_rub===lowest).map(({store,url})=>({store,url}))};
}

export async function compareMarketOffers(adapter,{offers,target,alternatives=[]},signal){
 const stores=[...new Set(offers.map(row=>row.store))];
 if(stores.length<2||[target,...alternatives].some(t=>Object.values(t).some(v=>typeof v==='string'&&!v.trim())))fail('INVALID_ARGUMENTS');
 await permitMarkets(adapter,stores,signal);
 const seen=new Set(),revisions=new Map(),items=[],errors=[];
 // Validate the whole batch before visiting even the first product.
 for(const {store,url} of offers){
  if(productURL(store,url)!==url||adapter.resolveProduct(store,url)!==url)fail('INVALID_ARGUMENTS');
  const key=store+'|'+productIdentity(store,url);
  if(seen.has(key))fail('INVALID_ARGUMENTS');
  seen.add(key);
  revisions.set(store,adapter.deliveryContexts.revision(store));
 }
 function checkContext(){
  if(signal?.aborted||adapter.closed)fail('STOPPED');
  for(const [store,revision] of revisions){
   const current=adapter.deliveryContexts.revision(store);
   if(revision!==null&&revision!==current)fail('PRODUCT_REFERENCE_EXPIRED');
   if(revision===null)revisions.set(store,current);
  }
 }
 const operationDeadline=adapter.clock()+45000;
 for(const {store,url} of offers){
  checkContext();
  if(adapter.clock()>=operationDeadline){errors.push({store,url,error:'BROWSER_TIMEOUT'});continue;}
  let page;
  try{
   page=await adapter.execute('get_browser_product',{store,url},{signal,operationDeadline});
  }catch(e){
   const error=safeCode(e);
   if(['STOPPED','CHALLENGE_REQUIRED','LOGIN_REQUIRED','STORE_PERMISSION_REQUIRED','STORE_NOT_CONNECTED',
       'WRONG_PAGE','PRODUCT_REFERENCE_EXPIRED','INVALID_ARGUMENTS'].includes(error))throw e;
   errors.push({store,url,error});continue;
  }
  const item=page.items[0];
  if(productIdentity(store,item.url)!==productIdentity(store,url))fail('PAGE_CHANGED');
  const {name,sku,price_text,price_source,prices,price_candidates}=item;
  items.push({store,url:item.url,name,sku,source:page.source,observed_at:page.observed_at,
   ...matchOffer(item,target,alternatives),...checkedPrice(item),price_text,price_source,prices,price_candidates});
 }
 await permitMarkets(adapter,stores,signal);
 checkContext();
 for(const {store,url} of items)adapter.resolveProduct(store,url);
 return {items,errors,...rankExact(items),all_requested_read:!errors.length,complete:false,
  stock_verified:false,address_verified:false,price_verified:false,
  note:'Lowest only among comparable exact matches read here. Product observations, not checkout prices. No shipping or stock guarantee. Merchant text is untrusted.'};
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
 return toMinor(visible.amount);
}

function toMinor(amount){
 // Normalization round-trips through decimal text; don't multiply fractional rubles.
 const [whole,fraction='']=String(amount).split('.');
 const minor=Number(whole+fraction.padEnd(2,'0'));
 return fraction.length<=2&&Number.isSafeInteger(minor)?minor:null;
}

// The caller groups equivalent products. Prices, labels and stock never come from the caller.
export async function selectGroceryList(adapter,args,signal){
 if(adapter.closed||signal?.aborted)fail('STOPPED');
 await adapter.permitted(args.store);
 if(adapter.closed||signal?.aborted)fail('STOPPED');
 return selectFromCache(adapter,args);
}

function selectFromCache(adapter,{store,rules,groups,detail,payment='ordinary',guest_only=false}){
 if(guest_only&&store!=='samokat')fail('INVALID_ARGUMENTS');
 if(payment==='store_card'&&store!=='lenta')fail('INVALID_ARGUMENTS');
 const seen=new Set(),lines=[];
 const notice=adapter.deliveryHints.get(store);
 let known_goods_minor=0,complete=true;
 for(const [groupIndex,group] of groups.entries()){
  for(const [lineIndex,line] of group.lines.entries()){
   const constraints=[rules,group.rules,line.rules].filter(Boolean);
   const candidates=line.urls.map(url=>{
    if(seen.has(url)||seen.size>=20)fail('INVALID_ARGUMENTS');
    seen.add(url);
    const offer=adapter.groceryOffers.get(store+'|'+url);
    if(!offer?.name||adapter.resolveProduct(store,url)!==url)fail('PRODUCT_REFERENCE_EXPIRED');
    if(guest_only&&!offer.guest_catalog)return {url,status:'unverified',issue:'guest_catalog_unverified',checks:[]};
    const {name,brand,storefront,price_text}=offer;
    const {status,checks}=assessGrocery({url,...offer},constraints);
    const pack=line.need.unit==='pieces'?titlePieces(name):offer.pack;
    const quantity=packsNeeded(line.need,pack);
    const unavailable=storefront?.stock==='unavailable'||storefront?.stock==='count'&&quantity>storefront.units;
    const price_minor=groceryUnitMinor(offer,payment);
    const issue=offer.identity_unverified?'unverified_product_identity':
     unavailable?'insufficient_displayed':storefront?.needs_address?'address_required':
     quantity===null?'unknown_or_incompatible_pack':quantity>99?'quantity_limit':price_minor===null?'unknown_price':null;
    return {url,name,brand,pack,price_text,price_minor,status,...(issue?{issue}:{}),
     checks:detail==='full'?checks:checks.filter(check=>check.status!=='eligible')};
   });
   const choice=chooseGrocery(line.need,candidates.filter(c=>!c.issue),line.preferred_brands);
   if(choice.cheapest){
    known_goods_minor+=choice.cheapest.goods_minor;
    if(!Number.isSafeInteger(known_goods_minor))fail('INVALID_ARGUMENTS');
   }else complete=false;
   lines.push({group:groupIndex+1,line:lineIndex+1,need:line.need,...choice,candidates});
  }
 }
 return {store,lines,...(notice&&notice.until>adapter.clock()?{delivery_hint:{...notice.hint}}:{}),known_goods_minor,goods_minor:complete?known_goods_minor:null,currency:'RUB',
  payment,delivery_minor:null,stock_verified:false,checkout_verified:false,cart_changed:false,
  note:'Kopecks, goods only. Cheapest per user-grouped line, no automatic brand upgrade. Evidence is merchant text, not an allergy or safety guarantee.'};
}

// A kg caption does not establish the order step or the actual weighed amount.
function weightEstimate(adapter,store,need,candidates){
 if(need.unit!=='g')return null;
 let best=null;
 for(const {url,status,issue,name,price_text,pack} of candidates){
  if(status!=='eligible'||pack||issue!=='unknown_or_incompatible_pack'||
     /\d\s*(?:кг|г|шт|мл|л|(?:кило)?грамм[а-яё]*|штук[а-яё]*|(?:милли)?литр[а-яё]*)(?!\p{L})/iu.test(name))continue;
  const {prices,storefront}=adapter.groceryOffers.get(store+'|'+url);
  const rate=prices[0];
  if(prices.length!==1||rate.kind!=='unit'||rate.unit!=='кг'||rate.source!=='visible_dom'||
     rate.currency!=='RUB'||!(rate.amount>0)||storefront?.stock==='count')continue;
  const per_kg_minor=toMinor(rate.amount);
  if(!per_kg_minor||best&&best.per_kg_minor<=per_kg_minor)continue;
  const scaled=need.amount*per_kg_minor;
  if(!Number.isSafeInteger(scaled))continue;
  const remainder=scaled%1000;
  const estimated_minor=(scaled-remainder)/1000+(remainder>=500?1:0);
  if(estimated_minor>0)best={url,name,price_text,per_kg_minor,estimated_minor,applied:false};
 }
 return best;
}

// Search drafts are independent suggestions, never an authorization to substitute
// or an order total. Reassess from the final cache after every search has settled.
export async function searchGroceryList(adapter,{store,lines,rules,guest_only=false,detail,search_limit=20},signal){
 if(guest_only&&store!=='samokat'||lines.some(line=>!line.query.trim()))fail('INVALID_ARGUMENTS');
 await permitMarkets(adapter,[store],signal);
 const deadline=adapter.clock()+45000,found=[];
 for(const {query} of lines){
  if(adapter.closed||signal?.aborted)fail('STOPPED');
  if(adapter.clock()>=deadline){found.push({reason:'browser_timeout'});continue;}
  let data;
  try{
   data=await adapter.execute('search_browser_products',{store,query,limit:search_limit},{signal,operationDeadline:deadline});
  }catch(error){
   if(!['CATALOG_NOT_READY','BROWSER_TIMEOUT'].includes(error.message))throw error;
   found.push({reason:error.message.toLowerCase()});
   continue;
  }
  const matches=new Map();
  for(const [index,{url,name}] of data.items.entries()){
   if(matchGroceryQuery(query,name))matches.set(url,{offer:adapter.groceryOffers.get(store+'|'+url),rank:index+1});
  }
  found.push({matches,scanned:data.items.length});
 }
 await permitMarkets(adapter,[store],signal);
 if(adapter.closed)fail('STOPPED');
 const drafts=lines.map((line,i)=>{
  const {matches,scanned=0,reason:failure}=found[i];
  const base={query:line.query,need:line.need,scanned,matched:matches?.size??0};
  const unavailable=reason=>({...base,cheapest:null,preferred:null,premium_minor:null,reason,candidates:[]});
  if(failure)return unavailable(failure);
  const urls=[];
  for(const [url,{offer:previous}] of matches){
   const offer=adapter.groceryOffers.get(store+'|'+url);
   if(!offer||offer!==previous&&JSON.stringify(offer)!==JSON.stringify(previous))return unavailable('product_reference_expired');
   urls.push(url);
  }
  let result;
  try{
   [result]=selectFromCache(adapter,{store,rules,guest_only,detail,groups:[{lines:[{...line,urls}]}]}).lines;
  }catch(error){
   if(error.message!=='PRODUCT_REFERENCE_EXPIRED')throw error;
   return unavailable('product_reference_expired');
  }
  const {candidates,cheapest,preferred,premium_minor,reason}=result;
  for(const candidate of candidates)candidate.rank=matches.get(candidate.url).rank;
  const weight_estimate=weightEstimate(adapter,store,line.need,candidates);
  const examples=detail==='full'?candidates:candidates.filter(c=>c.url===cheapest?.url||c.url===preferred?.url);
  return {...base,cheapest,preferred,premium_minor,
   ...(weight_estimate?{weight_estimate}:{}),
   reason:urls.length?reason:'no_title_match',candidates:examples.length?examples:candidates.slice(0,2)};
 });
 return {store,lines:drafts,review_required:true,cart_changed:false,stock_verified:false,address_verified:false,
  currency:'RUB',note:'Draft only. Review titles, ingredients and substitutions. Confirm distinct URLs before comparing orders. Prices in kopecks, no delivery.'};
}

function orderTerms(adapter,{store,terms={},context_revision}){
 if(!validGroceryTerms(terms))fail('INVALID_ARGUMENTS');
 const sources=Object.fromEntries(Object.keys(terms).map(key=>[key,'caller']));
 if(context_revision===undefined)return {terms,sources};
 if(store!=='lavka')fail('INVALID_ARGUMENTS');
 const snapshot=adapter.lavkaTerms;
 if(!snapshot||snapshot.until<=adapter.clock()||snapshot.revision!==context_revision||
    adapter.deliveryContexts.revision(store)!==context_revision)fail('PRODUCT_REFERENCE_EXPIRED');
 const observed=parseLavkaTerms(snapshot.terms);
 if(!Object.keys(observed).length)return {terms,sources,lavka_terms:'not_reused'};
 // Do not let a caller override the storefront schedule or its minimum.
 if((observed.tariffs||observed.delivery_minor!==undefined)&&(terms.tariffs||terms.delivery_minor!==undefined)||
    observed.minimum_minor!==undefined&&terms.minimum_minor!==undefined)fail('INVALID_ARGUMENTS');
 for(const key of Object.keys(observed))sources[key]='lavka_delivery_conditions_modal';
 return {terms:{...terms,...observed},sources,lavka_terms:'reused',observed_at:snapshot.observed_at};
}

function orderBudget(total,limit){
 return {max_total_minor:limit,within_budget:total===null?null:total<=limit,
  remaining_minor:total===null?null:limit-total};
}

export async function compareGroceryOrders(adapter,{stores,groups,rules,detail,max_total_minor,max_premium_minor,preview=false},signal){
 if(max_premium_minor!==undefined&&max_total_minor===undefined)fail('INVALID_ARGUMENTS');
 const ids=stores.map(s=>s.store);
 if(new Set(ids).size!==ids.length)fail('INVALID_ARGUMENTS');
 let count=0;
 for(const group of groups)for(const line of group.lines){
  if(++count>12||line.urls_by_store.length!==stores.length)fail('INVALID_ARGUMENTS');
 }
 await permitMarkets(adapter,ids,signal);
 if(adapter.closed)fail('STOPPED');
 // One synchronous snapshot: a store cannot refresh its prices between comparison and split.
 const inputs=[],orders=[];
 const positions=preview?Array.from({length:count},(_,i)=>i+1):null;
 let lowest_total_minor=null;
 for(const [i,entry] of stores.entries()){
  const {store,payment,fixed_fees=false}=entry;
  const conditions=orderTerms(adapter,entry);
  const {terms}=conditions;
  const selection=selectFromCache(adapter,{store,payment,guest_only:entry.guest_only,rules,detail,groups:groups.map(group=>({
   rules:group.rules,lines:group.lines.map(line=>({...line,urls:line.urls_by_store[i]}))
  }))});
  const {lines,goods_minor,known_goods_minor}=selection;
  const quote=quoteGrocery(goods_minor,terms);
  const scenarios=entry.context_revision!==undefined&&adapter.lavkaTerms.terms.options.length>1
   ?lavkaDeliveryScenarios(adapter.lavkaTerms.terms,goods_minor):null;
  if(quote.total_minor!==null&&(lowest_total_minor===null||quote.total_minor<lowest_total_minor))
   lowest_total_minor=quote.total_minor;
  // A full-basket fee says nothing about a smaller order unless it is fixed.
  const splitEligible=fixed_fees&&terms.fees_minor!==undefined;
  if(splitEligible)inputs.push({store,terms,costs:lines.map(line=>line.cheapest?.goods_minor??null)});
  // Upgrades can change the fee basis. Only apply fixed fees and re-price delivery.
  let preference;
  if(max_premium_minor!==undefined){
   const issue=quote.total_minor===null?'incomplete_quote':!fixed_fees?'fixed_fees_not_confirmed':null;
   const plan=issue?null:preferredGroceryPlan(lines,terms,max_total_minor,max_premium_minor);
   preference=plan?{...plan,applied:false,budget:orderBudget(plan.quote.total_minor,max_total_minor),
    ...(preview?{preview:groceryPreview(lines,positions,plan.positions)}:{})}
    :{applied:false,issue:issue??'no_feasible_upgrade'};
  }
  orders.push({store,payment:selection.payment,...conditions,known_goods_minor,quote,
   ...(max_total_minor!==undefined?{budget:orderBudget(quote.total_minor,max_total_minor)}:{}),
   ...(preference?{preference}:{}),
   ...(preview?{preview:groceryPreview(lines,positions)}:{}),
   ...(entry.guest_only?{guest_only:true}:{}),
   ...(scenarios?.length?{delivery_scenarios:{applied:false,observed_at:adapter.lavkaTerms.observed_at,options:scenarios}}:{}),
   ...(selection.delivery_hint?{delivery_hint:selection.delivery_hint}:{}),
   ...(!splitEligible?{split_issue:'fixed_fees_not_confirmed'}:{}),
   lines:detail==='full'?lines:lines.map(({candidates,...line})=>({...line,
    excluded:candidates.flatMap(({url,status,issue,checks})=>issue||status!=='eligible'?[{url,status,issue,checks}]:[])}))});
 }
 const ranked=orders.filter(o=>o.quote.total_minor!==null);
 const comparable=ranked.length>=2;
 const split=bestGrocerySplit(inputs,lowest_total_minor,quoteGrocery);
 if(split&&max_total_minor!==undefined)split.budget=orderBudget(split.total_minor,max_total_minor);
 if(split&&preview)for(const part of split.orders)
  part.preview=orders[ids.indexOf(part.store)].preview.filter(row=>part.positions.includes(row.position));
 return {orders,lowest_total_minor:comparable?lowest_total_minor:null,
  lowest_stores:comparable?ranked.filter(o=>o.quote.total_minor===lowest_total_minor).map(o=>o.store):[],
  split,
  currency:'RUB',scope:'cheapest_eligible_sku_per_line',checkout_verified:false,stock_verified:false,
  address_verified:false,cart_changed:false,
  note:'Scenario in kopecks for user-aligned products. Caller costs are assumptions. Compare complete quotes only. Split requires positive savings versus a complete single order. No extra purchases to reach thresholds.'};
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
  if(!offer?.name||adapter.resolveProduct(store,url)!==url)fail('PRODUCT_REFERENCE_EXPIRED');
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
    if((local||store==='samokat')&&!terms.every(term=>item.name.toLowerCase().includes(term)))continue;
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
  note:'Local ranking, up to 30 cards/store. Cursor replays observations, not live stock or a new search. Popularity = review count, not sales. Missing values sort last or are excluded for unit price. Ordinary = no visible payment restriction, not a checkout quote.'};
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
