/** Bound public observations, not proof of checkout, address or variant availability. */
import {plain,text,fail,productURL,productIdentity,guestGroceryStores,groceryReaderStores,groceryListStores} from './schema.mjs';
import {publicImageURL} from './product-image.mjs';
import {normalizeObservedPrices,ordinaryVisiblePriceMinor,lavkaDiscount} from './price-observations.mjs';
const str=(v,n)=>text(v,n)?v:null;
export const productName=v=>text(v,300)&&!/^\s*[0-5](?:[.,]\d{1,2})?(?:\s*\/\s*5)?\s*$/.test(v);
export function imageList(store,values,max=guestGroceryStores.includes(store)||['ozon','wildberries','lamoda'].includes(store)?30:8){
 return Array.isArray(values)?[...new Set(values.slice(0,Math.max(16,2*max)).map(v=>publicImageURL(store,v)).filter(Boolean))].slice(0,max):[];
}
export function freshOffer(row){
 const offer=row?.fresh_offer;
 if(!plain(offer)||!text(offer.sku,100)||!/^\d+$/.test(offer.sku)||offer.sku!==productIdentity('ozon_fresh',row.url)||
  !text(offer.delivery_schema,100)||!/^\d+$/.test(offer.delivery_schema)||!Number.isSafeInteger(offer.purchase_capacity)||offer.purchase_capacity<1)fail('FRESH_OFFER_UNVERIFIED');
 return {sku:offer.sku,delivery_schema:offer.delivery_schema,purchase_capacity:offer.purchase_capacity};
}
// One observed PDP widget only. Raw captions are not checkout promises.
function deliveryFields(store,row){
 const unknown={status:'not_observed',scope:'unknown',product_sku:null,context_revision:null,to_text:null,ships_from_text:null,address_note_text:null,summary_text:null,stock_note_text:null,options:[],available:null,complete:false,address_verified:false,stock_verified:false,selection_verified:false};
 const value=row.delivery;
 const caption=v=>text(v,300)&&!!v.trim();
 const optional=v=>v===null||v===undefined||caption(v);
 if(!plain(value)||value.product_sku!==productIdentity(store,row.url)||
  !optional(value.to_text)||!optional(value.ships_from_text)||!optional(value.address_note_text)||!optional(value.summary_text)||!optional(value.stock_note_text)||
  value.source!==undefined&&value.source!=='visible_dom'||!Array.isArray(value.options)||value.options.length>8)return unknown;
 if(!value.options.length&&(!caption(value.summary_text)||value.source!=='visible_dom'))return unknown;
 const options=[];
 for(const option of value.options){
  if(!plain(option)||!caption(option.method_text)||!optional(option.when_text)||!optional(option.cost_text)||
   !['courier','pickup','postal','unknown'].includes(option.fulfillment_mode)||option.source!=='visible_dom')return unknown;
  options.push({method_text:option.method_text,fulfillment_mode:option.fulfillment_mode,when_text:option.when_text??null,cost_text:option.cost_text??null,selected:null,source:'visible_dom'});
 }
 return {...unknown,status:'observed',scope:'current_product_page',product_sku:value.product_sku,to_text:value.to_text??null,ships_from_text:value.ships_from_text??null,address_note_text:value.address_note_text??null,summary_text:value.summary_text??null,stock_note_text:value.stock_note_text??null,options,
  ...(caption(value.minimum_order_text)?{minimum_order_text:value.minimum_order_text}:{})};
}
const packNumber=String.raw`(?:(?:\d{1,3}(?:\s\d{3})+|\d+)(?:[.,]\d+)?|\.\d+)`;
const packCountUnit=String.raw`(?:штук[аи]?|шт|упаков(?:ка|ки|ок)|уп|бутыл(?:ка|ки|ок)|бут|бан(?:ка|ки|ок)|пакет(?:а|ов|ик(?:а|ов)?)?|саше)\.?`;
const multiply='[×xх*]';
const packPattern=new RegExp(
 String.raw`(?<![\p{L}\p{N}]|\d[.,])(?:(?<before>\d+)\s*(?:${packCountUnit}\s*)?(?:${multiply}\s*|по\s+))?`+
 String.raw`(?<amount>${packNumber})\s*(?:(?<kg>кг|килогр\.?|килограмм(?:а|ов)?|kg)|(?<g>гр?\.?|грамм(?:а|ов)?|gr?)|`+
 String.raw`(?<ml>мл|миллилитр(?:а|ов)?|ml)|(?<l>л|литр(?:а|ов)?|l))`+
 String.raw`(?:\.?\s*${multiply}\s*(?<after>\d+)(?:\s*${packCountUnit})?)?(?![\p{L}\p{N}]|[.,]\d)`,'giu');
