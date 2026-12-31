const token=pattern=>`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`;
const literal=value=>value.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&');
const normalize=value=>typeof value==='string'?
 value.normalize('NFKC').toLowerCase().replace(/ё/gu,'е').replace(/[‐‑‒–—−]/gu,'-').replace(/\s+/gu,' ').trim():'';
const observed=value=>value&&!/^(?:-|n\/a|не (?:указан[оа]?|известн[оа]?)|нет данных|unknown)$/u.test(value);
const exact=(a,b)=>a.amount===b.amount&&a.unit===b.unit;
const yes=/^(?:да|есть|yes|true)$/u;
const no=/^(?:нет|отсутствует|no|false)$/u;
const claimContext=/(?:[?\/]|(?<!\p{L})(?:не|нет|или|vs|or|not|no|may|might|traces?|возможно|может|след(?:ы|ов)|условно|почти|якобы|вариант|альтернатива|аналог|если|кроме|замена|вместо|отсутству[а-я]+|без (?:маркировки|пометки|указания)|со вкусом|со сниженным содержанием)(?!\p{L}))/u;
const ingredientCaution=/(?<!\p{L})(?:без|исключен[а-я]*|without|free)(?!\p{L})/u;
const nonClaimPrefix=/(?<!\p{L})(?:для|из|на основе|с начинкой|с добавлением)\s[^,;:()]*$/u;

function label(affirmed,denied){
 return {key:new RegExp(`^(?:${affirmed})$`,'u'),
  affirmed:new RegExp(token(affirmed),'gu'),denied:new RegExp(token(denied),'u')};
}
const labels={
 lactose_free:label('безлактозн(?:ый|ая|ое|ые)|без лактозы|не содержит лактоз[уы]|lactose[- ]free',
  '(?:содержит|с) лактоз[уой]|contains lactose'),
 gluten_free:label('безглютенов(?:ый|ая|ое|ые)|без глютена|не содержит глютен[а]?|gluten[- ]free',
  '(?:содержит|с) глютен(?:ом)?|contains gluten'),
 sugar_free:label('без сахара|не содержит сахар[а]?|sugar[- ]free',
  '(?:содержит|с) (?:добавленн(?:ый|ым) )?сахар(?:ом)?|contains (?:added )?sugar'),
 no_added_sugar:label('без добавления сахара|без добавленного сахара|сахар не добавлен|no added sugar',
  'с добавлением сахара|(?:содержит|с) добавленн(?:ый|ым) сахар(?:ом)?|contains added sugar'),
};
const claimKeys=/^(?:маркировка|особенности(?: продукта| питания)?|диетические особенности|свойства|dietary claims|labels)$/u;
const labelIngredients={lactose_free:'лактоза',gluten_free:'глютен',sugar_free:'сахар',no_added_sugar:'сахар'};
const ingredientForms=new Map([
 ['лактоза','лактоз(?:а|ы|е|у|ой|ою)'],
 ['глютен','глютен(?:а|у|ом|е)?'],
 ['сахар','сахар(?:а|у|ом|е)?'],
 ['арахис','арахис(?:а|у|ом|е)?|арахисов(?:ый|ая|ое|ые|ого|ой|ых|ому|ыми|ым|ую|ом)'],
]);
const contentsKeys={
 lactose_free:/^(?:лактоза|содержит лактозу|содержание лактозы|contains lactose)$/u,
 gluten_free:/^(?:глютен|содержит глютен|содержание глютена|contains gluten)$/u,
 sugar_free:/^(?:сахар|содержит сахар|содержание сахара|contains sugar)$/u,
 no_added_sugar:/^(?:добавленный сахар|содержит добавленный сахар|содержание добавленного сахара|contains added sugar)$/u,
};
const fatKey=/^(?:жирность|массовая доля жира|fat(?: content)?)(?:[, ]*\(?%\)?)?$/u;
const brandKey=/^(?:бренд|торговая марка|brand)$/u;
const brandAlternatives=/[?\/;]|\s(?:или|or)\s/u;
const percent=/^(\d+(?:[.,]\d+)?)\s*%?$/u;
// In a bare dairy title, the conventional percentage denotes fat only if no other component can own it.
const dairyFat=/^(?:молоко|кефир|творог|сметана|сливки|ряженка|простокваша|йогурт|ацидофилин)(?: (?:безлактозн|ультрапастеризованн|пастеризованн|стерилизованн|топлен|питьев|нормализованн|цельн|обезжиренн|нежирн|фермерск|натуральн|классическ)(?:ый|ая|ое|ые|ий|ие))*[, ]+(?:жирность\s*:?\s*)?(\d+(?:[.,]\d+)?)\s*%(?:[, ]+\d+(?:[.,]\d+)?\s*(?:г|кг|мл|л|g|kg|ml|l))?$/u;
const dairyBrandWords=String.raw`\p{L}+(?:[ -]\p{L}+)*`;
const butterOrSourCreamFat=new RegExp(
 String.raw`^(?:сметана|масло сливочное|сливочное масло)(?: (${dairyBrandWords}))?(?:, (?:не)?соленое)?[, ]+`+
 String.raw`(\d+(?:[.,]\d+)?)\s*%(?: (${dairyBrandWords}))?(?:[, ]+\d+(?:[.,]\d+)?\s*(?:г|кг|g|kg))?$`,'u');
