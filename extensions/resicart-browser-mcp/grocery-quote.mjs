const maxMinor=1_000_000_000;
const nonnegative=value=>Number.isSafeInteger(value)&&value>=0;
const amount=value=>nonnegative(value)&&value<=maxMinor;
const plain=value=>value!==null&&typeof value==='object'&&
 (Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);
const tariffAt=(tariffs,goods_minor)=>tariffs.findLast(tier=>tier.from_minor<=goods_minor)?.delivery_minor??null;

export function validGroceryTerms(terms){
 if(terms===undefined)return true;
 if(!plain(terms))return false;
 for(const key of Object.keys(terms)){
  if(key==='tariffs')continue;
  if(!['minimum_minor','fees_minor','delivery_minor'].includes(key)||!amount(terms[key]))return false;
 }
 if(!Object.hasOwn(terms,'tariffs'))return true;
 if(Object.hasOwn(terms,'delivery_minor')||!Array.isArray(terms.tariffs)||terms.tariffs.length>8)return false;
 let previous=-1;
 for(const tier of terms.tariffs){
  if(!plain(tier)||Object.keys(tier).length!==2||!Object.hasOwn(tier,'from_minor')||!Object.hasOwn(tier,'delivery_minor')||
   !amount(tier.from_minor)||!amount(tier.delivery_minor)||tier.from_minor<=previous)return false;
  previous=tier.from_minor;
 }
 return true;
}

export function quoteGrocery(goods_minor,terms){
 const issues=[];
 if(!nonnegative(goods_minor)){
  issues.push(goods_minor===null?'unknown_goods':'invalid_goods');
  goods_minor=null;
 }
 if(!validGroceryTerms(terms)){
  issues.push('invalid_terms');
  return {goods_minor,minimum_minor:null,shortfall_minor:null,fees_minor:null,delivery_minor:null,total_minor:null,issues};
 }
 const minimum_minor=terms?.minimum_minor??null,fees_minor=terms?.fees_minor??null;
 const shortfall_minor=goods_minor===null||minimum_minor===null?null:Math.max(0,minimum_minor-goods_minor);
 const delivery_minor=goods_minor!==null&&terms?.tariffs?
  tariffAt(terms.tariffs,goods_minor):terms?.delivery_minor??null;
 if(minimum_minor===null)issues.push('unknown_minimum');
 else if(shortfall_minor>0)issues.push('below_minimum');
 if(fees_minor===null)issues.push('unknown_fees');
 if(delivery_minor===null)issues.push('unknown_delivery');
 let total_minor=null;
 if(issues.length===0){
  const costs=fees_minor+delivery_minor;
  if(goods_minor>Number.MAX_SAFE_INTEGER-costs)issues.push('total_overflow');
  else total_minor=goods_minor+costs;
 }
 return {goods_minor,minimum_minor,shortfall_minor,fees_minor,delivery_minor,total_minor,issues};
}

const rubles='(\\d{1,3}(?: \\d{3})+|\\d+)(?:[.,](\\d{1,2}))? *(?:₽|руб\\.?)';
const minimumPrice=new RegExp(`^минимальн(?:ая сумма заказа|ый (?:заказ|размер заказа)) *[:—–]? *(?:от +)?${rubles}$`,'iu');
const thresholdPrice=new RegExp(`^(?:от +)?${rubles}$`,'iu');
const deliveryPrice=new RegExp(`^(?:доставка(?: *: *)? +|доставка *: *)?${rubles}$`,'iu');
const fromPrice=new RegExp(`^(?:доставка(?: *: *)? +|доставка *: *)?от +${rubles}$`,'iu');
const caption=value=>typeof value==='string'&&value.length<=300&&!/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value)?
 value.replace(/[\u00a0\u202f]/gu,' ').trim():'';