const separateCount=new RegExp(String.raw`\d+\s*${packCountUnit}(?![\p{L}\p{N}])`,'iu');
const uncertainPack=/(?<!\p{L})(?:весов[а-яё]+|на\s+развес|в\s+ассортименте|переменный\s+вес|вес\s+может\s+отличаться)(?!\p{L})/iu;
const uncertainBefore=/(?:(?<!\p{L})(?:от|до|около|примерно|приблизительно|ориентировочно|более|менее|порядка|минимум|максимум|по)|\d[\d.,\s]*(?:[-‐‑‒–—−/\\+,’']|или|и|до|:)|[~≈∼<>≤≥±×*+/\\]|\d\s*[xх]|\d)\s*[(\[]?\s*$|(?:^|[\s([])[-−]$/iu;
const uncertainAfter=/^\s*\.?\s*\)?\s*[(\[]?\s*(?:[/\\+~≈∼<>≤≥±×*]|[xх](?!\p{L})|[-‐‑‒–—−:]\s*\d|(?:до|или|и)\s+\d|,\s*\d+(?:[.,]\d+)?\s*$)/iu;
// Grade and cereal variety numbers belong to the product, not a quantity range.
const uncertainPrefix=value=>uncertainBefore.test(value.replace(/(?:^|\s)(?:[сcд][012]|№\s*\d{1,3})\s*,?\s*$/iu,''));
// An explicit retail count, never a grade (С1), a promotion or a stock caption.
export function titlePieces(name){
 if(!text(name,300)||uncertainPack.test(name))return null;
 const match=/(?<![\p{L}\p{N}.,])([1-9]\d{0,3})\s*(?:шт\.?|штук[аи]?)\s*$/iu.exec(name);
 if(!match)return null;
 const prefix=name.slice(0,match.index);
 if(uncertainPrefix(prefix)||separateCount.test(prefix)||
    /(?:в наличии|осталось|при покупке|набор из упаковок|заказ от|бесплатно|в подарок|акция|[+×*])\s*[:–—-]?\s*$/iu.test(prefix))return null;
 return {unit:'pieces',amount:Number(match[1])};
}

export function titlePack(name){
 if(!text(name,300)||uncertainPack.test(name))return null;
 let pack=null,end=0,multiple=false;
 for(const match of name.matchAll(packPattern)){
  const {amount,before,after,g,kg,l}=match.groups;
  if(before&&after)return null;
  const gap=name.slice(end,match.index);
  // Nutrition claims are not package weights, even if no other weight is shown.
  if(/^\s*(?:белк[а-яё]*|протеин[а-яё]*|жир[а-яё]*|углевод[а-яё]*|сахар[а-яё]*|клетчатк[а-яё]*|соли|protein|fat|carbs?|sugars?)(?!\p{L})/iu.test(name.slice(match.index+match[0].length))||
     /(?:^|[,:;]\s*|\s)(?:белки?|белка|протеина?|жиры?|углеводы?|клетчатка|protein|fat|carbs?)\s*[:–—-]?\s*$/iu.test(gap))return null;
  if(pack?(multiple||before||after||!/^\s*,\s*$/u.test(gap)):(uncertainPrefix(gap)||separateCount.test(gap)))return null;
  const scale=kg||l?3:0;
  const [whole,fraction='']=amount.replace(/\s/gu,'').split(/[.,]/u);
  const decimal=fraction.replace(/0+$/u,''),count=Number(before??after??1);
  if(!Number.isSafeInteger(count)||count<=0)return null;
  let total;
  if(decimal.length<=scale)total=Number(whole+decimal.padEnd(scale,'0'))*count;
  else{
   // Individual pieces can use sub-gram/ml values, but the whole pack must be integral.
   const divisor=10n**BigInt(decimal.length-scale);
   const numerator=BigInt(whole+decimal)*BigInt(count);
   if(numerator%divisor!==0n)return null;
   total=Number(numerator/divisor);
  }
  const unit=g||kg?'g':'ml';
  if(!Number.isSafeInteger(total)||total<=0)return null;
  if(pack&&(pack.unit!==unit||pack.amount!==total))return null;
  pack??={unit,amount:total};
  multiple=!!(before||after);
  end=match.index+match[0].length;
 }
 const tail=name.slice(end);
 return pack&&!uncertainAfter.test(tail)&&!separateCount.test(tail)?pack:null;
}

// Calculate in integer minor units; Number arithmetic can lose exact half ties.
export function pricePerBaseMinor(unit_minor,pack){
 if(!Number.isSafeInteger(unit_minor)||unit_minor<0||
  !['g','ml'].includes(pack?.unit)||!Number.isSafeInteger(pack.amount)||pack.amount<=0)return null;
 const amount=BigInt(pack.amount);
 const minor=Number((BigInt(unit_minor)*1000n+amount/2n)/amount);
 return Number.isSafeInteger(minor)?minor:null;
}

function variantFields(row,image_urls){
 const v=row.selected_variant;
 if(!plain(v)||!text(v.id,80)||!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(v.id)||
    !['visible_dom','ozon_web_aspects'].includes(v.source)||!text(v.label,170)||
    ![v.size,v.color].every(s=>s===null||text(s,80))||!(v.size||v.color))return {};
 return {selected_variant:{id:v.id,label:v.label,size:v.size,color:v.color,source:v.source},
  price_variant_id:row.price_source==='visible_dom'&&text(row.price_text,180)&&row.price_variant_id===v.id?v.id:null,
  image_variant_id:image_urls.length&&row.image_variant_id===v.id?v.id:null};
}
// Apply the same allowlist on first read and when SearchState rebuilds a card.
function storefrontFields(store,value){
 if(!plain(value)||!['vkusvill','lenta','auchan','metro'].includes(store))return {};
 const units=['vkusvill','lenta'].includes(store)&&value.stock==='count'&&Number.isSafeInteger(value.units)&&value.units>0&&value.units<1e6?value.units:null;
 const stock=units?'count':value.stock==='unavailable'?'unavailable':
  ['auchan','metro'].includes(store)&&value.stock==='many'?'many':null;
 const needsAddress=store==='auchan'&&value.needs_address===true;
 return stock||needsAddress?{storefront:{stock,units,...(needsAddress?{needs_address:true}:{}),scope:'storefront_only'}}:{};
}
export function productFields(store,row){
 const source=['visible_dom','json_ld'].includes(row.price_source)?row.price_source:null;
 const price_candidates=Array.isArray(row.price_candidates)?row.price_candidates.slice(0,8).filter(x=>plain(x)&&text(x.text,180)&&['visible_dom','json_ld'].includes(x.source)).map(x=>({text:x.text,source:x.source})):[];
 const characteristics=Array.isArray(row.characteristics)?row.characteristics.slice(0,40).filter(x=>plain(x)&&text(x.name,100)&&text(x.value,400)).map(x=>({name:x.name,value:x.value})):[];
 const rating=plain(row.rating)&&typeof row.rating.value==='number'&&Number.isFinite(row.rating.value)&&row.rating.value>=0&&row.rating.value<=5?
  {value:row.rating.value,count:Number.isSafeInteger(row.rating.count)&&row.rating.count>=0&&row.rating.count<=1e9?row.rating.count:null,scope:'unknown',source:row.rating.source==='json_ld'?'json_ld':'page_observation'}:null;
 const image_urls=imageList(store,row.image_urls);
 // A product title has no explicit selected-variant binding, even if its price
 // or gallery is independently bound. Never use it to normalize a variant price.
 const pack=groceryListStores.includes(store)&&
  row.selected_variant==null&&row.price_variant_id==null&&row.image_variant_id==null?titlePack(row.name):null;
 const discount=store==='lavka'&&source==='visible_dom'&&row.lavka_catalog_discount&&row.price_candidates?.length===1&&
  row.selected_variant==null&&row.price_variant_id==null&&text(row.price_text,180)?
  lavkaDiscount(row.price_text,row.lavka_catalog_discount,price_candidates):null;
 const unit_minor=pack&&source==='visible_dom'&&text(row.price_text,180)?discount?.minor??ordinaryVisiblePriceMinor(row.price_text,price_candidates):null;
 const price_per_base_minor=unit_minor===null?null:pricePerBaseMinor(unit_minor,pack);
 return {sku:productIdentity(store,row.url),brand:str(row.brand,100),price_source:source,price_candidates,...variantFields(row,image_urls),
  ...(discount?{lavka_catalog_discount:{current_text:row.lavka_catalog_discount.current_text,old_text:row.lavka_catalog_discount.old_text}}:{}),
  prices:discount?[discount.price]:normalizeObservedPrices(store==='ozon_fresh'?'ozon':store,price_candidates),
  ...(row.variant_unresolved===true?{variant_unresolved:true}:{}),
  ...storefrontFields(store,row.storefront),...(pack?{pack}:{}),...(price_per_base_minor!==null?{price_per_base_minor}:{}),
  delivery:deliveryFields(store,row),image_urls,description:str(row.description,12000),
  ...(text(row.description,12000)&&['visible_dom','json_ld'].includes(row.description_source)?{description_source:row.description_source,description_truncated:row.description_truncated===true}:{}),characteristics,rating,
  variant_verified:false,stock_verified:false,...(store==='ozon_fresh'?{fresh_offer:freshOffer(row),fresh_channel_verified:true,fresh_membership_source:row.fresh_membership_source==='native_product_offer'?'native_product_offer':'native_catalog_offer'}:{})};
}
function deliveryTerms(store,value){
 const caption=v=>text(v,300)&&!!v.trim();
 // Only the observed Lavka conditions modal is commissioned; no numeric promises.
 if(store!=='lavka'||!plain(value)||value.source!=='lavka_delivery_conditions_modal'||!caption(value.title_text)||
  !Array.isArray(value.options)||!value.options.length||value.options.length>8||!Array.isArray(value.tariffs)||value.tariffs.length>8)return null;
 for(const row of value.options)if(!plain(row)||!caption(row.method_text)||!caption(row.when_text)||!caption(row.cost_text))return null;
 for(const row of value.tariffs)if(!plain(row)||!caption(row.order_total_text)||!caption(row.delivery_cost_text))return null;
 return {status:'observed',scope:'storefront_order',source:'visible_dom',title_text:value.title_text,
  ...(caption(value.minimum_order_text)?{minimum_order_text:value.minimum_order_text}:{}),
  options:value.options.map(row=>({method_text:row.method_text,when_text:row.when_text,cost_text:row.cost_text,
   ...(row.selected===true?{selected:true}:{}),
   ...(['courier','pickup','postal'].includes(row.fulfillment_mode)?{fulfillment_mode:row.fulfillment_mode}:{})})),
  tariffs:value.tariffs.map(row=>({order_total_text:row.order_total_text,delivery_cost_text:row.delivery_cost_text})),
  available:null,complete:false,address_verified:false,stock_verified:false,selection_verified:false};
}
export function normalizeReview(store,row){
 if(!plain(row))return null;
 const review_id=str(row.review_id,128),body=str(row.text,2000);
 const rating=typeof row.rating==='number'&&Number.isFinite(row.rating)&&row.rating>=0&&row.rating<=5?row.rating:null;
 const image_urls=imageList(store,row.image_urls,4);
 if(!body&&!(row.text===null&&(
  ['ozon','ozon_fresh'].includes(store)&&review_id?.trim()&&Number.isInteger(rating)&&rating>=1||
  groceryReaderStores.includes(store)&&(image_urls.length||review_id?.trim()&&Number.isInteger(rating)&&rating>=1))))return null;
 return {review_id,text:body,rating,date_text:str(row.date_text,100),variant_text:str(row.variant_text,200),
  scope:'unknown',purchase_verified:false,image_urls};
}
export function supplementalResult(store,r,expected,kind,limit,reviewCollectionMax=150){
 if(!plain(r)||r.page_url!==expected)fail('PAGE_CHANGED');
 if(store==='ozon_fresh'&&r.fresh_channel_verified!==true)fail('FRESH_CHANNEL_UNVERIFIED');
 const common={...(store==='ozon_fresh'&&r.fresh_channel_verified===true?{fresh_channel_verified:true}:{}),store,source:'browser_dom',complete:false,address_verified:false,observed_at:new Date().toISOString()};
 if(kind==='reviews'){
  let product_url;try{product_url=productURL(store,r.product_url);}catch{fail('PAGE_CHANGED');}
  if(![150,500].includes(reviewCollectionMax)||!Array.isArray(r.reviews)||r.reviews.length>reviewCollectionMax)fail('REVIEWS_NOT_OBSERVED');
  const reviews=r.reviews.slice(0,Math.min(limit,reviewCollectionMax)).map(row=>normalizeReview(store,row)).filter(Boolean);
  if(!reviews.length)fail('REVIEWS_NOT_OBSERVED');
  return {...common,product_url,reviews,returned:reviews.length,scope:'loaded_reviews_variant_unknown',
   note:['ozon','ozon_fresh'].includes(store)?'Partial public review batches with bounded native tail scrolling. No full-history, exact-SKU, sort, purchase or zero-review claim.':'Only currently loaded review blocks. No full-history, exact-SKU, sort, pagination, purchase or zero-review claim.'};
 }
 if(kind==='delivery'){
  if(!plain(r.delivery)||!text(r.delivery.label,300))fail('DELIVERY_NOT_OBSERVED');
  const terms=deliveryTerms(store,r.delivery.terms);
  return {...common,delivery:{label:r.delivery.label,selection_state:r.delivery.selection_state==='not_selected'?'not_selected':'unknown',fulfillment_mode:'unknown',selection_evidence:null,source:'visible_delivery_label',terms,address_verified:false,selection_verified:false,courier_mode_verified:false,stock_verified:false},
   selection_verified:false,page_address_verified:false,mode:'unverified',scope:'visible_label_only',
   note:terms?'Visible header and storefront order terms only, not an SKU delivery quote or selected-address, availability or checkout guarantee. Tariff rows are not bound to a specific delivery option; order-total captions are not interpreted as thresholds. No address was changed.':'A visible header label is not an addressbook, courier selection, house, serviceability or stock verification. No address was changed.'};
 }
 if(kind==='filters'){
  if(!Array.isArray(r.filters)||r.filters.length>12)fail('FILTERS_NOT_OBSERVED');
  const filters=r.filters.slice(0,12).filter(g=>plain(g)&&text(g.label,100)&&Array.isArray(g.options)).map(g=>({
   label:g.label,options:g.options.slice(0,20).filter(o=>plain(o)&&text(o.label,200)&&typeof o.selected==='boolean').map(o=>({label:o.label,value:str(o.value,200),field:str(o.field,100),selected:o.selected})),
   complete:false,semantics:'unknown',apply_supported:false
  })).filter(g=>g.options.length);
  if(!filters.length)fail('FILTERS_NOT_OBSERVED');
  return {...common,filters,apply_supported:false,note:'Visible controls only. Native IDs/labels are observations, not an implemented filter-application contract. Hidden options and AND/OR semantics are unknown.'};
 }
 fail('INVALID_ARGUMENTS');
}
