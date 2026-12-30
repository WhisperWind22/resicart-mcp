export const scrollStores=new Set(['ozon','ozon_fresh','lavka','wildberries','lamoda','aliexpress','yandex_market']);
// Samokat exposes a loaded grid, not a proven next-page action.
export const bufferedStores=new Set([...scrollStores,'samokat']);

// Only a product URL validated by the adapter in this same document. An
// unmatched tail cannot authorize a page-wide scroll or a "next" click.
export function scrollMarketSearch({store,expectedURL,tailURL}){
 const ack=(attempted,outcome,error)=>({page_url:location.href,attempted,outcome,...(error?{error}:{})});
 if(location.href!==expectedURL||document.visibilityState!=='visible')return ack(false,'not_ready','PAGE_CHANGED');
 const hosts={wildberries:['www.wildberries.ru','wildberries.ru'],lamoda:['www.lamoda.ru','lamoda.ru'],aliexpress:['www.aliexpress.ru','aliexpress.ru'],yandex_market:['market.yandex.ru']};
 const u=new URL(location.href),tail=new URL(tailURL);
 const allowed=v=>v.protocol==='https:'&&!v.username&&!v.password&&!v.port&&!v.hash&&hosts[store]?.includes(v.hostname);
 if(!allowed(u)||!allowed(tail))return ack(false,'not_ready','WRONG_PAGE');
 const visible=node=>node.getClientRects().length&&getComputedStyle(node).visibility==='visible';
 if(/captcha|подтвердите,? что вы|доступ ограничен|проверка браузера/i.test(document.title+' '+document.body.innerText.slice(0,1000))||
    [...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]')].some(visible))return ack(false,'not_ready','CHALLENGE_REQUIRED');
 if([...document.querySelectorAll('input[type=password]')].some(visible))return ack(false,'not_ready','LOGIN_REQUIRED');
 const links=document.querySelectorAll('a[href]');
 if(links.length>2500)return ack(false,'not_ready','SEARCH_BUFFER_LIMIT');
 for(const link of links){
  if(!visible(link)||link.closest('aside,nav,footer,header'))continue;
  let url;try{url=new URL(link.href);}catch{continue;}
  if(!allowed(url))continue;
  const path=store==='aliexpress'?url.pathname.replace(/^\/item\/[01]_/, '/item/'):url.pathname;
  if(path!==tail.pathname)continue;
  link.scrollIntoView({block:'end',behavior:'instant'});
  return location.href===expectedURL?ack(true,'dispatched'):ack(true,'unknown','PAGE_CHANGED');
 }
 return ack(false,'not_ready','CATALOG_NOT_READY');
}

/** One observed Ozon virtual-paginator scroll. No fetch, clicks or arbitrary targets. */
export function scrollOzonSearch({store,expectedURL,expectedTailSKU}){
 if(store!=='ozon'||location.href!==expectedURL)return {error:'PAGE_CHANGED',attempted:false,outcome:'not_ready',refusal:'url_changed',page_url:location.href};
 const u=new URL(location.href),ack=(attempted,outcome,error)=>({page_url:location.href,attempted,outcome,...(error?{error}:{})});
 if(u.protocol!=='https:'||!['ozon.ru','www.ozon.ru'].includes(u.hostname)||u.port||u.username||u.password||u.hash||!/^\/(?:search\/|category\/[a-zA-Z0-9_-]+\/?|category\/[a-z0-9][a-z0-9-]*-[0-9]+\/[a-z0-9][a-z0-9-]*-[0-9]+\/)$/.test(u.pathname)||typeof expectedTailSKU!=='string'||!/^\d{1,100}$/.test(expectedTailSKU))return ack(false,'not_ready','WRONG_PAGE');
 const visible=node=>!!node?.getClientRects().length&&getComputedStyle(node).display!=='none'&&getComputedStyle(node).visibility!=='hidden';
 const intro=(document.title+' '+(document.body?.innerText??'').slice(0,1000));
 if(/подозрительная активность|доступ ограничен|подтвердите,? что вы|проверка браузера|access denied|verify you are human/i.test(intro)||[...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]')].some(visible))return ack(false,'not_ready','CHALLENGE_REQUIRED');
 if([...document.querySelectorAll('input[type="password"]')].some(visible))return ack(false,'not_ready','LOGIN_REQUIRED');
 if(document.visibilityState!=='visible')return ack(false,'not_ready','CATALOG_NOT_READY');
 const roots=[...document.querySelectorAll('#paginator[data-widget="infiniteVirtualPaginator"] #contentScrollPaginator')];
 if(roots.length!==1)return ack(false,'not_ready','CATALOG_NOT_READY');
 const cards=[...roots[0].querySelectorAll('.tile-root[data-index]')];
 if(!cards.length||cards.length>500)return ack(false,'not_ready',cards.length>500?'SEARCH_BUFFER_LIMIT':'CATALOG_NOT_READY');
 const tail=cards.at(-1),links=[...tail.querySelectorAll('a[href]')];
 if(!visible(tail)||links.length>30)return ack(false,'not_ready','CATALOG_NOT_READY');
 const skus=[];
 for(const link of links){try{
  const value=new URL(link.getAttribute('href')??link.href,location.href);
  if(value.protocol!=='https:'||!['ozon.ru','www.ozon.ru'].includes(value.hostname)||value.port||value.username||value.password||value.hash)continue;
  const match=value.pathname.match(/^\/product\/[a-zA-Zа-яА-ЯёЁ0-9-]*?([0-9]+)\/?$/);if(match)skus.push(match[1]);
 }catch{}}
 if(!skus.length||skus.some(sku=>sku!==expectedTailSKU))return {...ack(false,'not_ready','PAGE_CHANGED'),refusal:'tail_changed'};
 let attempted=false;
 try{attempted=true;tail.scrollIntoView({block:'end',behavior:'instant'});return location.href===expectedURL?ack(true,'dispatched'):ack(true,'unknown','PAGE_CHANGED');}
 catch{return ack(attempted,'unknown','BROWSER_REQUEST_FAILED');}
}