const nonFatDairyContext=new RegExp(token(
 'скидк[а-я]*|акци[а-я]*|к[еэ]шб[еэ]к[а-я]*|бонус[а-я]*|cashback|масс[а-я]*|вес[а-я]*|нетто|объем[а-я]*|белок|белк[а-я]*|протеин[а-я]*|сахар[а-я]*|сол[ьи]|'+
 'спред[а-я]*|молокосодержащ[а-я]*|сметанн[а-я]*|соус[а-я]*|продукт[а-я]*|растительн[а-я]*|ароматиз[а-я]*|вкус(?:а|ом|ами|ы)?|с|без|'+
 'от|до|около|примерно|порядка|свыше|более|менее|больше|меньше|минимум|максимум'),'u');
const fatAmount=value=>{
 const amount=Number(value?.replace(',','.'));
 return Number.isFinite(amount)&&amount<=100?amount:null;
};

function intersect(current,values){
 if(current===null)return new Set(values);
 const next=new Set(values);
 for(const value of current)if(!next.has(value))current.delete(value);
 return current;
}

function merge(rules){
 const merged={labels:new Set(),excluded_brands:new Set(),excluded_ingredients:new Set(),brands:null,
  allowed_urls:null,pack:null,packConflict:false,fat_min_pct:null,fat_max_pct:null};
 for(const rule of rules){
  for(const value of rule.labels??[])merged.labels.add(value);
  for(const field of ['excluded_brands','excluded_ingredients']){
   for(const value of rule[field]??[])merged[field].add(normalize(value));
  }
  if(rule.brands)merged.brands=intersect(merged.brands,rule.brands.map(normalize));
  if(rule.allowed_urls)merged.allowed_urls=intersect(merged.allowed_urls,rule.allowed_urls);
  if(rule.pack){
   if(merged.pack&&!exact(merged.pack,rule.pack))merged.packConflict=true;
   merged.pack??=rule.pack;
  }
  if(rule.fat_min_pct!=null)merged.fat_min_pct=Math.max(merged.fat_min_pct??0,rule.fat_min_pct);
  if(rule.fat_max_pct!=null)merged.fat_max_pct=Math.min(merged.fat_max_pct??100,rule.fat_max_pct);
 }
 return merged;
}

function check(field,status,source,reason,value){
 return {field,status,source,reason,...(value===undefined?{}:{value})};
}
const decision=(field,ok,source,yesReason,noReason)=>check(field,ok?'eligible':'incompatible',source,ok?yesReason:noReason);
const missing=(field,source='none',reason='missing_observation')=>check(field,'unverified',source,reason);
const conflict=field=>check(field,'conflict','rules','conflicting_requirements');
const sourceOf=evidence=>evidence.every(({source})=>source===evidence[0].source)?evidence[0].source:'multiple';

function readFact(field,evidence){
 if(!evidence.length)return {check:missing(field)};
 const source=sourceOf(evidence),value=evidence.find(fact=>fact.value!==null)?.value;
 if(evidence.some(fact=>fact.value!==null&&fact.value!==value)){
  return {check:missing(field,source,'conflicting_observations')};
 }
 if(evidence.some(fact=>fact.value===null))return {check:missing(field,source,'ambiguous_observation')};
 return {value,source};
}

