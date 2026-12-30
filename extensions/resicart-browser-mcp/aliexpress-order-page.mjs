// Serialized by chrome.scripting. No selection, checkout, or navigation actions.
export async function aliexpressOrderPage(command){
 const {op,sku,url,notAfter,remaining_minor,previousLines,previousQuantity,variant_id}=command;
 const origin='https://aliexpress.ru',cart=origin+'/cart',href=location.href;
 const refused={clicked:false,error:'ORDER_PAGE_UNAVAILABLE'};
 const add=op==='add',inspect=op==='inspect',increment=op==='increment',remove=op==='remove',variants=op==='variants';
 const budgeted=add||increment,pdp=add||variants,id=/^[1-9]\d{0,19}$/;
 const item=path=>/^\/item\/([1-9]\d{0,19})\.html$/.exec(path)?.[1];
 const offer=query=>/^\?sku_id=([1-9]\d{0,19})$/.exec(query)?.[1];
 const initialOffer=offer(location.search);
 const onProduct=()=>item(location.pathname)===sku&&url===origin+location.pathname&&
  location.href===url+location.search&&(!location.search||Boolean(offer(location.search)));
 const deadline=Math.min(notAfter??Infinity,Date.now()+2400);
 if(command.store!=='aliexpress'||window!==window.top||location.origin!==origin||document.readyState!=='complete'||
    !['inspect','add','increment','decrement','remove','variants'].includes(op)||
    !inspect&&(typeof sku!=='string'||!id.test(sku)||!Number.isSafeInteger(notAfter)||Date.now()>=notAfter||
     budgeted&&(!Number.isSafeInteger(remaining_minor)||remaining_minor<0))||
    (pdp?!onProduct()||variant_id!==undefined&&(typeof variant_id!=='string'||!id.test(variant_id)||
     variant_id!==initialOffer):href!==cart)||
    add&&(!initialOffer||command.quantity!==1||!Number.isInteger(previousQuantity)||previousQuantity>=10||
     !Number.isInteger(previousLines)||previousLines<0||previousLines>=5||previousLines>previousQuantity||
     (previousLines===0)!==(previousQuantity===0)))return refused;
 const all=(selector,root=document)=>Array.from(root.querySelectorAll(selector));
 const one=(selector,root=document)=>{const nodes=root.querySelectorAll(selector);return nodes.length===1?nodes[0]:null;};
 const cls=name=>`[class*="${name}__"]`;
 const shown=n=>n?.getClientRects().length&&n.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&
  !n.closest('[hidden],[inert],[aria-hidden=true]');
 const visible=(selector,root=document)=>{const nodes=all(selector,root).filter(shown);return nodes.length===1?nodes[0]:null;};
 const normalize=s=>s?.replace(/\s+/gu,' ').trim()??'';
 const text=n=>normalize(n?.innerText);
 const valid=s=>s.length>0&&s.length<=400&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s);
 const money=n=>{
  const m=/^(0|[1-9]\d{0,6}|[1-9]\d{0,2}(?: \d{3}){1,2})(?:[.,](\d{2}))? ?₽$/.exec(text(n));
  return m?Number(m[1].replaceAll(' ',''))*100+Number(m[2]??0):0;
 };
 const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),x=>x.toString(16).padStart(2,'0')).join('');
 const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const watch=globalThis.resicartAliExpressWatch??={taken:false};
 if(!watch.started){
  watch.started=true;
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)watch.taken=true;});
  for(const event of ['pointerdown','keydown','input'])document.addEventListener(event,e=>{if(e.isTrusted)watch.taken=true;},true);
 }
 const modalSelector=cls('red-ali-kit_Modal__overlay')+cls('red-ali-kit_Modal__opened');
 const dialogs=`[role=dialog],[aria-modal=true],dialog[open],${modalSelector}`;
 // Only an unpinned read may follow the PDP's own hydration from the bare URL to an exact offer.
 const stable=(modal=null)=>!watch.taken&&(location.href===href||variants&&!initialOffer&&onProduct())&&
  !all('iframe[src*="captcha" i],input[type=password]').some(shown)&&
  !all(dialogs).some(n=>shown(n)&&!modal?.contains(n));
 const readIdentity=()=>{
  const profile=visible('header a'+cls('RedHeaderProfileItem_RedHeaderProfileItem__link'));
  if(!profile||profile.href!==origin+'/account')return null;
  const image=visible('img'+cls('RedHeaderProfileItem_RedHeaderProfileItem__image'),profile);
  if(!image||!valid(image.alt)||!image.complete||!image.naturalWidth||!image.src.startsWith('https://'))return null;
  const src=new URL(image.src);
  if(!src.hostname.endsWith('.alicdn.com')||src.username||src.password||src.port||src.hash)return null;
  // The rendered profile is a continuity signal, not proof of account ownership.
  return JSON.stringify([image.alt,src.href]);
 };
 const badge=()=>{
  const link=visible('header a'+cls('RedHeaderNavigationItem_RedHeaderNavigationItem__link')+'[href$="/cart"]');
  if(!link||link.href!==cart)return -1;
  const amount=one(cls('RedHeaderNavigationItem_RedHeaderNavigationItem__amount'),link);
  const label=text(link);
  if(!amount)return /^(?:Cart|Корзина)$/iu.test(label)?0:-1;
  const value=text(amount);
  return shown(amount)&&/^(?:0|[1-9]\d?)$/.test(value)&&new RegExp(`^(?:Cart|Корзина) ${value}$`,'iu').test(label)?Number(value):-1;
 };
 const rowSelector='[data-testid=productContainer]';
 const listSelector=cls('SnowCartHotProductList_ProductList__container');
 const controls={increment:'productIncrementButton',decrement:'productDecrementButton',remove:'productRemoveButton'};
 function freeDelivery(product){
  const delivery=visible(cls('SnowCartHotProductList_ProductShippingInfo__delivery'),product);
  if(!delivery)return false;
  const fee=visible(cls('SnowCartHotProductList_ProductShipping__container'),delivery);
  const free=fee&&visible(cls('SnowCartHotProductList_ProductShipping__greenText'),fee);
  return free&&/^(?:free|бесплатно)$/iu.test(text(fee))&&text(fee)===text(free);
 }
 function readCart(){
  const root=visible(cls('SnowCartHotWrapper_SnowCartHotWrapper__wrapper'));
  if(!root||root.querySelector(cls('SnowCartOtherCartsLinks_CartInformer__wrapper'))||
     all([cls('SnowCartHotStates_ErrorPage__container'),cls('SnowCartHotProductList_Pagination__loader'),
      cls('SnowCartHotProductList_PaginationError__container'),'[aria-busy=true]'].join(','),root).some(shown))return null;
  const rows=all(rowSelector,root),count=badge();
  const empty=visible(cls('SnowCartHotStates_EmptyPage__title'),root);
  if(!rows.length){
   const lists=all(listSelector,root);
   if(lists.length>1||lists.some(n=>n.childElementCount||text(n)))return null;
   return empty&&/^(?:There is nothing in the cart|Your shopping cart is empty|Корзина пуста|В корзине пока пусто)$/iu.test(text(empty))&&count===0?
    {state:{empty:true,lines:[],quote:null},target:null}:null;
  }
  const list=visible(listSelector,root);
  // The header counts distinct cart rows, even when a row has multiple units.
  if(empty||!list||rows.length>5||count!==rows.length)return null;
  let quantitySum=0,products_minor=0,target=null,allFree=true;
  const lines=[];
  for(const row of rows){
   if(!shown(row)||row.parentElement!==list||row.querySelector(cls('SnowCartHotProductList_Product__itemInfoBlockUnavailable')))return null;
   const product=visible('[data-testid=product]',row);
   if(!product)return null;
   const link=visible('a[data-testid=productImageLink]',row);
   const skuId=link?.origin===origin&&item(link.pathname),variantId=link&&offer(link.search);
   if(!skuId||!variantId||link.href!==origin+link.pathname+link.search||lines.some(l=>l.sku===skuId)||
      all('a[href*="/item/"]',row).some(a=>a.href!==link.href))return null;
   const selection=visible('button[data-testid=productSelect]',row);
   const checkbox=one('input[type=checkbox]',row);
   if(!selection||!checkbox||!selection.contains(checkbox)||checkbox.matches(':disabled')||checkbox.indeterminate||
      selection.getAttribute('data-checkbox-checked')!==String(checkbox.checked))return null;
   const title=text(visible(cls('SnowCartHotProductList_ProductDescription__title'),product));
   const counter=visible(cls('SnowCartHotProductList_ProductNumAction__block'),product);
   const units=counter&&text(visible(cls('SnowCartHotProductList_ProductNumAction__quantity'),counter));
   if(!valid(title)||!/^(?:[1-9]|10)$/.test(units)||all([
    cls('SnowCartHotProductList_ProductPrice__couponPrice'),cls('SnowCartHotProductList_ProductPrice__salePrice'),
    cls('SnowCartHotProductList_ProductPrice__freeText')].join(','),product).some(shown))return null;
   // Each ProductPrice represents a unit. Account for every row, including deselected goods.
   const unit_minor=money(visible(cls('SnowCartHotProductList_ProductPrice__formattedPrice'),product));
   if(!unit_minor)return null;
   const quantity=Number(units),line_minor=quantity*unit_minor;
   const variant=variantId+(checkbox.checked?':selected':':unselected');
   lines.push({sku:skuId,variant,title,quantity,unit_minor,line_minor});
   quantitySum+=quantity;
   products_minor+=line_minor;
   // Explicit free shipping for each selected row proves zero only when those
   // rows cover the entire basket priced here.
   allFree=allFree&&checkbox.checked&&freeDelivery(product);
   if(skuId===sku&&!inspect&&(op!=='decrement'||quantity>1)){
    const button=one(`button[data-testid=${controls[op]}]`,row);
    target={button:button&&counter.contains(button)?button:null,unit_minor};
   }
  }
  if(quantitySum>10)return null;
  const quote={products_minor,total_minor:products_minor};
  if(allFree)quote.delivery_minor=0;
  return {state:{empty:false,lines,quote},target:increment&&quantitySum===10?null:target};
 }
 const skuClass=name=>cls('SnowSku_SkuPropertyItem__'+name);
 const groupSelector=skuClass('skuProp'),optionSelector='[data-testid=skuProp]';
 const sticky=cls('HazeProductButtons_HazeProductButtons__stickyOfferPlaced');
 const productActions=()=>visible(cls('HazeProductButtons_HazeProductButtons__wrap')+
  cls('HazeProductButtons_HazeProductButtons__pc')+`:not(${sticky})`);
 const addLabel=/^(?:Add to cart|В корзину)$/iu;
 const publicLabel=s=>valid(s)&&s.length<=120&&!/[<>\p{Sc}]/u.test(s);
 const unavailable=n=>n.matches(':disabled,[data-disabled=true],'+skuClass('optionDisabled'))||n.closest('[aria-disabled=true]');
 function readSelection(){
  const selected_id=offer(location.search);
  if(!selected_id||one('link[rel=canonical]')?.href!==url||
     all('[class*="SnowSku_Skeleton__"],[aria-busy=true]'+cls('SnowSku_SnowSku__propertyListContainer')).some(shown))return null;
  const groups=all(groupSelector).filter(shown),options=all(optionSelector).filter(shown);
  if(!groups.length){
   // No native options, including hidden/collapsed controls. Require the loaded
   // purchase region to distinguish this from a not-yet-mounted SKU selector.
   if(document.querySelector(`${groupSelector},${optionSelector}`)||!productActions())return null;
   return {result:{variants:[{id:selected_id,label:'Единственный вариант'}],selected_id},multi:false,available:true};
  }
  const root=visible(cls('SnowSku_SnowSku__propertyListContainer'));
  if(!root||groups.some(group=>group.parentElement!==root)||!options.length||
     options.some(n=>n.tagName!=='BUTTON'||!n.matches(skuClass('option'))||!groups.includes(n.closest(groupSelector))))return null;
  const seen=new Map(),labels=[];
  let multi=false,available=true;
  for(const group of groups){
   const choices=options.filter(n=>n.closest(groupSelector)===group);
   const active=choices.filter(n=>n.matches(skuClass('optionActive')));
   if(active.length!==1||active[0].hasAttribute('data-sku-id')&&active[0].getAttribute('data-sku-id')!==selected_id)return null;
   const heading=visible(skuClass('propNameWrap'),group);
   const fields=heading&&all(skuClass('propName'),heading).filter(shown);
   const value=fields?.length===2?text(fields[1]):'';
   const activeText=all(skuClass('optionText'),active[0]).filter(shown);
   if(!publicLabel(value)||!(activeText.length===1&&text(activeText[0])===value||
      !activeText.length&&active[0].matches(skuClass('optionImage'))))return null;
   labels.push(value);
   available=available&&!unavailable(active[0]);
   multi=multi||group.querySelectorAll(optionSelector).length>1||Boolean(group.querySelector(skuClass('showMore')));
   // An option ordinal is not a SKU. An inactive choice can identify a complete
   // offer only in a single dimension and with its own explicit native ID.
   if(groups.length===1)for(const choice of choices){
    if(choice===active[0]||unavailable(choice)||!choice.hasAttribute('data-sku-id'))continue;
    const exact=choice.getAttribute('data-sku-id'),label=text(visible(skuClass('optionText'),choice));
    if(!id.test(exact)||exact===selected_id||seen.has(exact)||!publicLabel(label)||seen.size===39)return null;
    seen.set(exact,{id:exact,label});
   }
  }
  const label=labels.join(' / ');
  if(!publicLabel(label))return null;
  return {result:{variants:[{id:selected_id,label},...seen.values()],selected_id},multi,available};
 }
 function readProduct(){
  const title=text(visible('h1'+cls('HazeProductDescription_HazeProductDescription__name')));
  if(!valid(title))return null;
  const selection=readSelection();
  if(!selection||variants)return selection;
  if(badge()!==previousLines||selection.multi&&!variant_id||!selection.available)return null;
  const root=visible('[data-testid=HazeProductPrice]');
  if(!root||all(cls('HazeProductPrice_SnowPrice__discountTime'),root).some(n=>shown(n)&&text(n)))return null;
  const prices=all([cls('HazeProductPrice_SnowPrice__mainS'),cls('HazeProductPrice_SnowPrice__mainM')].join(','),root).filter(shown);
  const unit_minor=prices.length===1&&money(prices[0]);
  const mainActions=productActions();
  if(!unit_minor||!mainActions)return null;
  const button=one('button[data-testid=toCartBtn]'+cls('HazeProductButtons_HazePriceButton__toCartButton'),mainActions);
  if(!shown(button)||unavailable(button)||button.closest(sticky)||!addLabel.test(text(button))||
     (button.hasAttribute('aria-label')&&!addLabel.test(normalize(button.getAttribute('aria-label')))))return null;
  return {button,selection,proof:{title,variant:selection.result.selected_id,unit_minor}};
 }
 const read=pdp?readProduct:readCart;
 let identity,observed;
 while(stable()&&Date.now()<deadline){
  if(!variants)identity=readIdentity();
  observed=(variants||identity)&&read();
  if(observed)break;
  await delay(Math.min(100,Math.max(0,deadline-Date.now())));
 }
 if(!observed)return refused;
 const evidence=next=>JSON.stringify(add?[next.proof,next.selection]:variants?next:next.state);
 const encoded=evidence(observed);
 const unchanged=next=>next&&evidence(next)===encoded;
 const current=modal=>Date.now()<deadline&&stable(modal)&&(variants||readIdentity()===identity);
 // A pinned URL can still be rewritten by hydration if the offer is invalid.
 // Require the rendered selection and price to survive a separate observation.
 if(pdp)await delay(Math.min(150,Math.max(0,deadline-Date.now())));
 const account=variants?null:await hash(identity);
 const fingerprint=pdp?null:await hash(account+encoded);
 if(!current())return refused;
 const verified=read();
 if(!unchanged(verified))return refused;
 if(variants)return verified.result;
 if(inspect)return {...observed.state,account,fingerprint};
 if(command.account!==account||!add&&command.fingerprint!==fingerprint)return refused;
 const button=add?observed.button:observed.target?.button;
 const cost=add?observed.proof.unit_minor:observed.target?.unit_minor;
 const actionable=control=>shown(control)&&control.type==='button'&&!control.form&&
  !control.matches(':disabled,[data-disabled=true]')&&!control.closest('a,[aria-disabled=true],form');
 const sameControl=next=>unchanged(next)&&button===(add?next.button:next.target?.button)&&actionable(button);
 const uncover=control=>{
  control.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
  const rect=control.getBoundingClientRect();
  return control.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2));
 };
 if(!sameControl(verified))return refused;
 if(budgeted&&cost>remaining_minor)return {...refused,error:'ORDER_LIMIT_EXCEEDED'};
 if(!uncover(button)||!current()||!sameControl(read())||Date.now()>=deadline)return refused;
 button.click();
 if(remove){
  // Accept only a newly opened native one-line confirmation following this
  // row's own trash action. Never use the cart's selected-items delete action.
  const confirmation=modal=>{
   const content=visible(cls('red-ali-kit_Modal__content'),modal);
   const heading=content&&visible('h3'+cls('red-ali-kit_ModalHeader__title'),content);
   const wrap=content&&visible(cls('SnowCartContextWidget_RemoveModal__buttonsWrap'),content);
   if(!wrap||!/^Remove 1 item$/iu.test(text(heading)))return null;
   const controls=all('button',wrap);
   const confirm=one('button[data-testid=popupRemove]',modal);
   if(controls.length!==2||!controls.includes(confirm)||
      !controls.some(n=>n!==confirm&&shown(n)&&/^Cancel$/iu.test(text(n)))||
      !/^Delete$/iu.test(text(confirm))||!actionable(confirm)||confirm.closest(rowSelector))return null;
   return confirm;
  };
  let modal=null;
  while(Date.now()<deadline){
   modal=visible(modalSelector);
   if(!current(modal)||!sameControl(read()))return refused;
   if(modal)break;
   await delay(Math.min(60,Math.max(0,deadline-Date.now())));
  }
  const confirm=modal&&confirmation(modal);
  if(!confirm||!uncover(confirm)||!current(modal)||!sameControl(read())||
     visible(modalSelector)!==modal||confirmation(modal)!==confirm||Date.now()>=deadline)return refused;
  confirm.click();
 }
 // A fresh cart read, not the click, is authoritative for the outcome.
 await delay(800);
 return add?{clicked:true,...observed.proof}:{clicked:true};
}
