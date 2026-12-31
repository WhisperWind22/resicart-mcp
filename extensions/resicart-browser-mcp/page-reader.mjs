/** Chrome isolated world. No fetch/cookies/storage. Text is untrusted. */
export function readPage({store,kind='catalog',limit=10,expectedURL,expectedQuery,requestedFormat,diagnostics=false,revealReviews=false,revealDetails=false,searchCollection=false,reviewCollection=false,advanceReviews=false,expectedReviewTail,publicProductOnly=false,settleFreshSearch=false,groceryDetails=false,freshFragment=false}){
 const fresh=store==='ozon_fresh';if(fresh)store='ozon';
 const clean=(v,n=300)=>typeof v==='string'?v.toWellFormed().replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim().slice(0,n):'';
 const bounded=(v,n)=>{const value=clean(v,n+1);return value&&value.length<=n?value:null;};
 const defs={
  ozon:{hosts:['ozon.ru','www.ozon.ru'],product:/^\/product\/[a-zA-Zа-яА-ЯёЁ0-9-]*\d+\/?$/},
  wildberries:{hosts:['wildberries.ru','www.wildberries.ru'],product:/^\/catalog\/\d+\/detail\.aspx$/},
  lamoda:{hosts:['lamoda.ru','www.lamoda.ru'],product:/^\/p\/[a-zA-Z0-9_-]+\/[^?#]*$/},
  lavka:{hosts:['lavka.yandex.ru'],product:/^\/(?:(?:supermarket\/)?good|product|products|item|goods)\/[a-zA-Z0-9_-]+\/?$/},
  yandex_market:{hosts:['market.yandex.ru'],product:/^\/(?:card\/|product--)[a-z0-9-]+\/[1-9][0-9]{0,19}\/?$/},
  aliexpress:{hosts:['aliexpress.ru','www.aliexpress.ru'],product:/^\/item\/(?:[01]_)?[1-9][0-9]{8,19}\.html$/},
  samokat:{hosts:['samokat.ru'],product:/^\/product\/[a-z0-9][a-z0-9_-]{0,199}\/?$/}
 };
 const d=defs[store];if(!d||location.href!==expectedURL)return {error:'PAGE_CHANGED'};
 const current=new URL(location.href);
 if(current.protocol!=='https:'||!d.hosts.includes(current.hostname)||current.port||current.username||current.password)return {error:'WRONG_PAGE'};
 const visible=e=>!!e&&!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none';
 const title=clean(document.title,300),intro=clean(document.body?.innerText,1000);
 // The guest gate can replace a search in place, without a title or a CAPTCHA URL.
 const samokatGate=store==='samokat'&&
  /^Мы хотим убедиться, что имеем дело именно с вами, а не с ботом\.\s+Пожалуйста, пройдите проверку, чтобы получить доступ к сайту\./iu.test(intro)&&
  /(?:^|\s)Разверните картинку горизонтально(?=$|[\s.!])/iu.test(intro)&&visible(document.body);
 if(samokatGate||/captcha|challenge/i.test(current.pathname)&&!(store==='samokat'&&d.product.test(current.pathname))||
  (store==='lamoda'||store==='samokat')&&/^\/xpvnsulc\/?$/.test(current.pathname)||
  store==='yandex_market'&&/^Вы не робот\?$/i.test(title)||
  /подозрительная активность|доступ ограничен|подтвердите,? что вы|проверка браузера|access denied|verify you are human/i.test(title+' '+intro)||
  [...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]')].some(visible))return {error:'CHALLENGE_REQUIRED'};
 if(/\/(?:login|signin|auth)(?:\/|$)/i.test(current.pathname)||[...document.querySelectorAll('input[type="password"]')].some(visible))return {error:'LOGIN_REQUIRED'};
 const canonical=value=>{try{const u=new URL(value,location.href);if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||!d.hosts.includes(u.hostname)||!d.product.test(store==='yandex_market'?u.pathname:decodeURI(u.pathname)))return null;if(store==='aliexpress'){u.hostname='aliexpress.ru';u.pathname=u.pathname.replace(/^\/item\/[01]_/, '/item/');}if(fresh&&(u.searchParams.getAll('miniapp').length!==1||u.searchParams.get('miniapp')!=='supermarket'))return null;u.search=fresh?'?miniapp=supermarket':'';return u.href;}catch{return null;}};
 const photo=value=>{if(store==='samokat'||typeof value!=='string'||!value.trim())return null;try{const u=new URL(value,location.href);if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.href.length>2000)return null;
  if(store==='yandex_market'){if(u.hostname!=='avatars.mds.yandex.net')return null;u.search='';return u.href;}
  const h=u.hostname;const suffix={ozon:['ozone.ru'],wildberries:['wbbasket.ru','wbstatic.net','wildberries.ru','geobasket.ru'],lamoda:['lamoda.ru','lamoda.net','lmcdn.ru'],lavka:['yandex.net','yandex.ru'],aliexpress:['alicdn.com','aliexpress-media.com']}[store];
  if(store==='wildberries'&&h.endsWith('.geobasket.ru')&&!/^[a-z]{3}-basket-cdn-\d{2,3}\.geobasket\.ru$/.test(h))return null;
  if(!suffix.some(s=>h===s||h.endsWith('.'+s))||store==='aliexpress'&&!/^(?:[a-z0-9-]+\.)?(?:alicdn\.com|aliexpress-media\.com)$/.test(h))return null;u.search='';return u.href;}catch{return null;}};
 const meaningful=name=>!!clean(name)&&!/^\s*[0-5](?:[.,]\d{1,2})?(?:\s*\/\s*5)?\s*$/.test(clean(name));
 const firstVisible=selectors=>{for(const selector of selectors){const el=[...document.querySelectorAll(selector)].find(visible);if(el)return el;}return null;};
 const uniqueVisible=(selector,root=document)=>{
  const nodes=root.querySelectorAll(selector);if(nodes.length>64)return null;
  let shown=null;
  for(const node of nodes)if(visible(node)){if(shown)return null;shown=node;}
  return shown;
 };
 const fulfillment=label=>{
  if(/^(?:курьер(?:ом|ская доставка)?|доставка курьером)(?=$|[\s,:—])/iu.test(label??''))return 'courier';
  if(/^(?:самовывоз|(?:в )?пункты? выдачи|в постамат)(?=$|[\s,:—])/iu.test(label??''))return 'pickup';
  if(/^почтой$/iu.test(label??''))return 'postal';
  return 'unknown';
 };
 const minimumOrder=caption=>/^минимальн(?:ая сумма заказа|ый (?:заказ|размер заказа))\s*[:—–]?\s*(?:от\s+)?(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:₽|руб\.?)$/iu.test(caption??'')?caption:null;
 // Keep rendered payment conditions, but never promote a struck/hidden amount.
 // Traverse only the already selected price block, with a fixed DOM budget.
 const readPriceText=(node,max=180,excludedSelector=null,ancestorLimit=32)=>{
  if(!node)return '';
  const excluded=el=>{const style=getComputedStyle(el);return !!(excludedSelector&&el.matches?.(excludedSelector))||/^(?:DEL|S|STRIKE)$/.test(el.tagName)||style.display==='none'||style.visibility==='hidden'||/line-through/.test(style.textDecorationLine??'');};
  let ancestor=node,depth=0;for(;ancestor&&depth<ancestorLimit;ancestor=ancestor.parentElement,depth++)if(excluded(ancestor))return '';
  if(ancestor)return '';
  let budget=200,overflow=false;
  const read=(el,depth)=>{
   if(--budget<0||depth>12){overflow=true;return '';}
   if(el.nodeType===3)return el.textContent??'';
   if(el.nodeType&&el.nodeType!==1)return '';
   if(excluded(el))return '';
   if(el.tagName==='BR')return ' ';
   let value=el.childNodes?.length?'':el.innerText??'';
   for(const child of el.childNodes??[]){value+=read(child,depth+1);if(overflow)break;}
   return /^(?:inline|contents)/.test(getComputedStyle(el).display)?value:' '+value+' ';
  };
  const value=clean(read(node,0),max+1);return overflow||value.length>max?'':value;
 };
 const identity=value=>{const url=canonical(value);if(!url)return null;const p=new URL(url).pathname;
  if(store==='lavka'||store==='samokat')return p.replace(/\/$/,'');
  if(store==='yandex_market')return (p.startsWith('/card/')?'':'model-')+p.match(/([0-9]+)\/?$/)[1];
  return p.match(({ozon:/([0-9]+)\/?$/,wildberries:/\/catalog\/([0-9]+)\/detail\.aspx$/,lamoda:/^\/p\/([^/]+)\//,aliexpress:/\/item\/([0-9]+)\.html$/})[store])?.[1]?.toLowerCase()??null;};
 // Read only bounded, named public widget states. Never execute their actions
 // or return tracking/action payloads to the caller.
 const freshOffers=new Map();let freshSource=null;
 if(fresh){
  if(kind==='filters')return {error:'FRESH_OPERATION_UNSUPPORTED'};
  const freshCatalog=/^\/category\/(?:supermarket-[a-zA-Z0-9_-]+|hleb-94622000)\/?$/.test(current.pathname)||
   current.searchParams.get('deny_category_prediction')==='true'&&(
    current.searchParams.get('category_was_predicted')==='true'&&current.pathname==='/category/frukty-i-yagody-92012000/'||
    current.searchParams.get('brand_was_predicted')==='true'&&/^\/category\/supermarket-25000\/[a-z0-9][a-z0-9-]*-[0-9]+\/$/.test(current.pathname));
  if(current.searchParams.getAll('miniapp').length!==1||current.searchParams.get('miniapp')!=='supermarket'||
   !((['product','reviews'].includes(kind)||kind==='delivery'&&!!canonical(location.href))?!!canonical(location.href):freshCatalog))return {error:'FRESH_CHANNEL_UNVERIFIED'};
  const awaitingWidgets=['loading','interactive'].includes(document.readyState);
  const checkQuery=!['product','reviews'].includes(kind)&&(expectedQuery!==undefined||current.searchParams.has('text'));
  const pageQuery=checkQuery?current.searchParams.get('text'):null;
  const singleQuery=checkQuery&&current.searchParams.getAll('text').length===1;
  if(checkQuery&&expectedQuery!==undefined&&(!singleQuery||pageQuery!==expectedQuery))return {error:'SEARCH_QUERY_UNVERIFIED'};
  const canSettle=settleFreshSearch&&kind==='catalog'&&expectedQuery!==undefined&&document.readyState==='complete';
  // A native continuation can contain just a tile grid. Only the adapter
  // following the verified parent document's exact nextPage may request it.
  const fragment=freshFragment&&kind==='catalog'&&expectedQuery!==undefined&&singleQuery&&
   current.searchParams.get('page')==='2'&&current.searchParams.has('paginator_token')&&
   document.querySelectorAll('[data-widget="tileGridDesktop"]').length===1;
  let barMissing=false,stateBytes=0;
  const offerError=()=>({error:barMissing?'FRESH_CHANNEL_UNVERIFIED':'FRESH_OFFER_UNVERIFIED'});
  const states=(prefix,max)=>{
   const nodes=[...document.querySelectorAll('[id^="state-'+prefix+'-"][data-state]')];
   if(nodes.length>max)throw Error('FRESH_OFFER_UNVERIFIED');
   return nodes.map(node=>{
    const raw=node.getAttribute('data-state');stateBytes+=raw?.length??0;
    if(typeof raw!=='string'||raw.length>524288||stateBytes>2097152)throw Error('FRESH_OFFER_UNVERIFIED');
    const value=JSON.parse(raw);if(!value||typeof value!=='object'||Array.isArray(value))throw Error('FRESH_OFFER_UNVERIFIED');return value;
   });
  };
  const digits=value=>typeof value==='string'&&/^\d{1,100}$/.test(value)||Number.isSafeInteger(value)&&value>=0;
  const put=(sku,schema,capacity)=>{
   if(!digits(sku)||!digits(schema)||!Number.isSafeInteger(capacity)||capacity<=0)return false;
   const value={sku:String(sku),delivery_schema:String(schema),purchase_capacity:capacity};
   const old=freshOffers.get(value.sku);
   if(old&&JSON.stringify(old)!==JSON.stringify(value)||freshOffers.size>=500&&!old)throw Error('FRESH_OFFER_UNVERIFIED');
   freshOffers.set(value.sku,value);return true;
  };
  try{
   const bars=states('searchBarDesktop',2),bar=bars[0];
   barMissing=!bars.length;
   if(barMissing&&awaitingWidgets)return {error:'CATALOG_NOT_READY'};
   if(barMissing?!canSettle&&!fragment:bars.length!==1||bar.context?.contextTitle?.toLowerCase()!=='ozon fresh'||
    bar.context.link!=='/category/supermarket-25000/?miniapp=supermarket&text={value}')return {error:'FRESH_CHANNEL_UNVERIFIED'};
   if(bar&&checkQuery&&(!singleQuery||bar.text!==pageQuery))return {error:'SEARCH_QUERY_UNVERIFIED'};
   if(['product','reviews'].includes(kind)){
    const productSKU=identity(location.href),offers=states('webAddToCart',4);
    if(!offers.length&&awaitingWidgets)return {error:'CATALOG_NOT_READY'};
    for(const state of offers){
     // Native PDP can wrap the offer and its toCart button in firstButton.
     const offer=state.firstButton?.toCart?state.firstButton:state;
     const button=offer.toCart??offer.firstButton,action=button?.action,params=action?.params;
     if(String(offer.sku)!==productSKU||button?.backgroundColor!=='bgFreshPrimary'||action?.id!=='addToCart'||
      String(params?.sku)!==productSKU||String(params?.selectedDeliverySchema)!==String(offer.deliverySchema)||
      !Number.isSafeInteger(offer.minAddToCartQuantity)||offer.minAddToCartQuantity<1||offer.freeRest<offer.minAddToCartQuantity||
      !put(offer.sku,offer.deliverySchema,offer.freeRest))return {error:'FRESH_OFFER_UNVERIFIED'};
    }
    freshSource='native_product_offer';
   }else if(kind!=='delivery'){
    const grids=states('tileGridDesktop',20);
    if(!grids.length){
     if(awaitingWidgets)return {error:'CATALOG_NOT_READY'};
     return {...offerError(),...(canSettle?{fresh_widgets_pending:true}:{})};
    }
    for(const grid of grids){
     if(!Array.isArray(grid.items)||grid.items.length>500)return offerError();
     for(const item of grid.items){
      for(const button of [item.multiButton?.ozonButton,item.multiButton?.expressButton]){
       const body=button?.addToCart,common=body?.actionButton?.common;
       if(common?.testInfo?.automatizationId!=='freshAddToCart')continue;
       const params=common.action?.params,url=canonical(item.action?.link);
       if(button.type!=='addToCart'||body.theme?.styleWrapper?.style!=='DEFAULT_FRESH'||!url||!digits(item.sku)||
        identity(url)!==String(item.sku)||String(body.skuId)!==String(item.sku)||common.action?.id!=='addToCart'||String(params?.id)!==String(item.sku)||!digits(params?.selectedDeliverySchema))return offerError();
       // Zero capacity is not commissioned as a current Fresh offer.
       if(body.quantityButton?.maxItems===0)continue;
       if(!put(item.sku,params.selectedDeliverySchema,body.quantityButton?.maxItems))return offerError();
      }
     }
    }
    freshSource='native_catalog_offer';
   }
  }catch{return offerError();}
  if(barMissing&&!fragment){
   // A missing bar is transient only if the present tile states are valid.
   return {error:'FRESH_CHANNEL_UNVERIFIED',...(freshOffers.size?{fresh_widgets_pending:true}:{})};
  }
  if(kind!=='delivery'&&!freshOffers.size)return {error:document.readyState==='loading'?'CATALOG_NOT_READY':'FRESH_OFFER_UNVERIFIED'};
 }
 const productPhoto=(img,url)=>{
  const sources=[img?.currentSrc,img?.src];
  // WB renders an alternate CDN but exposes its original public image URL.
  if(store==='wildberries')sources.unshift(img?.getAttribute?.('data-src-pb'));
  for(const source of sources){const value=photo(source);if(value&&(store!=='wildberries'||new URL(value).pathname.includes('/'+identity(url)+'/images/')))return value;}
  return null;
 };
 const deliveryLabel=()=>{
  if(store==='yandex_market')return bounded(uniqueVisible('header :is([data-auto="regionName"],[data-auto="address-button"])')?.innerText,300);
  const selectors={ozon:['header[data-widget="header"] [data-widget="addressBookBarWeb"]','[data-widget="addressBookBar"]','[data-widget="deliveryAddress"]'],wildberries:['header#header [data-testid="geo-delivery-points-popup-open"]','.header__address','[data-testid="delivery-address"]'],lamoda:['header .js-header-geo-wrapper .ui-geo-chooser__message','[data-testid="delivery-location"]','.header__location'],lavka:['header[data-testid="headerArea"] [data-testid="header-address-selection-button"]','[data-testid="address-button"]','[data-testid="delivery-address"]'],aliexpress:['[data-spm="header"]:is([class^="ShipToHeaderItem_ShipToHeaderItem__container__"],[class*=" ShipToHeaderItem_ShipToHeaderItem__container__"]) :is([class^="ShipToHeaderItem_GeoTooltip__text__"],[class*=" ShipToHeaderItem_GeoTooltip__text__"])','[data-testid="delivery-address"]']}[store];
  if(store==='ozon'){
   const labels=[...document.querySelectorAll('header[data-widget="header"] [data-widget="addressBookBarWeb"] .checkout_a4r[data-content]')].filter(visible);
   if(labels.length===1){const label=clean(labels[0].innerText,300);if(label)return label;}
  }
  if(store==='wildberries'){
   for(const selector of selectors){
    const nodes=[...document.querySelectorAll(selector)].filter(visible);
    if(nodes.length)return nodes.length===1?bounded(nodes[0].innerText,300):null;
   }
   return null;
  }
  return clean(firstVisible(selectors??[])?.innerText,300)||null;
 };
 // Both formats share the same URL. The SSR checked attribute stays stale
 // after a switch: use the live radio properties in the native header only.
 const lavkaSwitcher=()=>{
  const roots=[...document.querySelectorAll('header[data-testid="headerArea"] [data-testid="depot-switcher"]')].filter(visible);
  if(roots.length!==1||roots[0].closest('form,[role="dialog"],[data-testid="cart"],[data-testid="checkout"]'))return null;
  const option=(id,title)=>{
   const labels=roots[0].querySelectorAll(`label[data-testid="segmented-control-option-${id}"]`);
   const label=labels[0],radio=label?.control;
   if(labels.length!==1||!visible(label)||clean(label.innerText).toLowerCase()!==title||
    !radio||!label.contains(radio)||radio.type!=='radio'||!radio.name||radio.form)return null;
   return radio;
  };
  const nearby=option('regular','лавка у дома'),large=option('supermarket','большая лавка');
  if(!nearby||!large||nearby.name!==large.name||nearby.checked===large.checked)return null;
  return {nearby,large,selected:nearby.checked?'nearby':'large'};
 };
 const switcher=store==='lavka'?lavkaSwitcher():null;
 const finish=payload=>location.href===expectedURL?{page_url:location.href,...payload,...(!publicProductOnly?{delivery_context:{label:deliveryLabel(),document_ready:['loading','interactive','complete'].includes(document.readyState)?document.readyState:'unknown'}}:{}),...(store==='lavka'?{lavka_format:switcher?.selected??null}:{}),...(fresh?{fresh_channel_verified:true}:{}),complete:false,address_verified:false}:{error:'PAGE_CHANGED'};
 if(kind==='lavka_format'){
  if(store!=='lavka'||current.href!=='https://lavka.yandex.ru/')return {error:'WRONG_PAGE'};
  if(document.readyState!=='complete'||!switcher)return {error:'LAVKA_FORMAT_UNVERIFIED',attempted:false};
  if(requestedFormat===undefined||requestedFormat===switcher.selected)return finish({attempted:false});
  if(!['nearby','large'].includes(requestedFormat))return {error:'INVALID_ARGUMENTS'};
  const radio=switcher[requestedFormat];
  if(radio.matches(':disabled')||radio.closest('[aria-disabled="true"],[inert]')||
   [...document.querySelectorAll('[role="dialog"],dialog[open]')].some(visible))return {error:'LAVKA_FORMAT_BLOCKED'};
  const before=finish({attempted:true});
  if(!before.error)radio.click();
  return before;
 }
 // The native PDP paginator initially contains a placeholder. Scrolling
 // that exact section into view mounts descriptions, specs and review tabs.
 const detailPaginators=store==='ozon'&&['product','reviews'].includes(kind)&&canonical(location.href)?
  [...document.querySelectorAll('[data-widget="blockVertical"] > [data-widget="paginator"]')]:[];
 const detailPaginator=detailPaginators.length===1&&visible(detailPaginators[0])&&
  detailPaginators[0].querySelector(':scope > [data-widget-disallow="[5]"]')&&
  !detailPaginators[0].querySelector('[data-widget="webDescription"],[data-widget="webCharacteristics"],[data-widget="webReviewTabs"]')?
  detailPaginators[0]:null;
 const detailsState=detailPaginator?{product_details_pending:true,product_details_visibility:document.visibilityState}:{};
 if(revealDetails===true){
  const ack=(attempted,outcome)=>({page_url:location.href,details_action:{attempted,outcome}});
  if(!detailPaginator||document.readyState!=='complete'||document.visibilityState!=='visible'||!detailPaginator.isConnected)
   return ack(false,'not_ready');
  if(location.href!==expectedURL)return {error:'PAGE_CHANGED'};
  try{detailPaginator.scrollIntoView({block:'start',behavior:'instant'});}catch{return {error:'BROWSER_REQUEST_FAILED'};}
  return location.href===expectedURL?ack(true,'dispatched'):{error:'PAGE_CHANGED'};
 }
 // Lavka exposes order-level delivery conditions separately from every PDP.
 // Only the observed info button may open this read-only modal; mode and
 // confirmation controls are never dispatched by the reader.
 const lavkaDeliveryUI=()=>{
  const all=[...document.querySelectorAll('[role="dialog"]')];if(all.length>8)return {outcome:'ambiguous'};
  const modals=all.filter(e=>visible(e)&&e.getAttribute('aria-hidden')!=='true');
  if(modals.length){
   if(modals.length!==1)return {outcome:'ambiguous'};
   const modal=modals[0],roots=[...modal.querySelectorAll('[data-testid="delivery-conditions"]')];
   if(modal.getAttribute('data-testid')!=='modal'||modal.getAttribute('aria-modal')!=='true'||modal.getAttribute('aria-hidden')!=='false')return {outcome:'blocked'};
   if(roots.length!==1||!visible(roots[0])||roots[0].closest('[role="dialog"]')!==modal)return {outcome:roots.length>1?'ambiguous':'blocked'};
   const headings=[...roots[0].querySelectorAll(':scope > h3')];
   if(headings.length!==1||!visible(headings[0])||clean(headings[0].innerText,301)!=='Условия доставки')return {outcome:'blocked'};
   return {outcome:'already_open',root:roots[0]};
  }
  const roots=[...document.querySelectorAll('[data-testid="min-cart-delivery-conditions"]')];
  if(roots.length>8)return {outcome:'ambiguous'};
  const shown=roots.filter(visible);if(shown.length!==1)return {outcome:shown.length>1?'ambiguous':'unavailable'};
  const buttons=[...shown[0].querySelectorAll('button[type="button"][data-testid="about-delivery-conditions-button"]')];
  if(buttons.length!==1)return {outcome:buttons.length>1?'ambiguous':'unavailable'};
  const button=buttons[0];
  if(!visible(button)||button.isConnected===false||button.disabled||button.getAttribute('disabled')!==null||button.getAttribute('aria-disabled')==='true')return {outcome:'unavailable'};
  return {outcome:'ready',button};
 };
 const lavkaDeliveryTerms=root=>{
  if(!root)return undefined;
  const caption=(node,max=300)=>{if(!visible(node))return null;const value=clean(node.innerText,max+1);return value&&value.length<=max?value:null;};
  const covered=(node,parts,max=8000)=>{const text=caption(node,max);return text!==null&&text.replace(/\s/g,'')===parts.filter(Boolean).join('').replace(/\s/g,'');};
  const headings=[...root.querySelectorAll(':scope > h3')],bodies=[...root.querySelectorAll(':scope > div[class^="body__"]')],footers=[...root.querySelectorAll(':scope > div[class^="retailFooter__"]')];
  if(headings.length!==1||bodies.length!==1||footers.length!==1||caption(headings[0])!=='Условия доставки'||caption(footers[0])!=='Хорошо')return undefined;
  const body=bodies[0],offers=[...body.querySelectorAll('[data-testid="select-offer-radio-buttons"]')],lists=[...body.querySelectorAll(':scope > ul[class^="conditionsList__"]')],infos=[...body.querySelectorAll('[data-testid="delivery-collapsible-description"]')];
  if(offers.length!==1||lists.length!==1||infos.length!==1||!visible(offers[0])||!visible(lists[0])||!visible(infos[0]))return undefined;
  const buttons=[...offers[0].querySelectorAll('button')];if(buttons.length<1||buttons.length>8)return undefined;
  const options=[],types=new Set();
  for(const button of buttons){
   const type=button.getAttribute('data-testid');
   if(!['on-demand-radio-button','personal-logistic-radio-button'].includes(type)||types.has(type)||button.getAttribute('type')!=='button'||!visible(button))return undefined;
   types.add(type);const values=[];
   for(const field of ['title','subtitle-left','subtitle-right']){
    const nodes=[...button.querySelectorAll('[data-testid="select-radio-button-'+field+'"]')];
    if(nodes.length!==1||!caption(nodes[0]))return undefined;values.push(caption(nodes[0]));
   }
   if(!covered(button,[values[0],values[1],'·',values[2]]))return undefined;
   const mode=fulfillment(values[0]);
   const selected=/(?:^|\s)selectedButton__[a-zA-Z0-9_-]+(?:\s|$)/u.test(button.getAttribute('class')??'');
   options.push({method_text:values[0],when_text:values[1],cost_text:values[2],...(selected?{selected:true}:{}),...(mode==='unknown'?{}:{fulfillment_mode:mode})});
  }
  if(!covered(offers[0],buttons.map(button=>caption(button,1000))))return undefined;
  const rows=[...lists[0].querySelectorAll(':scope > li')];if(rows.length>8)return undefined;
  const tariffs=[];
  for(const row of rows){
   const items=[...row.querySelectorAll(':scope > div[class^="item__"]')];if(items.length!==1)return undefined;
   const spans=[...items[0].querySelectorAll(':scope > span')];
   if(spans.length!==2||!caption(spans[0])||!caption(spans[1])||!covered(items[0],spans.map(node=>caption(node)))||!covered(row,[caption(items[0],1000)]))return undefined;
   tariffs.push({delivery_cost_text:caption(spans[0]),order_total_text:caption(spans[1])});
  }
  if(!covered(lists[0],rows.map(row=>caption(row,1000))))return undefined;
  const infoButtons=[...infos[0].querySelectorAll(':scope > button')];
  if(infoButtons.length!==1||caption(infoButtons[0])!=='Информация о Лавке и партнерах'||!covered(infos[0],[caption(infoButtons[0])]))return undefined;
  if(!covered(body,[caption(offers[0],8000),caption(lists[0],8000),caption(infos[0])])||!covered(root,[caption(headings[0]),caption(body,8000),caption(footers[0])]))return undefined;
  if(!covered(root.closest('[role="dialog"]'),[caption(root,8000)]))return undefined;
  const minimums=tariffs.map(row=>minimumOrder(row.order_total_text)).filter(Boolean);
  return {source:'lavka_delivery_conditions_modal',title_text:'Условия доставки',options,tariffs,...(minimums.length===1?{minimum_order_text:minimums[0]}:{})};
 };
 if(kind==='delivery_prepare'){
  const ack=(attempted,outcome,error)=>({page_url:location.href,delivery_action:{attempted,outcome},...(error?{error}:{})});
  if(store!=='lavka')return ack(false,'unavailable');
  const ui=lavkaDeliveryUI();if(ui.outcome!=='ready')return ack(false,ui.outcome);
  let attempted=false;
  try{
   if(location.href!==expectedURL)return ack(false,'blocked','PAGE_CHANGED');
   if(ui.button.isConnected===false||!visible(ui.button)||ui.button.disabled||ui.button.getAttribute('disabled')!==null||ui.button.getAttribute('aria-disabled')==='true')return ack(false,'unavailable');
   attempted=true;ui.button.click();
   return location.href===expectedURL?ack(true,'dispatched'):ack(true,'unknown','PAGE_CHANGED');
  }catch{return ack(attempted,'unknown','BROWSER_REQUEST_FAILED');}
 }
 if(kind==='delivery'){
  const label=deliveryLabel();
  const selection_state=store==='ozon'&&/(?:^|[\s·•.])(?:Укажите адрес|Уточнить адрес)(?=$|[\s·•.])/.test(label)?'not_selected':'unknown';
  const ui=store==='lavka'?lavkaDeliveryUI():null,terms=ui?lavkaDeliveryTerms(ui.root):undefined;
  const delivery_ui=ui?{prepare_available:ui.outcome==='ready',terms_modal_open:ui.outcome==='already_open'}:undefined;
  return label?finish({delivery:{label,selection_state,source:'visible_delivery_label',address_verified:false,selection_verified:false,courier_mode_verified:false,stock_verified:false,...(terms?{terms}:{})},...(delivery_ui?{delivery_ui}:{})}):finish({error:'DELIVERY_NOT_OBSERVED',...(delivery_ui?{delivery_ui}:{})});
 }
 if(kind==='filters'){
  const root=firstVisible(['[data-widget="searchResultsFilters"]','[data-testid="filters"]']);
  const filters=[];
  for(const group of [...(root?.querySelectorAll('fieldset,[data-filter-id]')??[])].slice(0,12)){
   if(!visible(group))continue;
   const label=clean(group.querySelector('legend,[data-filter-title]')?.innerText,100);if(!label)continue;
   const options=[];
   for(const input of [...group.querySelectorAll('input[type="checkbox"],input[type="radio"]')].slice(0,50)){
    const labels=[...(input.labels??[])].filter(visible);const label=clean(labels.map(x=>x.innerText).join(' '),200);
    if(!label||input.disabled)continue;
    options.push({label,value:clean(input.value,200)||null,field:clean(input.name,100)||null,selected:!!input.checked});if(options.length>=20)break;
   }
   if(options.length)filters.push({label,options,complete:false,semantics:'unknown',apply_supported:false});
  }
  // The observed Ozon sidebar uses blank native labels plus a sibling caption.
  // Scope the fallback to that sidebar and one native control per bounded row.
  if(!filters.length&&store==='ozon')for(const group of [...document.querySelectorAll('aside [type="checkboxesFilter"]')].slice(0,12)){
   if(!visible(group)||!visible(group.previousElementSibling))continue;
   const label=clean(group.previousElementSibling.innerText,100);if(!label)continue;
   const options=[],counts=new Map(),controlSelector='input[type="checkbox"],input[type="radio"]';
   for(const input of [...group.querySelectorAll(controlSelector)].slice(0,50)){
    if(!visible(input)||input.disabled)continue;
    const labels=[...(input.labels??[])].filter(visible);if(labels.length!==1)continue;
    let caption=clean(labels[0].innerText,200);
    if(!caption){
     let node=input.parentElement;
     for(let depth=0;depth<4&&node&&group.contains(node);depth++,node=node.parentElement){
      const controls=node.querySelectorAll(controlSelector);if(controls.length!==1)break;
      if(controls[0]!==input)break;
      if(visible(node)){caption=clean(node.innerText,200);if(caption)break;}
     }
    }
    if(!caption)continue;counts.set(caption,(counts.get(caption)??0)+1);
    options.push({label:caption,value:clean(input.value,200)||null,field:clean(input.name,100)||null,selected:!!input.checked});
   }
   const unique=options.filter(o=>counts.get(o.label)===1).slice(0,20);
   if(unique.length)filters.push({label,options:unique,complete:false,semantics:'unknown',apply_supported:false});
  }
  return filters.length?finish({filters}):{error:'FILTERS_NOT_OBSERVED'};
 }
 if(kind==='reviews'&&store==='aliexpress'){
  const match=!current.hash&&current.pathname.match(/^\/item\/([1-9][0-9]{8,19})\/reviews$/);
  if(!match)return {error:'WRONG_PAGE'};
  const product=canonical('/item/'+match[1]+'.html');
  const rows=document.querySelectorAll('ul[class^="RedReviewsProductFeedbackList_ReviewList__reviewList__"] > li[data-review-id]');
  const reviews=[],seen=new Set();
  const first=(node,selector)=>[...node.querySelectorAll(selector)].find(visible);
  for(const row of [...rows].slice(0,150)){
   if(!visible(row))continue;
   const id=row.getAttribute('data-review-id');
   if(!/^[1-9][0-9]{0,19}$/.test(id??'')||seen.has(id))continue;
   const body=first(row,'[class^="red-review-item-components_Content__text__"]');
   const text=clean(body?.innerText,2000);if(!text)continue;
   const header=first(row,'[class^="red-review-item-components_StarGroup__wrapper__"]');
   const stars=header?[...header.querySelectorAll('svg[class*=" red-review-item-components_StarGroup__star__"]')].filter(visible):[];
   const pictures=[...row.querySelectorAll('[class^="red-reviews-image-carousel_RedReviewsImageCarousel__imageItem__"]')].filter(visible).slice(0,30);
   const photos=pictures.map(node=>{
    const img=node.querySelector('picture[aria-label="reviewImage"] img');
    return img&&(photo(img.currentSrc)||photo(img.src)||photo(img.getAttribute('data-src')));
   }).filter(Boolean);
   seen.add(id);
   reviews.push({review_id:id,text,
    rating:stars.length===5?stars.filter(star=>!star.matches('[class*=" red-review-item-components_StarGroup__starEmpty__"]')).length:null,
    date_text:clean(first(row,'[class^="red-review-item-components_Header__subtitle__"]')?.innerText,100)||null,
    variant_text:clean(first(row,'[class^="red-review-item-components_SubHeader__skuProperties__"]')?.innerText,200)||null,
    scope:'unknown',purchase_verified:false,
    image_urls:[...new Set(photos)].slice(0,4)});
   if(reviews.length>=limit)break;
  }
  return reviews.length?finish({product_url:product,reviews,scope:'loaded_reviews_variant_unknown'}):{error:'REVIEWS_NOT_OBSERVED'};
 }
 if(kind==='reviews'){
  const standalone=store==='ozon'&&!fresh&&!current.search&&current.pathname.endsWith('/reviews/');
  const product=canonical(standalone?current.pathname.slice(0,-'reviews/'.length):location.href);
  if(!product)return {error:'WRONG_PAGE'};
  const reviews=[],ids=new Set();
  const selector='[data-review-id],[data-review-uuid],.feedback__item,.product-feedback__item';
  const allNodes=[...document.querySelectorAll(selector)],nodes=allNodes.slice(0,150);
  const nativeCard=node=>store==='ozon'&&node.getAttribute('data-review-uuid')&&visible(node.closest('[data-widget="webListReviews"]'));
  const nativeNodes=nodes.filter(node=>visible(node)&&!node.parentElement?.closest(selector)&&nativeCard(node));
  const reviewText=node=>visible(node)?clean(node.innerText,2000):'';
  const own=(node,slot)=>[...node.querySelectorAll(slot)].filter(el=>visible(el)&&el.closest(selector)===node);
  const single=nodes=>nodes.length===1?nodes[0]:null;
  const latestContent=':scope > div.rpProduct_ae1';
  const latestComment=latestContent+' > div.rpProduct_da3 > div.rpProduct_da4';
  const latestHeader=':scope > div.rpProduct_ea0 > div.rpProduct_da1';
  const latestLayout=node=>node.querySelector(latestComment)||node.querySelector(latestHeader);
  const genericSlot=(node,slot)=>{
   const el=node.querySelector(slot);
   const owner=el?.closest?.(selector);
   return owner&&owner!==node?null:el;
  };
  const genericReviewText=node=>reviewText(genericSlot(node,'[itemprop="reviewBody"],[data-review-text],[data-testid="review-text"],.feedback__text'));
  const nativeReviewText=(node,latest)=>{
   if(latest){
    const body=single(own(node,latestComment+' > div > span.rpProduct_d3a'));
    // The observed text slot is a leaf, not the reviewer header or a text-bearing wrapper.
    return body&&!body.childElementCount?reviewText(body):'';
   }
   const older=node.querySelectorAll('span.rpProduct_d2a');
   const nested=node.querySelectorAll('div.rpProduct_d3a > div > span.rpProduct_a3d');
   if(older.length+nested.length>150)return '';
   const bodies=[...new Set([...older,...nested])].filter(body=>visible(body)&&(!body.closest||body.closest(selector)===node));
   return reviewText(single(bodies));
  };
  const nativeReviewRating=(node,latest)=>{
   const prefix=latest?'a5d6_0_2':'a5d5_5_8';
   const group=single(own(node,latest?latestHeader+' > div.rpProduct_da2 > div.a5d6_0_2-a':
    ':scope .rpProduct_d0a > .rpProduct_d1a > .a5d5_5_8-a'));
   if(!group)return null;
   const stars=[...group.children];
   return stars.length===5&&stars.every(el=>el.matches(`svg.${prefix}-a8`)&&visible(el))?
    stars.filter(el=>el.classList.contains(`${prefix}-a9`)).length||null:null;
  };
  const nativeReviewPhotos=node=>{
   const gallery=single(own(node,latestContent+' > div.rpProduct_ba6 > div.rpProduct_ab7'));
   if(!gallery)return [];
   const images=gallery.querySelectorAll(':scope > button.rpProduct_a7b > div.rpProduct_ab8 > img.rpProduct_ba7');
   if(images.length>30)return [];
   // Only unadorned image thumbnails, not avatars or media with an overlay.
   return [...images].filter(img=>visible(img)&&img.closest(selector)===node&&img.parentElement.childElementCount===1);
  };
  const paginators=new Set(nativeNodes.map(node=>node.closest('[data-widget="paginator"]')).filter(Boolean));
  const nativeTail=nativeNodes.at(-1),tailID=clean(nativeTail?.getAttribute('data-review-uuid'),128)||null;
  const navigation=reviewCollection===true&&store==='ozon'?{tail_id:tailID,mounted_count:nativeNodes.length,scan_limited:allNodes.length>150,
   can_load_more:!!tailID&&paginators.size===1&&nativeNodes.every(node=>node.closest('[data-widget="paginator"]')===[...paginators][0])}:null;
  if(advanceReviews===true){
   const ack=(attempted,outcome,error)=>finish({review_advance:{attempted,outcome},...(error?{error}:{}),review_navigation:navigation});
   if(!navigation?.can_load_more||navigation.scan_limited||document.readyState!=='complete'||document.visibilityState!=='visible')return ack(false,'refused','REVIEWS_NOT_OBSERVED');
   if(!expectedReviewTail||tailID!==expectedReviewTail)return ack(false,'tail_changed');
   let attempted=false;try{if(location.href!==expectedURL||nativeTail.isConnected===false)return ack(false,'refused','PAGE_CHANGED');
    attempted=true;nativeTail.scrollIntoView({block:'end',behavior:'instant'});return ack(true,'dispatched');
   }catch{return ack(attempted,'unknown','BROWSER_REQUEST_FAILED');}
  }
  let review_ui=null,reviewCandidates=[],reviewSections=[];
  if(diagnostics===true||revealReviews===true){
   const count=values=>Math.min(100,values.length),anchors=[...document.querySelectorAll('[data-widget="webSingleProductScore"] a[href]')].slice(0,30);
   const sku=identity(product),label=a=>typeof a.innerText==='string'?a.innerText.slice(0,200):'';
   const basename=current.pathname.split('/').filter(Boolean).at(-1);
   const expectedHrefs=['product/'+sku+'/reviews','product/'+basename+'/reviews',current.origin+'/product/'+basename+'/reviews'];
   const exactHref=a=>expectedHrefs.includes(a.getAttribute('href'));
   const labelPattern=a=>/^[0-5](?:[.,][0-9])?\s*[•·]\s*[0-9\s\u2009\u202f]+\s+отзыв(?:а|ов)?$/i.test(label(a).trim());
   const sameSKU=exactHref;
   reviewCandidates=anchors.filter(a=>visible(a)&&exactHref(a)&&a.getAttribute('target')==='_self'&&labelPattern(a));
   // The native section already exists under the comments anchor in SSR. Scroll
   // it into view instead of clicking a relative href before router hydration.
   const sections=[...document.querySelectorAll('[data-widget="webReviewTabs"]')];
   if(sections.length<=8)reviewSections=sections.filter(section=>{
    const anchor=section.closest('[data-widget="paginator"]')?.previousElementSibling;
    return visible(section)&&anchor?.id==='comments'&&anchor.getAttribute('data-widget')==='webAnchor';
   });
   const bullet=anchors.some(a=>label(a).includes('•')),middot=anchors.some(a=>label(a).includes('·'));
   let generic=0,fallback=0,nonempty=0;
   for(const node of nodes){
    if(!visible(node)||node.parentElement?.closest(selector))continue;
    const native=!!nativeCard(node),latest=native&&latestLayout(node);
    const hasGeneric=!latest&&!!genericReviewText(node);if(hasGeneric)generic++;
    const hasFallback=native&&!!nativeReviewText(node,latest);if(hasFallback)fallback++;
    if(hasGeneric||hasFallback)nonempty++;
   }
   review_ui={document_ready:['loading','interactive','complete'].includes(document.readyState)?document.readyState:'unknown',
    document_visibility:['visible','hidden','prerender'].includes(document.visibilityState)?document.visibilityState:'unknown',
    score_widget_count:count([...document.querySelectorAll('[data-widget="webSingleProductScore"]')]),score_anchor_count:count([...document.querySelectorAll('[data-widget="webSingleProductScore"] a[href]')]),
    score_visible_anchor_count:count(anchors.filter(visible)),score_raw_href_match_count:count(anchors.filter(a=>exactHref(a))),
    score_same_sku_count:count(anchors.filter(sameSKU)),score_target_self_count:count(anchors.filter(a=>a.getAttribute('target')==='_self')),
    score_label_present_count:count(anchors.filter(a=>label(a).trim())),score_label_newline_count:count(anchors.filter(a=>/[\r\n]/.test(label(a)))),
    score_label_pattern_count:count(anchors.filter(labelPattern)),score_label_review_noun_count:count(anchors.filter(a=>/отзыв/i.test(label(a)))),
    score_separator:bullet&&middot?'mixed':bullet?'bullet':middot?'middot':'none',
    score_candidate_count:count(reviewCandidates),review_section_count:count(sections),review_section_candidate_count:count(reviewSections),
    review_widget_count:count([...document.querySelectorAll('[data-widget="webListReviews"]')]),review_uuid_count:count([...document.querySelectorAll('[data-review-uuid]')]),
    review_node_count:count(nodes),review_visible_node_count:count(nodes.filter(visible)),review_generic_body_count:Math.min(100,generic),review_fallback_body_count:Math.min(100,fallback),review_nonempty_body_count:Math.min(100,nonempty)};
  }
  for(const node of nodes){
   if(!visible(node)||node.parentElement?.closest(selector))continue;
   const native=!!nativeCard(node),latest=native&&latestLayout(node);
   const bodyText=(!latest&&genericReviewText(node))||(native&&nativeReviewText(node,latest));
   const id=clean(node.getAttribute('data-review-id')||node.getAttribute('data-review-uuid')||node.getAttribute('data-feedback-id'),128)||null;
   if(id&&ids.has(id))continue;
   const ratingNode=latest?null:genericSlot(node,'[itemprop="ratingValue"],.feedback__rating,[data-testid="review-rating"]');
   const ratingText=clean(ratingNode?.getAttribute('content')||ratingNode?.getAttribute('aria-label')||ratingNode?.innerText,80);
   const match=ratingText.match(/^([0-5](?:[.,]\d)?)\s*(?:из\s*5|\/\s*5|зв[её]зд[аы]?)?$/i);
   const time=latest?null:genericSlot(node,'time');
   let rating=match?Number(match[1].replace(',','.')):null,date=clean(time?.getAttribute('datetime')||time?.innerText,100)||null;
   if(native){
    if(!date){
     const day=single(own(node,latest?latestHeader+' > div.rpProduct_d1a':':scope .rpProduct_d0a > .rpProduct_a1d'));
     if(day&&(!latest||!day.childElementCount))date=reviewText(day).slice(0,100)||null;
    }
    if(rating===null)rating=nativeReviewRating(node,latest);
   }
   if(!bodyText&&!(native&&id&&rating!==null))continue;
   if(id)ids.add(id);
   const images=native?nativeReviewPhotos(node):own(node,'img');
   reviews.push({review_id:id,text:bodyText||null,rating,date_text:date,
    variant_text:latest?null:clean(genericSlot(node,'[data-testid="review-variant"],.feedback__params')?.innerText,200)||null,
    scope:'unknown',purchase_verified:false,
    image_urls:[...new Set(images.map(x=>photo(x.currentSrc||x.src)).filter(Boolean))].slice(0,4)});
   if(reviews.length>=limit)break;
  }
  if(!reviews.length&&revealReviews===true&&store==='ozon'){
   // The same observed predicate supplies both readiness telemetry and action.
   // This invocation never clicks the relative score href or follows a supplied URL.
   const ack=(attempted,outcome,error)=>({page_url:location.href,review_action:{attempted,outcome},...(review_ui?{review_ui}:{}),...(error?{error}:{})});
   if(review_ui?.document_ready!=='complete'||review_ui?.document_visibility!=='visible'||reviewCandidates.length!==1||reviewSections.length!==1)return ack(false,'not_ready','REVIEWS_NOT_OBSERVED');
   const section=reviewSections[0];let attempted=false;
   try{
    if(location.href!==expectedURL)return ack(false,'refused','PAGE_CHANGED');
    if(section.isConnected===false||!visible(section))return ack(false,'not_ready','REVIEWS_NOT_OBSERVED');
    attempted=true;section.scrollIntoView({block:'start',behavior:'instant'});
    return location.href===expectedURL?ack(true,'dispatched'):ack(true,'unknown','PAGE_CHANGED');
   }catch{return ack(attempted,'unknown','BROWSER_REQUEST_FAILED');}
  }
  if(reviews.length&&revealReviews===true&&store==='ozon')return finish({product_url:product,reviews,scope:'loaded_reviews_variant_unknown',review_action:{attempted:false,outcome:'already_loaded'},...(review_ui?{review_ui}:{})});
  return reviews.length?finish({product_url:product,reviews,...(navigation?{review_navigation:navigation}:{}),scope:'loaded_reviews_variant_unknown',...(review_ui?{review_ui}:{})}):{error:'REVIEWS_NOT_OBSERVED',...detailsState,
   ...(store==='ozon'&&!fresh&&!standalone&&reviewCandidates.length===1?{native_review_route_observed:true}:{}),
   ...(review_ui?{review_ui}:{})};
 }
 if(store==='samokat'&&kind==='catalog'&&(expectedQuery!==undefined||current.pathname==='/search')){
  const query=current.searchParams.get('value');
  if(current.pathname!=='/search'||current.hash||current.searchParams.size!==1||!query?.trim()||
    expectedQuery!==undefined&&query!==expectedQuery)return {error:'SEARCH_QUERY_UNVERIFIED'};
  const input=uniqueVisible('header input[placeholder="Искать в Самокате"]');
  if(!input)return {error:'CATALOG_NOT_READY'};
  if(input.value!==query)return {error:'SEARCH_QUERY_UNVERIFIED'};
 }else if(expectedQuery!==undefined&&!fresh){
  if(store!=='lavka')return {error:'SEARCH_QUERY_UNVERIFIED'};
  const inputs=[...document.querySelectorAll('input[type="search"],input[role="searchbox"],input[placeholder*="Поиск"],input[placeholder*="Найти"]')].filter(visible);
  if(inputs.length!==1||inputs[0].value!==expectedQuery)return {error:'SEARCH_QUERY_UNVERIFIED'};
 }
 // Delivery is a separate native PDP observation; no cart/address actions.
 const productDelivery=url=>{
  const sku=identity(url);
  const textOf=node=>{if(!visible(node))return null;const value=clean(node.innerText,301);return value&&value.length<=300?value:null;};
  const covered=(node,values)=>{const value=textOf(node);return value!==null&&value.replace(/\s/g,'')===values.filter(Boolean).join('').replace(/\s/g,'');};
  if(store==='lamoda'){
   const roots=[...document.querySelectorAll('.ui-product-page__delivery-info')];
   if(roots.length>8)return undefined;
   const shown=roots.filter(visible);if(shown.length!==1)return undefined;
   const root=shown[0],cities=[...root.querySelectorAll('.ui-product-page__delivery-action-city')];
   if(cities.length!==1)return undefined;
   const city=cities[0],to_text=textOf(city),cityParent=city.parentElement;
   if(!to_text||cityParent?.parentElement!==root||textOf(cityParent)!=='Доставим в '+to_text)return undefined;
   const rows=[...root.querySelectorAll(':scope > div')];if(rows.length>12)return undefined;
   const options=[],types=new Set();
   for(const row of rows){
    if(row===cityParent||!visible(row)||row.matches('.ui-product-page__delivery-info-tryon-or-verify'))continue;
    const matched=['courier','pickup'].filter(type=>row.matches('.ui-product-page__delivery-info-'+type));
    if(matched.length!==1||types.has(matched[0]))return undefined;types.add(matched[0]);
    const type=matched[0],methods=[...row.querySelectorAll('.ui-product-page__delivery-action-'+type)];
    if(methods.length!==1)return undefined;
    const method=methods[0],parent=method.parentElement,caption=method.nextElementSibling;
    if(!parent||parent.children.length!==2||parent.children[0]!==method||parent.children[1]!==caption||caption?.tagName!=='SPAN')return undefined;
    const method_text=textOf(method),terms=textOf(caption);
    if(!method_text||!terms||textOf(parent)!==method_text+' — '+terms||textOf(row)!==textOf(parent))return undefined;
    // Preserve the lower bound and every trailing fee condition as wording.
    // An unfamiliar caption stays intact instead of guessing its date or fee.
    const split=terms.match(/^(.+?),\s*((?:от\s+)?[0-9][0-9\s]*(?:[.,][0-9]{1,2})?\s*₽(?:\s+.*)?)$/u);
    options.push({method_text,fulfillment_mode:type,when_text:split?split[1]:terms,cost_text:split?split[2]:null,selected:null,source:'visible_dom'});
   }
   return options.length?{product_sku:identity(url),to_text,ships_from_text:null,options}:undefined;
  }
  if(store==='wildberries'){
   const summaries=[...document.querySelectorAll('.product-page[data-testid="'+sku+'"] :is([class^="productSummary--"],[class*=" productSummary--"])')];
   if(summaries.length>8)return undefined;
   const shown=summaries.filter(visible);if(shown.length!==1)return undefined;
   const blocks=[...shown[0].querySelectorAll('[class^="productPageDelivery--"]')];
   if(blocks.length>8)return undefined;
   const active=blocks.filter(visible);if(active.length!==1)return undefined;
   const infos=[...active[0].querySelectorAll('[class^="deliveryInfoWrap--"]')];
   if(infos.length!==1)return undefined;
   const summary_text=textOf(active[0]);
   if(!summary_text||summary_text!==textOf(infos[0]))return undefined;
   const explicit=summary_text.match(/^((?:курьером|доставка курьером|самовывоз|в пункт выдачи))\s+[—–]\s+([^,]+)(?:,\s+((?:от )?(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d{1,2})? ?₽(?:\s+.+)?|бесплатно))?$/iu);
   const options=explicit?[{method_text:explicit[1],fulfillment_mode:fulfillment(explicit[1]),when_text:explicit[2],cost_text:explicit[3]??null,selected:null,source:'visible_dom'}]:[];
   return {product_sku:sku,source:'visible_dom',summary_text,to_text:null,ships_from_text:null,options};
  }
  if(store==='yandex_market'){
   const root=uniqueVisible('[data-auto="product-page"] [data-auto="main"] [data-zone-name="productSnippet"] [data-auto="delivery"]');
   if(!root)return undefined;
   const options=[],rows=root.querySelectorAll(':scope > [data-auto="delivery-option"]');
   if(rows.length>8)return undefined;
   for(const row of rows){
    if(!visible(row))continue;
    const method_text=textOf(uniqueVisible(':scope > [data-auto="delivery-method"]',row));
    const when_text=textOf(uniqueVisible(':scope > [data-auto="delivery-date"]',row));
    const cost_text=textOf(uniqueVisible(':scope > [data-auto="delivery-price"]',row));
    const fulfillment_mode=fulfillment(method_text);
    if(!method_text||fulfillment_mode==='unknown'||!covered(row,[method_text,when_text,cost_text]))return undefined;
    options.push({method_text,fulfillment_mode,when_text,cost_text,selected:null,source:'visible_dom'});
   }
   const minimum_order_text=minimumOrder(textOf(uniqueVisible(':scope > [data-auto="minimum-order"]',root)));
   const summary_text=textOf(root);
   return summary_text?{product_sku:sku,source:'visible_dom',summary_text,to_text:null,ships_from_text:null,options,...(minimum_order_text?{minimum_order_text}:{})}:undefined;
  }
  if(store==='aliexpress'){
   const roots=[...document.querySelectorAll('[data-testid="RedProductDelivery"]')];
   if(roots.length>8)return undefined;
   const shown=roots.filter(visible);if(shown.length!==1)return undefined;
   const lists=[...shown[0].querySelectorAll('ul[class^="RedProductDelivery_RedProductDelivery__deliveryMethodsList__"]')].filter(visible);
   if(lists.length!==1)return undefined;
   const rows=[...lists[0].querySelectorAll(':scope > li')];if(!rows.length||rows.length>8)return undefined;
   const options=[];
   for(const row of rows){
    if(!visible(row))continue;
    if(!row.matches('[class^="RedProductDelivery_DeliveryMethodItem__item__"]'))return undefined;
    const summaries=[...row.querySelectorAll(':scope > p[class^="RedProductDelivery_DeliveryMethodItem__datePrice__"]')];
    if(summaries.length!==1||!visible(summaries[0]))return undefined;
    const spans=[...summaries[0].querySelectorAll(':scope > span')],costs=[...summaries[0].querySelectorAll('[class*=" RedProductDelivery_DeliveryMethodItem__price__"]')];
    if(spans.length!==2||costs.length!==1||costs[0]!==spans[1]||!visible(spans[0]))return undefined;
    const methods=[...spans[0].querySelectorAll('[class^="RedProductDelivery_DeliveryMethodItem__groupName__"]')];
    if(methods.length!==1||methods[0].parentElement!==spans[0])return undefined;
    const method_text=textOf(methods[0]),cost_text=textOf(costs[0]),parts=[...spans[0].childNodes];
    if(!method_text||!cost_text||parts.length>8||parts.some(part=>part.nodeType!==3&&part!==methods[0]))return undefined;
    const when=clean(parts.filter(part=>part.nodeType===3).map(part=>part.textContent).join(''),301);
    if(when.length>300||!covered(spans[0],[when,method_text])||!covered(summaries[0],[textOf(spans[0]),cost_text])||!covered(row,[textOf(summaries[0])]))return undefined;
    const fulfillment_mode=fulfillment(method_text);
    options.push({method_text,fulfillment_mode,when_text:when||null,cost_text,selected:null,source:'visible_dom'});
   }
   return options.length?{product_sku:identity(url),to_text:null,ships_from_text:null,options}:undefined;
  }
  if(store!=='ozon')return undefined;
  const roots=[...document.querySelectorAll('[data-widget="webStickyColumn"] .pdp_a5b')];
  if(roots.length>8)return undefined;
  const candidates=roots.filter(root=>{
   if(!visible(root))return false;
   const headings=[...root.querySelectorAll('h2')];
   return headings.length===1&&textOf(headings[0])==='Доставка и возврат';
  });
  if(candidates.length!==1)return undefined;
  const root=candidates[0],rows=[...root.querySelectorAll('.pdp_aq8')];
  if(rows.length>20)return undefined;
  const options=[];let to_text=null,ships_from_text=null,address_note_text=null,stock_note_text=null,minimum_order_text=null,addressSeen=false;
  const label=(body,selector,required=false)=>{
   const nodes=[...body.querySelectorAll(selector)];
   if(nodes.length>1||required&&nodes.length!==1)return {invalid:true};
   if(!nodes.length)return {text:null};
   const value=textOf(nodes[0]);return value?{text:value}:{invalid:true};
  };
  for(const row of rows){
   if(!visible(row))continue;
   const addresses=[...row.querySelectorAll('.pdp_t7')];
   if(addresses.length){
    if(addressSeen||addresses.length!==1||!visible(addresses[0]))return undefined;
    addressSeen=true;
    const city=label(addresses[0],':scope > span.tsCompact400Small',true),warehouse=label(addresses[0],':scope > span.tsBody300XSmall');
    if(city.invalid||warehouse.invalid||!covered(addresses[0],[city.text,warehouse.text])||!covered(row,[textOf(addresses[0])]))return undefined;
    to_text=city.text;
    if(warehouse.text&&/склад|^из\s/i.test(warehouse.text))ships_from_text=warehouse.text;else address_note_text=warehouse.text;
    continue;
   }
   if(row.querySelector('.pdp_a8q')&&!clean(row.innerText,301))continue;
   const bodies=[...row.querySelectorAll(':scope > span.q6b3_10_2-a')];
   if(bodies.length!==1||!visible(bodies[0]))return undefined;
   if(row.matches?.('.pdp_aq8.pdp_aq9')){
    const icons=[...row.querySelectorAll(':scope > .pdp_qa8')],captions=[...bodies[0].querySelectorAll(':scope > span.tsCompact400Small')];
    if(stock_note_text!==null||icons.length!==1||!visible(icons[0])||captions.length!==2)return undefined;
    const status=textOf(captions[0]),quantity=textOf(captions[1]);
    if(status!=='В наличии'||!/^— осталось [1-9][0-9]{0,8} штук!$/u.test(quantity??'')||
     !covered(bodies[0],[status,quantity])||!covered(row,[textOf(bodies[0])]))return undefined;
    // This is retailer wording, not stock or address availability evidence.
    stock_note_text=textOf(bodies[0]);continue;
   }
   const min=minimumOrder(textOf(bodies[0]));
   if(min){
    if(minimum_order_text||!covered(row,[min]))return undefined;
    minimum_order_text=min;continue;
   }
   const method=label(bodies[0],':scope > span.tsCompact400Small',true),when=label(bodies[0],':scope > span.tsBody300XSmall');
   const badges=[...row.querySelectorAll('.pdp_qa9 [title]')].filter(visible);
   if(method.invalid||when.invalid||badges.length>1)return undefined;
   const cost_text=badges.length?textOf(badges[0]):null;
   if(badges.length&&(!cost_text||clean(badges[0].getAttribute('title'),301)!==cost_text))return undefined;
   if(!covered(bodies[0],[method.text,when.text])||!covered(row,[textOf(bodies[0]),cost_text]))return undefined;
   const fulfillment_mode=fulfillment(method.text);
   options.push({method_text:method.text,fulfillment_mode,when_text:when.text,cost_text,selected:null,source:'visible_dom'});
   if(options.length>8)return undefined;
  }
  return options.length?{product_sku:sku,to_text,ships_from_text,address_note_text,stock_note_text,options,...(minimum_order_text?{minimum_order_text}:{})}:undefined;
 };
 const variantID=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(value)?value:null;
 const variantAttrs=['data-variant-id','data-sku-id','data-chrt-id'];
 // Undefined is absent; null is malformed or conflicting, never a match.
 const elementVariant=node=>{
  let id;
  for(const key of variantAttrs){
   const value=node?.getAttribute?.(key);if(value==null)continue;
   if(!variantID(value)||id!==undefined&&id!==value)return null;
   id=value;
  }
  return id;
 };
 const variantRecord=(id,size,color,source)=>({id,label:[color,size].filter(Boolean).join(' / '),size,color,source});
 const publicState=(node,max=262144)=>{
  const raw=node?.getAttribute('data-state');
  if(!raw||raw.length>max)return null;
  try{return JSON.parse(raw);}catch{return null;}
 };
 const ozonWidgetState=(name,max)=>{
  const nodes=document.querySelectorAll('[id^="state-'+name+'-"][data-state]');
  if(nodes.length!==1||!outsideCommerce(nodes[0]))return null;
  // The state registry may be detached from the visible widget. Each caller
  // must corroborate the SKU and rendered content independently.
  const host=nodes[0].closest?.('[data-widget]');
  return host&&host.getAttribute('data-widget')!==name?null:publicState(nodes[0],max);
 };
 const ozonColorCaption=(widget,color)=>{
  const captions=(widget.innerText??'').split('\n').filter(line=>/^Цвет(?:\s|:)/iu.test(line.trim()));
  return captions.length===1&&bounded(captions[0],90)?.replace(/^Цвет\s*:?\s*/iu,'').toLowerCase()===color.toLowerCase();
 };
 // A visible but unresolved selector is not evidence of a single-variant product.
 let variantControls=false,missingSelection=false;
 const ozonApparelVariant=(widget,id)=>{
  const items=ozonWidgetState('universalAspects')?.items;
  if(!Array.isArray(items)||items.length>24)return null;
  const active=type=>{
   const rows=items.filter(item=>item?.type===type);
   if(!rows.length)return [];
   if(rows.length!==1)return null;
   const variants=rows[0][type]?.variants;
   return Array.isArray(variants)&&variants.length<=100?variants.filter(v=>v?.common?.isSelected===true):null;
  };
  const colors=active('imageAspect'),sizes=active('sizeAspect');
  if(!colors||colors.length>1||!sizes||sizes.length>1)return null;
  missingSelection=items.some(item=>item?.type==='sizeAspect'&&!sizes.length||item?.type==='imageAspect'&&!colors.length);
  let size=null,color=null;
  // The chosen size is a swatch, not one of the neighboring size links.
  const renderedSizes=[...widget.querySelectorAll('.pdp_fa8 .tsCompactControl400Small')].filter(visible);
  if(renderedSizes.length!==sizes.length)return null;
  if(sizes.length){
   const option=sizes[0],link=option.common.refreshDeeplink;
   if(typeof link!=='string'||identity(link)!==id)return null;
   size=bounded(option.text?.text,80);
   if(!size||bounded(renderedSizes[0].innerText,80)!==size)return null;
  }
  if(colors.length){
   const link=colors[0].common.refreshDeeplink;
   if(typeof link!=='string')return null;
   if(identity(link)!==id){
    // When the selected color is collapsed into “all options”, the modal
    // link identifies the current SKU instead of linking to the PDP.
    let target;try{target=new URL(link,location.href);}catch{return null;}
    if(target.origin!==current.origin||target.username||target.password||target.hash||target.pathname!=='/modal/apparel-aspects'||
     !['aspect_start_sku','from_sku','product_id'].every(key=>{const values=target.searchParams.getAll(key);return values.length===1&&values[0]===id;}))return null;
   }
   const captions=items.map(item=>item?.type==='text'?item.text?.text?.tappableText?.text?.text:null)
    .filter(text=>typeof text==='string').map(text=>/^<span style="color: var\(--textSecondary\);">Цвет<\/span>\s+([^<>]{1,80})$/u.exec(text)?.[1]).filter(Boolean);
   if(captions.length!==1)return null;
   color=bounded(captions[0],80);
   if(!color||!ozonColorCaption(widget,color))return null;
  }
  return size||color?variantRecord(id,size,color,'ozon_web_aspects'):null;
 };
 const ozonVariant=url=>{
  const widgets=document.querySelectorAll('[data-widget="webAspects"],[data-widget="universalAspects"]');
  if(widgets.length>64){variantControls=true;return null;}
  let widget=null;
  for(const node of widgets)if(visible(node)){
   variantControls=true;
   if(widget)return null;
   widget=node;
  }
  const id=variantID(identity(url));
  if(!widget||!id||!outsideCommerce(widget))return null;
  if(widget.getAttribute('data-widget')==='universalAspects')return ozonApparelVariant(widget,id);
  const aspects=ozonWidgetState('webAspects')?.aspects;
  if(!Array.isArray(aspects)||aspects.length>24)return null;
  const choices={size:null,color:null};
  for(const aspect of aspects){
   const key=typeof aspect?.aspectKey==='string'?aspect.aspectKey.toLowerCase():'';
   if(key!=='size'&&key!=='color'){
    const active=Array.isArray(aspect?.variants)&&aspect.variants.length<=100?aspect.variants.filter(v=>v?.active===true):[];
    if(active.length!==1||active[0].sku!==id)missingSelection=true;
    continue;
   }
   const variants=aspect.variants;
   if(choices[key]!==null||!Array.isArray(variants)||variants.length>100)return null;
   const active=variants.filter(item=>item?.active===true);
   if(active.length!==1||active[0].sku!==id||typeof active[0].link!=='string'||identity(active[0].link)!==id)return null;
   choices[key]=bounded(active[0].data?.searchableText,80);
   if(!choices[key])return null;
  }
  if(choices.color&&!ozonColorCaption(widget,choices.color))return null;
  return choices.size||choices.color?variantRecord(id,choices.size,choices.color,'ozon_web_aspects'):null;
 };
 const selectedVariant=(url,wbRoot)=>{
  const selectors={
   ozon:'[data-widget="webAspects"] [data-testid="product-variants"]',
   wildberries:wbRoot+' [data-testid="product-variants"]',
   lamoda:'.ui-product-page [data-testid="product-variants"]',
   aliexpress:'[data-testid="HazeProductSku"],[data-testid="RedProductSku"]',
   yandex_market:'[data-auto="product-page"] [data-auto="main"] [data-auto="product-variants"]'
  };
  if(!selectors[store])return null;
  const candidates=[...document.querySelectorAll(selectors[store])].filter(visible);
  if(!candidates.length)return store==='ozon'&&!fresh?ozonVariant(url):null;
  variantControls=true;
  if(candidates.length!==1)return null;
  const root=candidates[0];
  if(root.closest?.('aside,[role="dialog"],[data-testid="cart"],[data-testid="checkout"]'))return null;
  const groups=root.querySelectorAll('[data-variant-dimension="size"],[data-variant-dimension="color"]');
  if(!groups.length||groups.length>8)return null;
  const choices={size:null,color:null},rootID=elementVariant(root);let id=rootID;
  if(rootID===null)return null;
  for(const group of groups){
   if(!visible(group))continue;
   const dimension=group.getAttribute('data-variant-dimension');
   if(choices[dimension]!==null)return null;
   const options=group.querySelectorAll('input[type="radio"]:checked,[aria-checked="true"],[aria-selected="true"],button[aria-pressed="true"]');
   if(options.length>64)return null;
   const active=[...options].filter(option=>(option.type!=='radio'||option.checked===true)&&
    (visible(option)||[...(option.labels??[])].some(visible)));
   if(active.length!==1)return null;
   const option=active[0];
   const optionID=elementVariant(option);
   if(optionID===null||!optionID&&!rootID||id&&optionID&&optionID!==id)return null;
   id=id??optionID;
   const captions=option.type==='radio'?[...(option.labels??[])].filter(visible):[option];
   if(captions.length>1)return null;
   choices[dimension]=bounded(captions[0]?.innerText,80)||bounded(option.getAttribute('aria-label'),80);
   if(!choices[dimension])return null;
  }
  if(!id||!choices.color&&!choices.size)return null;
  if(store==='aliexpress'){
   const params=current.searchParams.getAll('sku_id');
   if(params.length&&(params.length!==1||params[0]!==id))return null;
  }
  return variantRecord(id,choices.size,choices.color,'visible_dom');
 };
 function flexibleDelivery(){
  const faq=uniqueVisible('nav[class*="Drawer_drawer__"] [class*="FaqDrawer_root__"]');
  if(!faq)return false;
  const rows=faq.querySelectorAll(':scope > [class*="Accordion_accordion__"]');
  if(rows.length>40)return false;
  const matches=[...rows].filter(row=>clean(uniqueVisible(':scope > [class*="Accordion_header__"] [class*="Accordion_title__"]',row)?.innerText)==='Можно сделать заказ на любую сумму?');
  if(matches.length!==1)return false;
  const body=uniqueVisible(':scope > [class*="Accordion_content__"]',matches[0]);
  return !!body&&body.clientHeight>0&&body.scrollHeight<=body.clientHeight+1&&
   clean(body.innerText).startsWith('Да, теперь можно не добирать минимальную сумму заказа. Вы можете выбрать гибкие условия доставки при оформлении.');
 }
 const samokatMain=()=>uniqueVisible('main');
 const samokatCard=':is([data-testid="product-card"],article[itemtype="https://schema.org/Product"])';
 const samokatPrice='[data-testid="product-price"],[itemprop="price"]';
 function samokatAmount(root){
  const price=uniqueVisible('[class*="ProductCardActions_text__"]',root);
  if(!price||price.children.length!==1)return '';
  const amounts=price.firstElementChild.children;
  if(amounts.length!==1&&!(amounts.length===2&&amounts[0].matches('[class*="ProductCardActions_oldPrice__"]')))return '';
  const current=amounts[amounts.length-1];
  if(!current.matches('span')||current.children.length||current.matches('[class*="ProductCardActions_oldPrice__"]'))return '';
  const value=readPriceText(current,80,null,64);
  return /^\d+(?: \d{3})*(?:[.,]\d{1,2})? ₽$/u.test(value)?value:'';
 }
 function samokatTitle(title,pack){
  if(!title)return '';
  const name=bounded(title.innerText,260),size=pack&&bounded(pack.innerText,35);
  if(!name)return '';
  return size&&/^\d+(?:[.,]\d+)? (?:мл|л|г|кг|шт\.?)$/iu.test(size)?`${name}, ${size}`:name;
 }
 function samokatFood(root){
  const labels=[...root.querySelectorAll('[class*="ProductAttribute_title__"]')].filter(el=>visible(el)&&clean(el.innerText)==='Состав');
  const body=labels.length===1?labels[0].nextElementSibling:null;
  const ingredients=visible(body)&&body.matches('[class*="AnimatedDropdownText_content__"]')&&body.scrollHeight<=body.clientHeight+1?bounded(body.innerText,4000):null;
  const panel=uniqueVisible(':scope > [class*="ProductNutritionsV2_root__"]',root);
  const selected=panel&&uniqueVisible('[class*="ProductNutritionsV2_item_active__"]',panel);
  const basis=selected&&bounded(selected.innerText,100);
  if(!basis)return {ingredients};
  const nutrition={basis},keys=new Map([['Ккал','energy_kcal'],['Белки','protein_g'],['Жиры','fat_g'],['Углеводы','carbs_g']]);
  const rows=panel.querySelectorAll('[class*="ProductNutritionsV2_nutrition__"]');
  if(rows.length>8)return {ingredients};
  for(const row of rows){
   if(!visible(row)||row.children.length!==2)continue;
   const [amount,label]=row.children,key=keys.get(clean(label.innerText));
   if(!key||!visible(label)||!visible(amount))continue;
   if(key in nutrition)return {ingredients};
   const value=clean(amount.innerText,30);
   if(key==='energy_kcal'||value.endsWith(' г'))nutrition[key]=value.replace(/ г$/u,'');
  }
  return {ingredients,nutrition};
 }
 const samokatProduct=()=>{
  const url=canonical(location.href);if(!url)return {error:'WRONG_PAGE'};
  const drawers=document.querySelectorAll('[class*="ProductDetailsDrawer_content__"]');
  if(drawers.length){
   const content=drawers[0],links=document.querySelectorAll('link[rel="canonical"]');
   if(drawers.length!==1||!visible(content)||links.length!==1||links[0].getAttribute('href')!==url)return {error:'CATALOG_NOT_READY'};
   const title=uniqueVisible(':scope > [class*="ProductTitle_root__"]',content);
   const name=title&&samokatTitle(uniqueVisible(':scope > h1',title),uniqueVisible(':scope > span',title));
   if(!meaningful(name))return {error:'CATALOG_NOT_READY'};
   const actions=uniqueVisible(':scope > [class*="ProductDetailsDrawer_priceButtonContainer__"]',content);
   add(url,name,actions?samokatAmount(actions):'',null);
   return finish({items:rows,...(groceryDetails?samokatFood(content):{})});
  }
  const root=samokatMain(),heading=root&&uniqueVisible('h1',root);
  const name=heading&&outsideCommerce(heading)&&bounded(heading.innerText,300);
  if(!meaningful(name))return {error:'CATALOG_NOT_READY'};
  const prices=root.querySelectorAll(samokatPrice);
  const matches=prices.length<=64?[...prices].filter(node=>visible(node)&&outsideCommerce(node)&&!node.closest(samokatCard)):[];
  const caption=matches.length===1?readPriceText(matches[0],180,null,64):'';
  return finish({items:[{url,name,sku:identity(url),price_text:caption||null,price_source:caption?'visible_dom':null,
   price_candidates:caption?[{text:caption,source:'visible_dom'}]:[],image_url:null,image_urls:[],available:null,price_verified:false}]});
 };
 const outsideCommerce=node=>!node.closest?.('aside,[role="dialog"],[data-testid="cart"],[data-testid="mini-cart"],[data-testid="checkout"],[data-testid="recommendations"]');
 function ozonFood(){
  const headings=[...document.querySelectorAll('[data-widget="webDescription"] h3')].filter(h=>visible(h)&&clean(h.innerText)==='Состав');
  const body=headings.length===1?headings[0].nextElementSibling:null;
  const ingredients=body?.tagName==='P'&&visible(body)&&body.nextElementSibling?.tagName!=='P'?clean(body.innerText,4001):null;
  const panels=[...document.querySelectorAll('[data-widget="webNutritionInfo"]')].filter(visible);
  if(panels.length!==1)return {ingredients};
  const [title,values]=panels[0].children;
  const basis=visible(title)&&clean(title.innerText).match(/^Пищевая ценность продукта (на 100 (?:г|мл)):?$/iu)?.[1];
  if(!basis||!visible(values))return {ingredients};
  const keys=new Map([['белки','protein_g'],['жиры','fat_g'],['углеводы','carbs_g'],['ккал','energy_kcal']]);
  const nutrition={basis};
  for(const row of values.children){
   if(!visible(row)||row.children.length!==2)continue;
   const [amount,label]=row.children;
   if(!visible(amount)||!visible(label))continue;
   const key=keys.get(clean(label.innerText).toLowerCase());
   if(!key)continue;
   if(key in nutrition)return {ingredients};
   nutrition[key]=clean(amount.innerText,20);
  }
  return {ingredients,nutrition};
 }
 const rows=[],seen=new Set();let search_navigation=null,price_ui=null,catalog_signature,catalogAnchors;
 const marketPriceBlock='[data-zone-name="price"]';
 const marketOfferPrice='[data-auto="product-page"] [data-auto="main"] [data-zone-name="productSnippet"] '+marketPriceBlock;
 const marketCurrentPrice='[data-auto="snippet-price-current"]';
 const marketOldPrice='[data-auto="snippet-price-old"]';
 const marketPrice=node=>{
  if(!node)return '';
  const current=[...node.querySelectorAll(marketCurrentPrice)].filter(visible);
  if(current.length!==1)return '';
  // Market catalog prices are nested more than 32 elements deep. Read only
  // the current amount and its own badge, apart from old prices and discounts.
  const ancestorLimit=64;
  const amount=readPriceText(current[0],80,marketOldPrice,ancestorLimit);
  if(!/^(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d{1,2})? ?₽$/u.test(amount))return '';
  const parent=current[0].parentElement;
  const line=parent?.tagName==='BUTTON'?parent.parentElement:parent;
  const badges=line&&node.contains(line)?line.querySelectorAll(':scope > .ds-textLine > span'):[];
  const pay=[...badges].slice(0,12).some(badge=>visible(badge)&&readPriceText(badge,16,marketOldPrice,ancestorLimit)==='Пэй');
  return pay?amount+' с Яндекс Пэй':amount;
 };
 // UniversalSnippet may enclose the product link or be enclosed by it.
 // A malformed native card must not fall back to whole-card text.
 function aliCard(anchor,url,validName){
  const selector='[data-type="UniversalSnippet"]';
  const parent=anchor.closest(selector),children=anchor.querySelectorAll?.(selector)??[];
  if(!parent&&!children.length)return null;
  if(children.length>1||parent&&children.length||!outsideCommerce(anchor))return false;
  const snippet=parent??children[0];
  if(!visible(snippet)||snippet.getAttribute('data-product-id')!==identity(url))return false;
  const titles=snippet.querySelectorAll('[data-type="PartWrap-Text"][title]');
  if(titles.length>8)return false;
  const names=[...titles].filter(node=>{
   if(!visible(node)||getComputedStyle(node).webkitLineClamp!=='2')return false;
   const value=bounded(node.innerText,300);
   return value&&validName(value)&&bounded(node.getAttribute('title'),300)===value;
  });
  if(names.length!==1)return false;
  const texts=snippet.querySelectorAll('[data-type="PartWrap-Text"]');
  // Delivery captions also contain rubles (e.g. “up to 14 days, from 250 ₽”).
  // Match the amount slot, then keep its entire area to retain conditions.
  const prices=texts.length<=64?[...texts].filter(node=>visible(node)&&/^\d[\d ]*(?:[.,]\d{1,2})? *(?:₽|руб\.?|RUB)(?: |$)/iu.test(readPriceText(node,180,null,64))):[];
  const area=prices.length===1?prices[0].closest('[data-type="LayoutArea"]'):null;
  const price=area&&snippet.contains(area)?readPriceText(area,180,null,64):'';
  const target=new URL(anchor.href),variant=snippet.getAttribute('data-sku-id');
  const navigation=target.href.length<=2000&&/^[1-9][0-9]{0,19}$/.test(variant??'')&&
   target.searchParams.getAll('sku_id').length===1&&target.searchParams.get('sku_id')===variant&&
   target.searchParams.getAll('shpMethod').length<=1&&[...target.searchParams.keys()].every(key=>['sku_id','shpMethod'].includes(key))?url+'?sku_id='+variant:null;
  return {name:names[0].innerText,price,image:productPhoto(snippet.querySelector('img'),url),navigation};
 }
 const cardFacts=(card,url)=>{
  const ratings={ozon:'[data-testid="product-rating"]',wildberries:'.product-card__rating,[data-testid="product-rating"]',
   yandex_market:'[data-auto="rating-value"],[data-auto="rating"]'}[store];
  if(!outsideCommerce(card))return;
  const links=card.querySelectorAll('a[href]');
  if(links.length>30)return;
  const sku=identity(url);
  if([...links].some(link=>{const id=identity(link.href);return id!==null&&id!==sku;}))return;
  const brand=bounded(uniqueVisible('[itemprop="brand"],[data-testid="product-brand"],.product-card__brand,[data-auto="brand"]',card)?.innerText,100);
  const facts=brand?{brand}:{};
  if(!ratings)return facts;
  // A rating and optional count must come from separate semantic slots;
  // never infer either from the price, number bought or overall card text.
  const node=uniqueVisible('[itemprop="ratingValue"],'+ratings,card);
  const value=bounded(node?.innerText,12);
  if(!value||!/^[0-5](?:[.,]\d{1,2})?$/u.test(value))return facts;
  const rating=Number(value.replace(',','.'));
  if(rating>5)return facts;
  const counts={ozon:'[data-testid="product-review-count"]',wildberries:'.product-card__count,[data-testid="product-review-count"]',
   yandex_market:'[data-auto="rating-count"],[data-auto="review-count"]'}[store];
  const countNode=uniqueVisible('[itemprop="reviewCount"],[itemprop="ratingCount"],'+counts,card);
  const match=bounded(countNode?.innerText,50)?.match(/^((?:\d{1,3}(?: \d{3})+|\d+))(?:\s+(?:отзыв(?:а|ов)?|оцен(?:ка|ки|ок)))?$/iu);
  const count=match?Number(match[1].replaceAll(' ','')):null;
  return {...facts,rating:{value:rating,count:count!==null&&count<=1e9?count:null,scope:'unknown',source:'visible_dom'}};
 };
 const add=(url,name,price,image,facts)=>{url=canonical(url);name=clean(name);if(fresh&&(!url||!freshOffers.has(identity(url))))return;if(!url||!meaningful(name)||seen.has(url)||kind==='product'&&identity(url)!==identity(location.href))return;
  const price_text=clean(price,180)||null;
  seen.add(url);rows.push({url,name,price_text,price_source:price_text?'visible_dom':null,
   price_candidates:price_text?[{text:price_text,source:'visible_dom'}]:[],image_url:photo(image),...facts});};
 if(kind==='product'){
  if(store==='samokat')return samokatProduct();
  const url=canonical(location.href);if(!url)return {error:'WRONG_PAGE'};
  const skuBound=['ozon','wildberries','lamoda','aliexpress'].includes(store)||store==='yandex_market'&&current.pathname.startsWith('/card/');
  const matchingSKU=value=>skuBound&&['string','number'].includes(typeof value)&&String(value).toLowerCase()===identity(url);
  const matchingURL=value=>{try{if(typeof value!=='string'||!value.trim())return false;const candidate=new URL(value,location.href);if(candidate.search)return false;if(fresh)candidate.search='?miniapp=supermarket';return identity(candidate.href)===identity(url);}catch{return false;}};
  const consistentIdentity=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&
   (!Object.hasOwn(value,'url')||matchingURL(value.url))&&(!skuBound||!Object.hasOwn(value,'sku')||matchingSKU(value.sku));
  // WB's React layout binds its rendered product root to the current SKU.
  const wbRoot='.product-page[data-testid="'+identity(url)+'"]';
  const names={ozon:['[data-widget="webProductHeading"] h1','h1'],wildberries:['.product-page__title','h1[itemprop="name"]','h1',wbRoot+' h2[class*="productTitle--"]'],lamoda:['[itemprop="name"]','h1'],lavka:['[data-testid="product-title"]','h1'],aliexpress:['h1','[data-testid="product-title"]'],yandex_market:['h1[data-auto="productCardTitle"]','h1[itemprop="name"]']}[store];
  let name=null;for(const selector of names){const node=[...document.querySelectorAll(selector)].find(x=>visible(x)&&meaningful(x.innerText));if(node){name=clean(node.innerText);break;}}
  let structured=null;
  // JSON-LD must explicitly identify this product. An unbound recommendation
  // cannot become the current item merely by omitting its URL.
  for(const script of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0,8)){
   if(script.textContent.length>131072)continue;
   try{let objects=JSON.parse(script.textContent);objects=Array.isArray(objects)?objects:objects?.['@graph']??[objects];
    if(!Array.isArray(objects))continue;
    for(const o of objects.slice(0,30)){
     if(!o||(o['@type']!=='Product'&&!(Array.isArray(o['@type'])&&o['@type'].includes('Product'))))continue;
     const bound=consistentIdentity(o)&&(matchingURL(o.url)||matchingSKU(o.sku));
     if(bound&&meaningful(o.name)){structured=o;break;}
    }
   }catch{}
   if(structured)break;
  }
  name=name||clean(structured?.name);if(!meaningful(name))return {error:'CATALOG_NOT_READY'};
  const selected_variant=selectedVariant(url,wbRoot),selectedID=selected_variant?.id;
  const genericPrice='[data-testid="product-price"]';
  const priceSelectors={ozon:['[data-widget="webPrice"]',genericPrice],wildberries:['.price-block__final-price','.product-page__price-block',wbRoot+' [data-testid="product-price-wallet"]',genericPrice],lamoda:['.x-premium-product-prices','.x-product-price',genericPrice],lavka:[genericPrice,'[class*="product-price"]'],aliexpress:['[data-testid="HazeProductPrice"] [class^="HazeProductPrice_SnowPrice__blockMain__"]',genericPrice],yandex_market:[marketOfferPrice]}[store];
  const priceAncestors=store==='aliexpress'?64:32;
  let priceNode=null,visiblePrice='';
  if(diagnostics===true&&store==='aliexpress'){
   const candidates=[...document.querySelectorAll(priceSelectors[0])];
   const node=candidates[0];let ancestor=node,depth=0,excluded='none';
   for(;ancestor&&depth<priceAncestors;ancestor=ancestor.parentElement,depth++){
    const style=getComputedStyle(ancestor);
    if(style.display==='none'||style.visibility==='hidden'){excluded='hidden';break;}
    if(/^(?:DEL|S|STRIKE)$/.test(ancestor.tagName)||/line-through/.test(style.textDecorationLine??'')){excluded='struck';break;}
   }
   price_ui={candidate_count:Math.min(100,candidates.length),visible_count:Math.min(100,candidates.filter(visible).length),readable_count:Math.min(100,candidates.filter(x=>!!readPriceText(x,180,null,priceAncestors)).length),ancestor_depth:Math.min(depth,32),ancestor_excluded:excluded};
  }
  for(const selector of priceSelectors){
   // In the native Ozon price widget this historical amount uses a drawn strike.
   const excluded=store==='ozon'&&selector===priceSelectors[0]?'.pdp_j6b > span.pdp_jb4.pdp_b5j.pdp_j3b,.pdp_bi5 > span.pdp_i2b.pdp_ib3.pdp_bi2':null;
   const nodes=document.querySelectorAll(selector);
   if(nodes.length>64)break;
   const matches=[...nodes].filter(visible)
    .map(node=>({node,caption:store==='yandex_market'?marketPrice(node):readPriceText(node,180,excluded,priceAncestors)})).filter(x=>x.caption);
   if(matches.length>1)break; // Ambiguous prices must not be chosen by DOM order.
   if(matches.length===1){
    priceNode=matches[0].node;visiblePrice=matches[0].caption;break;
   }
  }
  if(store==='aliexpress'&&!priceNode&&(['loading','interactive'].includes(document.readyState)||
   uniqueVisible('[data-testid="HazeProductPrice"][aria-busy="true"]')))return {error:'CATALOG_NOT_READY'};
  if(store==='wildberries'&&priceNode?.getAttribute('data-testid')==='product-price-wallet')visiblePrice=clean(visiblePrice+' с WB Кошельком',180);
  const nativeAliPrice=store==='aliexpress'?priceNode?.closest?.('[data-testid="HazeProductPrice"]'):null;
  // Do not infer a binding from co-location with the selector or the URL query.
  const priceIDs=[elementVariant(priceNode),elementVariant(nativeAliPrice)].filter(id=>id!==undefined);
  let price_variant_id=selectedID&&priceIDs.length&&priceIDs.every(id=>id===selectedID)?selectedID:null;
  if(selectedID&&priceIDs.length&&!price_variant_id)visiblePrice='';
  if(!price_variant_id&&selected_variant?.source==='ozon_web_aspects'&&visiblePrice&&
   uniqueVisible('[data-widget="webPrice"]')===priceNode&&outsideCommerce(priceNode)){
   const state=ozonWidgetState('webPrice'),simple=value=>typeof value==='string'?value.replace(/\s/g,''):'';
   const amount=value=>{const text=simple(value);return /^\d+(?:[.,]\d{1,2})?₽$/.test(text)?text:'';};
   const regular=amount(state?.price),card=amount(state?.cardPrice),rendered=simple(visiblePrice).toLowerCase();
   let bound=false;
   try{
    const link=new URL(state?.link,location.href);
    bound=link.origin===current.origin&&!link.username&&!link.password&&!link.hash&&link.pathname==='/modal/pdpListOfBanks'&&link.searchParams.size===1&&link.searchParams.get('product_id')===selectedID;
   }catch{}
   if(bound&&[['скартой','безкарты'],['сбанками','сдругимибанками']].some(([cardLabel,regularLabel])=>
    regular&&(rendered===regular+regularLabel||!card&&rendered===regular)||
    card&&(rendered===card+cardLabel||regular&&(rendered===card+cardLabel+regular+regularLabel||rendered===regular+regularLabel+card+cardLabel))
   ))price_variant_id=selectedID;
  }
  const offered=Array.isArray(structured?.offers)?structured.offers.length===1?structured.offers[0]:null:structured?.offers;
  // A bound Product does not authorize a different SKU/variant in its Offer.
  const offer=consistentIdentity(offered)&&(!Object.hasOwn(offered,'itemOffered')||consistentIdentity(offered.itemOffered))?offered:null;
  const rawPrice=offer?.price;const ldPrice=(typeof rawPrice==='number'&&Number.isFinite(rawPrice)&&rawPrice>=0||typeof rawPrice==='string'&&/^\d+(?:\.\d{1,2})?$/.test(rawPrice))?clean(String(rawPrice)+' '+String(offer.priceCurrency??''),180):null;
  const candidates=[];if(visiblePrice)candidates.push({text:visiblePrice,source:'visible_dom'});if(ldPrice)candidates.push({text:ldPrice,source:'json_ld'});
  const gallery={ozon:['[data-widget="webGallery"]'],wildberries:['.product-page__slider','.product-page__gallery',wbRoot+' [class*="mediaSlider--"]'],lamoda:['.x-product-gallery','[data-testid="product-gallery"]'],lavka:['[data-testid="product-gallery"]'],aliexpress:['[data-testid="product-gallery"]'],yandex_market:['[data-auto="product-page"] [data-auto="media-viewer-gallery"]']}[store];
  const fashion=store==='wildberries'||store==='lamoda',maxPhotos=fashion||store==='ozon'&&!fresh?30:8;
  const images=[];let boundGallery=false;
  if(selectedID&&gallery.length){
   const root=uniqueVisible(gallery.join(','));
   if(root&&elementVariant(root)===selectedID&&outsideCommerce(root)){
    for(const img of [...root.querySelectorAll('img')].slice(0,64)){
     if(!visible(img))continue;
     const imgID=elementVariant(img);
     if(imgID!==undefined&&imgID!==selectedID)continue;
     // currentSrc/data-src-pb may still hold the old shot while src updates.
     // Use the declared source on this variant-bound node, not a stale decode.
     const value=photo(img.src);
     if(value&&(store!=='wildberries'||new URL(value).pathname.includes('/'+identity(url)+'/images/')))images.push(value);
    }
    boundGallery=images.length>0;
   }
  }
  // Ozon renders the thumbnail rail before the main image. Use only original
  // URLs published for this SKU; never construct a CDN URL by changing its size.
  if(store==='ozon'&&!boundGallery){
   const widgets=document.querySelectorAll('[id^="state-webGallery-"][data-state]');
   const raw=widgets.length===1?widgets[0].getAttribute('data-state'):null;
   if(raw&&raw.length<=524288){
    let state;try{state=JSON.parse(raw);}catch{/* Fall back to the bound Product or visible gallery. */}
    if(matchingSKU(state?.sku)&&Array.isArray(state.images))for(const item of state.images.slice(0,maxPhotos)){
     const value=photo(item?.src);if(value&&/^https:\/\/ir(?:-\d+)?\.ozone\.ru\//.test(value))images.push(value);
    }
    if(selected_variant?.source==='ozon_web_aspects'&&images.length&&outsideCommerce(widgets[0])){
     const root=uniqueVisible(gallery[0]),galleryID=elementVariant(root);
     if(root&&outsideCommerce(root)&&(galleryID===undefined||galleryID===selectedID)){
      // Match observed derivatives against the published originals without
      // inventing URLs. Ignore video cover cards, which are not photos.
      const asset=value=>{
       const src=photo(value);
       if(!src||!/^https:\/\/ir(?:-\d+)?\.ozone\.ru\//.test(src))return null;
       return new URL(src).pathname.replace(/\/wc\d+\//,'/');
      };
      const originals=new Set(images.map(asset)),firstAsset=asset(images[0]);
      const shots=root.querySelectorAll('img');
      let hasFirst=false,consistent=shots.length<=64;
      if(consistent)for(const img of shots){
       if(!visible(img))continue;
       const declared=asset(img.src),decoded=asset(img.currentSrc||img.src);
       if(declared&&decoded&&/^\/s3\/video-\d+\//.test(declared)&&/^\/s3\/video-\d+\//.test(decoded))continue;
       const imgID=elementVariant(img);
       if(imgID!==undefined&&imgID!==selectedID||!originals.has(declared)||!originals.has(decoded)){consistent=false;break;}
       if(declared===firstAsset&&decoded===firstAsset)hasFirst=true;
      }
      boundGallery=consistent&&hasFirst;
     }
    }
   }
  }
  const addStructuredImages=()=>{
   for(const v of (Array.isArray(structured?.image)?structured.image:[structured?.image]).slice(0,maxPhotos)){
    const value=photo(typeof v==='object'?v?.url:v);if(value)images.push(value);
   }
  };
  if(store==='ozon'&&!images.length)addStructuredImages();
  if(!images.length)for(const selector of gallery){
   // WB can render the entire thumbnail rail before the first full slide.
   const nodes=document.querySelectorAll(selector+' img');
   for(let i=0;i<Math.min(nodes.length,maxPhotos===30?64:16);i++){
    const img=nodes[i];if(!visible(img))continue;
    if(selectedID){
     const imgID=elementVariant(img),galleryID=elementVariant(img.closest?.(selector));
     if(imgID!==undefined&&imgID!==selectedID||galleryID!==undefined&&galleryID!==selectedID)continue;
    }
    if(fashion){
     for(const src of [img.currentSrc,img.src,img.getAttribute?.('data-src-pb')]){
      const value=photo(src);if(value)images.push(value);
     }
    }else{
     const value=productPhoto(img,url);
     if(value&&!(store==='ozon'&&/\/wc(?:50|75|100|150)\//.test(value)))images.push(value);
    }
   }
  }
  if(store!=='ozon'&&!boundGallery)addStructuredImages();
  // Keep the order of the observed shots, replacing a thumbnail only when
  // the page itself supplied the corresponding larger file for this SKU.
  let image_urls;
  if(fashion){
   const shots=new Map(),sku=identity(url);
   const og=photo(document.querySelector('meta[property="og:image"]')?.content);
   if(og&&!boundGallery)images.push(og);
   for(const value of images){
    const {hostname,pathname}=new URL(value);
    let key,rank;
    if(store==='wildberries'){
     const m=pathname.match(/^\/vol\d+\/part\d+\/(\d+)\/images\/(big|c\d+x\d+)\/(\d+)\.(?:webp|jpg|avif)$/i);
     if(!m||m[1]!==sku||!/^basket-\d{2,3}\.wbbasket\.ru$|^[a-z]{3}-basket-cdn-\d{2,3}\.geobasket\.ru$/.test(hostname))continue;
     key=m[3];rank=m[2]==='big'?Infinity:parseInt(m[2].slice(1),10);
    }else{
     const file=pathname.split('/').at(-1).toLowerCase();
     if(!/^[a-z0-9-]+\.lmcdn\.ru$/.test(hostname)||!file.startsWith(sku+'_'))continue;
     key=file;rank=pathname.startsWith('/product/')?Infinity:Number(pathname.match(/^\/img(\d+)x/)?.[1]??0);
    }
    if(!shots.has(key)||shots.get(key).rank<rank)shots.set(key,{value,rank});
   }
   image_urls=[...shots.values()].slice(0,maxPhotos).map(x=>x.value);
  }else image_urls=[...new Set(images)].slice(0,maxPhotos);
  let nativeDescription='';
  if(store==='ozon'){
   // Ozon can render a separate package-contents widget with the same section ID.
   for(const section of document.querySelectorAll('[data-widget="webDescription"] #section-description')){
    const heading=section.querySelector('h2');
    if(!visible(section)||!visible(heading)||clean(heading.innerText)!=='Описание')continue;
    const lines=section.innerText.trim().split(/\n+/);
    if(lines[0]==='Описание')lines.shift();
    else if(lines[0])lines[0]=lines[0].replace(/^Описание\s+/,'');
    const control=lines.at(-1)?.trim();
    if(/^(?:Показать полностью|Свернуть)$/.test(control??'')&&
     [...section.querySelectorAll('button')].some(node=>visible(node)&&clean(node.innerText)===control))lines.pop();
    nativeDescription=clean(lines.join(' '),12001);
    if(nativeDescription)break;
   }
  }
  const domDescription=nativeDescription||clean(firstVisible(['[itemprop="description"]','[data-testid="product-description"]','.product-page__description'])?.innerText,12001);
  // Only the Product object already bound to the current PDP can supply text.
  const structuredDescription=store==='ozon'&&typeof structured?.description==='string'&&!/<[^>]+>/.test(structured.description)?clean(structured.description,12001):'';
  const description=domDescription||structuredDescription;
  const brandNode=firstVisible(['[itemprop="brand"]','[data-testid="product-brand"]','.product-page__brand']);
  const characteristics=[];
  const specs=firstVisible(['[data-widget="webCharacteristics"]','[data-testid="product-characteristics"]','.product-params']);
  if(specs)for(const term of [...specs.querySelectorAll('dt')].slice(0,40)){
   const value=term.nextElementSibling;if(value?.tagName!=='DD'||!visible(term)||!visible(value))continue;
   const n=clean(term.innerText,100),v=clean(value.innerText,400);if(n&&v)characteristics.push({name:n,value:v});
  }
  const aggregate=structured?.aggregateRating;
  const number=v=>(typeof v==='number'||typeof v==='string'&&/^\d+(?:\.\d+)?$/.test(v))?Number(v):NaN;
  const ratingValue=number(aggregate?.ratingValue),ratingCount=number(aggregate?.reviewCount??aggregate?.ratingCount);
  const rating=Number.isFinite(ratingValue)&&ratingValue>=0&&ratingValue<=5?{value:ratingValue,count:Number.isSafeInteger(ratingCount)&&ratingCount>=0?ratingCount:null,scope:'unknown',source:'json_ld'}:null;
  rows.push({url,name,sku:identity(url),brand:clean(brandNode?.innerText||structured?.brand?.name||(typeof structured?.brand==='string'?structured.brand:''),100)||null,
   price_text:visiblePrice||ldPrice||null,price_source:visiblePrice?'visible_dom':ldPrice?'json_ld':null,price_candidates:candidates,selected_variant,
    ...(variantControls&&(!selected_variant||missingSelection)?{variant_unresolved:true}:{}),
   price_variant_id,image_variant_id:boundGallery&&image_urls.length?selectedID:null,
   image_url:image_urls[0]??(fashion||store==='yandex_market'?null:photo(document.querySelector('meta[property="og:image"]')?.content)),image_urls,
   description:description.slice(0,12000).toWellFormed()||null,description_source:domDescription?'visible_dom':structuredDescription?'json_ld':null,description_truncated:description.length>12000,characteristics,rating,...(!publicProductOnly?{delivery:productDelivery(url)}:{}),available:null,price_verified:false});
 }else{
  const catalogName=value=>meaningful(value)&&!/^(?:Вау-цены|Чёрная пятница)$/i.test(clean(value));
  // The mini-cart also has /good/ links and can mount before search results.
  // It must not become either a returned card or evidence of a new search.
  if(store==='lavka'){
   const searching=expectedQuery!==undefined||/^\/search\/?$/.test(current.pathname);
   const areas=[...document.querySelectorAll(searching?'main [data-testid="search-result"]':'main')].filter(visible);
   if(areas.length!==1)return {error:'CATALOG_NOT_READY'};
   const links=areas[0].querySelectorAll('[data-testid="product-card"] a[href]');
   catalogAnchors=[...links].filter(a=>visible(a)&&outsideCommerce(a));
   if(searchCollection&&expectedQuery!==undefined){
    const route=current.pathname==='/'&&!current.search||/^\/search\/?$/.test(current.pathname)&&
     current.searchParams.size===1&&current.searchParams.get('text')===expectedQuery;
    const root_present=route&&!!switcher?.selected&&outsideCommerce(areas[0]);
    const tail_sku=root_present&&links.length<=2500&&catalogAnchors.length?identity(catalogAnchors.at(-1).href):null;
    search_navigation={root_present,tail_sku,scan_limited:links.length>2500,document_visibility:document.visibilityState};
   }
  }else if(store==='yandex_market'){
   catalogAnchors=[...document.querySelectorAll('[data-auto="searchOrganic"] [data-zone-name="productSnippet"] a[data-auto="snippet-link"][href]')];
  }else if(store==='samokat'){
   const root=samokatMain();
   if(current.pathname==='/search'){
    const results=root&&uniqueVisible('[class*="InlineSearch_content__"]',root);
    const grid=results&&uniqueVisible('[class*="responsiveLayout_responsiveGrid__"]',results);
    if(!grid||!outsideCommerce(grid))return {error:'CATALOG_NOT_READY'};
    catalogAnchors=[...grid.querySelectorAll(':scope > a[href]')];
   }else catalogAnchors=root?[...root.querySelectorAll(samokatCard+' a[href],a'+samokatCard+'[href],a[href^="/product/"]:has(> [class*="ProductCard_root__"])')]:[];
  }else catalogAnchors=[...document.querySelectorAll('a[href]')];
  if(expectedQuery!==undefined&&store==='lavka')catalog_signature=[...new Set(catalogAnchors.slice(0,2500).map(a=>canonical(a.href)).filter(Boolean))].sort().join('\n');
  if(searchCollection===true&&store==='ozon'){
   const roots=[...document.querySelectorAll('#paginator[data-widget="infiniteVirtualPaginator"] #contentScrollPaginator')];
   search_navigation={root_present:roots.length===1,tail_sku:null,scan_limited:false,document_visibility:['visible','hidden'].includes(document.visibilityState)?document.visibilityState:'unknown'};
   if(roots.length===1){
    catalogAnchors=[...roots[0].querySelectorAll('a[href]')];
    const cards=[...roots[0].querySelectorAll('.tile-root[data-index]')];
    search_navigation.scan_limited=cards.length>500;
    const tail=cards.at(-1),links=tail?[...tail.querySelectorAll('a[href]')]:[],products=links.map(a=>canonical(a.href)).filter(Boolean);
    const ids=products.map(identity);
    if(cards.length<=500&&visible(tail)&&links.length<=30&&ids.length&&ids.every(id=>id===ids[0]))search_navigation.tail_sku=ids[0];
   }
   search_navigation.scan_limited=search_navigation.scan_limited||catalogAnchors.length>2500;
   if(fresh&&roots.length<=1&&!search_navigation.scan_limited){
    const pages=document.querySelectorAll('[id^="state-infiniteVirtualPaginator-"][data-state]');
    if(pages.length===1){
     const raw=pages[0].getAttribute('data-state');
     try{if(raw?.length<=16384&&typeof JSON.parse(raw)?.nextPage==='string')search_navigation.native_next=true;}
     catch{/* Invalid optional pagination cannot authorize a transition. */}
    }
   }
  }
  // These readers must travel together: Chrome serializes readPage without module scope.
  function marketCard(a,url){
    const card=a.closest('[data-zone-name="productSnippet"]');
    const title=a.querySelector('[data-auto="snippet-title"]');
    if(!card||!visible(title)||!catalogName(title.innerText))return;
    const prices=[...card.querySelectorAll(marketPriceBlock)].filter(visible);
    const imageLink=card.querySelector('a[data-auto="galleryLink"][href]');
    const image=imageLink&&identity(imageLink.href)===identity(url)?imageLink.querySelector('img'):null;
    add(url,title.innerText,prices.length===1?marketPrice(prices[0]):'',visible(image)?productPhoto(image,url):null,cardFacts(card,url));
  }
  function samokatCatalogCard(a,url){
    const native=uniqueVisible(':scope > [class*="ProductCard_root__"]',a);
    if(native){
     if(!outsideCommerce(a)||native.querySelector('a[href]'))return;
     const title=uniqueVisible('[class*="ProductCard_name__"]',native);
     const pack=uniqueVisible('[class*="ProductCard_specification__"] > span:first-child',native);
     const name=samokatTitle(title,pack);
     if(catalogName(name))add(url,name,samokatAmount(native),null);
     return;
    }
    const card=a.closest(samokatCard);
    if(!visible(card)||!outsideCommerce(a))return;
    const links=card.querySelectorAll('a[href]');
    if(links.length>20||[...links].some(link=>canonical(link.href)&&identity(link.href)!==identity(url)))return;
    const name=uniqueVisible('[itemprop="name"],[data-testid="product-name"],h2,h3',card);
    const amount=uniqueVisible(samokatPrice,card);
    if(name&&outsideCommerce(name)&&catalogName(name.innerText))add(url,name.innerText,amount&&outsideCommerce(amount)?readPriceText(amount,180,null,64):'',null);
  }
  function ozonTilePrice(card,url){
   // Observed Ozon tile grid uses a versioned class rather than a price name.
   // Bind that fallback to one native card and one SKU, never whole-card text.
   if(card.matches?.('.tile-root[data-index]')&&card.closest?.('[data-widget="tileGridDesktop"]')){
    const links=[...card.querySelectorAll('a[href]')].slice(0,31);
    const products=links.map(link=>canonical(link.href)).filter(Boolean);
    if(links.length<=30&&products.length&&products.every(value=>identity(value)===identity(url))){
     // The native block draws the old price twice, once without a CSS strike.
     const nodes=card.querySelectorAll('.c35_6_4-a,.c35_6_5-a,.c36_0_0-a,.c36_0_2-a');
     if(nodes.length<=30){
      const roots=[...nodes].filter(visible);
      if(roots.length===1)return readPriceText(roots[0],180,'.c35_6_4-b,.c35_6_5-b,.c35_6_5-b7,.c36_0_0-b,.c36_0_0-b7,.c36_0_2-b,.c36_0_2-b7');
     }
    }
   }
   return '';
  }
  function aliCatalogCard(a,url){
   const observation=aliCard(a,url,catalogName);
   if(observation===null)return standardCard(a,url);
   if(!observation)return;
   add(url,observation.name,observation.price,observation.image);
   if(observation.navigation&&rows.at(-1)?.url===url)rows.at(-1).navigation_url=observation.navigation;
  }
  const lavkaCard='[data-testid="product-card"]',lavkaLink='a[data-type="product-card-link"][href]';
  function lavkaCardPrice(card){
   const block=uniqueVisible('[data-testid="price-block"]',card);
   if(!block||!outsideCommerce(block)||block.closest(lavkaCard)!==card||block.querySelector(lavkaCard))return;
   const amountSlots='[data-testid="price-text"],[data-testid="price-old-text"]';
   const slotSelector='[role="text"],'+amountSlots;
   const slots=block.querySelectorAll(slotSelector);
   if(slots.length>3||[...slots].some(node=>!outsideCommerce(node)))return;
   const caption=bounded(block.innerText,180);
   if(!caption)return;
   const display=text=>({price_text:text,price_source:'visible_dom'});
   const observation=(text,discount)=>({...display(text),price_candidates:[{text,source:'visible_dom'}],
    ...(discount?{lavka_catalog_discount:discount}:{})});
   const fallback=display(caption);
   const [role,current,old]=['[role="text"]',...amountSlots.split(',')].map(selector=>{
    const nodes=block.querySelectorAll(selector);
    return nodes.length===1&&visible(nodes[0])?nodes[0]:null;
   });
   if(!role||!current||role===current||old&&(old===role||old===current)||slots.length!==(old?3:2)||
    card.querySelectorAll(amountSlots).length!==(old?2:1))return fallback;
   const roleText=bounded(role.innerText,180),currentText=readPriceText(current,80,null,64);
   const oldText=old?bounded(old.innerText,80):null;
   // The accessible caption and rendered slots may be nested or siblings.
   // Account for every rendered character before emitting a numeric candidate.
   const compact=text=>text.replace(/\s/gu,'');
   const parts=[...slots].filter(node=>!node.parentElement?.closest(slotSelector));
   const extraLabels=[block,...slots].flatMap(node=>{
    const label=clean(node.getAttribute('aria-label'),181);
    return label&&label!==bounded(node.innerText,180)&&label!==roleText?[label]:[];
   });
   if(extraLabels.length)return display(bounded([caption,...new Set(extraLabels)].join(' · '),180)??caption);
   if(compact(caption)!==compact(parts.map(node=>node.innerText).join('')))return fallback;
   const rubles='((?:\\d{1,3}(?: \\d{3})+|\\d+)(?:[.,]\\d{1,2})?) ?₽';
   const exact=new RegExp(`^${rubles}$`,'u');
   const minor=amount=>{
    if(!amount)return null;
    const [whole,fraction='']=amount.replaceAll(' ','').split(/[.,]/u);
    const value=Number(whole+fraction.padEnd(2,'0'));
    return Number.isSafeInteger(value)&&value>0?value:null;
   };
   const readAmount=text=>minor(text?.match(exact)?.[1]);
   const currentMinor=readAmount(currentText);
   if(currentMinor===null)return fallback;
   if(!old)return currentMinor===readAmount(roleText)&&readPriceText(role,80,null,64)===roleText?observation(currentText):fallback;
   const discount=roleText?.match(new RegExp(`^${rubles} вместо обычной цены ${rubles}$`,'iu'));
   const oldMinor=readAmount(oldText);
   return discount&&currentMinor===minor(discount[1])&&oldMinor===minor(discount[2])&&currentMinor<oldMinor?
    observation(roleText,{current_text:currentText,old_text:oldText}):fallback;
  }
  function standardCard(a,url){
   const lavka=store==='lavka';
   const nativeLavka=lavka?a.closest(lavkaCard):null;
   let card=nativeLavka??a.closest('.product-card,.x-product-card,article,[data-testid="product-card"],[data-index],[itemtype="https://schema.org/Product"]');
   if(!card){card=a;for(let n=0;n<4&&card.parentElement;n++){
    if(card.querySelector('img')&&/₽|руб\.?/i.test(card.innerText))break;
    if(card.parentElement.querySelectorAll('a[href]').length>12)break;card=card.parentElement;
   }}
   const img=card.querySelector('img');
   const name=card.querySelector('[itemprop="name"],.product-card__name,.x-product-card-description__product-name,[data-testid="product-name"],[class*="product-title"]');
   const priceSelector='[itemprop="price"],[class*="price"],[data-testid="product-price"]';
   const price=lavka?null:card.querySelector(priceSelector);
   let priceText=readPriceText(price);
   if(price&&!priceText)for(const candidate of [...card.querySelectorAll(priceSelector)].slice(0,30)){priceText=readPriceText(candidate);if(priceText)break;}
   if(!priceText&&store==='ozon')priceText=ozonTilePrice(card,url);
   // Whole-card regex extraction can drop promo/wallet/installment conditions.
   // Without a recognized price block the current price remains unknown.
   // Ozon repeats one SKU URL on a marketing badge, photo and product title.
   // Read the title from that SKU's links before the first badge consumes seen.
   const linkedName=store==='ozon'?[...card.querySelectorAll('a[href]')].slice(0,30)
    .filter(link=>canonical(link.href)===url).map(link=>clean(link.title||link.innerText))
    .filter(catalogName).at(-1):null;
   const facts=cardFacts(card,url);
   let packedTitle,lavkaTitle,lavkaPrice;
   if(nativeLavka&&facts){
    const link=uniqueVisible(lavkaLink,card);
    if(link&&link!==a&&identity(link.href)===identity(url))return;
    const heading=uniqueVisible('h3',card);
    if(heading&&outsideCommerce(heading)&&heading.closest(lavkaCard)===card){
     lavkaTitle=heading.innerText;
     if(link===a&&visible(card))lavkaPrice=lavkaCardPrice(card);
    }
    // The image alt omits the pack; innerText can join the brand and amount.
    if(lavkaTitle&&link===a&&heading.children.length===2&&heading.lastElementChild.matches('span[class*="extraText__"]')){
     const title=bounded(heading.firstElementChild.innerText,240)?.replaceAll('\u00ad','');
     const amount=bounded(heading.lastElementChild.innerText,50);
     if(title&&amount&&visible(heading.firstElementChild)&&visible(heading.lastElementChild))
      packedTitle=`${title} ${amount}`;
    }
   }
   add(url,[packedTitle,name?.innerText,lavkaTitle,linkedName,a.title,img?.alt,a.innerText].find(catalogName),priceText,productPhoto(img,url),lavkaPrice?{...facts,...lavkaPrice}:facts);
  }
  const readCard={yandex_market:marketCard,samokat:samokatCatalogCard,aliexpress:aliCatalogCard}[store]??standardCard;
  for(const a of catalogAnchors.slice(0,2500)){
   const url=canonical(a.href);if(!url||!visible(a)||seen.has(url))continue;
   readCard(a,url);
   if(rows.length>=limit)break;
  }
 }
 if(location.href!==expectedURL)return {error:'PAGE_CHANGED'};
 if(fresh)for(const row of rows){row.fresh_offer=freshOffers.get(identity(row.url));row.fresh_membership_source=freshSource;}
 if(!rows.length)return {error:'CATALOG_NOT_READY'};
 if(store==='lavka'&&search_navigation&&rows.length>=500){search_navigation.scan_limited=true;search_navigation.tail_sku=null;}
 if(kind==='catalog'&&searchCollection===true&&['wildberries','yandex_market','lamoda','aliexpress'].includes(store))search_navigation={
  root_present:true,tail_sku:identity(rows.at(-1).url),scan_limited:rows.length>=500||catalogAnchors.length>2500,
  document_visibility:['visible','hidden'].includes(document.visibilityState)?document.visibilityState:'unknown'
 };
 if(search_navigation?.tail_sku&&!rows.some(row=>identity(row.url)===search_navigation.tail_sku))search_navigation.tail_sku=null;
 const samokatCatalog=store==='samokat'&&kind==='catalog';
 const profile=samokatCatalog&&uniqueVisible('header button[class*="ProfileButton_control__"]');
 const guest=profile&&clean(profile.innerText)==='Войти';
 const flexible=samokatCatalog&&flexibleDelivery();
 return finish({items:rows.slice(0,limit),...(guest?{guest_catalog:true}:{}),...(flexible?{delivery_hint:{status:'flexible_minimum_waiver'}}:{}),
  ...(groceryDetails&&kind==='product'&&store==='ozon'?ozonFood():{}),...detailsState,...(price_ui?{price_ui}:{}),...(fresh?{fresh_membership_source:freshSource}:{}),...(search_navigation?{search_navigation}:{}),...(expectedQuery!==undefined?{search_query:expectedQuery,...(!fresh?{catalog_signature}:{})}:{})});
}
