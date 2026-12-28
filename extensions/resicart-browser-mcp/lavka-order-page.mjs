// Serialized into an isolated world. Only the two cart controls can be clicked.
export async function lavkaOrderPage(command){
 const refused={clicked:false,error:'ORDER_PAGE_UNAVAILABLE'};
 const origin='https://lavka.yandex.ru',cart=origin+'/cart';
 const {op,sku,account:expected,url,notAfter}=command;
 const href=location.href;
 if(window.top!==window||location.origin!==origin||document.readyState!=='complete'||
    (op==='add'?href!==url||!/^\/(?:supermarket\/)?good\/[a-zA-Z0-9_-]+\/?$/.test(location.pathname)||
      location.pathname.split('/').filter(Boolean).at(-1)!==sku||location.search||location.hash||command.quantity!==1:
      href!==cart||!['inspect','increment'].includes(op)))return refused;
 const visible=e=>e.getClientRects().length&&e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
 const list=(selector,root=document)=>[...root.querySelectorAll(selector)].filter(visible);
 const get=(id,root)=>{const found=list(`[data-testid="${id}"]`,root);return found.length===1?found[0]:null;};
 const clean=s=>s?.replace(/\u00ad/g,'').replace(/\s+/gu,' ').trim()??'';
 const label=n=>clean(n?.innerText);
 const valid=s=>s.length>0&&s.length<=240&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s);
 const digest=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),x=>x.toString(16).padStart(2,'0')).join('');
 const price=root=>{
  if(!root)return null;
  const match=label(get('price-text',root)).match(/^(\d{1,3}(?: \d{3})+|\d{1,7})(?:[.,](\d{1,2}))? ?₽$/u);
  return match?Number(match[1].replaceAll(' ',''))*100+Number((match[2]??'').padEnd(2,'0')):null;
 };
 // Require a non-default signed-in profile and the same selected delivery context.
 // Neither the address nor the profile image URL crosses the page boundary.
 function identity(){
  const src=get('profile-button')?.querySelector('img')?.src;
  const street=label(get('address-placeholder-street')),house=label(get('address-placeholder-house'));
  if(!src||!valid(street)||!valid(house))return null;
  const avatar=new URL(src);
  const id=avatar.pathname.match(/^\/get-yapic\/([1-9]\d*\/[a-zA-Z0-9_-]+)\//)?.[1];
  return avatar.origin==='https://avatars.mds.yandex.net'&&id?JSON.stringify([id,street,house]):null;
 }
 const original=identity();if(!original)return refused;
 if(!globalThis.resicartLavkaWatch){
  const watch=globalThis.resicartLavkaWatch={taken:false};
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)watch.taken=true;});
  for(const name of ['pointerdown','keydown','input'])document.addEventListener(name,event=>{if(event.isTrusted)watch.taken=true;},true);
 }
 const stable=()=>href===location.href&&!globalThis.resicartLavkaWatch.taken&&original===identity()&&
  !list('dialog[open],[aria-modal="true"],[role="dialog"],iframe[src*="captcha"],input[type="password"]').length;
 const account=await digest(original);
 if(!stable()||op!=='inspect'&&account!==expected)return refused;
 const counter=root=>Number(get('keyboard-input',root)?.value);
 function snapshot(){
  if(!stable())return null;
  const root=get('cart-page-desktop');if(!root)return null;
  const rows=list('[data-testid^="cart_item_"]',root);
  const empty=get('empty-cart',root);
  if(!rows.length)return empty&&get('back-to-main',empty)&&/корзине пока пусто/i.test(label(empty))&&!get('summary-cart',root)?{empty:true,lines:[],quote:null}:null;
  if(empty||rows.length>5||list('[data-testid="cart-unavailable-items"] [data-testid^="cart_item_"]',root).length)return null;
  const lines=[];
  for(const row of rows){
   const sku=row.dataset.testid.slice('cart_item_'.length);
   const link=row.querySelector('a[href]');
   if(!/^[a-f0-9]{44}$/.test(sku)||link?.href!==origin+'/good/'+sku||lines.some(item=>item.sku===sku))return null;
   const parts=row.innerText.split('\n').map(clean).filter(Boolean);
   const title=parts.find(s=>!s.includes('<notr>')&&!s.includes('₽')&&!/^[·−]/.test(s))??'';
   const amount=parts.at(-1)??'',quantity=counter(row),line_minor=price(row);
   if(!valid(title)||!valid(amount)||!/^\d+(?:[.,]\d+)?\s*(г|кг|мл|л|шт\.?|уп\.?)$/i.test(amount)||
     !Number.isSafeInteger(quantity)||quantity<1||quantity>10||!line_minor||line_minor%quantity)return null;
   lines.push({sku,title,amount,quantity,unit_minor:line_minor/quantity,line_minor});
  }
  const summary=get('summary-cart',root);
  if(!summary)return null;
  const products_minor=price(get('detailed-prices-products',summary));
  const delivery_minor=price(get('detailed-prices-delivery',summary));
  const total_minor=price(get('detailed-prices-total',summary));
  const next=get('cart-button-desktop',summary);
  const quote=products_minor&&delivery_minor!==null&&total_minor===products_minor+delivery_minor&&
   lines.reduce((s,line)=>s+line.line_minor,0)===products_minor&&next&&!next.disabled&&label(next)==='Перейти к оплате'
   ?{total_minor,products_minor,delivery_minor}:null;
  return {empty:false,lines,quote};
 }
 let button,root,quantity,product;
 if(op==='add'){
  root=get('add-to-cart-bar');if(!root)return refused;
  button=get('snippet-control',root);
  const title=label(get('product-title')),amount=label(get('product-amount')),unit_minor=price(root);
  if(!valid(title)||!valid(amount)||!unit_minor||label(button)!=='В корзину'||
     list('[data-testid="keyboard-input"],[data-testid="button-counter"]',root).length)return refused;
  product={title,amount,unit_minor};quantity=1;
 }else{
  const state=snapshot();if(!state)return refused;
  const encoded=JSON.stringify(state),fingerprint=await digest(account+encoded);
  if(JSON.stringify(snapshot())!==encoded)return refused;
  if(op==='inspect')return {...state,account,fingerprint};
  const line=state.lines.find(item=>item.sku===sku);
  if(fingerprint!==command.fingerprint||!line||line.quantity>=10)return refused;
  root=get('cart_item_'+line.sku);if(!root)return refused;
  button=get('add-spin-button',root);quantity=line.quantity+1;
 }
 if(!stable()||button?.tagName!=='BUTTON'||button.type!=='button'||button.matches(':disabled,[aria-disabled="true"]')||
    button.closest('[inert], [data-testid="check-page-desktop"]')||!Number.isSafeInteger(notAfter)||Date.now()>=notAfter)return refused;
 button.click();
 const until=Math.min(notAfter,Date.now()+4000);
 while(counter(root)!==quantity&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,100));
 if(counter(root)!==quantity||original!==identity())return {error:'ORDER_OUTCOME_UNKNOWN'};
 return {clicked:true,...product};
}
