/** Fixed operations only. This module never receives a tunnel credential. */
import {GROCERY_STORES} from './grocery-stores.mjs';
import {RETAIL_STORES} from './retail-stores.mjs';
import {PHARMACY_STORES} from './pharmacy-stores.mjs';
export const VERSION='0.4.64';
export const guestGroceryStores=['vkusvill','magnit','lenta','auchan','metro'];
export const groceryReaderStores=['lavka',...guestGroceryStores];
export const groceryGalleryStores=['samokat',...groceryReaderStores];
export const groceryListStores=['lavka','samokat',...guestGroceryStores];
export const groceryStores=['lavka','ozon_fresh','samokat',...Object.keys(GROCERY_STORES)];
export const STORES=Object.freeze({
 ozon_fresh:{title:'Ozon Fresh',hosts:['www.ozon.ru','ozon.ru'],root:'https://www.ozon.ru/category/supermarket-25000/?miniapp=supermarket',search:'/category/supermarket-25000/?miniapp=supermarket',query:'text',product:/^\/product\/[a-zA-Zа-яА-ЯёЁ0-9-]*\d+\/?$/},
 ozon:{title:'Ozon',hosts:['www.ozon.ru','ozon.ru'],root:'https://www.ozon.ru/',search:'/search/',query:'text',product:/^\/product\/[a-zA-Zа-яА-ЯёЁ0-9-]*\d+\/?$/},
 wildberries:{title:'Wildberries',hosts:['www.wildberries.ru','wildberries.ru'],root:'https://www.wildberries.ru/',search:'/catalog/0/search.aspx',query:'search',product:/^\/catalog\/\d+\/detail\.aspx$/},
 lamoda:{title:'Lamoda',hosts:['www.lamoda.ru','lamoda.ru'],root:'https://www.lamoda.ru/',search:'/catalogsearch/result/',query:'q',product:/^\/p\/[a-zA-Z0-9_-]+\/[^?#]*$/},
 lavka:{title:'Яндекс Лавка',hosts:['lavka.yandex.ru'],root:'https://lavka.yandex.ru/',search:null,product:/^\/(?:(?:supermarket\/)?good|product|products|item|goods)\/[a-zA-Z0-9_-]+\/?$/},
 yandex_market:{title:'Яндекс Маркет',hosts:['market.yandex.ru'],root:'https://market.yandex.ru/',search:'/search',query:'text',product:/^\/(?:card\/|product--)[a-z0-9-]+\/[1-9][0-9]{0,19}\/?$/},
 aliexpress:{title:'AliExpress RU',hosts:['aliexpress.ru','www.aliexpress.ru'],root:'https://aliexpress.ru/',search:'/wholesale',query:'SearchText',product:/^\/item\/(?:[01]_)?[1-9][0-9]{8,19}\.html$/},
 samokat:{title:'Самокат',hosts:['samokat.ru'],root:'https://samokat.ru/',search:'/search',query:'value',product:/^\/product\/[a-z0-9][a-z0-9_-]{0,199}\/?$/},
 ...GROCERY_STORES,...RETAIL_STORES,...PHARMACY_STORES
});
export const CODES=new Set(['STORE_NOT_CONNECTED','STORE_PERMISSION_REQUIRED','INVALID_ARGUMENTS','SEARCH_UI_REQUIRED','CATALOG_NOT_READY','CHALLENGE_REQUIRED','LOGIN_REQUIRED','PAGE_CHANGED','TAB_CLOSED','BROWSER_TIMEOUT','BROWSER_REQUEST_FAILED','WRONG_PAGE','TUNNEL_AUTH_REQUIRED','TUNNEL_NETWORK_ERROR','TUNNEL_PROTOCOL_ERROR','TUNNEL_RATE_LIMITED','TUNNEL_REPLY_UNCONFIRMED','TUNNEL_DUPLICATE_CONFLICT','STOPPED','IMAGE_NOT_AVAILABLE','IMAGE_TYPE_UNSUPPORTED','IMAGE_TOO_LARGE','IMAGE_PERMISSION_REQUIRED','PRODUCT_REFERENCE_EXPIRED','REVIEWS_NOT_OBSERVED','FILTERS_NOT_OBSERVED','DELIVERY_NOT_OBSERVED','SEARCH_QUERY_UNVERIFIED']);
export function fail(code){throw new Error(code);}
CODES.add('TUNNEL_CONFLICT');
for(const code of ['INVALID_ORDER_LINES','INVALID_ORDER_LIMIT','ORDER_INVALID_NONCE','ORDER_INVALID_ACTION',
 'ORDER_DISABLED','ORDER_BUSY','ORDER_PENDING','ORDER_OUTCOME_UNKNOWN','ORDER_ACCOUNT_CHANGED',
 'CART_SHARE_REQUIRED','VARIANT_REFERENCE_EXPIRED','ORDER_CART_EMPTY','ORDER_CART_NOT_EMPTY','ORDER_CART_CHANGED','ORDER_QUOTE_UNAVAILABLE','ORDER_LIMIT_EXCEEDED',
 'ORDER_PAGE_UNAVAILABLE','ORDER_STORAGE_FAILED','ORDER_TIMEOUT'])CODES.add(code);
CODES.add('FILTER_CHANGE_UNCONFIRMED');
CODES.add('ADDRESS_CHOICE_EXPIRED');
CODES.add('LAVKA_FORMAT_UNVERIFIED');CODES.add('LAVKA_FORMAT_BLOCKED');
for(const code of ['ADDRESS_OPERATION_BUSY','ADDRESS_JOURNAL_INVALID','ADDRESS_UI_BLOCKED','ADDRESS_UI_UNAVAILABLE','ADDRESS_AMBIGUOUS','ADDRESS_NOT_FOUND'])CODES.add(code);
for(const code of ['FRESH_CHANNEL_UNVERIFIED','FRESH_OFFER_UNVERIFIED','FRESH_OPERATION_UNSUPPORTED'])CODES.add(code);
CODES.add('REVIEW_CURSOR_PENDING');CODES.add('REVIEW_CURSOR_EXPIRED');CODES.add('REVIEW_REFERENCE_EXPIRED');
for(const code of ['SEARCH_REFERENCE_EXPIRED','SEARCH_CURSOR_EXPIRED','SEARCH_CURSOR_PENDING','SEARCH_BUFFER_LIMIT'])CODES.add(code);
CODES.add('EXTENSION_RELOAD_REQUIRED');
CODES.add('VAULT_BUSY');
for(const code of ['NATIVE_PERMISSION_REQUIRED','VAULT_UNAVAILABLE','VAULT_NOT_FOUND','VAULT_DENIED','VAULT_SAVE_UNCONFIRMED','SAVED_CONNECTION_INVALID','TUNNEL_REQUEST_ALREADY_SEEN','TUNNEL_REPLAY_GUARD_FULL','TUNNEL_REPLAY_GUARD_FAILED'])CODES.add(code);
for(const code of ['BROWSER_STORAGE_UNAVAILABLE','BROWSER_KEY_NOT_FOUND','BROWSER_KEY_INVALID','BROWSER_SAVE_UNCONFIRMED'])CODES.add(code);
export function safeCode(e){return CODES.has(e?.message)?e.message:'BROWSER_REQUEST_FAILED';}
export function plain(v){return v!==null&&typeof v==='object'&&!Array.isArray(v);}
export function text(v,max=200){return typeof v==='string'&&v.length>0&&v.length<=max&&v.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(v);}
export function store(id){if(typeof id!=='string'||!Object.hasOwn(STORES,id))fail('INVALID_ARGUMENTS');return STORES[id];}
export function storeURL(id,value){
 try{const s=store(id),u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&s.hosts.includes(u.hostname)&&!u.hash&&(id!=='ozon_fresh'||u.searchParams.getAll('miniapp').length===1&&u.searchParams.get('miniapp')==='supermarket');}catch{return false;}
}
export function productURL(id,value){
 if(!storeURL(id,value))fail('INVALID_ARGUMENTS');const u=new URL(value),s=store(id);
 if(!s.product.test(id==='yandex_market'?u.pathname:decodeURI(u.pathname)))fail('INVALID_ARGUMENTS');
 if(id==='aliexpress'){u.hostname='aliexpress.ru';u.pathname=u.pathname.replace(/^\/item\/[01]_/, '/item/');}
 u.search=id==='ozon_fresh'?'?miniapp=supermarket':'';return u.href;
}
/** Product identity is independent of a presentation slug, never of the SKU. */
export function productIdentity(id,value){
 const u=new URL(productURL(id,value));
 const patterns={ozon_fresh:/([0-9]+)\/?$/,ozon:/([0-9]+)\/?$/,wildberries:/\/catalog\/([0-9]+)\/detail\.aspx$/,lamoda:/^\/p\/([^/]+)\//,aliexpress:/\/item\/([0-9]+)\.html$/};
 if(STORES[id].catalog)return u.hostname.replace(/^www\./,'')+u.pathname.replace(/\/$/,'');
 if(id==='lavka'||id==='samokat')return u.pathname.replace(/\/$/,'');
 if(id==='yandex_market'){
  const number=u.pathname.match(/([0-9]+)\/?$/)[1];
  return u.pathname.startsWith('/card/')?number:'model-'+number;
 }
 const match=u.pathname.match(patterns[id]);if(!match)fail('INVALID_ARGUMENTS');return match[1].toLowerCase();
}
export function sameProductURL(id,a,b){
 try{return productIdentity(id,a)===productIdentity(id,b);}catch{return false;}
}
export function ozonReviewProduct(value){
 if(!storeURL('ozon',value))return null;
 const u=new URL(value);
 if(u.search||!u.pathname.endsWith('/reviews/'))return null;
 u.pathname=u.pathname.slice(0,-'reviews/'.length);
 try{return productURL('ozon',u.href);}catch{return null;}
}
export function aliReviewProduct(value){
 if(!storeURL('aliexpress',value))return null;
 const u=new URL(value);
 const match=u.pathname.match(/^\/item\/([1-9][0-9]{8,19})\/reviews$/);
 if(!match||[...u.searchParams.keys()].some(key=>u.searchParams.getAll(key).length!==1||
  !(key==='sku_id'&&/^[1-9][0-9]{0,19}$/.test(u.searchParams.get(key))||key==='filters'&&u.searchParams.get(key)==='')))return null;
 return 'https://aliexpress.ru/item/'+match[1]+'.html';
}
export function searchURL(id,query){
 const s=store(id);if(!text(query))fail('INVALID_ARGUMENTS');if(!s.search)fail('SEARCH_UI_REQUIRED');
 if(s.search.includes('{query}')){
  if(!query.trim()||/[/\\]|^\.{1,2}$|%(?:25)*(?:2f|5c|2e)/iu.test(query))fail('SEARCH_UI_REQUIRED');
  return new URL(s.search.replace('{query}',encodeURIComponent(query)),s.root).href;
 }
 const u=new URL(s.search,s.root);u.searchParams.set(s.query,query);
 if(s.repeatQuery)u.searchParams.set(s.repeatQuery,query);
 return u.href;
}
// Only observed query-preserving canonical search redirects are equivalent:
// Ozon's predicted category, Market's rs, AliExpress and Lamoda markers.
// A changed query, filter, duplicate parameter or other route is not it.
export function samePageURL(id,expected,actual){
 if(id==='ozon_fresh'){
  if(!storeURL(id,expected)||!storeURL(id,actual))return false;
  const a=new URL(expected),b=new URL(actual);
  const origin=a.origin===b.origin||a.origin==='https://www.ozon.ru'&&b.origin==='https://ozon.ru';
  if(!origin)return false;
  if(sameProductURL(id,expected,actual)){
   return a.searchParams.size===1&&b.searchParams.size>=1&&b.searchParams.size<=2&&
    (b.searchParams.size===1||b.searchParams.getAll('sh').length===1&&/^[a-zA-Z0-9_-]{1,64}$/.test(b.searchParams.get('sh')));
  }
  if(!catalogURL(id,expected)||!catalogURL(id,actual))return false;
  if(a.pathname===b.pathname&&a.search===b.search)return true;
  return a.pathname==='/category/supermarket-25000/'&&a.searchParams.size===2&&a.searchParams.getAll('text').length===1&&
   b.searchParams.get('text')===a.searchParams.get('text')&&b.searchParams.get('deny_category_prediction')==='true';
 }
 if(id==='samokat'&&storeURL(id,expected)&&new URL(expected).pathname==='/search'){
  if(!catalogURL(id,expected)||!catalogURL(id,actual))return false;
  const a=new URL(expected),b=new URL(actual);
  return b.pathname===a.pathname&&a.searchParams.get('value')===b.searchParams.get('value');
 }
 if(expected===actual)return true;
 if(STORES[id]?.catalog&&storeURL(id,expected)&&storeURL(id,actual)){
  const a=new URL(expected),b=new URL(actual);
  // A merchant may normalize URL encoding, a trailing slash or the www alias.
  // Preserve the full query including multiplicity; never accept extra filters.
  if(id==='dns'&&a.origin===b.origin&&a.pathname==='/search/'&&b.pathname===a.pathname&&
     a.searchParams.size===1&&text(a.searchParams.get('q'))&&b.searchParams.size===2&&
     /^[a-f0-9]{16}$/.test(b.searchParams.get('category')??'')&&b.searchParams.get('q')===a.searchParams.get('q'))return true;
  const regionalSearch=id==='eapteka'&&a.pathname==='/search/'&&b.pathname==='/spb/search/';
  return a.hostname.replace(/^www\./,'')===b.hostname.replace(/^www\./,'')&&
   (regionalSearch||a.pathname.replace(/\/$/,'')===b.pathname.replace(/\/$/,''))&&
   a.searchParams.toString()===b.searchParams.toString()&&
   (catalogURL(id,expected)&&catalogURL(id,actual)||sameProductURL(id,expected,actual));
 }
 if(id==='lavka'&&storeURL(id,expected)&&storeURL(id,actual)){
  const a=new URL(expected),b=new URL(actual);
  if(!a.search&&!b.search&&/^\/search\/?$/.test(a.pathname)&&/^\/search\/?$/.test(b.pathname))return true;
 }
 // Only bare canonical product routes can use an unchanged SKU identity.
 if(storeURL(id,expected)&&storeURL(id,actual)&&!new URL(expected).search&&!new URL(actual).search&&sameProductURL(id,expected,actual))return true;
 if(id==='yandex_market'&&storeURL(id,expected)&&storeURL(id,actual)){
  const a=new URL(expected),b=new URL(actual),query=a.searchParams.get('text'),rs=b.searchParams.get('rs');
  // A bare card can select its default offer without changing the Market SKU.
  if(!a.search&&a.pathname.startsWith('/card/')&&b.searchParams.size===1&&
   /^[A-Za-z0-9_-]{22}$/.test(b.searchParams.get('do-waremd5')??'')&&sameProductURL(id,expected,actual))return true;
  return a.pathname==='/search'&&b.pathname===a.pathname&&a.searchParams.size===1&&text(query)&&
   b.searchParams.size===2&&b.searchParams.get('text')===query&&text(rs,4096)&&!/\s/u.test(rs);
 }
 // Ozon adds this observed share marker after opening a canonical PDP.
 // No variant/seller/filter parameters are equivalent to the original page.
 if(id==='ozon'&&storeURL(id,expected)&&storeURL(id,actual)){
  const a=new URL(expected),b=new URL(actual);
  if(!a.search&&b.searchParams.size===1&&b.searchParams.getAll('sh').length===1&&
   /^[a-zA-Z0-9_-]{1,64}$/.test(b.searchParams.get('sh'))&&sameProductURL(id,expected,actual))return true;
 }
 if(id==='ozon'&&storeURL(id,expected)&&storeURL(id,actual)){
  const a=new URL(expected),b=new URL(actual),markers=['category_was_predicted','deny_category_prediction'];
  // Observed COMMO search preserves text and adds only from_global=true.
  const globalSearch=b.pathname==='/search/'&&b.searchParams.size===2&&
   b.searchParams.getAll('from_global').length===1&&b.searchParams.get('from_global')==='true'&&
   b.searchParams.getAll('text').length===1;
  if(globalSearch&&a.pathname==='/search/'&&a.searchParams.size===1&&a.searchParams.getAll('text').length===1&&
   text(a.searchParams.get('text'))&&b.searchParams.get('text')===a.searchParams.get('text')&&
   (a.origin===b.origin||a.origin==='https://www.ozon.ru'&&b.origin==='https://ozon.ru'))return true;
  // The storefront may add brand prediction flags with or without a numeric brand ID.
  const predictedBrandSearch=b.pathname==='/search/'&&
   (b.searchParams.size===4&&!b.searchParams.has('brand')||
    b.searchParams.size===5&&b.searchParams.getAll('brand').length===1&&/^[1-9][0-9]{0,19}$/.test(b.searchParams.get('brand')))&&
   ['brand_was_predicted','deny_category_prediction','from_global'].every(k=>b.searchParams.getAll(k).length===1&&b.searchParams.get(k)==='true');
  if(predictedBrandSearch&&a.pathname==='/search/'&&a.searchParams.size===1&&a.searchParams.getAll('text').length===1&&
   text(a.searchParams.get('text'))&&b.searchParams.getAll('text').length===1&&b.searchParams.get('text')===a.searchParams.get('text')&&
   (a.origin===b.origin||a.origin==='https://www.ozon.ru'&&b.origin==='https://ozon.ru'))return true;
  const standard=b.searchParams.size===4&&b.searchParams.getAll('from_global').length===1&&b.searchParams.get('from_global')==='true';
  // The compact predicted category can carry one numeric Ozon attempt marker.
  const compact=b.searchParams.size===3||
   b.searchParams.size===4&&/^[0-9]$/.test(b.searchParams.get('abt_att')??'');
  // Observed brand prediction keeps the exact text while adding one brand path.
  const brand=b.searchParams.size===4&&b.searchParams.getAll('brand_was_predicted').length===1&&b.searchParams.get('brand_was_predicted')==='true'&&
   /^\/category\/[a-z0-9][a-z0-9-]*-[0-9]+\/[a-z0-9][a-z0-9-]*-[0-9]+\/$/.test(b.pathname);
  const origin=a.origin===b.origin||((compact||brand)&&a.origin==='https://www.ozon.ru'&&b.origin==='https://ozon.ru');
  return origin&&a.pathname==='/search/'&&a.searchParams.size===1&&
   a.searchParams.getAll('text').length===1&&text(a.searchParams.get('text'))&&
   ((/^\/category\/[a-z0-9][a-z0-9-]*-[0-9]+\/$/.test(b.pathname)&&(standard||compact))||brand)&&
   b.searchParams.getAll('text').length===1&&b.searchParams.get('text')===a.searchParams.get('text')&&
   markers.every(k=>b.searchParams.getAll(k).length===1&&b.searchParams.get(k)==='true');
 }
 if(id==='aliexpress'&&storeURL(id,expected)&&storeURL(id,actual)){
  const a=new URL(expected),b=new URL(actual),keys=['SearchText','g','page'];
  const reviewProduct=aliReviewProduct(expected);
  if(reviewProduct)return a.origin===b.origin&&!a.search&&reviewProduct===aliReviewProduct(actual);
  const metadata=b.searchParams.size===3||b.searchParams.size===4&&
   b.searchParams.getAll('searchInfo').length===1&&text(b.searchParams.get('searchInfo'),4096);
  return a.origin===b.origin&&a.pathname==='/wholesale'&&b.pathname===a.pathname&&
   a.searchParams.size===1&&a.searchParams.getAll('SearchText').length===1&&text(a.searchParams.get('SearchText'))&&
   metadata&&keys.every(k=>b.searchParams.getAll(k).length===1)&&
   b.searchParams.get('SearchText')===a.searchParams.get('SearchText')&&
   b.searchParams.get('g')==='y'&&b.searchParams.get('page')==='1';
 }
 if(id!=='lamoda'||!storeURL(id,expected)||!storeURL(id,actual))return false;
 const a=new URL(expected),b=new URL(actual),keys=['q','oirutpspca','oirutpspsc','oirutpspid'];
 return a.pathname==='/catalogsearch/result/'&&b.pathname===a.pathname&&
  [a,b].every(u=>u.searchParams.getAll('q').length===1&&text(u.searchParams.get('q'))&&
   [...u.searchParams.keys()].every(k=>keys.includes(k)&&u.searchParams.getAll(k).length===1))&&
  a.searchParams.get('q')===b.searchParams.get('q');
}
export function challengeURL(id,value){
 if(id==='samokat'||STORES[id]?.catalog)return storeURL(id,value)&&/^\/(?:xpvnsulc|captcha|challenge|showcaptcha|checkcaptcha)\/?$/i.test(new URL(value).pathname);
 if(id!=='lamoda'&&id!=='yandex_market'||!storeURL(id,value))return false;
 const path=new URL(value).pathname;
 return id==='lamoda'?/^\/xpvnsulc\/?$/.test(path):/^\/(?:showcaptcha|checkcaptcha)\/?$/.test(path);
}
export function permissions(ids){return {origins:ids.flatMap(id=>store(id).hosts.map(h=>'https://'+h+'/*'))};}
export function selected(ids){
 if(!Array.isArray(ids)||!ids.length||ids.length>Object.keys(STORES).length||new Set(ids).size!==ids.length)fail('INVALID_ARGUMENTS');
 ids.forEach(store);return [...ids];
}

export function catalogURL(id,value){
 if(!storeURL(id,value))return false;const u=new URL(value),p=u.pathname;
 if(STORES[id].catalog)return STORES[id].catalog.test(p);
 if(id==='samokat'){
  if(p!=='/search')return /^\/(?:category\/[a-z0-9_-]+\/?)?$/.test(p);
  const query=u.searchParams.get('value');
  return u.searchParams.size===1&&text(query)&&query.trim().length>0;
 }
 if(id==='yandex_market')return p==='/'||/^\/category\/[a-z0-9-]+\/?$/.test(p)||
  /^\/search\/?$/.test(p)&&u.searchParams.getAll('text').length===1&&text(u.searchParams.get('text'));
 if(id==='ozon_fresh'){
  const nativeCategory=/^\/category\/(?:supermarket-[a-z0-9-]*[0-9]|hleb-94622000|frukty-i-yagody-92012000)\/$/.test(p);
  const predictedCategory=nativeCategory&&u.searchParams.get('category_was_predicted')==='true';
  const predictedBrand=/^\/category\/supermarket-25000\/[a-z0-9][a-z0-9-]*-[0-9]+\/$/.test(p)&&u.searchParams.get('brand_was_predicted')==='true';
  if(!nativeCategory&&!predictedCategory&&!predictedBrand)return false;
  const keys=[...u.searchParams.keys()];
  if(!keys.every(k=>['miniapp','text','category_was_predicted','brand_was_predicted','deny_category_prediction','abt_att'].includes(k)&&u.searchParams.getAll(k).length===1))return false;
  // The attempt marker was observed on predicted supermarket categories, not brand or direct searches.
  if(u.searchParams.has('abt_att')&&(!predictedCategory||!p.startsWith('/category/supermarket-')||
   !/^[0-9]$/.test(u.searchParams.get('abt_att'))))return false;
  if(u.searchParams.has('text')&&!text(u.searchParams.get('text')))return false;
  const flags=['category_was_predicted','brand_was_predicted'].filter(k=>u.searchParams.has(k));
  return flags.length===0?nativeCategory&&p!=='/category/frukty-i-yagody-92012000/'&&!u.searchParams.has('deny_category_prediction'):
   flags.length===1&&u.searchParams.get(flags[0])==='true'&&u.searchParams.get('deny_category_prediction')==='true'&&u.searchParams.has('text')&&
   (flags[0]==='category_was_predicted'?predictedCategory:predictedBrand);
 }
 return p==='/'||({ozon:/^\/(?:search\/|category\/[a-zA-Z0-9_-]+\/?|category\/[a-z0-9][a-z0-9-]*-[0-9]+\/[a-z0-9][a-z0-9-]*-[0-9]+\/)$/,wildberries:/^\/catalog\/(?:0\/search\.aspx|[a-zA-Z0-9_/-]+)$/,lamoda:/^\/(?:catalogsearch\/result\/|c\/[a-zA-Z0-9_/-]+)$/,lavka:/^\/search\/?$/,aliexpress:/^\/wholesale\/?$/}[id]).test(p);
}
