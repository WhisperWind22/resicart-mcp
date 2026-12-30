import {fail,plain,text} from './schema.mjs';
import {ordinaryVisiblePriceMinor} from './price-observations.mjs';

const keys=['title_contains','min_price','max_price'];
const fold=value=>value.trim().replace(/\s+/gu,' ').toLowerCase().replaceAll('ё','е');
const validPrice=value=>typeof value==='number'&&value>0&&value<=100000000&&Math.round(value*100)/100===value;

// Only an explicit local filter; undefined inherits the cursor's existing filter.
export function searchFilters(store,args){
 const filter={};
 for(const key of keys){
  const value=args[key];
  if(value===undefined)continue;
  if(store!=='ozon_fresh'&&store!=='lavka'&&store!=='samokat')fail('INVALID_ARGUMENTS');
  if(key==='title_contains'){
   if(!text(value,100)||!fold(value))fail('INVALID_ARGUMENTS');
   filter[key]=fold(value);
  }else{
   if(!validPrice(value))fail('INVALID_ARGUMENTS');
   filter[key]=value;
  }
 }
 if(filter.min_price>filter.max_price)fail('INVALID_ARGUMENTS');
 return Object.keys(filter).length?filter:undefined;
}

export function normalizeSearchFilter(store,filter){
 if(filter===undefined)return undefined;
 if(!plain(filter)||Object.keys(filter).some(key=>!keys.includes(key)))fail('INVALID_ARGUMENTS');
 return searchFilters(store,filter);
}

export function matchesSearchFilter(row,{title_contains,min_price,max_price}){
 if(title_contains!==undefined&&!fold(row.name).includes(title_contains))return false;
 if(min_price===undefined&&max_price===undefined)return true;
 if(row.price_source!=='visible_dom'||!row.price_text)return false;
 const price=ordinaryVisiblePriceMinor(row.price_text,row.price_candidates);
 return price!==null&&(min_price===undefined||price>=Math.round(min_price*100))&&
  (max_price===undefined||price<=Math.round(max_price*100));
}
