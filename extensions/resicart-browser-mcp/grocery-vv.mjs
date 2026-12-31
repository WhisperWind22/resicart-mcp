// Both entry points are serialized independently by Chrome executeScript.
export function readGroceryDetails({store,expectedURL,kind,limit}) {
  const page_url=location.href;
  if(page_url!==expectedURL)return {error:'PAGE_CHANGED'};
  const product=page_url.match(/^https:\/\/vkusvill\.ru\/goods\/[a-z0-9-]+-(\d+)\/?$/);
  if(store!=='vkusvill'||window.top!==window||!product||!['details','images','reviews'].includes(kind))return {error:'WRONG_PAGE'};
  const visible=node=>node.getClientRects().length>0&&
    node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&
    !node.closest('[hidden],[inert],[aria-hidden="true"],template,aside,[role="dialog"],.ProductCard,.ProductCards');
  const one=(root,selector)=>{
    const matches=[...root.querySelectorAll(selector)].filter(visible);
    return matches.length===1?matches[0]:null;
  };
  const clean=value=>value.replace(/[\s\x00-\x1f\x7f]+/gu,' ').trim();
  const text=(root,selector)=>root?clean(one(root,selector)?.innerText??''):'';
  const challenge='iframe[src*="captcha" i], iframe[src*="challenge" i], form[action*="captcha" i], #challenge-form';
  if(/^\s*HTTP\s+403\s*$|captcha|проверка браузера|вы не робот|подтвердите,? что вы|доступ ограничен|just a moment|access denied/i.test(document.title)||
    [...document.querySelectorAll(challenge)].some(visible))return {error:'CHALLENGE_REQUIRED'};
  const pdp=one(document,'main > .ProductFull.js_product_detail');
  const hero=pdp&&one(pdp,':scope > .Product #js-product-detail');
  const owner=hero&&one(hero,':scope > .Product__col--content[data-id]');
  if(!owner||!text(owner,'h1.Product__title'))return {error:document.readyState==='complete'?'WRONG_PAGE':'CATALOG_NOT_READY'};
  const sku=product[1];
  if(owner.getAttribute('data-id')!==sku)return {error:'WRONG_PAGE'};

  const tabs=one(pdp,':scope > #product-detail-tabs.VV23_DetailProdPageInfoSection');
  const max=kind==='reviews'?150:30;
  const cap=Number.isSafeInteger(limit)?Math.max(0,Math.min(max,limit)):max;
  const ratingValue=value=>{
    if(!/^[1-5](?:[.,]\d+)?$/.test(value))return null;
    const number=Number(value.replace(',','.'));
    return number<=5?number:null;
  };
  if(kind==='reviews'){
    const panel=tabs&&one(tabs,'#vv23-detail-page-tabs-id-2');
    const source=panel&&one(panel,'#js-product-api-reviews.ReviewsApiCat4');
    const list=source?.getAttribute('data-pid')===sku&&one(source,'.ReviewsApiCat4List');
    const reviews=[],seen=new Set();
    if(list)for(const row of list.querySelectorAll(':scope > .ReviewsApiCat4ListItem.js-product-api-review')){
      if(reviews.length>=cap)break;
      if(!visible(row))continue;
      const body=text(row,':scope > .ReviewsApiCat4ListItemBody');
      if(!body)continue;
      const id=row.getAttribute('data-id');
      const review_id=/^[1-9]\d{0,19}$/.test(id??'')?`${sku}:${id}`:null;
      if(review_id&&seen.has(review_id))continue;
      if(review_id)seen.add(review_id);
      // The date line may also contain a customer-card hint; keep only the date.
      const date=text(row,':scope > .ReviewsApiCat4ListItemCardDate').split('·',1)[0].trim();
      reviews.push({review_id,text:body.slice(0,2000),rating:ratingValue(text(row,
        ':scope > .ReviewsApiCat4ListItemHeader .ReviewsApiCat4ListItemRate')),
      date_text:/^[0-3]?\d [а-яё]{3,8}\.? \d{4}$/iu.test(date)?date:null,variant_text:null,image_urls:[]});
    }
    return reviews.length?{page_url,product_url:page_url,reviews}:{error:'REVIEWS_NOT_OBSERVED'};
  }

  const gallery=one(hero,'.Product__gallery .ProductGallery .Slider__slider[data-id]');
  const image_urls=[];
  if(cap&&gallery?.getAttribute('data-id')===sku){
    const photos=new Map();
    const pattern=/^https:\/\/img\.vkusvill\.ru\/pim\/images\/site\/site_(Large|Big)WebP\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.webp$/;
    const media=(url,size)=>{
      const match=pattern.exec(url??'');
      return match?.[1]===size?match:null;
    };
    for(const frame of gallery.querySelectorAll('.ProductGallery__item:not(.swiper-slide-duplicate) .ProductGallery__image')){
      if(!visible(frame))continue;
      const img=one(frame,':scope > a > img, :scope > img');
      if(!img)continue;
      const anchor=one(frame,':scope > a[href]');
      const large=media(anchor?.getAttribute('href'),'Large');
      // A rendered or lazy BigWebP is separately present in this gallery; never
      // derive it by rewriting a LargeWebP URL or removing any parameters.
      const match=large??media(img.currentSrc||img.getAttribute('src'),'Big')??media(img.getAttribute('data-src'),'Big');
      if(match&&(large||!photos.has(match[2])))photos.set(match[2],match[0]);
    }
    for(const url of photos.values()){
      image_urls.push(url);
      if(image_urls.length===cap)break;
    }
  }
  if(kind==='images')return {page_url,image_urls};

  const about=tabs&&one(tabs,'#vv23-detail-page-tabs-id-1');
  const ingredients=text(about,'.Product__composition .Product__text--composition ._sostav').slice(0,2000)||null;
  const energy=about&&one(about,'.VV23_DetailProdPageAccordion__EnergyWrap');
  let nutrition=null;
  const basis=text(energy,':scope > h4').match(/^Пищевая ценность (на (?:\d+(?:[.,]\d+)? (?:г|грамм|мл|миллилитров)|порцию))$/iu)?.[1];
  if(basis){
    const labels=new Map([['ккал','energy_kcal'],['белки, г','protein_g'],['жиры, г','fat_g'],['углеводы, г','carbs_g']]);
    const values=new Map();
    for(const row of energy.querySelectorAll('.VV23_DetailProdPageAccordion__EnergyItem')){
      if(!visible(row))continue;
      const field=labels.get(text(row,':scope > .VV23_DetailProdPageAccordion__EnergyDesc').toLowerCase());
      const value=text(row,':scope > .VV23_DetailProdPageAccordion__EnergyValue');
      if(field)values.set(field,!values.has(field)&&/^\d+(?:[.,]\d+)?$/.test(value)?value.replace(',','.'):null);
    }
    const known=[...values].filter(([,value])=>value!==null);
    if(known.length)nutrition={basis,...Object.fromEntries(known)};
  }
  const value=ratingValue(text(hero,'.Product__rating .Rating__text'));
  const reviewsButton=tabs&&one(tabs,'button.VV23_DetailProdPageInfoTabs__HeaderToggler.js-product-load-api-reviews[data-id="vv23-detail-page-tabs-id-2"], #vv23-detail-page-tabs-id-2 button.VV23_DetailProdPageAccordion__HeaderToggler.js-product-load-api-reviews');
  const countText=text(reviewsButton,'.js-product-toggler-counter');
  const count=/^(?:\d+|\d{1,3}(?: \d{3})+)$/.test(countText)?Number(countText.replaceAll(' ','')):NaN;
  const rating=value===null?null:{value,count:Number.isSafeInteger(count)?count:null,source:'visible_dom'};
  return {page_url,ingredients,nutrition,rating,image_urls};
}

