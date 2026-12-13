import {bounded} from './oneclick.mjs';
/** Fixed read-only DOM projection, run only in the explicitly inspected Lamoda tab. */
export function projectCatalog() {
 const u=new URL(location.href);
 const queryKeys=new Set(['q','oirutpspca','oirutpspsc','oirutpspid']);
 if(u.protocol!=='https:'||!['lamoda.ru','www.lamoda.ru'].includes(u.hostname)||u.port||
    u.username||u.password||u.pathname!=='/catalogsearch/result/'||u.hash||u.href.length>12000||
    [...u.searchParams.keys()].some(k=>!queryKeys.has(k)||u.searchParams.getAll(k).length!==1)||u.searchParams.getAll('q').length!==1)
  return {error:'BROWSER_CATALOG_SEARCH_PAGE_REQUIRED'};
 const query=u.searchParams.get('q')?.trim();
 if(!query||query.length>200)return {error:'BROWSER_CATALOG_QUERY_INVALID'};
 const title=document.title.toLowerCase();
 if(/captcha|access denied|пройдите проверку|подтвердите, что вы|доступ ограничен/.test(title))
  return {error:'CHALLENGE_REQUIRED'};
 // A dormant loader placeholder is not an active browser challenge. Preserve
 // the ordinary bounded hydration wait until a visible grid or challenge exists.
 const visible=node=>{
  const style=getComputedStyle(node);
  return !node.hidden&&style.display!=='none'&&!['hidden','collapse'].includes(style.visibility)&&
   Number(style.opacity)!==0&&[...node.getClientRects()].some(rect=>rect.width>0&&rect.height>0);
 };
 const challengeVisible=()=>[...document.querySelectorAll('js-challenge-loader')].some(visible);
 const manualCheck=[...document.querySelectorAll('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],input[name*="captcha"],[data-testid="captcha"]')]
  .some(visible);
 if(manualCheck)return {error:'CHALLENGE_REQUIRED'};
 if(challengeVisible())return {error:'BROWSER_CATALOG_CHECK_PENDING'};
 if(/just a moment/.test(title))return {error:'CHALLENGE_REQUIRED'};
 const items=[],seen=new Set();
 const grid=document.querySelector('.x-catalog__products,#catalog-main .grid__catalog,.x-product-grid,.x-products-list,[data-testid="products-list"],[data-testid="search-results"]');
 if(!grid)return {error:'BROWSER_CATALOG_LAYOUT_UNSUPPORTED'};
 for(const card of grid.querySelectorAll('.x-product-card,.x-product-card__card,.product-card,[data-testid="product-card"]')){
  if(items.length>=100)break;
  if(!card.getClientRects().length)continue;
  const anchors=[...card.querySelectorAll('a[href*="/p/"]')];
  const identities=new Set(anchors.map(a=>{try{return new URL(a.href,location.href).pathname.match(/^\/p\/([a-z]{2}[a-z0-9]{6,18})(?:\/|$)/i)?.[1]?.toUpperCase();}catch{return null;}}).filter(Boolean));
  if(identities.size!==1)continue;
  const a=anchors[0];if(!a)continue;
  let p;try{p=new URL(a.href,location.href);}catch{continue;}
  const m=p.pathname.match(/^\/p\/([a-z]{2}[a-z0-9]{6,18})(?:\/[a-z0-9_-]*)?\/?$/i);
  if(!m||!['lamoda.ru','www.lamoda.ru'].includes(p.hostname)||p.protocol!=='https:')continue;
  const id=m[1].toUpperCase();if(seen.has(id))continue;
  const claimed=card.getAttribute('data-sku');if(claimed&&claimed.toUpperCase()!==id)continue;
  const labelled=card.querySelector('[class*="product-card-description__product-name"],[class*="product-card__name"]');
  const brand=card.querySelector('[class*="product-card-description__brand-name"]');
  const img=card.querySelector('img[alt]');
  const name=(labelled?`${brand?.textContent||''} ${labelled.textContent}`:img?.alt||a.textContent||'').replace(/\s+/g,' ').trim();
  if(!name||name.length>300)continue;
  const priceNode=card.querySelector('[class*="price-new"]')||card.querySelector('[class*="price-single"]')||card.querySelector('[class*="price_current"]');
  const match=(priceNode?.textContent||'').match(/([0-9][0-9\s\u00a0\u202f]*(?:[,.][0-9]{1,2})?)\s*₽/);
  const price=match?match[1].replace(/[\s\u00a0\u202f]/g,'').replace(',','.'):null;
  if(price!==null&&!/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,2})?$/.test(price))continue;
  const images=[];
  for(const image of card.querySelectorAll('img')){
   const raw=image.currentSrc||image.src;
   if(typeof raw!=='string'||raw.length>2048)continue;
   try{
    const candidate=raw.startsWith('//')?'https:'+raw:raw,u=new URL(candidate);
    if(!/^https:\/\/[a-z0-9-]+\.lmcdn\.ru\//.test(candidate)||
       u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash||
       !/^[a-z0-9-]+\.lmcdn\.ru$/.test(u.hostname)||/[^\x21-\x7e]|[%\\]/.test(candidate)||candidate.includes('..'))continue;
    if(!images.includes(candidate))images.push(candidate);
   }catch{continue;}
   if(images.length===8)break;
  }
  items.push({id,name,url:`https://www.lamoda.ru/p/${id.toLowerCase()}/`,price_rub:price,images});seen.add(id);
 }
 if(!items.length)return {error:'BROWSER_CATALOG_PRODUCTS_MISSING'};
 const login=[...document.querySelectorAll('a[href*="/sales/order/history/"]')].some(a=>a.getClientRects().length&&a.closest('header'));
 return {query,source_url:`${u.origin}/catalogsearch/result/?${new URLSearchParams({q:query})}`,
  browser_login_observed:login,items};
}

