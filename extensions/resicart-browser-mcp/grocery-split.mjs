const money=value=>Number.isSafeInteger(value)&&value>=0;

function subsetGoods(costs,full){
 const goods=new Float64Array(full);
 // Mask 0 is the recurrence base; never price the full list or an empty order.
 for(let mask=1;mask<full;mask++){
  const bit=mask&-mask,rest=goods[mask^bit],cost=costs[31-Math.clz32(bit)];
  const sum=rest>=0&&money(cost)?rest+cost:-1;
  goods[mask]=money(sum)?sum:-1;
 }
 return goods;
}

function positions(mask){
 const result=[];
 while(mask){
  const bit=mask&-mask;
  result.push(32-Math.clz32(bit));
  mask^=bit;
 }
 return result;
}

export function bestGrocerySplit(stores,baseline_minor,quote){
 if(!money(baseline_minor)||baseline_minor===0||stores.length<2||stores.length>5)return null;
 const count=stores[0].costs.length;
 if(count<2||count>12||stores.some(({costs})=>costs.length!==count))return null;
 const full=(1<<count)-1;
 const choices=stores.map(({store,costs,terms})=>({store,terms,goods:subsetGoods(costs,full),quotes:new Map()}));
 function orderQuote(choice,goods){
  let result=choice.quotes.get(goods);
  if(result===undefined){
   result=quote(goods,choice.terms);
   choice.quotes.set(goods,result);
  }
  return result;
 }

 let total_minor=baseline_minor,best=null;
 // Ties keep the first input-order pair, then the lowest mask for its first store.
 for(let i=0;i<choices.length-1;i++){
  const a=choices[i];
  for(let j=i+1;j<choices.length;j++){
   const b=choices[j];
   if(a.store===b.store)continue;
   for(let mask=1;mask<full;mask++){
    const other=full^mask,goodsA=a.goods[mask],goodsB=b.goods[other];
    if(goodsA<0||goodsB<0)continue;
    const qa=orderQuote(a,goodsA);
    if(!money(qa.total_minor))continue;
    const qb=orderQuote(b,goodsB);
    if(!money(qb.total_minor))continue;
    const total=qa.total_minor+qb.total_minor;
    if(!money(total)||total>=total_minor)continue;
    total_minor=total;
    best={a,b,mask,qa,qb};
   }
  }
 }
 if(!best)return null;
 const {a,b,mask,qa,qb}=best;
 return {total_minor,savings_minor:baseline_minor-total_minor,orders:[
  {store:a.store,positions:positions(mask),quote:qa},
  {store:b.store,positions:positions(full^mask),quote:qb}
 ]};
}
