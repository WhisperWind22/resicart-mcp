const space=String.raw`[ \u00a0\u202f\u2009]`;
const rubleAmount=String.raw`((?:\d{1,3}(?:${space}\d{3})+|\d+)(?:[.,]\d{1,2})?)${space}*(?:₽|RUB|руб\.?)`;
const cardCondition=String.raw`(с${space}+(?:ozon${space}+)?картой|без${space}+(?:ozon${space}+)?карты)`;
const ozonCardPair=new RegExp(String.raw`^${rubleAmount}${space}+${cardCondition}${space}+${rubleAmount}${space}+${cardCondition}$`,'iu');
const visibleAmount=new RegExp(String.raw`^${rubleAmount}(${space}+.+|${space}*/.+)?$`,'iu');
const lavkaReduction=new RegExp(`^${rubleAmount} вместо обычной цены ${rubleAmount}$`,'iu');
const structuredAmount=/^(\d+(?:\.\d{1,2})?)(?: ([A-Z]{3}))?$/u;
const currencies=new Set(Intl.supportedValuesOf('currency'));

function amountMinor(value){
 const [whole,fraction='']=value.replace(/\s/gu,'').split(/[.,]/u);
 return Number(whole+fraction.padEnd(2,'0'));
}

function parseAmount(value){
 const cents=amountMinor(value);
 const amount=cents/100;
 const [displayWhole,displayFraction='']=String(amount).split('.');
 const displayedCents=Number(displayWhole+displayFraction.padEnd(2,'0'));
 return Number.isSafeInteger(cents)&&displayFraction.length<=2&&displayedCents===cents?amount:null;
}

function price(source,{amount=null,currency=null,kind='unknown',condition_text=null,unit=null}={}){
 return {amount,currency,kind,condition_text,unit,source};
}

function visiblePrice(store,value,condition=''){
 const amount=parseAmount(value);
 if(amount===null)return null;
 const condition_text=condition.trim()||null;
 const label=condition_text?.replace(/\s+/gu,' ').toLowerCase();
 const unit=label?.match(/^(?:\/\s*|за )(шт|кг|100 г|л|100 мл)\.?$/u)?.[1]??null;
 let kind='unknown';
 if(store==='ozon'&&/^с (?:ozon )?картой$/u.test(label??''))kind='store_card';
 else if(store==='ozon'&&/^без (?:ozon )?карты$/u.test(label??''))kind='regular';
 else if(store==='lenta'&&label==='с картой №1')kind='store_card';
 else if(store==='wildberries'&&/^с (?:wb|вб) кошельком$/u.test(label??''))kind='wallet';
 else if(store==='yandex_market'&&/^с (?:картой )?яндекс пэй$/u.test(label??''))kind='wallet';
 else if(label==='по промокоду')kind='promo';
 else if(label==='по подписке'||label==='с подпиской')kind='subscription';
 else if(label==='в рассрочку'||label==='/мес в рассрочку'||label==='в месяц в рассрочку')kind='installment';
 else if(unit)kind='unit';
 else if(label)return null;
 return price('visible_dom',{amount,currency:'RUB',kind,condition_text,unit});
}

// This is deliberately narrower than the normalized observations: no unit rates
// or conditions, and the primary caption must match the sole visible candidate.
export function ordinaryVisiblePriceMinor(caption,candidates){
 let visible;
 for(const candidate of candidates){
  if(candidate.source!=='visible_dom')continue;
  if(visible!==undefined)return null;
  visible=candidate.text.trim();
 }
 if(visible===undefined||visible!==caption.trim())return null;
 const match=visible.match(visibleAmount);
 if(!match||match[2]||!(parseAmount(match[1])>0))return null;
 return amountMinor(match[1]);
}

// A crossed-out reference amount is not a second offer. Require the two
// independent catalog slots as well as a complete, unconditional caption.
export function lavkaDiscount(caption,slots,candidates){
 if(!slots||candidates.length!==1||candidates[0].source!=='visible_dom'||candidates[0].text!==caption)return null;
 const match=caption.match(lavkaReduction);
 if(!match)return null;
 const values=[];
 for(const [i,slot] of [slots.current_text,slots.old_text].entries()){
  if(typeof slot!=='string'||slot.length>80)return null;
  const field=slot.match(visibleAmount);
  const amount=parseAmount(match[i+1]);
  if(!field||field[2]||!(amount>0)||parseAmount(field[1])!==amount)return null;
  values.push(amount);
 }
 if(values[0]>=values[1])return null;
 return {price:price('visible_dom',{amount:values[0],currency:'RUB',kind:'regular'}),minor:amountMinor(match[1])};
}

// Consume only the bounded, source-validated candidates from productFields.
// Require complete text matches to avoid promoting a number out of a range or condition.
export function normalizeObservedPrices(store,candidates){
 return candidates.flatMap(({source,text})=>{
  const value=text.trim();
  if(!value)return [];
  const unknown=()=>[price(source)];
  if(source==='json_ld'){
   const match=value.match(structuredAmount);
   if(!match)return unknown();
   const amount=parseAmount(match[1]);
   const currency=currencies.has(match[2])?match[2]:null;
   return amount===null?unknown():[price(source,{amount,currency})];
  }
  if(source!=='visible_dom')return [];
  const pair=store==='ozon'&&value.match(ozonCardPair);
  if(pair){
   const first=visiblePrice(store,pair[1],pair[2]);
   const second=visiblePrice(store,pair[3],pair[4]);
   return first&&second&&first.kind!==second.kind?[first,second]:unknown();
  }
  const match=value.match(visibleAmount);
  const parsed=match&&visiblePrice(store,match[1],match[2]);
  return parsed?[parsed]:unknown();
 });
}
