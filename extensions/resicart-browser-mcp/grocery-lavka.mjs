// Serialized by Chrome executeScript without module scope.
export function readGroceryDetails({store,expectedURL,expectedSKU,kind,limit}) {
  const page_url=location.href;
  if(page_url!==expectedURL)return {error:'PAGE_CHANGED'};
  const route=/^https:\/\/lavka\.yandex\.ru\/(?:supermarket\/)?good\/([A-Za-z0-9_-]+)\/?$/;
  const slug=route.exec(page_url)?.[1];
  if(store!=='lavka'||window.top!==window||!slug||!['details','images','reviews'].includes(kind))return {error:'WRONG_PAGE'};
  const visible=(node,decorativeThumb=false)=>{
    if(!node||!node.getClientRects().length||!node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})||
      node.closest('[hidden],[inert],template,aside,[role="dialog"],[data-testid="product-upsale"],[data-testid="product-card"]'))return false;
    const hidden=node.closest('[aria-hidden="true"]');
    // The gallery marks its painted thumbnail wrapper as decorative. Do not
    // relax this for reviews, modal-covered PDPs or nested hidden controls.
    return !hidden||decorativeThumb&&hidden===node.parentElement&&hidden.getAttribute('data-testid')==='product-thumb'&&
      !hidden.parentElement?.closest('[aria-hidden="true"]');
  };
  const one=(root,selector,accept=node=>visible(node))=>{
    const matches=[...(root?.querySelectorAll(selector)??[])].filter(accept);
    return matches.length===1?matches[0]:null;
  };
  const clean=value=>typeof value==='string'?value.replace(/[\s\x00-\x1f\x7f]+/gu,' ').trim():'';
  const text=(root,selector)=>clean(one(root,selector)?.innerText);
  if(/captcha|проверка браузера|вы не робот|доступ ограничен|just a moment|access denied/i.test(document.title)||
    [...document.querySelectorAll('iframe[src*="captcha" i],iframe[src*="challenge" i],form[action*="captcha" i],#challenge-form')].some(visible))return {error:'CHALLENGE_REQUIRED'};
  const unknown=()=>({error:document.readyState==='complete'?'WRONG_PAGE':'CATALOG_NOT_READY'});
  const pdp=one(document,'main[data-testid="good-page-desktop"]');
  const productScope='[itemscope]:is([itemtype="http://schema.org/Product"],[itemtype="https://schema.org/Product"])';
  const product=one(pdp,`:scope > ${productScope}`);
  const header=one(product,':scope > [data-testid="product-card-header"]');
  const name=text(header,'h1[data-testid="product-title"][itemprop="name"]');
  if(!name)return unknown();

  // The rendered title is under the PDP Product scope. Its structured Product
  // binds the merchant's 44-hex ID to the exact format, route slug and title.
  const sameRoute=value=>typeof value==='string'&&route.test(value)&&value.replace(/\/$/,'')===page_url.replace(/\/$/,'');
  const canonicals=document.querySelectorAll('link[rel="canonical"]');
  if(canonicals.length!==1||!sameRoute(canonicals[0].getAttribute('href')))return unknown();
  const skuPattern=/^[0-9a-f]{44}$/;
  const scripts=document.querySelectorAll('script[type="application/ld+json"]');
  let identity;
  for(const script of [...scripts].slice(0,8)){
    if(script.textContent.length>131072)continue;
    let data;
    try{data=JSON.parse(script.textContent);}catch{continue;}
    const graph=Array.isArray(data)?data:data?.['@graph'];
    if(!Array.isArray(graph))continue;
    for(const item of graph.slice(0,30)){
      if(item?.['@type']!=='Product'||!sameRoute(item.offers?.url))continue;
      if(identity||clean(item.name)!==name||typeof item['@id']!=='string'||!skuPattern.test(item['@id']))return unknown();
      identity=item['@id'];
    }
  }
  if(!identity||skuPattern.test(slug.toLowerCase())&&slug.toLowerCase()!==identity||
    expectedSKU!==undefined&&expectedSKU!==identity)return unknown();
  const result={page_url,sku:identity};
  const finish=data=>location.href===page_url?{...result,...data}:{error:'PAGE_CHANGED'};
  const max=kind==='reviews'?150:30;
  const cap=Number.isSafeInteger(limit)?Math.max(0,Math.min(max,limit)):max;

  const photo=value=>{
    // The renderer supplies the image ID and size. Only the observed WebP
    // negotiation flag may be dropped for the credentialless image fetcher.
    const m=/^(https:\/\/avatars\.mds\.yandex\.net\/get-grocery-goods\/\d{1,12}\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/500x500(?:-orig)?)(?:\?webp=true)?$/.exec(value??'');
    return m?.[1]??null;
  };
  const image=node=>node&&(photo(node.currentSrc)||photo(node.getAttribute('src')));
  const ratingValue=value=>{
    if(!/^[0-5](?:[.,]\d{1,6})?$/.test(value))return null;
    const n=Number(value.replace(',','.'));
    return n<=5?n:null;
  };
  const typed=(property,type)=>`[itemscope][itemprop~="${property}"]:is([itemtype="http://schema.org/${type}"],[itemtype="https://schema.org/${type}"])`;
  // Microdata properties belong to the nearest item, not the nearest Product
  // or Review of the right type. Other items (e.g. the author) must not leak.
  const ownedBy=(node,scope)=>node.parentElement?.closest('[itemscope]')===scope;
  const properties=(scope,selector,accept=node=>visible(node))=>[...(scope?.querySelectorAll(selector)??[])]
    .filter(node=>ownedBy(node,scope)&&accept(node));
  const scalars=(scope,selector)=>properties(scope,selector,node=>visible(node)&&
    !node.matches('[itemscope]')&&!node.querySelector('[itemscope]'));
  if(kind==='reviews'){
    const absent={error:'REVIEWS_NOT_OBSERVED'};
    const candidates=product.querySelectorAll(typed('review','Review'));
    if(!cap||candidates.length>150)return absent;
    const rows=[...candidates].filter(row=>visible(row)&&ownedBy(row,product));
    const idOf=row=>{
      const id=row.getAttribute('data-review-id')??'';
      return /^[\w-]{1,64}$/.test(id)?id:null;
    };
    // Check ambiguity across all loaded rows before applying the output limit.
    const ids=new Set(),duplicates=new Set();
    for(const row of rows){
      const id=idOf(row);
      if(id&&ids.has(id))duplicates.add(id);
      if(id)ids.add(id);
    }
    const reviews=[];
    for(const row of rows){
      const id=idOf(row);
      if(duplicates.has(id))continue;
      // An explicit target, including metadata, must agree with the implicit
      // Product owner. A different format is not the current document.
      const targets=properties(row,'[itemprop~="itemReviewed"]',()=>true);
      if(targets.length>1)continue;
      if(targets.length){
        const target=targets[0];
        const value=target.matches(productScope)?target.getAttribute('itemid'):
          target.tagName==='META'?target.getAttribute('content'):
          ['A','LINK'].includes(target.tagName)?target.getAttribute('href'):null;
        if(!sameRoute(value))continue;
      }
      const bodies=scalars(row,'[itemprop~="reviewBody"]');
      const scores=properties(row,typed('reviewRating','Rating'));
      const dates=scalars(row,'time[itemprop~="datePublished"]');
      if(bodies.length>1||scores.length>1||dates.length>1)continue;
      const values=scalars(scores[0],'[itemprop~="ratingValue"]');
      if(values.length>1)continue;
      const body=clean(bodies[0]?.innerText).slice(0,2000).toWellFormed()||null;
      const rating=ratingValue(clean(values[0]?.innerText));
      const date=dates[0]?.getAttribute('datetime')??'';
      const photos=new Set();
      for(const img of [...row.querySelectorAll('img[itemprop~="image"]')].slice(0,30)){
        if(!visible(img)||!ownedBy(img,row)||img.matches('[itemscope]'))continue;
        const url=image(img);
        if(url)photos.add(url);
        if(photos.size===4)break;
      }
      if(!body&&!photos.size&&!(id&&Number.isInteger(rating)&&rating>0))continue;
      reviews.push({review_id:id?`${identity}:${id}`:null,text:body,rating,
        date_text:/^\d{4}-\d{2}-\d{2}$/.test(date)?date:null,variant_text:null,image_urls:[...photos]});
      if(reviews.length===cap)break;
    }
    return reviews.length?finish({product_url:page_url,reviews}):absent;
  }

  const content=one(product,':scope > [data-testid="product-card-content"]');
  const gallery=one(content,'[data-testid="product-media-group"]');
  const rail=one(gallery,':scope > ul[data-testid="product-media-list"]');
  const photos=new Set();
  const galleryImage=(root,selector)=>image(one(root,selector,node=>visible(node,true)));
  const cover=galleryImage(gallery,'[data-testid="product-media-0"] img[data-testid="snippet-image"][itemprop="image"]');
  if(cap&&cover)photos.add(cover);
  if(rail)for(const thumb of rail.querySelectorAll(':scope > li button[data-testid="product-image-item"]')){
    if(photos.size>=cap)break;
    if(!visible(thumb))continue;
    const url=galleryImage(thumb,'img[data-testid="snippet-image"]');
    if(url)photos.add(url);
  }
  const image_urls=[...photos];
  if(kind==='images')return finish({image_urls});

  const info=one(content,':scope > [data-testid="product-info"]');
  const ingredientsBlock=one(info,'[data-testid="description-block"] > [data-testid="description-item-ingredientsLoc"] > div');
  const ingredients=text(ingredientsBlock,':scope > h3')==='Полный состав'?
    text(ingredientsBlock,':scope > p').slice(0,2000).toWellFormed()||null:null;
  const traits=one(info,'section[data-testid="traits-block"]');
  const bases={perPortion:/^(?:На упаковку|Всё блюдо|На весь объ[её]м)$/u,per100g:/^На 100 г$/u};
  const selected=[];
  for(const key of Object.keys(bases)){
    const label=one(traits,`label[data-testid="pfc-traits-button-${key}"]`);
    const radio=label?.control;
    if(radio?.type==='radio'&&radio.name===key&&label.contains(radio)&&radio.checked)selected.push([key,clean(label.innerText)]);
  }
  let nutrition=null;
  const [key,basis]=selected[0]??[];
  const list=one(traits,'dl[data-testid^="traits-list-"]');
  if(selected.length===1&&bases[key].test(basis)&&list?.getAttribute('data-testid')===`traits-list-${key}`){
    const fields={calories:['ккал','energy_kcal'],protein:['белки','protein_g'],fat:['жиры','fat_g'],carbohydrate:['углеводы','carbs_g']};
    const facts={};
    for(const [id,[label,field]] of Object.entries(fields)){
      const value=one(list,`:scope > div > dd[data-testid="trait-value-${id}"]`);
      const term=value?.previousElementSibling;
      const amount=clean(value?.innerText);
      if(term?.tagName==='DT'&&visible(term)&&clean(term.innerText)===label&&/^\d{1,6}(?:[.,]\d{1,6})?$/.test(amount))facts[field]=amount;
    }
    if(Object.keys(facts).length)nutrition={basis,...facts};
  }
  const aggregates=properties(product,typed('aggregateRating','AggregateRating'));
  const aggregate=aggregates.length===1?aggregates[0]:null;
  const values=scalars(aggregate,'[itemprop~="ratingValue"]');
  const value=values.length===1?ratingValue(clean(values[0].innerText)):null;
  const counts=scalars(aggregate,'[itemprop~="reviewCount"],[itemprop~="ratingCount"]');
  const countText=counts.length===1?clean(counts[0].innerText):'';
  const count=/^(?:\d+|\d{1,3}(?: \d{3})+)$/.test(countText)?Number(countText.replaceAll(' ','')):NaN;
  const rating=value===null?null:{value,count:Number.isSafeInteger(count)&&count<=1e9?count:null,source:'visible_dom'};
  return finish({ingredients,nutrition,rating,image_urls});
}
