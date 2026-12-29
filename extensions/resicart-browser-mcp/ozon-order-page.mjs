// Serialized into an isolated world by chrome.scripting. Widget action data is
// evidence only: never execute it, navigate, or touch checkout or selection.
export async function ozonOrderPage(command) {
 const {store,op,sku,notAfter,remaining_minor}=command;
 const origin='https://www.ozon.ru',cart=`${origin}/cart/`,href=location.href;
 const refused={clicked:false,error:'ORDER_PAGE_UNAVAILABLE'};
 const productId=path=>/^\/product\/(?:[a-zA-Z0-9-]+-)?([1-9]\d{0,15})\/$/.exec(path)?.[1];
 const cartProductId=u=>u&&(!u.search||u.search==='?is_apparel_size_selected=true')?
  productId(u.pathname.endsWith('/')?u.pathname:`${u.pathname}/`):null;
 const url=(value,base=origin)=>{
  if(typeof value!=='string'||value.length>600)return null;
  try{const u=new URL(value,base);return u.origin===origin&&!u.username&&!u.password&&!u.hash?u:null;}catch{return null;}
 };
 const add=op==='add',write=op!=='inspect',pdp=origin+location.pathname;
 if(window!==window.top||store!=='ozon'||location.origin!==origin||document.readyState!=='complete'||
    (add?productId(location.pathname)!==sku||!sku||command.url!==pdp&&command.url!==href||
      location.hash||location.search&&!/^\?sh=[\w-]{10}$/.test(location.search)||command.quantity!==1:
     href!==cart||!['inspect','increment'].includes(op))||
    write&&(!Number.isSafeInteger(notAfter)||!Number.isSafeInteger(remaining_minor)||Date.now()>=notAfter))return refused;

 const sel=name=>`[data-widget="${name}"]`;
 const visible=node=>!!(node?.isConnected&&node.getClientRects().length&&
  node.checkVisibility({opacityProperty:true,visibilityProperty:true})&&!node.closest('[hidden],[inert],[aria-hidden=true]'));
 const nodes=(selector,root=document)=>Array.from(root.querySelectorAll(selector));
 const only=items=>items.length===1?items[0]:null;
 const shown=(selector,root=document)=>only(nodes(selector,root).filter(visible));
 const clean=value=>typeof value==='string'?value.replace(/\s+/gu,' ').trim():'';
 const text=node=>clean(node?.innerText);
 const valid=value=>value.length>0&&value.length<=300&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value);
 const number=value=>Number.isSafeInteger(value)&&value>0;
 function money(value){
  const m=/^([1-9]\d{0,6}|[1-9]\d{0,2}(?: \d{3}){1,2})(?:[,.](\d{2}))? ?₽$/u.exec(clean(value));
  return m?Number(m[1].replaceAll(' ',''))*100+Number(m[2]??0):0;
 }
 const digest=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),
  b=>b.toString(16).padStart(2,'0')).join('');
 const parser=raw=>{
  if(typeof raw!=='string'||raw.length>262144)return null;
  try{const value=JSON.parse(raw);return value&&typeof value==='object'&&!Array.isArray(value)?value:null;}catch{return null;}
 };
 const state=(name,max=1)=>{
  const ns=nodes(`[id^="state-${name}-"][data-state]`);
  if(ns.length>max)return null;
  const values=ns.map(n=>parser(n.getAttribute('data-state')));
  return values.every(Boolean)?values:null;
 };
 const widget=name=>only(state(name)??[]);
 const blocked='dialog[open],[role=dialog],[aria-modal=true],iframe[src*="captcha" i],input[type=password],[aria-busy=true]';
 const watch=globalThis.resicartOzonWatch??={taken:false,started:false};
 if(!watch.started){
  watch.started=true;
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)watch.taken=true;});
  for(const type of ['pointerdown','keydown','input'])document.addEventListener(type,e=>{if(e.isTrusted)watch.taken=true;},true);
 }
 const stable=()=>!watch.taken&&location.href===href&&document.readyState==='complete'&&!nodes(blocked).some(visible);
 const getHeader=()=>shown('header[data-widget="header"]');
 function context(){
  const header=getHeader();if(!header)return null;
  const profile=shown(`${sel('profileLogo')} a[href="/my/main"]`,header);
  const name=text(profile&&shown('span',profile)),icon=widget('profileLogo')?.iconHeader;
  const delivery=shown(sel('addressBookBarWeb'),header),label=text(delivery);
  if(!valid(name)||name!==clean(icon?.subtitle?.text)||icon?.action?.link!=='/my/main'||
     !valid(label)||/^(?:Вход|Войти|Профиль|Мой Ozon)$/iu.test(name)||
     !shown(`${sel('orderInfo')} a`,header))return null;
  return JSON.stringify(['ozon',name,label]);
 }
 function badge(){
  const header=getHeader();if(!header)return null;
  const anchor=shown(`a${sel('headerIcon')}:is([href="/cart"],[href="/cart/"])`,header);
  const label=/^Корзина(?: ([1-9]\d{0,2}))?$/u.exec(text(anchor));
  return label?Number(label[1]??0):null;
 }

 function product(){
  if(only(nodes('link[rel="canonical"]'))?.href!==pdp||badge()!==command.previousQuantity||
     !Number.isInteger(command.previousQuantity)||command.previousQuantity<0||command.previousQuantity>=10||
     nodes(`${sel('webAspects')},[id^="state-webAspects-"][data-state]`).length)return null;
  const heading=shown(`${sel('webProductHeading')} h1`),title=text(heading);
  const details=shown(sel('webDetailSKU')),skuState=widget('webDetailSKU');
  if(!valid(title)||text(details)!==`Артикул: ${sku}`||skuState?.copyText!==sku)return null;
  const areas=nodes(sel('webAddToCart')),offers=state('webAddToCart',2);
  const regular=only(areas.filter(n=>!n.closest(sel('webStickyProducts'))));
  const button=regular&&shown('button',regular);
  const cta=button&&shown('span.tsBodyControl500Medium',button);
  if(!button||text(cta)!=='В корзину'||areas.length!==offers?.length||!offers.every(value=>{
   const item=value.firstButton,action=item?.toCart?.action;
   return item?.sku===sku&&item.isInCart===false&&item.inCartQuantity===0&&item.minAddToCartQuantity===1&&
    number(item.freeRest)&&!item.deliverySchema&&item.toCart.backgroundColor==='bgActionPrimary'&&
    item.toCart.title?.text==='В корзину'&&action?.behavior==='BEHAVIOR_TYPE_CUSTOM'&&action.id==='addToCart'&&
    action.params?.sku===sku&&Object.keys(action.params).length===1;
  }))return null;
  const price=widget('webPrice'),area=shown(sel('webPrice'));
  const unit_minor=money(price?.price);
  // Use the ordinary price, not the Ozon Card discount or the crossed-out reference price.
  if(price?.isAvailable!==true||!area||!unit_minor||
     money(text(shown('span.pdp_bi3',area)))!==unit_minor||money(price.cardPrice)>unit_minor)return null;
  return {button,variant:sku,title,unit_minor};
 }

 function checkoutQuote(summaryNode,summaryState,count,products_minor,cardTotal){
  const action=clean(summaryState.interactiveActions?.buttonWeb?.title);
  if(!/^Перейти к оформлению(?: заказа)?$/u.test(action)||
     !only(nodes('button',summaryNode).filter(n=>visible(n)&&text(n)===action)))return null;
  const s=summaryState.summary,prices=s?.prices;
  if(!Array.isArray(prices)||![1,2].includes(prices.length)||clean(prices[0]?.left?.title)!==`Товары (${count})`||
     clean(s.header?.title)!=='Ваша корзина'||clean(s.footer?.title)!=='Итого')return null;
  const labels=nodes('.checkout_a2g',summaryNode).filter(visible),values=nodes('.checkout_g2a',summaryNode).filter(visible);
  const items=money(prices[0].right?.price);
  if(!items||labels.length!==prices.length||values.length!==prices.length||text(labels[0])!==`Товары (${count})`||
     money(text(values[0]))!==items)return null;
  let discount=0;
  if(prices.length===2){
   if(clean(prices[1]?.left?.title)!=='Скидка'||text(labels[1])!=='Скидка'||!/^[-−] /.test(text(values[1])))return null;
   discount=money(text(values[1]).slice(2));
   if(!discount)return null;
  }
  const total_minor=items-discount;
  if(total_minor!==products_minor||money(s.footer.price)!==cardTotal||
     money(text(shown('.checkout_a8g',summaryNode)))!==cardTotal)return null;
  if(cardTotal!==total_minor||s.footerPrices?.length){
   const regular=Array.isArray(s.footerPrices)&&only(s.footerPrices);
   if(cardTotal>total_minor||regular?.left?.title?.text!=='Другие способы оплаты'||money(regular.right?.price?.text)!==total_minor||
      !only(nodes('.tsBodyControl400Small',summaryNode).filter(n=>visible(n)&&money(text(n))===total_minor)))return null;
  }
  return {total_minor,products_minor};
 }
 const plusPath='M8 1.333c.69 0 1.25.56 1.25 1.25V6.75h4.166a1.25 1.25 0 0 1 0 2.5H9.25v4.166a1.25 1.25 0 0 1-2.5 0V9.25H2.583a1.25 1.25 0 0 1 0-2.5H6.75V2.583c0-.69.56-1.25 1.25-1.25';
 function incrementButton(picker,id,quantity){
  const action=quantity.common?.action,body=parser(action?.params?.postBody),params=parser(body?.params);
  const target=url(action?.link);
  // There are two icon-only controls. Match only the known plus glyph and its
  // native quantity action for this exact row (never the delete/decrement icon).
  const buttons=nodes('button',picker).filter(visible);
  if(buttons.length!==2||!number(quantity.maximum)||quantity.current>=quantity.maximum||
     action?.id!=='changeQuantity'||action.behavior!=='BEHAVIOR_TYPE_REFRESH'||
     !target||!['/cart','/cart/'].includes(target.pathname)||body?.name!=='changeItemQuantity'||
     params?.item!==id||params.quantity!=='{qty}'||Object.keys(params).length!==2)return null;
  return only(buttons.filter(b=>b.querySelector(':scope > svg > path')?.getAttribute('d')===plusPath));
 }
 function imageKey(href){
  if(typeof href!=='string'||href.length>400)return null;
  try{
   const u=new URL(href);
   if(u.protocol!=='https:'||!u.hostname.endsWith('.ozone.ru')||u.username||u.password)return null;
   // Native CDN inserts a width segment before the original image name.
   return u.hostname+u.pathname.replace(/\/wc\d+(?=\/[^/]+$)/,'');
  }catch{return null;}
 }
 function cartState(){
  const countBadge=badge();if(countBadge===null||countBadge>10)return null;
  const groups=nodes(sel('cartSplit')),splits=state('cartSplit',5);
  const summary=shown(sel('total')),total=widget('total');
  const empty=shown(`${sel('emptyCart')},${sel('empty')}`);
  if(!groups.length){
   if(!countBadge&&!summary&&!nodes(`${sel('controls')},${sel('total')},[id^="state-total-"][data-state]`).length&&
      splits?.length===0&&empty&&/^Корзина (?:пуста|пока пуста)(?:$| )/iu.test(text(empty)))
    return {value:{empty:true,lines:[],quote:null},button:null};
   return null;
  }
  // No partial-cart plans: every native section, row, and selection must
  // agree with the summary and header. Booking and unavailable rows fail closed.
  if(empty||groups.length!==splits?.length||!summary||!total||!groups.every(visible))return null;
  const headings=nodes('.checkout_n6').filter(visible);
  if(headings.length!==1||/бронирован|недоступн/iu.test(text(headings[0])))return null;
  const select=shown(`${sel('controls')} input[type="checkbox"]`);
  if(!select?.checked||select.indeterminate)return null;
  const lines=[],evidence=new Set();let count=0,products_minor=0,cardTotal=0,button=null;
  for(const [index,group] of groups.entries()){
   const split=splits[index],rows=nodes('.checkout_w0',group),items=split.cartItems;
   if(!Array.isArray(items)||!rows.length||rows.length!==items.length||lines.length+rows.length>5||
      /бронирован|недоступн|нет в наличии/iu.test(clean(split.header?.title?.text)))return null;
   for(const [i,row] of rows.entries()){
    const item=items[i],p=item?.product,a=p?.common?.action,id=cartProductId(url(a?.link));
    const title=text(shown('.checkout_s5',row));
    const image=shown('.checkout_w7 img',row),key=imageKey(p?.image?.image?.url);
    const rowEvidence=JSON.stringify([title,key]);
    const selection=shown('input[type="checkbox"]',row);
    const q=item?.controls?.quantity,picker=shown('[iscountpickerstyle]',row),input=picker&&shown('input[type="text"]',picker);
    if(!visible(row)||!id||id!==p.id||a.behavior!=='BEHAVIOR_TYPE_REDIRECT'||lines.some(l=>l.sku===id)||
       !valid(title)||!Array.isArray(p.titleColumn)||title!==clean(p.titleColumn[0]?.text?.text)||
       !key||key!==imageKey(image?.src)||cartProductId(url(p.image.common?.action?.link))!==id||evidence.has(rowEvidence)||
       item.checkbox?.isChecked!==true||!selection?.checked||selection.indeterminate||
       !q||q.minimum!==1||q.multiplicity!==1||q.isCountPickerStyle!==true||!number(q.current)||q.current>10||
       !input||input.value!==String(q.current)||input.getAttribute('value')!==input.value)return null;
    if(nodes('a[href*="/product/"]',row).some(n=>cartProductId(url(n.href))!==id))return null;
    const prices=nodes('.checkout_s2',row).filter(visible),columns=p.priceColumn;
    if(!Array.isArray(columns)||![1,2].includes(columns.length)||prices.length!==columns.length)return null;
    const amounts=[];
    for(const [j,column] of columns.entries()){
     const parts=column?.prices?.elements;
     const value=Array.isArray(parts)&&only(parts),card=columns.length===2&&j===0;
     if(!Array.isArray(value?.price)||value.price.length!==(card?2:1)||
        card&&!value.price[1]?.icon||columns.length===2&&value.priceStyle?.styleType!==(card?'CARD_PRICE':'SECOND_LVL'))return null;
     const price=money(value.price[0]?.text);
     if(!price||money(text(shown('.c36_0_2-a1',prices[j])))!==price)return null;
     amounts.push(price);
    }
    const line_minor=amounts.at(-1);
    if(amounts[0]>line_minor||line_minor%q.current!==0)return null;
    cardTotal+=amounts[0];
    lines.push({sku:id,variant:id,title,quantity:q.current,unit_minor:line_minor/q.current,line_minor});
    products_minor+=line_minor;count+=q.current;
    evidence.add(rowEvidence);
    if(op==='increment'&&sku===id)button=incrementButton(picker,id,q);
   }
  }
  const quote=checkoutQuote(summary,total,count,products_minor,cardTotal);
  return count===countBadge&&count<=10&&quote?{value:{empty:false,lines,quote},button}:null;
 }

 if(!stable())return refused;
 const identity=context();if(!identity)return refused;
 const account=await digest(identity);
 const current=()=>stable()&&context()===identity;
 if(!current()||write&&account!==command.account)return refused;
 let button,proof,verifiedCart;
 if(add){
  const item=product();if(!item)return refused;
  ({button,...proof}=item);
 }else{
  const first=cartState();if(!first)return refused;
  verifiedCart=JSON.stringify(first.value);
  const fingerprint=await digest(account+verifiedCart);
  const second=cartState();
  if(!current()||!second||JSON.stringify(second.value)!==verifiedCart)return refused;
  if(!write)return {...second.value,account,fingerprint};
  const count=second.value.lines.reduce((sum,line)=>sum+line.quantity,0);
  proof=second.value.lines.find(line=>line.sku===sku);
  if(!proof||command.fingerprint!==fingerprint||count>=10)return refused;
  button=second.button;
 }
 if(!current()||!visible(button)||button.tagName!=='BUTTON'||button.form||button.hasAttribute('form')||
    button.hasAttribute('type')&&button.type!=='button'||button.matches(':disabled,[data-disabled=true]')||
    button.closest('a,[aria-disabled=true],[data-widget="total"],[data-widget="controls"]')||Date.now()>=notAfter)return refused;
 if(proof.unit_minor>remaining_minor)return {...refused,error:'ORDER_LIMIT_EXCEEDED'};
 button.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
 const final=add?product():cartState();
 if(!current()||final?.button!==button||Date.now()>=notAfter||
    (add?final.variant!==proof.variant||final.title!==proof.title||final.unit_minor!==proof.unit_minor:
     JSON.stringify(final.value)!==verifiedCart))return refused;
 const rect=button.getBoundingClientRect();
 if(!button.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)))return refused;
 button.click();
 // Only a fresh cart read can confirm the mutation; leave this request alive.
 await new Promise(resolve=>setTimeout(resolve,800));
 return add?{clicked:true,...proof}:{clicked:true};
}
