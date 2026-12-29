// Serialized by chrome.scripting. Never follow links or click checkout controls.
export async function marketplaceOrderPage(command){
 const {store,op,sku,notAfter,remaining_minor}=command;
 const wb=store==='wildberries',add=op==='add',href=location.href;
 const costsMore=add||op==='increment';
 const origin=wb?'https://www.wildberries.ru':'https://market.yandex.ru';
 const cart=origin+(wb?'/lk/basket':'/my/cart');
 const refused={clicked:false,error:'ORDER_PAGE_UNAVAILABLE'};
 const productId=path=>(wb?/^\/catalog\/([1-9]\d{0,15})\/detail\.aspx$/:/^\/card\/[a-z0-9-]+\/([1-9]\d{0,19})$/).exec(path)?.[1];
 if(window!==window.top||(!wb&&store!=='yandex_market')||location.origin!==origin||document.readyState!=='complete'||
    (add?origin+location.pathname!==command.url||href!==command.url&&(wb||!/^\?do-waremd5=[\w-]{22}$/.test(location.search))||
      location.hash||!sku||productId(location.pathname)!==sku||command.quantity!==1:
     href!==cart||!['inspect','increment','decrement','remove'].includes(op)))return refused;
 if(op!=='inspect'&&(!Number.isSafeInteger(notAfter)||Date.now()>=notAfter||
    costsMore&&(!Number.isSafeInteger(remaining_minor)||remaining_minor<0)))return refused;
 const all=(selector,root=document)=>Array.from(root.querySelectorAll(selector));
 const visuallyShown=n=>n?.getClientRects().length&&n.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&!n.closest('[hidden],[inert]');
 const shown=n=>visuallyShown(n)&&!n.closest('[aria-hidden=true]');
 const one=(selector,root=document)=>{const nodes=all(selector,root);return nodes.length===1?nodes[0]:null;};
 const visible=(selector,root=document)=>{const nodes=all(selector,root).filter(shown);return nodes.length===1?nodes[0]:null;};
 const text=n=>n?.innerText?.replace(/\s+/gu,' ').trim()??'';
 const valid=s=>s.length>0&&s.length<=300&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s);
 const rubles=s=>{const m=/^(0|[1-9]\d{0,6}|[1-9]\d{0,2}(?: \d{3}){1,2}) ?₽$/.exec(s);return m?Number(m[1].replaceAll(' ',''))*100:null;};
 const money=n=>rubles(text(n))??0;
 const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),x=>x.toString(16).padStart(2,'0')).join('');
 const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const watch=globalThis.resicartMarketplaceWatch??={taken:false};
 if(!watch.started){
  watch.started=true;
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)watch.taken=true;});
  for(const type of ['pointerdown','keydown','input'])document.addEventListener(type,e=>{if(e.isTrusted)watch.taken=true;},true);
 }
 const stable=()=>!watch.taken&&location.href===href&&!all('[role=dialog],[aria-modal=true],dialog[open],iframe[src*="captcha"],input[type=password],main[aria-busy=true]').some(shown);
 const until=Math.min(notAfter??Date.now()+2300,Date.now()+3500);
 async function wait(test){while(!test()&&stable()&&Date.now()<until)await delay(100);return test()&&stable();}
 const profile=()=>visible('header a[data-testid="profile"][href="/lk"]');
 const geo=()=>text(visible('header [data-testid^="geo-delivery-points-popup-open"]'));
 const avatar=()=>{
  const src=visible('header [data-zone-name="profile"] img')?.src;
  return src?.match(/^https:\/\/avatars\.mds\.yandex\.net\/get-yapic\/([1-9]\d*\/[\w-]+)\//)?.[1];
 };
 if(!await wait(()=>wb?profile()&&valid(geo()):avatar()))return refused;
 const context=wb?geo():avatar();
 let identity=context;
 if(wb){
  const link=profile();
  const hover=enter=>{for(const type of enter?['pointerover','mouseover','mouseenter']:['pointerout','mouseout','mouseleave'])
   link.dispatchEvent(new MouseEvent(type,{bubbles:true,view:window,relatedTarget:document.querySelector('main')}));};
  // WB exposes the signed-in name only while the profile popup is open.
  const name=()=>text(visible('[data-testid=profileName]'));
  hover(true);
  try{
   if(!await wait(()=>valid(name())&&text(visible('[data-testid=logout]'))==='Выйти'))return refused;
   identity=JSON.stringify([name(),context]);
  }finally{hover(false);}
  if(!await wait(()=>!name()))return refused;
 }
 const account=await hash(identity);
 const current=()=>stable()&&(wb?profile()&&geo()===context:avatar()===context);
 if(!current()||op!=='inspect'&&account!==command.account)return refused;
 const badge=()=>{
  const header=visible('header [data-testid=basket-header]');if(!header)return null;
  const nodes=all('.navbar-pc__notify',header);
  if(!nodes.length)return 0;
  return nodes.length===1&&/^\d+$/.test(text(nodes[0]))?Number(text(nodes[0])):null;
 };
 // Only the selected main shop is writable. Never switch tabs. Bind every
 // other seller's ID, visible label and count without exporting their names.
 function wbSections(root){
  const menus=all('[class*="tabsMenu--"]',root);
  if(!menus.length)return root.querySelector('[data-testid^="basket-tab-"]')?null:{count:0,others:[]};
  if(menus.length!==1||!shown(menus[0]))return null;
  const tabs=Array.from(menus[0].children),seen=new Set(),others=[];
  let active=0,count=0;
  for(const tab of tabs){
   const id=tab.dataset.testid,main=id==='basket-tab-main';
   const header=one('[class*="tabHeader--"]',tab);
   if(!header||!shown(tab)||!id?.startsWith('basket-tab-')||seen.has(id)||
      main!==Array.from(tab.classList).some(c=>c.startsWith('selected--')))return null;
   seen.add(id);
   const title=text(visible('[class*="tabTitle--"]',header));
   const badges=all('[class*="tabCounter--"]',header);
   if(!valid(title)||badges.length>1||header.children.length!==1+badges.length)return null;
   if(badges.length&&(!shown(badges[0])||!/^[1-9]\d{0,2}$/.test(text(badges[0]))))return null;
   const qty=badges.length?Number(text(badges[0])):0;
   if(main){
    if(title!=='Магазин')return null;
    active=qty;
   }else{
    if(!qty)return null;
    others.push([id,title,qty]);count+=qty;
   }
  }
  if(!seen.has('basket-tab-main')||count>999||active+count!==badge())return null;
  return {count,others};
 }
 function offer(root){
  if(!root)return null;
  let data;try{data=JSON.parse(root.dataset.zoneData);}catch{return null;}
  // Market's cart snippet can hide its printed price from the accessibility
  // tree while still displaying it as the only current price for this offer.
  const prices=all('[data-auto=snippet-price-current]',root).filter(visuallyShown);
  const price=prices.length===1?money(prices[0]):0;
  if(!price||typeof data?.wareId!=='string'||!/^[-\w]{1,80}$/.test(data.wareId)||!Number.isSafeInteger(data.price)||
     data.price<1||data.price>10000000||data.price*100<price||data.isAvailable===false||data.currency&&!['RUR','RUB'].includes(data.currency))return null;
  return {variant:data.wareId,unit_minor:data.price*100};
 }
 const wbPrice=(root,wallet,standard)=>{
  const a=visible(wallet,root),b=visible(standard,root);
  if((a&&!money(a))||(b&&!money(b)))return 0;
  return Math.max(money(a),money(b));
 };
 function product(){
  if(!current())return null;
  if(wb){
   const root=visible('main .product-page');
   if(!root||root.dataset.testid!==sku||text(visible('[data-testid=cardId]',root))!==sku||
      badge()!==command.previousQuantity+(command.external_count??0))return null;
   const variants=one('[class*="sizesAndColors--"]',root),button=one('[data-testid=add-to-basket-button]',root);
   if(!shown(variants)||variants.childElementCount||variants.textContent.trim()||all('[data-testid=product-basket-counter]',root).length||
      button?.getAttribute('aria-label')!=='Добавить в корзину'||!['Добавить в корзину','В корзину'].includes(text(button)))return null;
   // A single option can still have its own WB size ID. Read it from both
   // article links before adding, not from whichever cart row appears later.
   const sizes=[];
   for(const [name,path] of [['reviews','feedbacks'],['questions','questions']]){
    const a=one(`a[data-testid="product-header-${name}"]`,root);
    if(!a||a.origin!==origin||a.pathname!==`/catalog/${sku}/${path}`)return null;
    const ids=new URL(a.href).searchParams.getAll('size');
    if(ids.length!==1||!/^[1-9]\d{0,15}$/.test(ids[0]))return null;
    sizes.push(ids[0]);
   }
   if(sizes[0]!==sizes[1])return null;
   return {button,variant:sizes[0],title:text(visible('[class*="productHeaderWrap--"] h2',root)),
    unit_minor:wbPrice(root,'[data-testid=product-price-wallet]','[data-testid=product-price-final]')};
  }
  const root=visible('[data-auto=product-page]');
  if(!root||one('link[rel=canonical]')?.href!==command.url)return null;
  const actions=all('[data-auto=default-offer-actions]',root).filter(n=>shown(n)&&!n.closest('[data-auto=sticky-offer]'));
  if(actions.length!==1)return null;
  const button=visible('button[data-auto=cartButton]',actions[0]),info=offer(actions[0].closest('[data-zone-name=productSnippet]'));
  const addLabel=/^(?:добавить )?в корзину$/iu;
  if(!info||location.search&&location.search!=='?do-waremd5='+info.variant||!button||!addLabel.test(text(button))||
     button.hasAttribute('aria-label')&&!addLabel.test(button.getAttribute('aria-label').replace(/\s+/gu,' ').trim()))return null;
  return {...info,button,title:text(visible('h1[data-auto=productCardTitle]',root))};
 }
 // Match a single labeled value in the cart summary, never a line item's
 // delivery promise, an order threshold, or a price that requires a condition.
 function deliveryMinor(rows){
  const delivery=rows.filter(n=>shown(n)&&/^Доставка(?:\s|$)/u.test(text(n)));
  if(delivery.length!==1)return null;
  const row=delivery[0],cells=Array.from(row.children);
  if(cells.length!==2||!cells.every(shown)||text(cells[0])!=='Доставка')return null;
  const value=text(cells[1]);
  if(text(row)!==`Доставка ${value}`)return null;
  return value==='Бесплатно'?0:rubles(value);
 }
 function snapshot(sections){
  if(!current())return null;
  const root=wb?visible('main .basket-page.is-login'):visible('main');if(!root)return null;
  const rows=all(wb?'.j-b-basket-item':'[data-auto^="cartItem-"]',root);
  const empty=visible(wb?'.basket-page__basket-empty.basket-empty h1':'[data-zone-name=CartEmpty][data-baobab-name=emptyCart]',root);
  const summary=visible(wb?'[class*="basketSummary--"]':'[data-auto=total-price]',root);
  if(wb){
   if(!sections||all('.loader,[aria-busy=true],[class*="skeleton" i]',root).some(n=>shown(n)&&!n.closest('.basket-page__recommend'))||
      all('.j-basket-section-not-available [class*="listItemWrap--"],[class*="basketItemsOutOfStockList--"]',root).length)return null;
   if(!rows.length&&(!empty?.closest('.emptyBasket')||root.querySelector('.j-basket-container,.j-basket-section-not-available')))return null;
  }else if(all('[data-auto=CartItem],[data-auto=CartList]',root).length)return null;
  if(!rows.length)return !summary&&empty&&(wb?text(empty)==='В корзине пока пусто'&&badge()===sections.count:/Корзина пуста/i.test(text(empty)))?
   {state:{empty:true,lines:[],quote:null}}:null;
  if(empty||rows.length>5||!summary)return null;
  const lines=[];let count=0,products_minor=0,target;
  for(const row of rows){
   if(!shown(row))return null;
   const link=visible(wb?'a[class*="goodInfoTitle--"]':'a[data-auto=galleryLink]',row);
   const id=link?.origin===origin&&productId(link.pathname);
   if(!id||lines.some(l=>l.sku===id))return null;
   if(id===sku)target=row;
   const title=text(visible(wb?'[class*="goodInfoName--"]':'[data-auto=snippet-title]',row));
   const input=visible(wb?'.mo-input-count input':'[data-zone-name=amountSelect] input[type=number]',row);
   if(!valid(title)||!input||!/^(?:[1-9]|10)$/.test(input.value)||input.value!==input.getAttribute('value'))return null;
   const quantity=Number(input.value);
   let unit_minor,variant;
   if(wb){
    const check=all('input[type=checkbox],[role=checkbox]',row);
    const variants='[data-chrt-id],[data-offer-id],[data-sku],[data-variant-id],[class*="goodInfoSize--"],[class*="goodInfoColor--"],[class*="goodInfoVariant--"]';
    variant=row.dataset.basketItemId;
    if(!/^[1-9]\d{0,15}$/.test(variant??'')||link.href!==`${origin}/catalog/${id}/detail.aspx?size=${variant}`||
       all('a[href*="/catalog/"]',row).some(a=>a.href!==link.href)||row.matches(variants)||row.querySelector(variants)||
       !row.closest('[class*="basketItemsInStockList--"]')||
       check.length&&(check.length!==1||!check[0].checked||check[0].indeterminate))return null;
    const total=wbPrice(row,'[class*="listItemPriceWallet--"]','[class*="listItemPriceFinal--"]');
    if(!total||total%quantity)return null;
    unit_minor=total/quantity;
   }else{
    const check=one('input[type=checkbox][aria-label="Отметить товар"]',row),info=offer(one('[data-zone-name=productSnippet]',row));
    if(!info||!check?.checked||check.indeterminate||all('a[href*="/card/"]',row).some(n=>n.origin!==origin||productId(n.pathname)!==id||
       new URL(n.href).searchParams.get('do-waremd5')!==info.variant))return null;
    ({unit_minor,variant}=info);
   }
   const line_minor=quantity*unit_minor;
   lines.push({sku:id,variant,title,quantity,unit_minor,line_minor});count+=quantity;products_minor+=line_minor;
  }
  const total=wb?visible('[data-testid=basket-checkout-button]',summary):summary;
  let displayed,delivery_minor;
  if(wb){
   if(badge()!==count+sections.count||!total||total.disabled||!/^К оформлению /i.test(text(total)))return null;
   displayed=rubles(text(total).replace(/^К оформлению /i,''));
   delivery_minor=deliveryMinor(all('[class*="basketSummaryRow--"]',summary));
  }else{
   const extra=all('[data-auto=total-price-without-card]',root);
   const checkout=visible('[data-auto=checkoutButton],[data-zone-name=checkoutButton] button',root);
   if(extra.length>1||extra.length&&!money(extra[0])||!money(total)||!checkout)return null;
   displayed=Math.max(money(total),money(extra[0]));
   const summaryLines=all('[data-auto=summaryLine]',root).filter(shown);
   const goods=summaryLines.filter(n=>/^\d+ товар(?:а|ов)?(?: |$)/u.test(text(n)));
   if(goods.length!==1||parseInt(text(goods[0]),10)!==count)return null;
   delivery_minor=deliveryMinor(summaryLines.filter(n=>n.parentElement===goods[0].parentElement));
  }
  if(displayed!==products_minor&&(delivery_minor===null||displayed!==products_minor+delivery_minor))return null;
  const quote={total_minor:products_minor,products_minor};
  if(delivery_minor!==null)quote.delivery_minor=delivery_minor;
  return {state:{empty:false,lines,quote},target};
 }
 let button,proof;
 if(add){
  if(!await wait(()=>product()?.unit_minor))return refused;
  const p=product();if(!p||!valid(p.title))return refused;
  ({button,...proof}=p);
 }else{
  const readSections=()=>{
   const root=wb&&visible('main .basket-page.is-login');
   return root?wbSections(root):null;
  };
  const sections=readSections(),before=snapshot(sections);if(!before)return refused;
  const {state}=before,encoded=JSON.stringify([state,sections]),fingerprint=await hash(account+encoded);
  const extra=sections?.count?{external:await hash(JSON.stringify(sections.others)),external_count:sections.count}:{};
  const after=readSections(),fresh=snapshot(after);
  if(JSON.stringify([fresh?.state,after])!==encoded)return refused;
  if(op==='inspect')return {...state,...extra,account,fingerprint};
  proof=state.lines.find(l=>l.sku===sku);
  const row=fresh.target;
  if(!row||!proof||command.fingerprint!==fingerprint||
     (op==='increment'&&proof.quantity>=10||op==='decrement'&&proof.quantity<=1))return refused;
  if(wb&&op==='remove'){
   const controls=one('[class*="basketItemControls--"]',row);
   if(!shown(controls))return refused;
   button=one('button:has(svg path[d^="M10.57 1h2.86"])',controls);
  }else{
   // Market uses the row's minus button to remove its last unit.
   if(op==='remove'&&proof.quantity!==1)return refused;
   const amount=one(wb?'.mo-input-count':'[data-zone-name=amountSelect]',row);
   if(!shown(amount))return refused;
   button=one(wb?(op==='increment'?'button.mo-input-count__action_end':'button.mo-input-count__action_start'):
    `button[title="${op==='increment'?'Увеличить':'Уменьшить'}"]`,amount);
  }
 }
 // WB wraps the cart in a form. Only its row-local, non-submitting buttons
 // may belong to it; an externally associated form is never allowed.
 if(!current()||!shown(button)||button.tagName!=='BUTTON'||
    button.form&&(!wb||add||button.getAttribute('type')!=='button'||button.hasAttribute('form')||
     button.form!==button.closest('form[class*="basketForm--"]'))||
    button.type!=='button'&&(wb||!add||button.hasAttribute('type'))||button.matches(':disabled,[data-disabled=true]')||
    button.closest('[aria-disabled=true],a,[data-testid=basket-checkout-button],[data-auto=checkoutButton],[data-zone-name=checkoutButton]')||
    Date.now()>=notAfter)return refused;
 if(costsMore&&proof.unit_minor>remaining_minor)return {...refused,error:'ORDER_LIMIT_EXCEEDED'};
 const rect=button.getBoundingClientRect();
 if(!button.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)))return refused;
 button.click();
 // Market's last-unit removal can navigate the document immediately.
 // Report dispatch before navigation; only fresh cart reads confirm it.
 if(wb||op!=='remove')await delay(800);
 return add?{clicked:true,...proof}:{clicked:true};
}