export function projectWbCatalog(){
 const u=new URL(location.href),query=u.searchParams.get('search')?.trim();
 if(u.protocol!=='https:'||!['www.wildberries.ru','wildberries.ru'].includes(u.hostname)||u.port||u.username||u.password||u.hash||
  u.pathname!=='/catalog/0/search.aspx'||u.searchParams.getAll('search').length!==1||
  [...u.searchParams.keys()].some(k=>k!=='search')||!query||query.length>200)
  return {error:'BROWSER_CATALOG_SEARCH_PAGE_REQUIRED'};
 if(/captcha|access denied|challenge|проверка браузера|подтвердите, что вы/i.test(document.title))return {error:'CHALLENGE_REQUIRED'};
 const grid=document.querySelector('#catalog .product-card-list,.catalog-page__main .product-card-list,#catalog');
 if(!grid)return {error:'BROWSER_CATALOG_LAYOUT_UNSUPPORTED'};
 const items=[],seen=new Set();
 for(const card of grid.querySelectorAll('article')){
  if(items.length===100)break;if(!card.getClientRects().length)continue;
  const identities=new Set([...card.querySelectorAll('a[href]')].map(a=>{
   try{const p=new URL(a.href,location.href);return p.protocol==='https:'&&['wildberries.ru','www.wildberries.ru'].includes(p.hostname)&&!p.port&&!p.username&&!p.password?
    p.pathname.match(/^\/catalog\/([1-9][0-9]{3,11})\/detail\.aspx$/)?.[1]:null;}catch{return null;}
  }).filter(Boolean));
  if(identities.size!==1)continue;const id=[...identities][0];if(seen.has(id))continue;
  const heading=card.querySelector('h2,[role="heading"][aria-level="2"]');
  const name=heading?.textContent.replace(/\s+/g,' ').trim();if(!name||name.length>300)continue;
  const priceBox=card.querySelector('[data-testid="product-card-price"]');
  const current=priceBox?.querySelector?.('[data-testid="product-card-current-price"]');
  const wallet=priceBox&&/с\s+WB\s+Кошельком/i.test(priceBox.textContent.replace(/\u00a0/g,' '));
  const displayed=wallet?current?.textContent.match(/^\s*([0-9][0-9\s\u00a0\u202f]*(?:[,.][0-9]{1,2})?)\s*₽\s*$/):null;
  const price=displayed?.[1].replace(/[\s\u00a0\u202f]/g,'').replace(',','.');
  const priceFields=price&&/^[1-9][0-9]{0,7}(?:\.[0-9]{1,2})?$/.test(price)?
   {price_rub:price,price_basis:'wb_wallet'}:{price_rub:null};
  const images=[];
  for(const img of card.querySelectorAll('img')){
   try{
    // The observed geo CDN image carries an explicit public basket fallback.
    const p=new URL(img.getAttribute?.('data-src-pb')||img.currentSrc||img.src,location.href);
    const media=new RegExp(`^/vol[0-9]+/part[0-9]+/${id}/images/c[0-9]+x[0-9]+/[0-9]+\\.webp$`);
    if(p.protocol!=='https:'||!/^basket-[0-9]{2,3}\.wbbasket\.ru$/.test(p.hostname)||p.port||p.username||p.password||
     (p.search&&!/^\?picsUpdate=[0-9]{1,6}$/.test(p.search))||p.hash||!media.test(p.pathname)||
     /[^\x21-\x7e]|[%\\]/.test(p.href)||p.pathname.includes('..'))continue;
    if(!images.includes(p.href))images.push(p.href);
   }catch{continue;}
   if(images.length===8)break;
  }
  items.push({id,name,url:`https://www.wildberries.ru/catalog/${id}/detail.aspx`,...priceFields,images});seen.add(id);
 }
 if(!items.length)return {error:'BROWSER_CATALOG_PRODUCTS_MISSING'};
 return {query,source_url:`https://www.wildberries.ru/catalog/0/search.aspx?${new URLSearchParams({search:query})}`,
  browser_login_observed:false,items};
}

