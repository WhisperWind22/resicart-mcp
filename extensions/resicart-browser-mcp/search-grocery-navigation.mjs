import {fail,text} from './schema.mjs';
import {lavkaFormat,lavkaSearchFormat} from './browser-observations.mjs';

export const groceryScrollStore=id=>id==='ozon_fresh'||id==='lavka';

export function grocerySearchProof(id,result,query,format){
 if(!query||result.search_query!==query)fail('SEARCH_QUERY_UNVERIFIED');
 if(id==='lavka'){
  const signature=result.catalog_signature;
  if(typeof signature!=='string'||!signature||signature.length>500000)fail('LAVKA_FORMAT_UNVERIFIED');
  if(lavkaSearchFormat(result,format)!==format)fail('LAVKA_FORMAT_UNVERIFIED');
 }else if(result.fresh_channel_verified!==true)fail('FRESH_CHANNEL_UNVERIFIED');
}
 
export function groceryNavigationTail(id,result,items,identities){
 const tail=result?.search_navigation?.tail_sku;
 if(!text(tail,100)||tail!==identities.at(-1)||!text(result.search_query,200))return null;
 if(id==='ozon_fresh')return result.fresh_channel_verified===true&&/^\d+$/.test(tail)&&items.at(-1)?.fresh_offer?.sku===tail?tail:null;
 const format=lavkaFormat(result.lavka_format);
 if(!format)return null;
 grocerySearchProof(id,result,result.search_query,format);
 return tail;
}
 
export function grocerySearchAction(store,snapshot,tail){
 if(!snapshot.documentId)fail('SEARCH_CURSOR_EXPIRED');
 return {func:scrollGrocerySearch,args:[{store,expectedURL:snapshot.documentURL,expectedQuery:snapshot.query,
  expectedFormat:snapshot.lavkaMetadata?.lavka_format,expectedTailSKU:tail}]};
}

export function preservesSearchOrder(previous,current){
 let n=0;
 for(const id of current)if(id===previous[n])n++;
 return n===previous.length;
}

