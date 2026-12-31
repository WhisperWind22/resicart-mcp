import {STORES} from './schema.mjs';
import {readPage} from './page-reader.mjs';

// Chrome serializes the function and JSON arguments separately. Selectors and
// routes come only from the installed extension, never from a tool argument.
export function pageScript(args){
 const entry=STORES[args.store];
 if(!entry.catalog)return {func:readPage,args:[args]};
 const {hosts,product,catalog,card,name,price,pdpPrice,pdpName}=entry;
 return {func:readCatalogPage,args:[args,{hosts,product:product.source,catalog:catalog.source,card,name,price,pdpPrice:pdpPrice??null,pdpName:pdpName??'h1'}]};
}

function readCatalogPage({expectedURL,store,kind,limit},spec){
 if(location.href!==expectedURL)return {error:'PAGE_CHANGED'};
 const page=new URL(location.href);
 const allowed=u=>u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&!u.hash&&spec.hosts.includes(u.hostname);
 const product=new RegExp(spec.product);
 const canonical=value=>{
  try{
   const u=new URL(value,location.href);
   if(!allowed(u)||u.pathname.length>600||!product.test(decodeURI(u.pathname)))return null;
   u.search='';return u.href;
  }catch{return null;}
 };
 if(!allowed(page)||!(kind==='product'?canonical(page.href):kind==='catalog'&&new RegExp(spec.catalog).test(page.pathname)))return {error:'WRONG_PAGE'};
 const visible=el=>el.getClientRects().length>0&&getComputedStyle(el).visibility==='visible'&&!el.closest('[hidden],[aria-hidden="true"],template');
 // Some stores serve an HTTP 403 document at the requested catalog URL.
 // Do not return the diagnostic body (it may contain the IP and request ID).
 if(/^\s*HTTP\s+403\s*$|captcha|проверка браузера|вы не робот|доступ ограничен|access denied|just a moment/i.test(document.title)||
  [...document.querySelectorAll('iframe[src*="captcha"],form[action*="captcha"]')].some(visible))return {error:'CHALLENGE_REQUIRED'};
 const clean=(s,max=300)=>{
  const value=s?.replace(/[\s\x00-\x1f\x7f]+/gu,' ').trim()??'';
  return value.length<=max?value:'';
 };
 const excluded='nav,footer,aside,[role="dialog"],[data-testid*="recommend" i],[class*="recommend" i],[class*="recently-viewed" i]';
 const nodes=(root,selector)=>{
  const found=root.querySelectorAll(selector);
  return found.length>64?[]:[...found].filter(el=>visible(el)&&!el.closest(excluded));
 };
 // Lenta renders rubles and kopecks as separate blocks. Never join an
 // unlabeled accent price or treat a struck previous price as the retail one.
 function lentaPrice(el){
  const block=el.closest(kind==='product'?'lu-detail-card-price-block':'lu-product-card-footer');
  if(!block)return null;
  const labels=nodes(block,kind==='product'?'.card-label':'.product-with-card');
  if(labels.length!==1||clean(labels[0].innerText)!=='С Картой №1')return null;
  const parts=nodes(el,'.view-price-main');
  if(parts.length!==1||parts[0].children.length!==3)return null;
  const [rub,kop,symbol]=parts[0].children;
  if(!rub.matches('.view-price-rubles')||!kop.matches('.view-price-kopecks')||!symbol.matches('.view-price-currency')||
    !visible(rub)||!visible(kop)||!visible(symbol)||clean(symbol.innerText)!=='₽')return null;
  const whole=clean(rub.innerText),fraction=clean(kop.innerText);
  if(!/^(?:\d{1,7}|\d{1,3}(?: \d{3}){1,2})$/.test(whole)||!/^\d{2}$/.test(fraction)||
    clean(el.innerText).replaceAll(' ','')!==whole.replaceAll(' ','')+fraction+'₽')return null;
  return `${whole},${fraction} ₽ С Картой №1`;
 }
 function priceText(root,selector,productRoot=null){
  const values=new Set();
  for(const el of nodes(root,selector)){
   if(el.closest('del,s,strike')||el.querySelector('del,s,strike'))continue;
   if(kind==='product'){
    const card=el.closest(spec.card);
    if(card&&card!==productRoot||productRoot&&el.closest('[itemtype$="/Product"]')!==productRoot)continue;
   }
   let struck=false;
   for(let p=el;p;p=p.parentElement){
    if(getComputedStyle(p).textDecorationLine.includes('line-through')){struck=true;break;}
    if(p===root)break;
   }
   if(struck)continue;
   let text=clean(el.innerText,180).replace(/(\d)\s*([.,])\s*(\d{2})(?=\s|₽|$)/gu,'$1$2$3');
   if(store==='lenta'){
    text=lentaPrice(el);
    if(!text)return null;
   }
   if(store==='metro'){
    if(el.querySelector('.currency-symbol.ruble-PT'))text=text.replace(/ д$/u,' ₽');
    const units=nodes(el.parentElement,'.product-price__unit');
    if(units.length!==1)return null;
    const unit=clean(units[0].innerText);
    if(!unit)return null;
    if(!/^\/\s*шт\.?$/iu.test(unit))text+=' '+unit;
   }
   if(store==='vkusvill'){
    text=text.replace(/^(.*₽)\s*\/шт\.?$/iu,'$1');
    // Loyalty and online-only terms sit beside the price, not inside its label.
    const block=kind==='product'?el.closest('.Product__headPrice'):root;
    const notices=nodes(block,'.ProductCard__notice');
    if(notices.length){
     const notice=clean(notices[0].innerText,120);
     if(notices.length!==1||!notice||!text||text.length+1+notice.length>180)return null;
     text+=' '+notice;
    }
   }
   if(store==='eapteka')text=text.replace(/^Цена (?=\d)/u,'');
   if(!text||!/[0-9]/u.test(text))continue;
   // Do not invent a currency for bare numbers, infer discounts or split ranges.
   values.add(text);
  }
  return values.size===1?values.values().next().value:null;
 }
 const items=[],seen=new Set();
 function storefront(root){
  const pdp=kind==='product';
  const selector=store==='vkusvill'?(pdp?'.Product__headWeightQ .ProductLkRest':'.ProductCard__Rest'):
   !pdp?null:store==='lenta'?'lu-availability-product-detail .count':
   store==='auchan'?'[class*="styles_productInfo_addToCartQtyInStock__"] [class*="styles_qtyInStock_text__"]':
   store==='metro'?'.product-page-prices-and-buttons__store-availability .product-availability-status.gf-modified':null;
  const labels=selector?new Set(nodes(root,selector).map(el=>clean(el.innerText,80))):null;
  const label=labels?.size===1?labels.values().next().value:'';
  const count=label.match(/^В наличии ([1-9]\d{0,5}) шт\.?$/iu);
  const stock=count?'count':/^(В наличии: много|Товара много)$/iu.test(label)?'many':
   /^(?:Нет в наличии|В наличии 0 шт\.?)$/iu.test(label)?'unavailable':null;
  const needsAddress=pdp&&store==='auchan'&&nodes(root,'[class*="styles_specifyDeliveryAddressAlert_text__"]')
   .some(el=>/укажите (?:ваш )?адрес/iu.test(clean(el.innerText)));
  return stock||needsAddress?{storefront:{stock,units:count?Number(count[1]):null,needs_address:needsAddress}}:{};
 }
 function add(url,name,price,root){
  if(!name||!url||seen.has(url))return;
  if(store==='vkusvill')name=clean(name.replace(/&nbsp;/gi,' '));
  if(!name)return;
  const brands=kind==='catalog'?nodes(root,'[itemprop="brand"],[data-testid="product-brand"]'):[];
  const brand=brands.length===1?clean(brands[0].innerText,100):'';
  seen.add(url);items.push({url,name,...(brand?{brand}:{}),...storefront(root),price_text:price,price_source:price?'visible_dom':null,
   price_candidates:price?[{text:price,source:'visible_dom'}]:[]});
 }
 if(kind==='product'){
  const headings=nodes(document,spec.pdpName).filter(el=>clean(el.innerText));
  const names=new Set(headings.map(el=>clean(el.innerText)));
  if(names.size===1){
   const name=names.values().next().value;
   if(/^(войти|войдите|авторизация|вход в|sign in|log in)/iu.test(name))return {error:'LOGIN_REQUIRED'};
   if(/^(?:404|товар не найден|страница не найдена|ошибка|доступ ограничен)/iu.test(name))return {error:'WRONG_PAGE'};
   // A generic heading on an error or sign-in page is not product evidence.
   // Microdata fallback must belong to the product containing this heading.
   const root=headings[0].closest('[itemtype$="/Product"]');
   const price=spec.pdpPrice?priceText(document,spec.pdpPrice):
    root&&priceText(root,'[itemprop="offers"] [itemprop="price"]',root);
   if(price||root&&headings[0].matches('[itemprop="name"]'))add(canonical(page.href),name,price,document);
  }
 }else{
  const cards=document.querySelectorAll(spec.card);
  for(let i=0;i<Math.min(cards.length,500)&&items.length<limit;i++){
   const card=cards[i];if(!visible(card)||card.closest(excluded))continue;
   const links=card.querySelectorAll('a[href]');if(links.length>32)continue;
   const urls=new Set();
   if(card.matches('a[href]'))urls.add(canonical(card.href));
   for(const link of links)urls.add(canonical(link.href));
   urls.delete(null);if(urls.size!==1)continue;
   const url=urls.values().next().value;if(seen.has(url))continue;
   const names=nodes(card,spec.name);
   if(card.matches(spec.name))names.unshift(card);
   const labels=new Set(names.map(el=>{
    const title=clean(el.getAttribute('title'));
    if(store==='vkusvill'){
     // The title attribute may omit the count, while innerText often repeats it.
     const parts=nodes(el,':scope > .js-product-v-tizer__title-text');
     const weights=nodes(el,':scope > .ProductCard__linkWeight');
     if(parts.length===1&&weights.length===1){
      const name=clean(parts[0].innerText),pack=clean(weights[0].innerText,50);
      if(name&&pack&&clean(el.innerText)===`${name}, ${pack}`)
       return name===pack||name.endsWith(' '+pack)?name:clean(`${name}, ${pack}`);
     }
    }
    return title||clean(el.innerText);
   }).filter(Boolean));
   if(!labels.size){
    for(const el of nodes(card,'img[alt]')){
     const alt=clean(el.getAttribute('alt'));if(alt)labels.add(alt);
    }
   }
   if(labels.size!==1)continue;
   add(url,labels.values().next().value,priceText(card,spec.price),card);
  }
 }
 // Only the native demand notice, never a coupon, hidden template or checkout.
 function demandNotice(){
  const prompt=nodes(document,'button.HeaderATDToggler__Link._no_delivery > .HeaderATDToggler__Text');
  if(prompt.length===1&&clean(prompt[0].innerText)==='Выберите способ и время доставки')
   return {status:'delivery_selection_required'};
  const panels=document.querySelectorAll('.VV_Demand20PopInfo > .VV_Demand20PopInfo__Main');
  if(panels.length!==1||!visible(panels[0]))return;
  const result={status:'demand_notice'};
  for(const [key,selector,title] of [
   ['minimum_text','.js-demand20-descr-sum-text','Минимальная сумма заказа'],
   ['delivery_text','.js-demand20-descr-delivery-price','Доставка']
  ]){
   const values=panels[0].querySelectorAll('.VV_Demand20PopInfo__Min > .VV_Demand20PopInfo__MinDesc'+selector);
   if(values.length!==1||!visible(values[0]))continue;
   const headings=values[0].parentElement.querySelectorAll(':scope > .VV_Demand20PopInfo__MinTitle');
   if(headings.length!==1||!visible(headings[0])||clean(headings[0].innerText)!==title)continue;
   const caption=clean(values[0].innerText,48);
   if(/^(?:(?:от )?\d+(?: \d{3})*(?:[.,]\d{1,2})? ?₽|бесплатно)$/iu.test(caption))result[key]=caption;
  }
  if(result.minimum_text||result.delivery_text)return result;
 }
 const delivery_hint=store==='vkusvill'&&kind==='catalog'&&demandNotice();
 if(location.href!==expectedURL)return {error:'PAGE_CHANGED'};
 return items.length?{page_url:expectedURL,items,...(delivery_hint?{delivery_hint}:{}),complete:false,address_verified:false}:{error:'CATALOG_NOT_READY'};
}
