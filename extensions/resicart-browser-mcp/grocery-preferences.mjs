import {quoteGrocery} from './grocery-quote.mjs';

const money=value=>Number.isSafeInteger(value)&&value>=0;

export function preferredGroceryPlan(lines,terms,max_total_minor,max_premium_minor){
 if(lines.length>12||!money(max_total_minor)||!money(max_premium_minor))return null;
 let baseline_goods_minor=0,changes=0;
 for(const [i,{cheapest,preferred}] of lines.entries()){
  if(!cheapest)return null;
  baseline_goods_minor+=cheapest.goods_minor;
  if(preferred&&(preferred.url!==cheapest.url||preferred.quantity!==cheapest.quantity))changes|=1<<i;
 }
 if(!changes)return null;
 const {total_minor:baseline}=quoteGrocery(baseline_goods_minor,terms);
 if(baseline===null)return null;

 let bestMask=0,bestCount=0,bestQuote=null;
 // Descending submasks let a later exact tie replace the larger mask.
 for(let mask=changes;mask;mask=(mask-1)&changes){
  let goods_minor=baseline_goods_minor,count=0;
  for(let bits=mask;bits;bits&=bits-1){
   const {cheapest,preferred}=lines[31-Math.clz32(bits&-bits)];
   goods_minor+=preferred.goods_minor-cheapest.goods_minor;
   count++;
  }
  if(count<bestCount)continue;
  const quote=quoteGrocery(goods_minor,terms),total=quote.total_minor;
  if(total===null||total>max_total_minor||total-baseline>max_premium_minor||
     count===bestCount&&total>bestQuote.total_minor)continue;
  bestMask=mask;
  bestCount=count;
  bestQuote=quote;
 }
 if(!bestMask)return null;
 const positions=[];
 for(let i=0;i<lines.length;i++)if(bestMask&(1<<i))positions.push(i+1);
 return {positions,quote:bestQuote,delta_minor:bestQuote.total_minor-baseline};
}