function claimText(text,{affirmed,denied}){
 // Quoted descriptions can name a range or another product, not this product's label.
 text=text.replace(/«[^»]*»|“[^”]*”|"[^"]*"/gu,' ');
 let positive=false,indirect=false;
 const rest=text.replace(affirmed,(match,offset)=>{
  if(nonClaimPrefix.test(text.slice(0,offset)))indirect=true;
  else positive=true;
  return ' ';
 });
 const negative=denied.test(rest);
 if(!positive&&!negative&&!indirect)return null;
 if(claimContext.test(rest)||indirect)return 'ambiguous';
 return positive&&negative?'conflicting':positive?'affirmed':'denied';
}

function claimCheck(field,value,evidence,{positive,negative,missingReason}){
 const source=evidence.length?sourceOf(evidence):'none';
 const affirmed=evidence.some(fact=>fact.state==='affirmed'),denied=evidence.some(fact=>fact.state==='denied');
 if(affirmed&&denied||evidence.some(fact=>fact.state==='conflicting')){
  return check(field,'unverified',source,'conflicting_observations',value);
 }
 if(evidence.some(fact=>fact.state==='ambiguous'))return check(field,'unverified',source,'ambiguous_observation',value);
 if(affirmed)return check(field,'eligible',source,positive,value);
 if(denied)return check(field,'incompatible',source,negative,value);
 return check(field,'unverified',source,missingReason,value);
}

function labelEvidence(value,name,characteristics,ingredients){
 const definition=labels[value],evidence=ingredientMentions(labelIngredients[value],ingredients);
 const title=claimText(name,definition);
 if(title)evidence.push({state:title,source:'name'});
 for(const {name:key,value:text} of characteristics){
  let state;
  if(definition.key.test(key))state=yes.test(text)?'affirmed':no.test(text)?'denied':claimText(text,definition);
  else if(contentsKeys[value].test(key))state=yes.test(text)?'denied':no.test(text)?'affirmed':claimText(text,definition);
  else if(claimKeys.test(key))state=claimText(text,definition);
  if(state)evidence.push({state,source:'characteristics'});
 }
 return evidence;
}

function ingredientMentions(value,ingredients){
 const evidence=[];
 if(!ingredients.length)return evidence;
 const mention=new RegExp(token(ingredientForms.get(value)??literal(value)),'u');
 // A precaution or a negated mention is not a confirmed ingredient or proof of absence.
 for(const clause of ingredients){
  if(!mention.test(clause))continue;
  const ambiguous=claimContext.test(clause)||ingredientCaution.test(clause);
  evidence.push({state:ambiguous?'ambiguous':'denied',source:'ingredients'});
 }
 return evidence;
}

function ingredientEvidence(value,ingredients,characteristics){
 const evidence=ingredientMentions(value,ingredients);
 for(const {name:key,value:text} of characteristics){
  let state;
  if(key===`без ${value}`)state=yes.test(text)?'affirmed':no.test(text)?'denied':null;
  else if(key==='не содержит'&&text.split(/[,;]/u).some(part=>part.trim()===value))state='affirmed';
  if(state)evidence.push({state,source:'characteristics'});
 }
 return evidence;
}

