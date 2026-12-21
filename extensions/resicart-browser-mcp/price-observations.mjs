const rubleAmount=String.raw`((?:\d{1,3}(?:\s\d{3})+|\d+)(?:[.,]\d{1,2})?)\s*(?:₽|RUB|руб\.?)`;
const cardCondition=String.raw`(с\s+картой|без\s+карты)`;
const ozonCardPair=new RegExp(String.raw`^${rubleAmount}\s+${cardCondition}\s+${rubleAmount}\s+${cardCondition}$`,'iu');
const visibleAmount=new RegExp(String.raw`^${rubleAmount}(\s+.+)?$`,'iu');
const structuredAmount=/^(\d+(?:\.\d{1,2})?)(?: ([A-Z]{3}))?$/u;
const currencies=new Set(Intl.supportedValuesOf('currency'));

function parseAmount(value){
 const [whole,fraction='']=value.replace(/\s/gu,'').split(/[.,]/u);
 const cents=Number(whole+fraction.padEnd(2,'0'));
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
 let kind='unknown';
 if(store==='ozon'&&label==='с картой')kind='store_card';
 else if(store==='wildberries'&&label==='с wb кошельком')kind='wallet';
 else if(store==='yandex_market'&&label==='с яндекс пэй')kind='wallet';
 else if(label==='по промокоду')kind='promo';
 else if(label==='в рассрочку')kind='installment';
 else if(store==='ozon'&&label==='/ шт')kind='unit';
 else if(label&&!(store==='ozon'&&label==='без карты'))return null;
 return price('visible_dom',{amount,currency:'RUB',kind,condition_text,unit:kind==='unit'?'шт':null});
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