function parsePrice(text,pattern){
 const match=pattern.exec(text);
 if(!match)return null;
 const whole=Number(match[1].replaceAll(' ',''));
 if(whole>maxMinor/100)return null;
 const minor=whole*100+Number((match[2]??'').padEnd(2,'0'));
 return amount(minor)?minor:null;
}
const deliveryCost=text=>/^(?:бесплатная доставка|бесплатно|доставка(?: *: *)? +бесплатно|доставка *: *бесплатно)$/iu.test(text)?
 0:parsePrice(text,deliveryPrice);

// Input is the sanitized Lavka storefront-order observation, not a checkout quote.
const lavkaObservation=raw=>raw?.status==='observed'&&raw.scope==='storefront_order'&&raw.source==='visible_dom'&&
 Array.isArray(raw.options)&&raw.options.length>=1&&raw.options.length<=8;
function lavkaTariffs(raw){
 if(!Array.isArray(raw.tariffs)||raw.tariffs.length>8)return null;
 let minimum=parsePrice(caption(raw.minimum_order_text),minimumPrice);
 const tariffs=[];
 for(const row of raw.tariffs){
  const text=caption(row?.order_total_text);
  const explicit=parsePrice(text,minimumPrice);
  if(explicit!==null){
   if(minimum!==null&&minimum!==explicit)return null;
   minimum=explicit;
  }
  const from_minor=explicit??parsePrice(text,thresholdPrice);
  const delivery_minor=deliveryCost(caption(row?.delivery_cost_text));
  if(from_minor===null||delivery_minor===null||(tariffs.length&&tariffs.at(-1).from_minor>=from_minor))return null;
  tariffs.push({from_minor,delivery_minor});
 }
 return {minimum,tariffs};
}

export function parseLavkaTerms(raw){
 // The minimum also comes from the grid, which is not bound to a method.
 if(!lavkaObservation(raw)||raw.options.length!==1)return {};
 const grid=lavkaTariffs(raw);
 if(!grid)return {};
 const {minimum,tariffs}=grid;
 const terms=minimum===null?{}:{minimum_minor:minimum};
 const option=raw.options[0];
 if(!option||option.fulfillment_mode==='pickup'||option.fulfillment_mode==='postal')return {};
 const text=caption(option.cost_text);
 const cost=deliveryCost(text);
 if(tariffs.length){
  const startingCost=parsePrice(text,fromPrice);
  const matches=cost!==null?tariffs.some(tier=>tier.delivery_minor===cost):
   startingCost!==null&&tariffs.some(tier=>tier.delivery_minor===startingCost)&&tariffs.every(tier=>tier.delivery_minor>=startingCost);
  if(matches)terms.tariffs=tariffs;
 }else if(cost!==null)terms.delivery_minor=cost;
 return terms;
}

export function lavkaDeliveryScenarios(raw,goods_minor){
 if(!lavkaObservation(raw)||raw.options.length<2)return [];
 let selectedIndex=-1,ambiguous=false;
 const scenarios=[];
 for(const option of raw.options){
  if(!plain(option)||!caption(option.method_text)||!caption(option.when_text)||!caption(option.cost_text))return [];
  const {method_text,when_text,cost_text}=option;
  if(option.selected===true){
   if(selectedIndex!==-1)ambiguous=true;
   selectedIndex=scenarios.length;
  }
  scenarios.push({method_text,when_text,cost_text,displayed_minor:deliveryCost(caption(cost_text)),selected:null});
 }
 if(selectedIndex===-1||ambiguous)return scenarios;
 for(let i=0;i<scenarios.length;i++)scenarios[i].selected=i===selectedIndex;
 const selected=scenarios[selectedIndex];
 const {fulfillment_mode}=raw.options[selectedIndex];
 selected.scenario_delivery_minor=null;
 if(!nonnegative(goods_minor)||selected.displayed_minor===null||fulfillment_mode==='pickup'||fulfillment_mode==='postal')return scenarios;
 const grid=lavkaTariffs(raw);
 // A matching caption makes the grid plausible, not proven for this method.
 if(grid?.tariffs.some(tier=>tier.delivery_minor===selected.displayed_minor)){
  selected.scenario_delivery_minor=tariffAt(grid.tariffs,goods_minor);
 }
 return scenarios;
}
