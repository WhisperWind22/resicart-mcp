// Serialized by chrome.scripting. No page globals, cookies, form submission or selector inputs.
export async function orderPage(command){
 const unavailable={error:'ORDER_PAGE_UNAVAILABLE',clicked:false};
 const visible=n=>!!n?.getClientRects().length&&n.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
 const all=(s,root=document)=>[...root.querySelectorAll(s)].filter(visible);
 const one=(s,root)=>{const nodes=all(s,root);return nodes.length===1?nodes[0]:null;};
 const text=n=>(n?.innerText??'').replace(/\s+/gu,' ').trim();
 const clean=s=>s.length>0&&s.length<=240&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s);
 const digest=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),v=>v.toString(16).padStart(2,'0')).join('');
 const member=()=>document.querySelector('header .js-clipboard-copy-usermenu')?.dataset.copyText;
 const cart='https://vkusvill.ru/cart/';
 const valid=()=>location.origin==='https://vkusvill.ru'&&window.top===window&&document.readyState==='complete'&&
  !all('dialog[open],[aria-modal="true"]').length&&!/проверка браузера|подтвердите, что вы человек|captcha/i.test(document.title);
 const canClick=n=>visible(n)&&n.tagName==='BUTTON'&&!n.disabled&&!n.matches(':disabled,[aria-disabled="true"]')&&!n.closest('[inert]')&&getComputedStyle(n).pointerEvents!=='none';
 const money=s=>{
  const m=s.replace(/\s/g,'').match(/^(\d{1,7})(?:[.,](\d{1,2}))?₽$/u);
  return m?Number(m[1])*100+Number((m[2]??'').padEnd(2,'0')):null;
 };
 function checkout(lines){
  const button=one('.Delivery__Order__OrderFooterBtnPay .VV23_Order_Submit_Button.js-order-btn-submit');
  if(!canClick(button))return null;
  const total=money(text(button).match(/^Заказать за (.+)$/u)?.[1]??'');
  const building=text(one('.VV23_Order_Delivery_Address__Address'));
  const details=text(one('.VV23_Order_Delivery_Address__Details'));
  const address=[building,details].filter(Boolean).join(', ');
  const slot=text(one('.Delivery__Order__OrderBody-BlockTitle._test-b')).replace(/ Изменить$/u,'');
  const payment=text(one('.VV_PaymentChoiceCurrent__BtnText'));
  const suffix=payment.match(/^(?:(?:карта|мир|visa|mastercard) )?[•*]{2,8} ?(\d{4})$/iu)?.[1];
  if(!total||!building||!clean(address)||/укажите|выберите|добавьте/i.test(address)||!clean(slot)||!/(?:\d+:\d\d|\d+\s*мин)/u.test(slot)||
     !suffix||!clean(payment)||payment.replace(/\D/g,'').length!==4)return null;
  const fees=new Map();let footerTotal=null;
  const footer=all('.Delivery__Order__OrderFooterLine');
  for(const [i,row] of footer.entries()){
   const title=text(one('.Delivery__Order__OrderFooterTitle',row));
   const value=text(row);
   if(i===0&&title==='Вес заказа'&&!value.includes('₽'))continue;
   const amount=money(value.replace(title,'').trim());
   if(amount===null)return null;
   if(i===footer.length-1&&title==='Общая сумма заказа'){footerTotal=amount;continue;}
   if(!['Доставка','Упаковка'].includes(title)||fees.has(title))return null;
   fees.set(title,amount);
  }
  const delivery=fees.get('Доставка'),packaging=fees.get('Упаковка')??0;
  if(footerTotal!==total||delivery===undefined||lines.reduce((sum,line)=>sum+line.line_minor,delivery+packaging)!==total)return null;
  const choices=[...document.querySelectorAll('.Delivery__Order-col input:checked')].map(n=>[n.name,n.value]);
  const context=[payment,choices,text(one('.VV23_Order_Delivery_Courier_Comment'))];
  return {button,quote:{total_minor:total,delivery_minor:delivery,packaging_minor:packaging,address,slot,payment:`Карта •••• ${suffix}`,seller:'ВкусВилл'},context};
 }
 function snapshot(){
  if(!valid()||location.href!==cart||member()!==identity)return null;
  const rows=all('.js-delivery__basket--row');
  const empty=!!one('.VV22_Empty_Basket__Title')&&!!one('header ._cart-empty');
  if(!rows.length)return empty?{lines:[],empty:true,quote:null}:null;
  if(empty||rows.length>5||all('.VV22_Empty_Basket__Title').length||all('header ._cart-empty').length)return null;
  const lines=[];
  for(const row of rows){
   const sku=row.dataset.productId,title=text(one('.HProductCard__Title',row));
   const quantity=Number(text(one('.CartButton__quantityInputFake',row)));
   const unit_minor=money(text(one('.js-delivery__basket--row__price-sale-value',row))+'₽');
   const line_minor=money(text(one('.js-delivery__product__totalprice',row)));
   if(!/^[1-9]\d{0,12}$/.test(sku)||lines.some(l=>l.sku===sku)||!clean(title)||!unit_minor||!line_minor||
      !Number.isSafeInteger(quantity)||quantity<1||quantity>10||line_minor!==quantity*unit_minor||
      text(one('.CartButton__quantityInputLineVal',row))!==quantity+' шт')return null;
   lines.push({sku,title,quantity,unit_minor,line_minor});
  }
  const review=checkout(lines);
  return {lines,empty:false,quote:review?.quote??null,context:review?.context,button:review?.button,rows};
 }
 const encode=({empty,lines,quote,context})=>JSON.stringify([account,empty,lines,quote,context]);
 const identity=member();
 if(!valid()||!document.querySelector('header .HeaderSubMenuPersonalAuth__Link')||!/^[a-zа-я0-9]{6,16}$/i.test(identity??''))return unavailable;
 // Keep the handoff flag in the isolated document, even across worker restarts.
 if(!globalThis.resicartOrderWatch){
  // A background tab may be visible (split view, headless Chrome). The worker
  // checks tabs.active. Any foreground transition or user input ends automation.
  const watch=globalThis.resicartOrderWatch={taken:false};
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)watch.taken=true;});
  for(const name of ['pointerdown','keydown','input'])document.addEventListener(name,event=>{
   if(event.isTrusted)watch.taken=true;
  },true);
 }
 if(globalThis.resicartOrderWatch.taken)return unavailable;
 const account=await digest(identity);
 if(member()!==identity||!valid())return unavailable;
 const {op,sku,notAfter}=command;
 if(op!=='inspect'&&account!==command.account)return {error:'ORDER_ACCOUNT_CHANGED'};
 let button,counter,expected;
 if(op==='add'){
  if(!/^[1-9]\d{0,12}$/.test(sku)||location.href!==command.url||!new RegExp('^/goods/[a-z0-9-]+-'+sku+'/?$').test(location.pathname)||
     command.quantity!==1||!Number.isSafeInteger(command.previousQuantity)||command.previousQuantity<0||
     (command.previousQuantity===0)!==!!one('header ._cart-empty'))return unavailable;
  const products=[];
  for(const node of document.querySelectorAll('script[type="application/ld+json"]')){
   let p;try{p=JSON.parse(node.textContent);}catch{return unavailable;}
   if(p?.['@type']==='Product')products.push(p);
  }
  const [product]=products,offer=product?.offers;
  if(products.length!==1||String(product.sku)!==sku||offer?.url!==command.url||
     offer.seller?.['@type']!=='Organization'||offer.seller.name!=='ВкусВилл')return unavailable;
  const parent=one('.VV23_CartButtonContainer');if(!parent)return unavailable;
  button=one('.js-delivery__basket--add',parent);
  const d=button?.dataset;
  if(!d||d.id!==sku||d.productId!==sku||d.step!=='1'||d.koef!=='1'||d.isAlco||d.redirectUrl||!(Number(d.max)>=1)||text(button)!=='В корзину')return unavailable;
  counter=()=>one('.CartButton__quantityInputFake',parent);expected=1;
 }else{
  const state=snapshot();if(!state)return unavailable;
  const encoded=encode(state),fingerprint=await digest(encoded);
  // No promises between this second independent read and the native click.
  const fresh=snapshot();if(!fresh||encode(fresh)!==encoded)return {error:'ORDER_CART_CHANGED'};
  if(op==='inspect')return {account,fingerprint,empty:fresh.empty,lines:fresh.lines,quote:fresh.quote};
  if(command.fingerprint!==fingerprint||fresh.empty)return {error:'ORDER_CART_CHANGED'};
  if(op==='submit'&&fresh.quote)button=fresh.button;
  else if(op==='increment'){
   const index=fresh.lines.findIndex(l=>l.sku===sku);if(index<0||fresh.lines[index].quantity>=10)return unavailable;
   const row=fresh.rows[index];button=one('.js-delivery__product__q-btn.Q_Up',row);
   counter=()=>one('.CartButton__quantityInputFake',row);expected=fresh.lines[index].quantity+1;
  }else return unavailable;
 }
 if(!canClick(button)||globalThis.resicartOrderWatch.taken||!Number.isSafeInteger(notAfter)||Date.now()>=notAfter)return unavailable;
 if(op!=='submit'&&(button.form&&button.type==='submit'||button.matches('.js-order-btn-submit,.VV23_Order_Submit_Button')))return unavailable;
 button.click();
 if(counter){
  const until=Math.min(Date.now()+4000,notAfter);
  while(Date.now()<until&&(Number(text(counter()))!==expected||one('header ._cart-empty')))await new Promise(resolve=>setTimeout(resolve,100));
  if(Number(text(counter()))!==expected||member()!==identity)return {error:'ORDER_OUTCOME_UNKNOWN'};
 }
 return {clicked:true};
}