export async function capture(api,{context='home',now=()=>Date.now()/1000,store='lamoda',readTab,project}={}){
 if(!['lamoda','wildberries'].includes(store))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
 if(!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context))throw Error('CONTEXT_INVALID');
 const incognito=api.extension?.inIncognitoContext;
 if(typeof incognito!=='boolean')throw Error('BROWSER_CATALOG_DEVTOOLS_REQUIRED');
 const inspected=api.devtools?.inspectedWindow;
 if(readTab===undefined&&project===undefined){
  if(!inspected||!Number.isInteger(inspected.tabId))throw Error('BROWSER_CATALOG_DEVTOOLS_REQUIRED');
  readTab=async()=>{
   const tab=await api.runtime.sendMessage({operation:store==='lamoda'?'lamoda_catalog_tab':'wb_catalog_tab',tabId:inspected.tabId});
   if(tab?.error)throw Error('BROWSER_CATALOG_SEARCH_PAGE_REQUIRED');return tab;
  };
  project=projection=>new Promise((resolve,reject)=>inspected.eval(`(${projection.toString()})()`,(value,exception)=>{
   if(exception)reject(Error('BROWSER_CATALOG_CAPTURE_FAILED'));else resolve(value);
  }));
 }
 if(typeof readTab!=='function'||typeof project!=='function')throw Error('BROWSER_CATALOG_DEVTOOLS_REQUIRED');
 const before=await readTab();
 const allowed=t=>api.extension?.inIncognitoContext===incognito&&t?.incognito===incognito&&(store==='lamoda'?/^https:\/\/(?:www\.)?lamoda\.ru\/catalogsearch\/result\/\?/:/^https:\/\/(?:www\.)?wildberries\.ru\/catalog\/0\/search\.aspx\?/).test(t.url||'');
 if(!allowed(before))throw Error('BROWSER_CATALOG_SEARCH_PAGE_REQUIRED');
 const projection=store==='lamoda'?projectCatalog:projectWbCatalog;
 const result=await project(projection);
 if(result?.error)throw Error(['CHALLENGE_REQUIRED','BROWSER_CATALOG_CHECK_PENDING','BROWSER_CATALOG_SEARCH_PAGE_REQUIRED','BROWSER_CATALOG_QUERY_INVALID','BROWSER_CATALOG_PRODUCTS_MISSING','BROWSER_CATALOG_LAYOUT_UNSUPPORTED'].includes(result.error)?result.error:'BROWSER_CATALOG_CAPTURE_FAILED');
 const after=await readTab();
 if(!allowed(after)||before.id!==after.id||before.windowId!==after.windowId||before.url!==after.url)throw Error('TAB_CHANGED');
 if(!result||Object.keys(result).sort().join(',')!=='browser_login_observed,items,query,source_url'||
    !Array.isArray(result.items)||!result.items.length||result.items.length>100)throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
 const actual=new URL(before.url),expectedQuery=actual.searchParams.get(store==='lamoda'?'q':'search')?.trim();
 const expectedURL=store==='lamoda'?`${actual.origin}/catalogsearch/result/?${new URLSearchParams({q:expectedQuery})}`:
  `https://www.wildberries.ru/catalog/0/search.aspx?${new URLSearchParams({search:expectedQuery})}`;
 if(result.source_url!==expectedURL||expectedQuery!==result.query)throw Error('BROWSER_CATALOG_QUERY_MISMATCH');
 const snapshot={version:1,store,context_id:context,incognito,captured_at:now(),capture_id:crypto.randomUUID(),...result};
 if(new TextEncoder().encode(JSON.stringify(snapshot)).length>256*1024)throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
 return snapshot;
}

