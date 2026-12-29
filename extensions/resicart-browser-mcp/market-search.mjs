import {STORES,fail,safeCode} from './schema.mjs';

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

export async function planGroceryList(adapter,{store,items,max_goods_minor,payment='ordinary'},signal){
 if(payment==='store_card'&&store!=='lenta')fail('INVALID_ARGUMENTS');
 if(adapter.closed||signal?.aborted)fail('STOPPED');
 await adapter.permitted(store);
 if(adapter.closed||signal?.aborted)fail('STOPPED');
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
  return {url,name,quantity,price_text,unit_minor,line_minor};
 });
 return {store,items:lines,currency:'RUB',payment,known_goods_minor,goods_minor:allKnown?known_goods_minor:null,
  within_budget:allKnown&&max_goods_minor!==undefined?known_goods_minor<=max_goods_minor:null,
  delivery_minor:null,stock_verified:false,cart_changed:false,checkout_verified:false};
}

export async function searchMarkets(adapter,{stores,query,limit=5,sort='relevance',payment='ordinary',max_price,min_rating},signal){
 if(new Set(stores).size!==stores.length)fail('INVALID_ARGUMENTS');
 for(const id of stores)await adapter.permitted(id);
 const items=[],errors=[],seen=new Set();
 const terms=query.toLowerCase().trim().split(/\s+/);
 if(!terms[0])fail('INVALID_ARGUMENTS');
 const deadline=adapter.clock()+45000;
 for(const store of stores){
  if(signal?.aborted||adapter.closed)fail('STOPPED');
  if(adapter.clock()>=deadline){errors.push({store,error:'BROWSER_TIMEOUT'});continue;}
  try{
   const local=!STORES[store].search&&store!=='lavka';
   const data=await adapter.execute(local?'read_browser_catalog':'search_browser_products',local?{store,limit:30}:{store,query,limit:30},{signal,operationDeadline:deadline});
   let rank=0; // Positions count eligible rows, not filtered-out offers.
   for(const item of data.items){
    if(local&&!terms.every(term=>item.name.toLowerCase().includes(term)))continue;
    const key=store+'|'+item.sku;
    if(seen.has(key))continue;
    seen.add(key);
    const price=comparisonPrice(item,payment);
    if(max_price!==undefined&&(price===null||price>max_price))continue;
    if(min_rating!==undefined&&!(item.rating?.value>=min_rating))continue;
    const offer={...item,store,comparison_price_rub:price};
    if(sort==='relevance'){(items[rank++]??=[]).push(offer);if(rank>=limit)break;}
    else items.push(offer);
   }
  }catch(error){
   const code=safeCode(error);
   if(['STOPPED','STORE_PERMISSION_REQUIRED','STORE_NOT_CONNECTED','INVALID_ARGUMENTS'].includes(code))throw error;
   errors.push({store,error:code});
  }
 }
 if(sort==='price')items.sort((a,b)=>(a.comparison_price_rub??Infinity)-(b.comparison_price_rub??Infinity));
 if(sort==='rating')items.sort((a,b)=>(b.rating?.value??-1)-(a.rating?.value??-1));
 if(sort==='popularity')items.sort((a,b)=>(b.rating?.count??-1)-(a.rating?.count??-1));
 const ranked=sort==='relevance'?items.flat():items;
 return {items:ranked.slice(0,limit),errors,sort,payment,complete:false,source:'browser_dom',price_verified:false,address_verified:false,
  note:'Local ranking of up to 30 observed cards per store. Samokat: name matches on the open catalog only. Popularity means review count, not sales. Missing values sort last. Ordinary means no visible payment restriction, not verified at checkout.'};
}
