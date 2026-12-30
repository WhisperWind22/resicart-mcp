// Serialized into an isolated world by chrome.scripting. Widget action data is
// evidence only: never execute it, navigate, or touch checkout or selection.
export async function ozonOrderPage(command) {
 const {store,op,sku,variant_id,delivery_schema,notAfter,remaining_minor}=command;
 const fresh=store==='ozon_fresh',miniapp='?miniapp=supermarket';
 const origin='https://www.ozon.ru',cart=`${origin}/cart/`,href=location.href;
 const refused={clicked:false,error:'ORDER_PAGE_UNAVAILABLE'};
 const digits=value=>typeof value==='string'&&/^[1-9]\d{0,99}$/.test(value);
 const schemaId=value=>digits(value)?value:Number.isSafeInteger(value)&&value>0?String(value):null;
 const productId=path=>/^\/product\/(?:[a-zA-Z0-9-]+-)?([1-9]\d{0,15})\/$/.exec(path)?.[1];
 const cartProductId=u=>u&&(fresh?u.search===miniapp:!u.search||u.search==='?is_apparel_size_selected=true')?
  productId(u.pathname.endsWith('/')?u.pathname:`${u.pathname}/`):null;
 const url=(value,base=origin)=>{
  if(typeof value!=='string'||value.length>600)return null;
  try{const u=new URL(value,base);return (u.origin===origin||fresh&&u.origin==='https://ozon.ru')&&!u.username&&!u.password&&!u.hash?u:null;}catch{return null;}
 };
 const add=op==='add',variants=op==='variants',increment=op==='increment',pdp=location.origin+location.pathname;
 const write=!variants&&op!=='inspect',spend=add||increment;
 if(window!==window.top||!fresh&&store!=='ozon'||!url(href)||document.readyState!=='complete'||
    fresh&&(!['inspect','add','increment'].includes(op)||write&&(!digits(delivery_schema)||variant_id!==undefined))||
    (add||variants?!sku||productId(location.pathname.endsWith('/')?location.pathname:fresh?`${location.pathname}/`:location.pathname)!==sku||
      (fresh?location.search!==miniapp||command.url!==href||command.quantity!==1||
       !Number.isSafeInteger(command.requestedQuantity)||command.requestedQuantity<1||command.requestedQuantity>10:
       location.search&&!/^\?sh=[\w-]{10}$/.test(location.search)||
       (add?command.quantity!==1||variant_id!==undefined&&variant_id!==sku||command.url!==pdp&&command.url!==href:
        command.url!==pdp)):
     href!==cart&&href!==`${origin}/cart`||!['inspect','increment','decrement','remove'].includes(op))||
    (write||variants)&&(!Number.isSafeInteger(notAfter)||Date.now()>=notAfter)||
    spend&&(!Number.isSafeInteger(remaining_minor)||remaining_minor<0))return refused;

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
 const portalModal='.vue-portal-target .b66_0_4-a';
 const blocked=`${portalModal},dialog[open],[role=dialog],[aria-modal=true],iframe[src*="captcha" i],input[type=password],[aria-busy=true]`;
 const watch=variants?globalThis.resicartOzonWatch:(globalThis.resicartOzonWatch??={taken:false,started:false});
 if(!variants&&!watch.started){
  watch.started=true;
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)watch.taken=true;});
  for(const type of ['pointerdown','keydown','input'])document.addEventListener(type,e=>{if(e.isTrusted)watch.taken=true;},true);
 }
 const stable=modal=>!watch?.taken&&location.href===href&&document.readyState==='complete'&&
  !nodes(blocked).some(n=>n!==modal&&visible(n));
 const getHeader=()=>shown('header[data-widget="header"]');
 function context(){
  const header=getHeader();if(!header)return null;
  const profile=shown(`${sel('profileLogo')} a[href="/my/main"]`,header);
  const native=widget('profileLogo'),icon=native?.iconHeader,name=text(profile&&shown('span',profile));
  const delivery=shown(sel('addressBookBarWeb'),header),label=text(delivery);
  if(!valid(name)||name!==clean(icon?.subtitle?.text)||icon?.action?.link!=='/my/main'||
     !valid(label)||/^(?:Вход|Войти|Профиль|Мой Ozon)$/iu.test(name)||
     !shown(`${sel('orderInfo')} a`,header))return null;
  if(!fresh)return JSON.stringify([store,name,label]);
  // Only the signed-in profile widget's own ID can bind Fresh consent.
  // Do not fall back to labels, links, unrelated widgets or browser state.
  const id=native.userId;
  const currentId=typeof id==='string'?id:number(id)?String(id):'';
  return /^[1-9]\d{0,19}$/.test(currentId)?JSON.stringify([store,'profileLogo.userId',currentId,label]):null;
 }
 function badge(){
  const header=getHeader();if(!header)return null;
  const anchor=shown(`a${sel('headerIcon')}:is([href="/cart"],[href="/cart/"])`,header);
  const label=/^Корзина(?: ([1-9]\d{0,2}))?$/u.exec(text(anchor));
  return label?Number(label[1]??0):null;
 }

 function productTitle(){
  const canonical=only(nodes('link[rel="canonical"]'))?.href;
  if(canonical!==pdp&&(!fresh||canonical!==href))return null;
  const title=text(shown(`${sel('webProductHeading')} h1`));
  const details=shown(sel('webDetailSKU')),skuState=widget('webDetailSKU');
  return valid(title)&&text(details)===`Артикул: ${sku}`&&skuState?.copyText===sku?title:null;
 }

 function optionURL(link,id){
  const target=url(link);
  if(!target||productId(target.pathname)!==id)return null;
  const params=target.searchParams;
  // Strip only observed referral parameters, never parameters that might select an offer.
  for(const [key,value] of params){
   if(params.getAll(key).length!==1||
      !(key==='from_sku'&&value===sku||key==='oos_search'&&/^(true|false)$/.test(value)))return null;
  }
  return origin+target.pathname;
 }
 function selection(){
  const areas=nodes(sel('webAspects')),states=state('webAspects');
  if(!areas.length&&states?.length===0)return {multiple:false,
   options:variants?[{id:sku,label:'Единственный вариант'}]:null};
  const area=only(areas),aspects=only(states??[])?.aspects;
  if(!visible(area)||!Array.isArray(aspects)||!aspects.length||aspects.length>24)return null;
  const dimensions=new Set(),options=variants?new Map([[sku,{url:pdp,labels:[]}]]):null;
  let multiple=false;
  for(const aspect of aspects){
   const key=clean(aspect?.aspectKey).toLowerCase(),entries=aspect?.variants;
   if(!key||dimensions.has(key)||!Array.isArray(entries)||!entries.length||entries.length>100)return null;
   dimensions.add(key);
   if(entries.length>1||Number(aspect.aspectModalInfo?.realNumberOfVariants)>1)multiple=true;
   const ids=new Set();let active=false;
   for(const item of entries){
    const id=item?.sku;
    if(typeof id!=='string'||!/^[1-9]\d{0,15}$/.test(id)||ids.has(id)||
       item.active!==undefined&&item.active!==true&&item.active!==false||
       (item.active===true)!==(id===sku))return null;
    ids.add(id);
    const target=optionURL(item.link,id),raw=item.data?.searchableText,label=clean(raw);
    if(!target||!valid(label)||label.length>120||/[<>₽]|\b(?:RUB|RUR)\b/i.test(raw))return null;
    if(id===sku){
     if(target!==pdp)return null;
     active=true;
    }
    if(options){
     const option=options.get(id);
     if(option){
      if(option.url!==target)return null;
      if(!option.labels.includes(label))option.labels.push(label);
     }else options.set(id,{url:target,labels:[label]});
    }
   }
   if(!active)return null;
  }
  if(!options)return {multiple};
  const result=[];
  for(const [id,option] of options){
   const label=option.labels.join(' / ');
   if(label.length>120)return null;
   result.push({id,label,url:option.url});
   if(result.length===40)break;
  }
  return {multiple,options:result};
 }

 function freshContext(){
  const bar=widget('searchBarDesktop')?.context;
  return clean(bar?.contextTitle).toLowerCase()==='ozon fresh'&&
   bar.link==='/category/supermarket-25000/?miniapp=supermarket&text={value}'&&
   !nodes(sel('webAspects')).length&&state('webAspects')?.length===0;
 }
 function eligibleOffer(item,native){
  return item?.isInCart===false&&item.inCartQuantity===0&&item.minAddToCartQuantity===1&&number(item.freeRest)&&
   native?.title?.text==='В корзину'&&native.action?.behavior==='BEHAVIOR_TYPE_CUSTOM'&&native.action.id==='addToCart';
 }
 function freshOffer(value){
  const item=value.firstButton?.toCart?value.firstButton:value;
  const native=item.toCart??item.firstButton,params=native?.action?.params;
  return !value.secondButton&&eligibleOffer(item,native)&&schemaId(item.sku)===sku&&
   item.freeRest>=command.requestedQuantity&&schemaId(item.deliverySchema)===delivery_schema&&
   native.backgroundColor==='bgFreshPrimary'&&schemaId(params?.sku)===sku&&
   schemaId(params?.selectedDeliverySchema)===delivery_schema&&Object.keys(params).length===2;
 }
 function ordinaryOffer({firstButton:item}){
  const native=item?.toCart,params=native?.action?.params;
  return eligibleOffer(item,native)&&item.sku===sku&&!item.deliverySchema&&native.backgroundColor==='bgActionPrimary'&&
   params?.sku===sku&&Object.keys(params).length===1;
 }
 function product(){
  const title=productTitle();
  if(!title||badge()!==command.previousQuantity||
     !Number.isInteger(command.previousQuantity)||command.previousQuantity<0||command.previousQuantity>=10)return null;
  if(fresh){
   if(!freshContext())return null;
  }else{
   const chosen=selection();
   if(!chosen||chosen.multiple&&variant_id===undefined)return null;
  }
  const areas=nodes(sel('webAddToCart')),offers=state('webAddToCart',2);
  const regular=only(areas.filter(n=>!n.closest(sel('webStickyProducts'))));
  const button=regular&&shown('button',regular);
  const cta=fresh?/^В корзину(?:\nДоставим [^\n]+)?$/u.test(button?.innerText?.trim()??''):
   text(button&&shown('span.tsBodyControl500Medium',button))==='В корзину';
  if(!button||!cta||areas.length!==offers?.length||!offers.every(fresh?freshOffer:ordinaryOffer))return null;
  const price=widget('webPrice'),area=shown(sel('webPrice'));
  const unit_minor=money(price?.price);
  // Use the ordinary price, not the Ozon Card discount or the crossed-out reference price.
  if(price?.isAvailable!==true||!area||!unit_minor||
     money(text(shown('span.pdp_bi3',area)))!==unit_minor||money(price.cardPrice)>unit_minor)return null;
  return {button,variant:fresh?delivery_schema:sku,title,unit_minor};
 }

 function checkoutQuote(summaryNode,summaryState,count,products_minor,cardTotal){
  const action=clean(summaryState.interactiveActions?.buttonWeb?.title);
  if(!/^Перейти к оформлению(?: заказа)?$/u.test(action)||
     !only(nodes('button',summaryNode).filter(n=>visible(n)&&text(n)===action)))return null;
  const s=summaryState.summary,prices=s?.prices;
  if(!Array.isArray(prices)||prices.length<1||prices.length>3||clean(prices[0]?.left?.title)!==`Товары (${count})`||
     clean(s.header?.title)!=='Ваша корзина'||clean(s.footer?.title)!=='Итого')return null;
  const labels=nodes('.checkout_a2g',summaryNode).filter(visible),values=nodes('.checkout_g2a',summaryNode).filter(visible);
  const items=money(prices[0].right?.price);
  if(!items||labels.length!==prices.length||values.length!==prices.length||text(labels[0])!==`Товары (${count})`||
     money(text(values[0]))!==items)return null;
  let discount=0,delivery_minor;
  for(let i=1;i<prices.length;i++){
   const label=clean(prices[i]?.left?.title),value=text(values[i]);
   if(label!==text(labels[i]))return null;
   if(label==='Скидка'&&!discount&&/^[-−] /.test(value)){
    discount=money(value.slice(2));
    if(!discount)return null;
   }else if(label==='Доставка'&&delivery_minor===undefined){
    const delivery=value=>/^(?:Бесплатно|0(?:[,.]00)? ?₽)$/iu.test(clean(value))?0:money(value)||null;
    delivery_minor=delivery(value);
    if(delivery_minor===null||delivery_minor!==delivery(prices[i]?.right?.price))return null;
   }else return null;
  }
  const total_minor=items-discount,ordinary=total_minor+(delivery_minor??0),card=cardTotal+(delivery_minor??0);
  if(total_minor!==products_minor||money(s.footer.price)!==card||
     money(text(shown('.checkout_a8g',summaryNode)))!==card)return null;
  if(card!==ordinary||s.footerPrices?.length){
   const regular=Array.isArray(s.footerPrices)&&only(s.footerPrices);
   if(card>ordinary||regular?.left?.title?.text!=='Другие способы оплаты'||money(regular.right?.price?.text)!==ordinary||
      !only(nodes('.tsBodyControl400Small',summaryNode).filter(n=>visible(n)&&money(text(n))===ordinary)))return null;
  }
  return delivery_minor===undefined?{total_minor,products_minor}:{total_minor,products_minor,delivery_minor};
 }
 const plusPath='M8 1.333c.69 0 1.25.56 1.25 1.25V6.75h4.166a1.25 1.25 0 0 1 0 2.5H9.25v4.166a1.25 1.25 0 0 1-2.5 0V9.25H2.583a1.25 1.25 0 0 1 0-2.5H6.75V2.583c0-.69.56-1.25 1.25-1.25';
 const minusPath='M13.416 6.75a1.25 1.25 0 0 1 0 2.5H2.583a1.25 1.25 0 1 1 0-2.5z';
 const trashPath='M13 6.333c.417 0 .833.235.833.834 0 6.666-.416 8.333-5.833 8.333s-5.834-1.667-5.834-8.333c0-.6.418-.834.834-.834zm-6.667 2.5a.834.834 0 0 0-.833.834v1.666a.834.834 0 1 0 1.666 0V9.667a.834.834 0 0 0-.833-.834m3.333 0a.834.834 0 0 0-.834.834v1.666a.834.834 0 1 0 1.667 0V9.667a.834.834 0 0 0-.833-.834M8.466.5a2.5 2.5 0 0 1 2.371 1.709l.276.826c2.266.09 3.553.406 3.553 1.527 0 .938-.416.938-1.25.938H2.583c-.833 0-1.25 0-1.25-.937 0-1.122 1.288-1.438 3.555-1.528l.274-.826A2.5 2.5 0 0 1 7.535.5zm-.931 1.667a.83.83 0 0 0-.79.57l-.09.265Q7.297 3 8 3q.706 0 1.345.002l-.089-.266a.83.83 0 0 0-.79-.569z';
 const removalTitle='Удалить товар';
 const removalWarning='Вы точно хотите удалить выбранный товар? Отменить данное действие будет невозможно';
 const cartAction=action=>{
  const target=url(action?.link);
  return target&&['/cart','/cart/'].includes(target.pathname)&&action.behavior==='BEHAVIOR_TYPE_REFRESH';
 };
 const glyph=(button,path)=>only(nodes(':scope > svg > path',button))?.getAttribute('d')===path;
 function quantityButton(picker,id,quantity){
  const action=quantity.common?.action,body=parser(action?.params?.postBody),params=parser(body?.params);
  const buttons=nodes('button',picker).filter(visible);
  if(buttons.length!==2||(increment?(!number(quantity.maximum)||quantity.current>=quantity.maximum):quantity.current<=1)||
     action?.id!=='changeQuantity'||!cartAction(action)||body?.name!=='changeItemQuantity'||
     !params||params.item!==id&&!(number(params.item)&&String(params.item)===id)||
     params.quantity!=='{qty}'||Object.keys(params).length!==(fresh?3:2)||
     fresh&&schemaId(params.selectedDeliverySchema)!==delivery_schema)return null;
  return only(buttons.filter(b=>glyph(b,increment?plusPath:minusPath)));
 }
 function removalButton(row,picker,id,control){
  const action=control?.common?.action,body=parser(action?.params?.postBody),params=parser(body?.params);
  if(control?.icon!=='ic_s_trash_bin_filled'||action?.id!=='removeCartSplit'||!cartAction(action)||
     !['/cart','/cart/'].includes(action.link)||
     action.params.actionTitle!==removalTitle||clean(action.params.warningMessage)!==removalWarning||
     body?.name!=='deleteItems'||Object.keys(body).length!==2||!params||Object.keys(params).length!==1||!Array.isArray(params.items)||
     only(params.items)!==id)return null;
  return only(nodes('button',row).filter(b=>visible(b)&&!picker.contains(b)&&glyph(b,trashPath)));
 }
 function removalConfirm(modal){
  const section=shown('section.b3q4_2_1-a',modal),button=section&&shown('button',section);
  return button&&text(section)===`${removalTitle} ${removalWarning} Удалить`&&
   only(nodes('button',modal).filter(n=>visible(n)&&text(n)==='Удалить'))===button?button:null;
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
    // /cart is shared and carries no Fresh flag. Require the native row's
    // offer schema and its own Fresh product links, never the header alone.
    const schema=schemaId(p?.deliverySchema);
    if(fresh?!schema||item.deliverySchema!==undefined&&schemaId(item.deliverySchema)!==schema:
     p?.deliverySchema||item?.deliverySchema||/ozon fresh/iu.test(clean(split.header?.title?.text)))return null;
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
    const links=nodes('a[href*="/product/"]',row);
    if(fresh&&!links.some(visible)||links.some(n=>cartProductId(url(n.href))!==id))return null;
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
    lines.push({sku:id,variant:fresh?schema:id,title,quantity:q.current,unit_minor:line_minor/q.current,line_minor});
    products_minor+=line_minor;count+=q.current;
    evidence.add(rowEvidence);
    if(write&&sku===id)button=op==='remove'?removalButton(row,picker,id,item.controls.deleteButton):quantityButton(picker,id,q);
   }
  }
  const quote=checkoutQuote(summary,total,count,products_minor,cardTotal);
  return count===countBadge&&count<=10&&quote?{value:{empty:false,lines,quote},button}:null;
 }

 if(!stable())return refused;
 if(variants){
  const chosen=productTitle()&&selection();
  return chosen&&Date.now()<notAfter?{variants:chosen.options,selected_id:sku}:refused;
 }
 const accountRefused=fresh?{...refused,error:'ORDER_ACCOUNT_CHANGED'}:refused;
 const identity=context();if(!identity)return accountRefused;
 const account=await digest(identity);
 const current=modal=>stable(modal)&&context()===identity;
 if(write&&account!==command.account)return accountRefused;
 if(!current())return refused;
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
  if(!proof||command.fingerprint!==fingerprint||increment&&count>=10||fresh&&proof.variant!==delivery_schema)return refused;
  button=second.button;
 }
 const eligible=b=>visible(b)&&b.tagName==='BUTTON'&&!b.form&&!b.hasAttribute('form')&&
  (!b.hasAttribute('type')||b.type==='button')&&!b.matches(':disabled,[data-disabled=true]')&&
  !b.closest('a,[aria-disabled=true],[data-widget="total"],[data-widget="controls"]');
 const unobstructed=b=>{
  const rect=b.getBoundingClientRect();
  return b.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2));
 };
 if(!current()||!eligible(button)||Date.now()>=notAfter)return refused;
 if(spend&&proof.unit_minor*(fresh&&add?command.requestedQuantity:1)>remaining_minor)
  return {...refused,error:'ORDER_LIMIT_EXCEEDED'};
 button.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
 const final=add?product():cartState();
 if(!current()||final?.button!==button||!eligible(button)||!unobstructed(button)||Date.now()>=notAfter||
    (add?final.variant!==proof.variant||final.title!==proof.title||final.unit_minor!==proof.unit_minor:
     JSON.stringify(final.value)!==verifiedCart))return refused;
 button.click();
 if(op==='remove'){
  // The single-row action opens a native prompt in a portal, not in the row.
  // Bind that newly opened prompt to the same row, basket and account before confirming.
  // Once the merchant control was dispatched, don't clear the service's recovery guard.
  const unconfirmed={error:'ORDER_PAGE_UNAVAILABLE'},until=Math.min(notAfter,Date.now()+1500);
  for(;;){
   const modal=shown(portalModal);
   if(Date.now()>=until||!current(modal))return unconfirmed;
   if(modal){
    const confirm=removalConfirm(modal),latest=cartState();
    if(latest?.button!==button||JSON.stringify(latest.value)!==verifiedCart||
       !eligible(confirm)||!unobstructed(confirm)||Date.now()>=until)return unconfirmed;
    confirm.click();
    break;
   }
   await new Promise(resolve=>setTimeout(resolve,40));
  }
 }
 // Only a fresh cart read can confirm the mutation; leave this request alive.
 await new Promise(resolve=>setTimeout(resolve,800));
 return add?{clicked:true,...proof}:{clicked:true};
}
