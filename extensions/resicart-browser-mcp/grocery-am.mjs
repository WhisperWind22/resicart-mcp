// Injected as a function by chrome.scripting.executeScript; keep dependencies local.
export function readGroceryDetails({store,expectedURL,kind,limit}) {
 const page_url=location.href;
 if(page_url!==expectedURL)return {error:'PAGE_CHANGED'};
 const url=new URL(page_url),auchan=store==='auchan';
 const {origin,pathname}=url;
 if(!['details','images','reviews'].includes(kind)||!(auchan?
  ['https://www.auchan.ru','https://auchan.ru'].includes(origin)&&/^\/product\/[a-z\d-]+\/?$/i.test(pathname):
  store==='metro'&&origin==='https://online.metro-cc.ru'&&/^\/products\/[a-z\d-]+\/?$/i.test(pathname)))return {error:'WRONG_PAGE'};

 const clean=(s)=>s?.replace(/\s+/gu,' ').trim()||'';
 const shown=(el)=>{
  if(!el?.getClientRects().length)return false;
  for(let n=el;n;n=n.parentElement){
   if(n.matches('template,noscript,[hidden],[inert],[aria-hidden="true"],.swiper-slide-duplicate'))return false;
   const s=getComputedStyle(n);
   if(s.display==='none'||s.visibility==='hidden'||s.visibility==='collapse'||s.contentVisibility==='hidden'||s.opacity==='0')return false;
  }
  return true;
 };
 const all=(scope,selector)=>[...(scope?.querySelectorAll(selector)??[])].filter(shown);
 const one=(scope,selector)=>{
  const nodes=all(scope,selector);
  return nodes.length===1?nodes[0]:null;
 };
 const label=(el)=>shown(el)?clean(el.innerText):'';
 const challenge=/подозрительная активность|доступ ограничен|подтвердите,? что вы|проверка браузера|access denied|verify you are human|just a moment|captcha/i;
 if(challenge.test(document.title)||
    challenge.test(document.body?.innerText?.slice(0,600)??'')||
    all(document,'iframe[src*="captcha" i],iframe[src*="challenge" i],form[action*="captcha" i]').length)return {error:'CHALLENGE_REQUIRED'};

 const module=(key)=>`[class*="styles_${key}__"]`;
 const heading=one(document,auchan?`main form > section${module('productHeader')} h1#productName`:'.product-page-content > .product-page-content__wrapper h1.product-page-content__product-name');
 const root=heading?.closest(auchan?'form':'.product-page-content');
 const canonical=document.querySelector('link[rel="canonical"]');
 const owner=(href,path=pathname)=>{
  try{
   const link=new URL(href,page_url);
   return !link.username&&!link.password&&link.origin===origin&&link.pathname.replace(/\/$/,'')===path.replace(/\/$/,'');
  }catch{return false;}
 };
 if(canonical&&!owner(canonical.getAttribute('href')))return {error:'WRONG_PAGE'};
 if(!root||!label(heading))return {error:document.readyState==='complete'?'WRONG_PAGE':'CATALOG_NOT_READY'};
 const countLimit=(maximum)=>Number.isSafeInteger(limit)?Math.min(Math.max(limit,1),maximum):maximum;
 const decimal=(s)=>/^\d{1,6}(?:[.,]\d{1,6})?$/.test(s)?s.replace(',','.'):null;
 const score=(s)=>{
  const n=decimal(s);
  return n!==null&&Number(n)<=5?Number(n):null;
 };
 const count=(s)=>{
  const digits=s.replace(/ /g,'');
  return /^\d{1,12}$/.test(digits)?Number(digits):null;
 };
 const imageURL=(img)=>{
  const raw=img.getAttribute('src');
  if(!raw)return null;
  let candidate;
  try{candidate=new URL(raw,page_url);}catch{return null;}
  if(candidate.username||candidate.password||candidate.hash)return null;
  if(auchan){
   if(candidate.origin!==origin||candidate.search)return null;
   const original=/^\/f\/c\/insecure\/w:\d+\/fn:date\d+_\d+_\d+\/plain\/(https:\/\/www\.auchan\.ru\/files\/original\/\d+\/)$/.exec(candidate.pathname);
   return original?.[1]??(candidate.origin==='https://www.auchan.ru'&&/^\/files\/original\/\d+\/$/.test(candidate.pathname)?candidate.href:null);
  }
  if(candidate.origin!=='https://cdn.metro-cc.ru'||!/^\/ru\/ru_pim_\d+_\d+\.(?:png|jpe?g|webp)$/i.test(candidate.pathname))return null;
  for(const [key,value] of candidate.searchParams){
   if(key==='format'? !/^(?:jpe?g|png|webp)$/i.test(value):
    !['width','height','maxwidth','maxheight','quality'].includes(key)||!/^\d+$/.test(value))return null;
  }
  return candidate.origin+candidate.pathname;
 };
 const reviewSection=()=>{
  if(!auchan)return one(root,'.product-page-reviews');
  const section=one(root,`:scope > section${module('reviewsSection')}`);
  return label(one(section,`${module('reviewsSection_header')} > h4`))==='Отзывы о товаре'?section:null;
 };
 const ratingSummary=(section)=>{
  if(!section)return null;
  const value=auchan?score(label(one(section,module('reviewsContent_ratingValue')))):
   score(label(one(section,'.product-page-reviews__subtitle')).replace(/^Оценка\s+/u,''));
  if(value===null)return null;
  const raw=auchan?label(one(section,module('reviewsContent_hint'))):label(one(section,'.product-page-reviews__title-count'));
  const total=auchan?/^(\d[\d ]*)\s+отзыв(?:а|ов)?$/u.exec(raw)?.[1]:raw;
  return {value,count:count(total??''),source:'visible_dom'};
 };

 if(kind==='reviews'){
  const section=reviewSection(),reviews=[];
  if(!section)return {error:'REVIEWS_NOT_OBSERVED'};
  if(!auchan){
   const empty=one(section,'.product-page-reviews__empty:not(.with-rating-and-photos)');
   const total=label(one(section,'.product-page-reviews__title-count'));
   return /^У данного товара нет отзывов\./u.test(label(empty))&&(!total||count(total)===0)?
    {page_url,product_url:page_url,reviews}:{error:'REVIEWS_NOT_OBSERVED'};
  }
  const more=one(section,`a${module('reviewsContent_allReviewsButton')}`);
  if(more&&!owner(more.getAttribute('href'),`${pathname.replace(/\/$/,'')}/reviews`))return {error:'WRONG_PAGE'};
  const cardSelector=module('reviewCard'),seen=new Set(),maximum=countLimit(150);
  for(const card of all(section,`${module('reviewProductCarousel')} ${module('reviewProductCarousel_item')} > ${cardSelector}`)){
   if(card.parentElement.closest(cardSelector)||!/^productReview_\d{1,20}$/.test(card.id)||seen.has(card.id))continue;
   const stars=one(card,module('rating'));
   const icons=all(stars,':scope > span > svg[class*="styles_icon__"]');
   const filled=icons.filter(icon=>icon.matches('[class*="styles_icon__filled__"]')).length;
   const rating=icons.length===5&&filled?filled:null;
   // A collapsed comment may contain text beyond the visible excerpt; don't read through the mask.
   const text=label(one(card,`${module('reviewProductCarousel__offset')} ${module('collapse_content')}:not([class*="styles_collapse_content__collapsed__"])`));
   const date_text=label(one(card,module('reviewCardDate')));
   if(!text&&!date_text&&rating===null)continue;
   seen.add(card.id);
   reviews.push({review_id:card.id,text:text.slice(0,8000)||null,rating,date_text:date_text||null,variant_text:null,image_urls:[]});
   if(reviews.length>=maximum)break;
  }
  return reviews.length?{page_url,product_url:page_url,reviews}:{error:'REVIEWS_NOT_OBSERVED'};
 }

 const gallery=one(root,auchan?`:scope > section${module('productInfo')} .product-carousel`:'.product-page-content__photos .main-slider');
 const image_urls=[],seen=new Set(),maximum=countLimit(30);
 for(const img of all(gallery,auchan?`${module('mainSwiper_slide')} img${module('magnifierImage_img')}`:'.main-slider__slide .main-slider__slide-img img.app-image')){
  const image=imageURL(img);
  if(!image||seen.has(image))continue;
  seen.add(image);
  image_urls.push(image);
  if(image_urls.length>=maximum)break;
 }
 if(kind==='images')return {page_url,image_urls};

 let ingredients=null,nutrition=null;
 // Keep labels missing units or a serving basis separate from normalized amounts.
 const nutrition_labels=[];
 if(auchan){
  const panel=one(root,module('nutritionalValueCard_wrapper'));
  const basis=label(one(panel,':scope > p'));
  if(/^Пищевая ценность на \d+\s*(г|мл) продукта$/iu.test(basis)){
   for(const row of all(panel,`${module('nutritionalValueCard_values')} > ${module('nutritionalValueCard_value')}`)){
    const cells=all(row,':scope > span');
    const value=decimal(label(cells[0])),name=label(cells[1]);
    if(cells.length===2&&value!==null&&/^(белки|жиры|углеводы|калорийность)$/iu.test(name))nutrition_labels.push(`${name}: ${value}`);
   }
   if(nutrition_labels.length)nutrition_labels.unshift(basis);
  }
 }else{
  const panel=one(root,'.product-page-content__ingredients');
  if(label(one(panel,'.product-text-description__title'))==='Состав')
   ingredients=label(one(panel,'.product-text-description__content.is-opened .product-text-description__content-text')).slice(0,4000)||null;
  const attrs=one(root,'.product-page-content__attributes-full');
  // In this list only the energy row names a basis. The grams in other labels are not a basis.
  for(const row of all(attrs,'.product-attributes__list-item')){
   const name=label(one(row,'.product-attributes__list-item-name-text'));
   const value=decimal(label(one(row,'.product-attributes__list-item-value')));
   if(value!==null&&/^(Белки|Жиры|Углеводы), г$/iu.test(name))nutrition_labels.push(`${name}: ${value}`);
   const energy=/^Энергетическая ценность,\s*ккал\s*\/\s*(\d+\s*(?:г|мл))$/iu.exec(name);
   if(!energy)continue;
   if(value!==null){
    const next={basis:`на ${energy[1].replace(/(\d)(г|мл)$/u,'$1 $2')}`,energy_kcal:value};
    if(nutrition&&(nutrition.basis!==next.basis||nutrition.energy_kcal!==next.energy_kcal)){nutrition=null;break;}
    nutrition=next;
   }
  }
 }
 return {page_url,ingredients,nutrition,rating:ratingSummary(reviewSection()),image_urls,
  ...(nutrition_labels.length?{nutrition_labels:nutrition_labels.slice(0,5)}:{})};
}