/** Assess cumulative hard requirements against observations from one product card, not allergy safety. */
export function assessGrocery(item,rules){
 const criteria=merge(rules),checks=[];
 const {allowed_urls,brands,excluded_brands,pack,packConflict,fat_min_pct,fat_max_pct,excluded_ingredients}=criteria;
 if(allowed_urls?.size===0)checks.push(conflict('allowed_urls'));
 if(brands&&[...brands].every(brand=>excluded_brands.has(brand)))checks.push(conflict('brands'));
 if(packConflict)checks.push(conflict('pack'));
 if(fat_min_pct!==null&&fat_max_pct!==null&&fat_min_pct>fat_max_pct)checks.push(conflict('fat'));
 if(checks.length)return {status:'conflict',checks};

 if(allowed_urls)checks.push(item?.url?decision('allowed_urls',allowed_urls.has(item.url),'url','approved_url','url_not_approved'):
  missing('allowed_urls'));
 const characteristics=(item?.characteristics??[]).map(({name,value})=>({name:normalize(name),value:normalize(value)}));
 if(brands||excluded_brands.size){
  const evidence=[];
  const brand=normalize(item?.brand);
  if(observed(brand))evidence.push({value:brandAlternatives.test(brand)?null:brand,source:'brand'});
  for(const {name,value} of characteristics){
   if(brandKey.test(name)&&observed(value))evidence.push({value:brandAlternatives.test(value)?null:value,source:'characteristics'});
  }
  for(const [field,values,allowed] of [['brands',brands,true],['excluded_brands',excluded_brands,false]]){
   if(!values?.size)continue;
   const fact=readFact(field,evidence);
   checks.push(fact.check??decision(field,values.has(fact.value)===allowed,fact.source,
    allowed?'allowed_brand':'not_excluded_brand',allowed?'brand_not_allowed':'excluded_brand'));
  }
 }
 if(pack){
  const actual=item?.pack;
  checks.push(Number.isSafeInteger(actual?.amount)&&actual.amount>0&&['g','ml'].includes(actual.unit)?
   decision('pack',exact(pack,actual),'pack','pack_matches','pack_mismatch'):missing('pack'));
 }
 const title=fat_min_pct!==null||fat_max_pct!==null||criteria.labels.size?normalize(item?.name):'';
 if(fat_min_pct!==null||fat_max_pct!==null){
  // A comma-delimited brand before the percentage is common on milk cards.
  const milk=/^молоко [а-яёa-z -]{1,60}, (\d+(?:[.,]\d+)?)%, пастеризованное, \d+(?:[.,]\d+)? (?:мл|л)$/u;
  const brandedMilk=/^молоко (\d+(?:[.,]\d+)?)% [а-яёa-z -]{1,60} \d+(?:[.,]\d+)? (?:мл|л)$/u;
  const evidence=[],dairy=dairyFat.exec(title.replace(/% (?:«из лавки»|из лавки)(?= \d|$)/u,'%'))||
   (!/(?:какао|напиток|вкус|белк|сахар|шоколад|растительн|овсян|миндал|кокос|соев|жир|скидк|содерж|добавк|коктейл|сгущ|сухое|протеин| без | с | или )/u.test(title)&&
    (milk.exec(title)||brandedMilk.exec(title)));
  let titleFat=dairy?.[1];
  if(titleFat===undefined){
   const match=butterOrSourCreamFat.exec(title.replace(/ (?:«([\p{L} -]+)»|"([\p{L} -]+)")(?=[, ]|$)/u,' $1$2'));
   // A possible brand can precede or follow the percentage, not surround it.
   if(match&&!(match[1]&&match[3])&&!claimContext.test(title)&&!nonFatDairyContext.test(title)){
    titleFat=match[2];
   }
  }
  if(titleFat!==undefined)evidence.push({value:fatAmount(titleFat),source:'name'});
  for(const {name,value} of characteristics){
   if(!fatKey.test(name)||!observed(value))continue;
   evidence.push({value:fatAmount(percent.exec(value)?.[1]),source:'characteristics'});
  }
  const fact=readFact('fat',evidence);
  checks.push(fact.check??decision('fat',fact.value>=(fat_min_pct??0)&&fact.value<=(fat_max_pct??100),fact.source,
   'fat_in_range','fat_out_of_range'));
 }
 const ingredients=(criteria.labels.size||excluded_ingredients.size)&&typeof item?.ingredients==='string'?
  item.ingredients.split(/[;\n]|\.(?=\s|\p{L})/u).map(normalize):[];
 if(criteria.labels.size){
  for(const value of criteria.labels)checks.push(claimCheck('labels',value,labelEvidence(value,title,characteristics,ingredients),{
   positive:'explicit_claim',negative:'claim_denied',missingReason:'no_explicit_claim',
  }));
 }
 if(excluded_ingredients.size){
  for(const value of excluded_ingredients)checks.push(claimCheck('excluded_ingredients',value,ingredientEvidence(value,ingredients,characteristics),{
   positive:'absence_declared',negative:'ingredient_listed',missingReason:'absence_not_verified',
  }));
 }
 return {status:checks.some(result=>result.status==='incompatible')?'incompatible':
  checks.some(result=>result.status==='unverified')?'unverified':'eligible',checks};
}
