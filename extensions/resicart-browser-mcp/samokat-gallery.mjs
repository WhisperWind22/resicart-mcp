// Only the observed full-size PDP rendition, not catalog thumbnails or guessed originals.
export function publicSamokatImageURL(value){
 return typeof value==='string'&&/^https:\/\/damcdn\.samokat\.ru\/dam-storage-ext-env-prod\/\d{4}\/(?:0[1-9]|1[0-2])\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\?resolution=1000x1000$/.test(value)?value:null;
}

// Chrome executeScript serializes this function without its module scope.
export function readSamokatGallery({store,expectedURL,kind,limit=30}){
 const page_url=location.href;
 if(page_url!==expectedURL)return {error:'PAGE_CHANGED'};
 if(store!=='samokat'||kind!=='images'||window.top!==window)return {error:'WRONG_PAGE'};
 if(/^https:\/\/samokat\.ru\/(?:xpvnsulc|captcha|challenge|showcaptcha|checkcaptcha)(?:[/?#]|$)/i.test(page_url))return {error:'CHALLENGE_REQUIRED'};
 const route=/^https:\/\/samokat\.ru\/product\/[a-z0-9][a-z0-9_-]{0,199}\/?$/;
 if(!route.test(page_url))return {error:'WRONG_PAGE'};
 if(!Number.isSafeInteger(limit)||limit<1)return {error:'INVALID_ARGUMENTS'};
 const cap=Math.min(limit,30);
 const canonical=document.querySelectorAll('link[rel="canonical"]');
 const href=canonical.length===1?canonical[0].getAttribute('href'):null;
 const notReady={error:'CATALOG_NOT_READY'};
 if(!href||!route.test(href)||href.replace(/\/$/,'')!==page_url.replace(/\/$/,''))return notReady;

 const visible=node=>node&&node.getClientRects().length>0&&node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&
  !node.closest('[hidden],[inert],[aria-hidden="true"],aside,[data-testid="recommendations"],[class*="RelatedProductList_"],[class*="ProductCard_"]');
 const only=(root,selector)=>{
  const matches=root.querySelectorAll(selector);
  return matches.length===1&&visible(matches[0])?matches[0]:null;
 };
 const drawer=only(document,'[class*="ProductDetailsDrawer_root__"]');
 const container=drawer&&only(drawer,':scope > [class*="ProductDetailsDrawer_container__"]');
 const content=container&&only(container,':scope > [class*="ProductDetailsDrawer_content__"]');
 const title=content&&only(content,':scope > [class*="ProductTitle_root__"] > h1');
 const header=container&&only(container,':scope > [class*="ProductDetailsDrawer_header__"]');
 const media=header&&only(header,':scope > [class*="ProductMedia_root__"]');
 const rail=media&&only(media,':scope > [class*="ProductMedia_slider__"] > .swiper-wrapper');
 if(!title?.innerText.trim()||!rail)return notReady;

 // Keep this literal in sync with publicSamokatImageURL above. The background
 // must validate the URLs again before recording or fetching them.
 const imagePattern=/^https:\/\/damcdn\.samokat\.ru\/dam-storage-ext-env-prod\/\d{4}\/(?:0[1-9]|1[0-2])\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\?resolution=1000x1000$/;
 const urls=new Set();
 for(const img of rail.querySelectorAll(':scope > .swiper-slide > [class*="ProductMedia_imageContainer__"] > img[class*="ProductMedia_image__"]')){
  const src=img.getAttribute('src');
  if(!src||img.currentSrc!==src||!imagePattern.test(src)||!visible(img)||!img.complete||img.naturalWidth<=0||img.naturalHeight<=0)continue;
  urls.add(src);
  if(urls.size===cap)break;
 }
 return {page_url,image_urls:[...urls]};
}
