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