export function revealGroceryReviews({store,expectedURL}) {
  const result={opened:false};
  if(store!=='vkusvill'||location.href!==expectedURL||window.top!==window)return result;
  const product=expectedURL.match(/^https:\/\/vkusvill\.ru\/goods\/[a-z0-9-]+-(\d+)\/?$/);
  if(!product)return result;
  const visible=node=>node.getClientRects().length>0&&
    node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&
    !node.closest('[hidden],[inert],[aria-hidden="true"],template,aside,[role="dialog"],.ProductCard,.ProductCards');
  const one=(root,selector)=>{
    const matches=[...root.querySelectorAll(selector)].filter(visible);
    return matches.length===1?matches[0]:null;
  };
  const challenge='iframe[src*="captcha" i], iframe[src*="challenge" i], form[action*="captcha" i], #challenge-form';
  if(/^\s*HTTP\s+403\s*$|captcha|проверка браузера|вы не робот|подтвердите,? что вы|доступ ограничен|just a moment|access denied/i.test(document.title)||
    [...document.querySelectorAll(challenge)].some(visible))return result;
  const pdp=one(document,'main > .ProductFull.js_product_detail');
  const hero=pdp&&one(pdp,':scope > .Product #js-product-detail');
  const owner=hero&&one(hero,':scope > .Product__col--content[data-id]');
  if(owner?.getAttribute('data-id')!==product[1]||!one(owner,'h1.Product__title')?.innerText.trim())return result;
  const tabs=one(pdp,':scope > #product-detail-tabs.VV23_DetailProdPageInfoSection');
  if(!tabs)return result;
  const panels=tabs.querySelectorAll('#vv23-detail-page-tabs-id-2 #js-product-api-reviews.ReviewsApiCat4');
  if(panels.length!==1||panels[0].getAttribute('data-pid')!==product[1]||visible(panels[0]))return result;
  const button=one(tabs,'button.VV23_DetailProdPageInfoTabs__HeaderToggler.js-product-load-api-reviews[data-id="vv23-detail-page-tabs-id-2"], #vv23-detail-page-tabs-id-2 button.VV23_DetailProdPageAccordion__HeaderToggler.js-product-load-api-reviews');
  if(!button||button.type!=='button'||button.disabled||button.form||
    button.closest('._active, .VV23_DetailProdPageAccordion._opened')||
    one(button,'.js-vv23-detail-prod-tabs__toggler-title')?.innerText.trim()!=='Отзывы')return result;
  button.click();
  return {opened:true};
}