async function legacyPending(api,store,context){
 const data=await api.storage.local.get(null),prefix=store==='wildberries'?'wbCatalogAutoPending:':'lamodaCatalogAutoPending:',out=[];
 for(const [key,value] of Object.entries(data)){
  if(!key.startsWith(prefix))continue;
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.context!=='string')throw Error('BROWSER_CATALOG_FENCE_PENDING');
  if(value.context!==context)continue;
  if(typeof value.capture_id!=='string'||typeof value.captured_at!=='number'||!Number.isFinite(value.captured_at)||value.captured_at<=0)throw Error('BROWSER_CATALOG_FENCE_PENDING');
  out.push({capture_id:value.capture_id,captured_at:value.captured_at});
  if(out.length>128)throw Error('BROWSER_CATALOG_FENCE_PENDING');
 }
 return out;
}
async function guard(api,operation,store,context,extra={}){
 const request_id=crypto.randomUUID();let r;
 try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{
  version:1,operation,request_id,store,context_id:context,...extra}),55000);}
 catch{throw Error('BROWSER_CATALOG_FENCE_UNAVAILABLE');}
 if(!r||r.version!==1||r.request_id!==request_id||r.store!==store||r.context_id!==context||r.live_verified!==false||r.imported!==false)
  throw Error('BROWSER_CATALOG_FENCE_UNAVAILABLE');
 if(r.error)throw Error(r.error==='BROWSER_CATALOG_FENCE_PENDING'?'BROWSER_CATALOG_FENCE_PENDING':'BROWSER_CATALOG_FENCE_UNAVAILABLE');
 return r;
}
export async function reconcileGuard(api,{store='lamoda',context='home'}={}){
 const r=await guard(api,'catalog_guard_reconcile',store,context,{legacy:await legacyPending(api,store,context)});
 if(r.status!=='clear')throw Error('BROWSER_CATALOG_FENCE_UNAVAILABLE');
}
export async function send(api,snapshot,{mayDispatch=()=>true}={}){
 const store=snapshot.store,context=snapshot.context_id,identity={capture_id:snapshot.capture_id,captured_at:snapshot.captured_at};
 const prepared=await guard(api,'catalog_guard_reserve',store,context,{legacy:await legacyPending(api,store,context),identity});
 if(prepared.status!=='prepared'||!prepared.identity||
    Object.keys(prepared.identity).sort().join(',')!=='capture_id,captured_at'||
    prepared.identity.capture_id!==identity.capture_id||prepared.identity.captured_at!==identity.captured_at||
    typeof prepared.ticket!=='string'||!/^([0-9a-f]{8})(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(prepared.ticket)||
    !Number.isFinite(prepared.until)||prepared.until<=Date.now()/1000)throw Error('BROWSER_CATALOG_FENCE_UNAVAILABLE');
 if(!mayDispatch())throw Error('CANCELLED');
 const request_id=crypto.randomUUID();let r;
 try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{
  version:1,operation:'catalog_guard_import',request_id,store,context_id:context,snapshot,ticket:prepared.ticket}),55000);}
 catch{throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');}
 const keys=['capture_id','snapshot_sha256','captured_at','context_id','imported','items','live_verified','request_id','store','valid_until','version'];
 if(!r||r.error||Object.keys(r).sort().join(',')!==keys.sort().join(',')||r.version!==1||r.request_id!==request_id||
    r.imported!==true||r.store!==snapshot.store||r.context_id!==snapshot.context_id||r.live_verified!==false||
    r.capture_id!==snapshot.capture_id||!/^[a-f0-9]{64}$/.test(r.snapshot_sha256)||
    r.captured_at!==snapshot.captured_at||r.valid_until!==snapshot.captured_at+600||r.items!==snapshot.items.length)
  throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');
 return r;
}

export async function readReceipt(api,pending){
 const request_id=crypto.randomUUID();let r;
 try{r=await bounded(api.runtime.sendNativeMessage('com.localcart.wb_session',{
  version:1,operation:pending.store==='wildberries'?'wb_browser_catalog_receipt':'browser_catalog_receipt',request_id,context_id:pending.context,capture_id:pending.capture_id}),55000);}
 catch{throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');}
 const keys=['capture_id','snapshot_sha256','captured_at','context_id','imported','items','live_verified','request_id','store','valid_until','version'];
 if(!r||Object.keys(r).sort().join(',')!==keys.sort().join(',')||r.version!==1||r.request_id!==request_id||
  r.imported!==true||r.store!==(pending.store||'lamoda')||r.context_id!==pending.context||r.capture_id!==pending.capture_id||
  r.live_verified!==false||typeof r.captured_at!=='number'||!Number.isFinite(r.captured_at)||r.captured_at<0||
  r.captured_at>Date.now()/1000+30||r.valid_until!==r.captured_at+600||
  !Number.isInteger(r.items)||r.items<1||r.items>100||typeof r.snapshot_sha256!=='string'||!/^[a-f0-9]{64}$/.test(r.snapshot_sha256)||
  (pending.captured_at!==undefined&&r.captured_at!==pending.captured_at))
  throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');
 return r;
}
