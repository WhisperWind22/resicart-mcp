export function groceryPreview(lines,positions,upgrades=[]){
 return positions.map(position=>{
  const {group,line,need,cheapest,preferred,reason,candidates}=lines[position-1];
  const choice=upgrades.includes(position)?preferred:cheapest;
  if(!choice)return {position,group,line,need,issue:reason};
  const {url,quantity,goods_minor,excess}=choice;
  const {name,price_text}=candidates.find(candidate=>candidate.url===url);
  let excess_value_minor=0;
  if(excess){
   // Value is part of the goods cost, not a discount. Round an exact ratio half up.
   const covered=BigInt(need.amount)+BigInt(excess);
   excess_value_minor=Number((BigInt(goods_minor)*BigInt(excess)+covered/2n)/covered);
  }
  return {position,group,line,name,url,quantity,goods_minor,need,excess,excess_value_minor,price_text};
 });
}