// Chrome serializes this function without module scope. No clicks, fetch,
// arbitrary selectors or inferred pagination URLs, even on an empty result.
export function scrollGrocerySearch({store,expectedURL,expectedQuery,expectedFormat,expectedTailSKU}){
 const ack=(attempted,outcome,error,refusal)=>({page_url:location.href,attempted,outcome,...(error?{error}:{}),...(refusal?{refusal}:{})});
 const refuse=(error,refusal)=>ack(false,'not_ready',error,refusal);
 if(location.href!==expectedURL)return refuse('PAGE_CHANGED','url_changed');
 const fresh=store==='ozon_fresh',page=new URL(location.href);
 const freshHosts=['www.ozon.ru','ozon.ru'];
 if(page.protocol!=='https:'||page.username||page.password||page.port||page.hash||
  !(fresh?freshHosts.includes(page.hostname):store==='lavka'&&page.hostname==='lavka.yandex.ru'))return refuse('WRONG_PAGE');
 if(typeof expectedQuery!=='string'||!expectedQuery.trim()||expectedQuery.length>200||/[\x00-\x1f\x7f]/.test(expectedQuery))return refuse('SEARCH_QUERY_UNVERIFIED');
 const visible=node=>!!node?.getClientRects().length&&!node.closest('[hidden],[inert],[aria-hidden="true"]')&&getComputedStyle(node).visibility==='visible';
 const outsideCommerce=node=>!node.closest('aside,nav,footer,[role="dialog"],dialog,[data-testid="cart"],[data-testid="mini-cart"],[data-testid="checkout"],[data-testid="recommendations"]');
 if(/captcha|подозрительная активность|доступ ограничен|подтвердите,? что вы|проверка браузера|access denied|verify you are human/i.test(document.title+' '+(document.body?.innerText??'').slice(0,1000))||
  [...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]')].some(visible))return refuse('CHALLENGE_REQUIRED');
 if([...document.querySelectorAll('input[type="password"]')].some(visible))return refuse('LOGIN_REQUIRED');
 if(document.visibilityState!=='visible'||document.readyState!=='complete'||[...document.querySelectorAll('[role="dialog"],dialog[open]')].some(visible))return refuse('CATALOG_NOT_READY');
 const exactParam=(url,key,value)=>url.searchParams.getAll(key).length===1&&url.searchParams.get(key)===value;
 const parse=value=>{try{return new URL(value,expectedURL);}catch{return null;}};
 const safe=url=>url?.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.hash;
 let tail;
 if(fresh){
  const route=/^\/category\/(?:supermarket-[a-zA-Z0-9_-]+|hleb-94622000)\/?$/.test(page.pathname)||
   page.searchParams.get('deny_category_prediction')==='true'&&(
    page.searchParams.get('category_was_predicted')==='true'&&page.pathname==='/category/frukty-i-yagody-92012000/'||
    page.searchParams.get('brand_was_predicted')==='true'&&/^\/category\/supermarket-25000\/[a-z0-9][a-z0-9-]*-[0-9]+\/$/.test(page.pathname));
  if(!route||!exactParam(page,'miniapp','supermarket')||!/^\d{1,100}$/.test(expectedTailSKU))return refuse('FRESH_CHANNEL_UNVERIFIED');
  if(!exactParam(page,'text',expectedQuery))return refuse('SEARCH_QUERY_UNVERIFIED');
  const roots=document.querySelectorAll('#paginator[data-widget="infiniteVirtualPaginator"] #contentScrollPaginator');
  if(roots.length!==1||!visible(roots[0])||!outsideCommerce(roots[0]))return refuse('CATALOG_NOT_READY');
  const cards=roots[0].querySelectorAll('.tile-root[data-index]');
  if(cards.length>500)return refuse('SEARCH_BUFFER_LIMIT');
  tail=cards[cards.length-1];
  if(!visible(tail)||!outsideCommerce(tail)||!tail.closest('[data-widget="tileGridDesktop"]'))return refuse('CATALOG_NOT_READY');
  // Require the whole tail card to identify one Fresh SKU, not one Fresh link
  // among unrelated products or a marketplace-only tile with the same SKU.
  const sku=url=>{
   if(!safe(url)||!freshHosts.includes(url.hostname))return null;
   try{return /^\/product\/[a-zA-Zа-яА-ЯёЁ0-9-]*?(\d+)\/?$/.exec(decodeURI(url.pathname))?.[1]??null;}catch{return null;}
  };
  const links=tail.querySelectorAll('a[href]');
  if(links.length>30)return refuse('SEARCH_BUFFER_LIMIT');
  let tailSKU;
  for(const link of links){
   const url=parse(link.getAttribute('href')??link.href),id=sku(url);
   if(id===null)continue;
   if(!exactParam(url,'miniapp','supermarket')||tailSKU&&tailSKU!==id)return refuse('FRESH_OFFER_UNVERIFIED');
   tailSKU=id;
  }
  if(!tailSKU)return refuse('FRESH_OFFER_UNVERIFIED');
  let bytes=0;
  const state=node=>{
   const raw=node.getAttribute('data-state');bytes+=raw?.length??0;
   if(typeof raw!=='string'||raw.length>524288||bytes>2097152)throw Error();
   return JSON.parse(raw);
  };
  try{
   const bars=document.querySelectorAll('[id^="state-searchBarDesktop-"][data-state]');
   if(bars.length!==1)return refuse('FRESH_CHANNEL_UNVERIFIED');
   const bar=state(bars[0]);
   if(bar?.context?.contextTitle?.toLowerCase()!=='ozon fresh'||bar.context.link!=='/category/supermarket-25000/?miniapp=supermarket&text={value}')return refuse('FRESH_CHANNEL_UNVERIFIED');
   if(bar.text!==expectedQuery)return refuse('SEARCH_QUERY_UNVERIFIED');
   const grids=document.querySelectorAll('[id^="state-tileGridDesktop-"][data-state]');
   if(!grids.length||grids.length>20)return refuse('FRESH_OFFER_UNVERIFIED');
   let offerSignature;
   for(const grid of grids){
    const items=state(grid)?.items;
    if(!Array.isArray(items)||items.length>500)return refuse('FRESH_OFFER_UNVERIFIED');
    for(const item of items){
     if(String(item?.sku)!==tailSKU)continue;
     if(typeof item.sku!=='string'&&!Number.isSafeInteger(item.sku))return refuse('FRESH_OFFER_UNVERIFIED');
     for(const button of [item.multiButton?.ozonButton,item.multiButton?.expressButton]){
      const body=button?.addToCart,common=body?.actionButton?.common;
      if(common?.testInfo?.automatizationId!=='freshAddToCart')continue;
      const url=parse(item.action?.link),action=common.action,params=action?.params;
      const capacity=body.quantityButton?.maxItems,schema=String(params?.selectedDeliverySchema);
      if(button.type!=='addToCart'||body.theme?.styleWrapper?.style!=='DEFAULT_FRESH'||sku(url)!==tailSKU||!exactParam(url,'miniapp','supermarket')||
       String(body.skuId)!==tailSKU||action.id!=='addToCart'||String(params?.id)!==tailSKU||!/^\d{1,100}$/.test(schema)||!Number.isSafeInteger(capacity)||capacity<0)return refuse('FRESH_OFFER_UNVERIFIED');
      if(!capacity)continue;
      const signature=schema+':'+capacity;
      if(offerSignature&&offerSignature!==signature)return refuse('FRESH_OFFER_UNVERIFIED');
      offerSignature=signature;
     }
    }
   }
   if(!offerSignature)return refuse('FRESH_OFFER_UNVERIFIED');
  }catch{return refuse('FRESH_OFFER_UNVERIFIED');}
  if(tailSKU!==expectedTailSKU)return refuse('PAGE_CHANGED','tail_changed');
 }else{
  if(!(page.pathname==='/'&&!page.search||/^\/search\/?$/.test(page.pathname)&&page.searchParams.size===1&&exactParam(page,'text',expectedQuery)))return refuse('SEARCH_QUERY_UNVERIFIED');
  if(!['nearby','large'].includes(expectedFormat))return refuse('LAVKA_FORMAT_UNVERIFIED');
  const inputs=[...document.querySelectorAll('input[type="search"],input[role="searchbox"],input[placeholder*="Поиск"],input[placeholder*="Найти"]')].filter(visible);
  if(inputs.length!==1||!outsideCommerce(inputs[0])||inputs[0].value!==expectedQuery)return refuse('SEARCH_QUERY_UNVERIFIED');
  const switchers=[...document.querySelectorAll('header[data-testid="headerArea"] [data-testid="depot-switcher"]')].filter(visible);
  if(switchers.length!==1||!outsideCommerce(switchers[0])||switchers[0].closest('form'))return refuse('LAVKA_FORMAT_UNVERIFIED');
  function option(id,title){
   const labels=switchers[0].querySelectorAll(`label[data-testid="segmented-control-option-${id}"]`);
   const label=labels[0],radio=label?.control;
   return labels.length===1&&visible(label)&&label.innerText?.trim().replace(/\s+/g,' ').toLowerCase()===title&&
    radio?.type==='radio'&&label.contains(radio)&&!!radio.name&&!radio.form?radio:null;
  }
  const nearby=option('regular','лавка у дома'),large=option('supermarket','большая лавка');
  if(!nearby||!large||nearby.name!==large.name||nearby.checked===large.checked||(nearby.checked?'nearby':'large')!==expectedFormat)return refuse('LAVKA_FORMAT_UNVERIFIED');
  const roots=[...document.querySelectorAll('main [data-testid="search-result"]')].filter(visible);
  if(roots.length!==1||!outsideCommerce(roots[0]))return refuse('CATALOG_NOT_READY');
  const links=roots[0].querySelectorAll('[data-testid="product-card"] a[href]');
  if(links.length>2500)return refuse('SEARCH_BUFFER_LIMIT');
  const prefix=expectedFormat==='large'?'/supermarket/good/':'/good/';
  const products=new Set();let tailSKU;
  for(const link of links){
   if(!visible(link)||!outsideCommerce(link))continue;
   const url=parse(link.getAttribute('href')??link.href);
   if(!safe(url)||url.origin!==page.origin||!/^\/(?:(?:supermarket\/)?good|product|products|item|goods)\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname))continue;
   const id=url.pathname.replace(/\/$/,'');
   if(!id.startsWith(prefix))return refuse('LAVKA_FORMAT_UNVERIFIED');
   products.add(id);
   if(products.size>500)return refuse('SEARCH_BUFFER_LIMIT');
   tailSKU=id;tail=link;
  }
  if(!tail)return refuse('CATALOG_NOT_READY');
  if(tailSKU!==expectedTailSKU)return refuse('PAGE_CHANGED','tail_changed');
 }
 if(!tail.isConnected)return refuse('CATALOG_NOT_READY');
 if(location.href!==expectedURL)return refuse('PAGE_CHANGED','url_changed');
 try{tail.scrollIntoView({block:'end',behavior:'instant'});}catch{return ack(true,'unknown','BROWSER_REQUEST_FAILED');}
 return location.href===expectedURL?ack(true,'dispatched'):ack(true,'unknown','PAGE_CHANGED');
}
