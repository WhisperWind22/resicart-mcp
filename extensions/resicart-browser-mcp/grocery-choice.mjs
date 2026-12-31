const positive=value=>Number.isSafeInteger(value)&&value>0;
const normalizeBrand=value=>typeof value==='string'?
 value.normalize('NFKC').toLowerCase().replace(/[‐‑‒–—−]/gu,'-').replace(/\s+/gu,' ').trim():'';
const beats=(best,goods,excess)=>!best||goods<best.goods_minor||goods===best.goods_minor&&excess<best.excess;

// pcs is the original whole-package request. pieces counts items inside a pack.
export function packsNeeded({amount,unit},pack){
 if(!positive(amount))return null;
 if(unit==='pcs')return amount;
 if(!['g','ml','pieces'].includes(unit)||pack?.unit!==unit||!positive(pack.amount))return null;
 const remainder=amount%pack.amount;
 return (amount-remainder)/pack.amount+(remainder===0?0:1);
}
export function chooseGrocery(need,candidates,preferred_brands=[]){
 const {amount,unit}=need;
 let cheapest=null,preferred=null;
 const brands=new Set();
 for(const value of preferred_brands){
  const brand=normalizeBrand(value);
  if(brand)brands.add(brand);
 }
 for(const {url,brand,pack,price_minor,status} of candidates){
  if(status!=='eligible'||!positive(price_minor))continue;
  const quantity=packsNeeded(need,pack);
  if(quantity===null||quantity>99)continue;
  const covered=unit==='pcs'?quantity:quantity*pack.amount;
  if(!Number.isSafeInteger(covered))continue;
  const excess=covered-amount;
  const goods=price_minor*quantity;
  if(!Number.isSafeInteger(goods))continue;
  const best=beats(cheapest,goods,excess);
  const bestPreferred=brands.size&&beats(preferred,goods,excess)&&brands.has(normalizeBrand(brand));
  if(!best&&!bestPreferred)continue;
  const choice={url,quantity,goods_minor:goods,excess};
  if(best)cheapest=choice;
  if(bestPreferred)preferred=choice;
 }
 return {cheapest,preferred,premium_minor:preferred?preferred.goods_minor-cheapest.goods_minor:null,
  reason:!cheapest?'no_rankable_candidate':brands.size&&!preferred?'no_preferred_brand_match':null};
}
