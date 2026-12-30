const MAX_LIMIT_MINOR=1_000_000;
const cartOnlyStores=new Set(['wildberries','yandex_market','ozon','ozon_fresh','aliexpress']);
const integers=new Intl.NumberFormat('ru-RU');
const dates=new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'medium'});
const money=minor=>`${integers.format(BigInt(minor)/100n)},${String(minor%100).padStart(2,'0')} ₽`;
function minorAmount(value){
 const match=/^(\d{1,14})(?:[,.](\d{1,2}))?$/.exec(value);
 if(!match)return null;
 const minor=Number(match[1]+(match[2]??'').padEnd(2,'0'));
 return Number.isSafeInteger(minor)?minor:null;
}
const states={
 idle:'Нет заказа на подтверждение.',
 preparing:'Подготавливаю корзину. Не меняйте её в магазине.',
 review_required:'Расчёт готов. Заказ ещё не оформлен.',
 expired:'Срок расчёта истёк. Не подтверждайте заказ по этому расчёту.',
 unconfirmed:'Ответ на оформление не получен. Не повторяйте его: проверьте историю заказов и корзину во ВкусВилле.',
 submitting:'Отправляю подтверждение. Не повторяйте оформление.',
 handing_off:'Открываю расчёт на сайте Лавки.',
 handoff_unconfirmed:'Не удалось подтвердить открытие расчёта. Проверьте вкладку Лавки.',
 handed_off:'Расчёт открыт на сайте Лавки. Проверьте условия и оплатите заказ самостоятельно, если они подходят.',
 unknown:'Исход операции неизвестен. Нужна ручная сверка в магазине.',
 failed:'Операция остановлена. Проверьте корзину магазина перед новой попыткой.'
};
const cartStates={
 idle:'Нет подготовленной корзины.',
 review_required:'Корзина проверена. Заказ не оформлен.',
 expired:'Срок проверки корзины истёк. Проверьте её вручную в магазине.',
 handing_off:'Переключаю на проверенную вкладку корзины.',
 handoff_unconfirmed:'Не удалось подтвердить открытие корзины. Проверьте вкладку магазина.',
 handed_off:'Корзина открыта. Проверьте условия, выберите доставку и оплату и оформите заказ самостоятельно на сайте.'
};
const errors=new Map(Object.entries({
 CART_SHARE_REQUIRED:'Просмотр устарел или нет подключения к магазину. Проверьте подключение и откройте корзину заново.',
 EXTENSION_RELOAD_REQUIRED:'Перезагрузите расширение и откройте настройки ResiCart заново.',
 INVALID_ORDER_LIMIT:'Введите сумму больше нуля и не больше 10 000 ₽, с точностью до копеек.',
 ORDER_INVALID_NONCE:'Подтверждение больше не действует. Сверьте актуальное состояние.',
 ORDER_BUSY:'Операция уже выполняется. Дождитесь обновления состояния.',
 ORDER_PENDING:'Сначала отмените или обработайте текущий расчёт.',
 ORDER_OUTCOME_UNKNOWN:'Сначала вручную проверьте историю заказов и корзину.',
 ORDER_ACCOUNT_CHANGED:'Аккаунт магазина изменился. Проверьте вход и разрешение.',
 ORDER_CART_NOT_EMPTY:'Корзина магазина не пуста. Проверьте её вручную.',
 ORDER_CART_CHANGED:'Корзина или условия изменились. Проверьте их в магазине.',
 ORDER_QUOTE_UNAVAILABLE:'Не удалось подтвердить расчёт. Проверьте корзину в магазине.',
 ORDER_LIMIT_EXCEEDED:'Сумма заказа выше разрешённого лимита.',
 ORDER_PAGE_UNAVAILABLE:'Не удалось проверить корзину. Откройте выбранный магазин в Chrome и проверьте вход.',
 ORDER_STORAGE_FAILED:'Не удалось сохранить состояние операции. Проверьте корзину и историю заказов вручную.',
 ORDER_TIMEOUT:'Не удалось получить ответ вовремя. Проверьте корзину и историю заказов вручную.',
 STORE_PERMISSION_REQUIRED:'Выдайте доступ к выбранному магазину через «Открыть» в списке магазинов.'
}));
const cartErrors=new Map(Object.entries({
 ORDER_CART_EMPTY:'В этом разделе корзины нет товаров.',
 INVALID_ORDER_LINES:'Проверьте артикул и количество: до 10 единиц на корзину.',
 ORDER_OUTCOME_UNKNOWN:'Сначала вручную проверьте корзину.',
 ORDER_LIMIT_EXCEEDED:'Сумма корзины без доставки выше разрешённого лимита.',
 ORDER_STORAGE_FAILED:'Не удалось сохранить состояние операции. Проверьте корзину вручную.',
 ORDER_TIMEOUT:'Не удалось получить ответ вовремя. Проверьте корзину вручную.'
}));

export function mountOrderUI(document,control){
 const get=id=>document.getElementById('order-'+id);
 const selector=get('store'),state=get('state'),error=get('error'),cap=get('cap'),enable=get('enable'),revoke=get('revoke');
 const details=get('details'),lines=get('lines'),quote=get('quote'),review=get('review');
 const amount=get('amount'),amountHelp=get('amount-help'),amountLabel=get('amount-label'),submit=get('submit'),handoff=get('handoff'),cancel=get('cancel');
 const unknown=get('unknown'),checked=get('checked'),resolve=get('resolve');
 const existing=get('existing');
 const cart=get('cart'),edit=get('edit'),change=get('change'),approval=get('approval'),check=get('check');
 let apply;
 const preview=get('preview'),summary=get('summary'),grant=get('grant'),discard=get('discard');
 const budget=get('budget'),balance=get('balance');
 let shareButton,shareKey,approvedView;
 let emptied=false;
 let existingApproved=false;
 function resetExisting(){existing.checked=false;existingApproved=false;}
 let store=selector.value;
 let current=null,shown='',mutation=null,revision=0,polling=null,closed=false,typed=null,acknowledged=false;
 let readError=false,handedOff=false;
 const unconfirmed=new Map();
 const isLavka=()=>store==='lavka';
 const isFresh=()=>store==='ozon_fresh';
 const isCartOnly=()=>cartOnlyStores.has(store);
 const canEdit=()=>isCartOnly()&&!isFresh();
 const canSubmit=()=>store==='vkusvill';
 const statusMessage=status=>(isCartOnly()?cartStates[status]:null)??states[status];
 const errorMessage=code=>(isCartOnly()?cartErrors.get(code):null)??errors.get(code);
 const visible=()=>!closed&&document.visibilityState==='visible';
 const active=()=>visible()&&selector.value===store;
 const request=(action,data)=>control(action,canSubmit()?data:{...data,store});
 const setError=message=>{if(error.textContent!==message)error.textContent=message;error.hidden=!message;};
 const resetConfirmation=()=>{amount.value='';typed=null;checked.checked=false;acknowledged=false;};
 const cell=(tag,text)=>{const node=document.createElement(tag);node.textContent=text;return node;};
 function renderStore(){
  const lavka=isLavka(),cartOnly=isCartOnly();
  get('lavka-help').hidden=!lavka;
  get('cart-help').hidden=!cartOnly;
  get('existing-options').hidden=!canEdit();
  get('edit-help').hidden=!canEdit();
  get('wb-help').hidden=store!=='wildberries';
  get('fresh-help').hidden=!isFresh();
  get('sharing').hidden=isFresh();
  get('empty-rule').textContent=canEdit()?'По умолчанию нужна пустая корзина.':'Нужна пустая корзина.';
  get('vkusvill-help').hidden=!canSubmit();
  get('cap-label').textContent=cartOnly?'Лимит суммы корзины без доставки, ₽ (до 10 000 ₽)'
   :'Лимит итоговой суммы за один заказ, ₽ (до 10 000 ₽)';
  get('package-label').hidden=!lavka;
  get('unit-label').textContent=lavka?'За упаковку':'За единицу';
  handoff.textContent=cartOnly?'Открыть корзину':'Открыть расчёт в Лавке';
  cancel.textContent=canSubmit()?'Отменить подтверждение':'Отменить расчёт';
  const basket=lavka?'Лавки':isFresh()?'Ozon и позиции Fresh':'магазина';
  get('unknown-help').textContent=(canSubmit()
   ?'Результат подготовки или оформления не подтверждён. Не повторяйте операцию. Откройте историю заказов и корзину ВкусВилла в том же аккаунте и вручную проверьте результат.'
   :`Результат подготовки не подтверждён. Не повторяйте её. Проверьте корзину ${basket} в том же аккаунте.`)
   +' Кнопка ниже только снимает блокировку в ResiCart, а не оформляет и не отменяет заказ.';
  get('checked-label').textContent=canSubmit()?'Я проверил(а) историю заказов и корзину ВкусВилла и знаю, был ли оформлен заказ.'
   :`Я проверил(а) корзину ${basket} и знаю результат подготовки.`;
 }
 function renderBalance(){
  const total=current?.sharing?.total_with_delivery_minor;
  const n=minorAmount(budget.value);
  balance.textContent=!budget.value?'Сравнение выполняется здесь и не разрешает покупки.':
   n===null?'Введите сумму в рублях с точностью до копеек.':
   total==null?'Сравнение недоступно: итог с доставкой не подтверждён.':
   n===total?'Сумма точно совпадает с бюджетом.':
   n>total?`Останется ${money(n-total)}.`:`Сверх бюджета: ${money(total-n)}.`;
 }
 budget.oninput=renderBalance;
 function renderShare(enabled){
  const share=current?.sharing;
  const valid=share&&Date.now()<share.expires;
  const reading=current?.state==='reading_cart';
  preview.disabled=!enabled||reading;
  summary.hidden=!valid&&!reading;
  get('budget-fields').hidden=!valid;
  discard.disabled=!enabled||!valid&&!reading;
  const key=valid?`${store}:${share.nonce}`:reading?'reading_cart':'';
  if(shareKey!==key||valid&&share.approved!==approvedView){
   approvedView=valid&&share.approved;
   if(shareKey!==key){budget.value='';balance.textContent='';}
   shareKey=key;grant.replaceChildren();shareButton=null;
   const basket=get('basket'),total=get('total'),privacy=get('privacy');
   basket.replaceChildren();total.textContent='';privacy.textContent=reading?'Идёт проверка корзины. Чтение ещё можно отменить.':'';
   if(valid){
    const {nonce,delivery_minor:fee,total_with_delivery_minor:sum}=share;
    basket.replaceChildren(...share.items.map(item=>cell('li',
     `${item.title}${item.amount?' · '+item.amount:''} · SKU ${item.sku} · ${item.quantity} × ${money(item.unit_minor)} = ${money(item.line_minor)}`)));
    total.textContent=share.empty?'В этом разделе корзины нет товаров.':
     `Товары: ${money(share.goods_minor)}. `+(fee===null?'Доставка и итог неизвестны.':
      `Доставка: ${money(fee)}. `+(share.packaging_minor!==undefined?`Упаковка: ${money(share.packaging_minor)}. `:'')+
      `С доставкой: ${money(sum)}.`)+' Наличие и итог при оформлении не подтверждены.';
    renderBalance();
    privacy.textContent=!share.connected?'Локальный просмотр. Магазин не подключён к чату.':
     (share.approved?'Следующий запрос может получить':'Можно один раз передать подключённому чату')+
     ` показанные товары, артикулы, количество и суммы до ${dates.format(share.expires)}. Разрешение действует для подключения, не отдельной переписки. Бюджет из поля выше, адрес и способ оплаты не передаются.`;
    if(share.connected&&!share.approved){
     const button=cell('button','Разрешить чату одно чтение');button.type='button';
     button.onclick=event=>{
      if(button===shareButton&&trusted(event,button)&&current?.sharing?.nonce===nonce&&Date.now()<share.expires)
       return act('cart-share',{nonce});
     };
     grant.append(button);shareButton=button;
    }
   }
  }
  if(shareButton)shareButton.disabled=!enabled;
 }
 function renderQuote(){
  edit.hidden=true;approval.replaceChildren();apply=null;change.textContent='';
  if(!current?.quote){lines.replaceChildren();quote.replaceChildren();details.hidden=true;return;}
  const q=current.quote,lavka=isLavka(),cartOnly=isCartOnly();
  const editable=canEdit()&&current.allow_existing&&!current.edit&&fresh();
  const canIncrease=editable&&current.lines.reduce((n,l)=>n+l.quantity,0)<10;
  lines.replaceChildren(...current.lines.map(line=>{
   const row=document.createElement('tr'),values=[line.existing?'Уже в корзине: '+line.title:line.title,line.sku];
   if(lavka)values.push(line.amount);
   values.push(line.quantity,money(line.unit_minor),money(line.line_minor));
   row.append(...values.map(value=>cell('td',value)));
   if(editable){
    const controls=row.children[2],nonce=current.nonce;
    const add=(label,quantity)=>{
     const button=cell('button',label);button.type='button';
     button.title=`${line.title} · ${line.sku}: ${label}`;
     button.onclick=event=>{
      if(trusted(event,button)&&fresh()&&nonce===current.nonce)
       return act('order-plan',{nonce,sku:line.sku,quantity});
     };
     controls.append(button);
    };
    if(line.quantity>1)add('−',line.quantity-1);
    if(canIncrease)add('+',line.quantity+1);
    add('Удалить',0);
   }
   return row;
  }));
  const breakdown=lavka?[
   ['Товары',money(q.products_minor)],['Доставка',money(q.delivery_minor)]
  ]:cartOnly?[
   ['Товары',money(q.products_minor)]
  ]:[
   ['Продавец',q.seller],['Доставка',money(q.delivery_minor)],['Упаковка',money(q.packaging_minor)],
   ['Адрес',q.address],['Слот доставки',q.slot],['Способ оплаты',q.payment]
  ];
  breakdown.push([cartOnly?'Сумма корзины для лимита (без доставки)':'Итого',money(q.total_minor)]);
  if(cartOnly){
   const known=q.delivery_minor!==undefined;
   breakdown.push(['Доставка',known?money(q.delivery_minor):'Не подтверждена — уточните при оформлении']);
   if(known)breakdown.push(['С доставкой по расчёту корзины',money(q.total_minor+q.delivery_minor)]);
   if(current.edit){
    const {sku,quantity}=current.edit;
    const line=current.lines.find(l=>l.sku===sku);
    edit.hidden=false;
    const nonce=current.nonce,button=document.createElement('button');
    button.type='button';button.id='order-apply';button.disabled=true;
    button.onclick=event=>{
     if(button===apply&&trusted(event,button)&&fresh()&&current.nonce===nonce)
      return act('order-apply',{nonce,sku,quantity});
    };
    approval.append(button);apply=button;
    change.textContent=`${line.title} · SKU ${sku}. Сейчас: ${line.quantity} шт. `+
     (quantity?`Будет: ${quantity} шт. При текущей цене: ${money(quantity*line.unit_minor)}.`:'Будет удалена вся позиция.')+
     ' Магазин может пересчитать скидки и доставку.';
    apply.textContent=quantity?`Подтвердить: ${line.quantity} → ${quantity} шт.`:`Удалить все ${line.quantity} шт.`;
   }
  }
  breakdown.push([current.edit?'Подтвердить изменение до (местное время)':cartOnly?'Открыть корзину до (местное время)':lavka?'Открыть расчёт до (местное время)':'Подтвердить до (местное время)',dates.format(current.expires)]);
  quote.replaceChildren(...breakdown.flatMap(([label,value])=>[cell('dt',label),cell('dd',value)]));
  details.hidden=false;
 }
 const fresh=()=>current?.state==='review_required'&&current.nonce&&current.quote&&Date.now()<current.expires;
 function render(){
  let status=current?.state;
  if(mutation?.store===store&&mutation.action==='order-submit')status='submitting';
  else if(mutation?.store===store&&mutation.action==='order-handoff')status='handing_off';
  else if(status==='review_required'){
   if(current.nonce&&current.nonce===unconfirmed.get(store))status=canSubmit()?'unconfirmed':'handoff_unconfirmed';
   else if(!fresh())status='expired';
  }
  // The worker assigns a new nonce whenever it issues a new immutable quote.
  const key=store+':'+status+':'+(current?.nonce??'')+':'+(current?.expires??'')+':'+(current?.limit_minor??'');
  if(key!==shown){shown=key;resetConfirmation();renderQuote();}
  const message=status==='reading_cart'?'Проверяю корзину без изменений.':(statusMessage(status==='idle'&&handedOff?'handed_off':status)??'Состояние заказа пока не доступно.')+(current?current.limit_minor>0
   ?` Лимит: ${money(current.limit_minor)}.`:' Подготовка заказов выключена.':'')+
   (isCartOnly()&&current?.limit_minor>0?(current.allow_existing?' Разрешено добавлять к проверенной корзине.':' Только пустая корзина.'):'');
  const notice=status==='proposal'?`Предложение из чата: SKU ${current.proposal.sku} — `+
   (current.proposal.quantity?`оставить ${current.proposal.quantity} шт.`:'удалить всю позицию.')+' Сначала проверьте товар. Корзина пока не изменится.':
   emptied&&status==='idle'?'Позиция удалена. Раздел корзины пуст. Для новой проверки установите лимит заново.':
   status==='review_required'&&current.edited?'Изменение проверено. '+message:message;
  if(state.textContent!==notice)state.textContent=notice;
  const enabled=active()&&!mutation&&!!current;
  renderShare(enabled&&!isFresh());
  const allowLimit=enabled&&['idle','failed'].includes(status)&&!current.nonce;
  const n=minorAmount(cap.value);
  cap.disabled=!allowLimit;
  existing.disabled=!canEdit()||!allowLimit;
  if(existing.disabled)resetExisting();
  enable.disabled=!allowLimit||!(n>0&&n<=MAX_LIMIT_MINOR);
  const enableText=current?.limit_minor>0?'Установить новый лимит':'Разрешить подготовку заказа';
  if(enable.textContent!==enableText)enable.textContent=enableText;
  revoke.disabled=!enabled||!current.limit_minor||status==='submitting';
  const reviewing=status==='review_required',vkusvillReview=reviewing&&canSubmit();
  check.hidden=status!=='proposal';
  check.disabled=!enabled||check.hidden;
  const canCancel=(reviewing||['proposal','expired','failed','unconfirmed','handoff_unconfirmed'].includes(status))&&!!current?.nonce;
  review.hidden=!canCancel;
  amount.hidden=amountHelp.hidden=amountLabel.hidden=submit.hidden=!vkusvillReview;
  amount.disabled=!enabled||!vkusvillReview;
  submit.disabled=amount.disabled||typed!==current.quote.total_minor||minorAmount(amount.value)!==typed;
  cart.hidden=!(canEdit()&&current?.allow_existing&&status==='idle');
  cart.disabled=cart.hidden||!enabled;
  if(apply)apply.disabled=!enabled||!reviewing||!current?.edit;
  handoff.hidden=!(reviewing&&!canSubmit()&&!current.edit);
  handoff.disabled=!enabled||handoff.hidden;
  cancel.disabled=!enabled||!canCancel;
  unknown.hidden=status!=='unknown';
  checked.disabled=!enabled||unknown.hidden||!current.nonce;
  resolve.disabled=checked.disabled||!acknowledged||!checked.checked;
 }
 async function refresh(){
  if(!active()||mutation?.store===store)return;
  render(); // Also disables confirmation at expiry if the worker is slow.
  const before=revision;
  if(polling===before)return;
  polling=before;
  try{
   const view=await request('order-view');
   if(!active()||before!==revision)return;
   if(readError){setError('');readError=false;}
   if(view.state!=='idle')handedOff=false;
   current=view;render();
  }catch(e){
   if(!active()||before!==revision)return;
   current=null;render();
   // Never render arbitrary error strings: they may contain page data.
   if(error.hidden){setError(errorMessage(e?.message)??'Не удалось обновить состояние заказа.');readError=true;}
  }finally{if(polling===before)polling=null;}
 }
 async function act(action,data){
  const before=++revision;
  mutation={action,store};handedOff=false;emptied=false;resetConfirmation();setError('');readError=false;render();
  try{
   const view=await request(action,data);
   if(active()&&before===revision){
    current=view;handedOff=action==='order-handoff'&&view.handed_off===true;
    emptied=action==='order-apply'&&view.emptied===true;
    if(action==='order-limit')cap.value='';
   }
  }catch(e){
   const message=errorMessage(e?.message);
   const uncertain=action==='order-submit'||action==='order-apply'?'unconfirmed':action==='order-handoff'?'handoff_unconfirmed':null;
   if(uncertain&&!message)unconfirmed.set(mutation.store,data.nonce);
   if(active()&&before===revision){
    current=null;
    setError(message??(statusMessage(uncertain)??'Операция не подтверждена. Проверьте состояние заказа.'));
   }
  }finally{
   mutation=null;
   if(active()){render();if(!current)await refresh();}
  }
 }
 const trusted=(event,button)=>event?.isTrusted&&active()&&!mutation&&!button.disabled;
 cap.oninput=render;
 existing.onchange=event=>{existingApproved=trusted(event,existing)&&existing.checked;};
 enable.onclick=event=>{
  const limit_minor=minorAmount(cap.value);
  if(!trusted(event,enable)||!(limit_minor>0&&limit_minor<=MAX_LIMIT_MINOR))return;
  const allow=canEdit()&&existingApproved&&existing.checked&&!existing.disabled;
  return act('order-limit',allow?{limit_minor,allow_existing:true}:{limit_minor});
 };
 revoke.onclick=event=>{if(trusted(event,revoke))return act('order-limit',{limit_minor:0});};
 amount.oninput=event=>{typed=event?.isTrusted?minorAmount(amount.value):null;render();};
 submit.onclick=event=>{
  if(canSubmit()&&trusted(event,submit)&&fresh()&&typed===current.quote.total_minor&&minorAmount(amount.value)===typed)return act('order-submit',{nonce:current.nonce});
  render();
 };
 preview.onclick=event=>{if(trusted(event,preview))return act('cart-preview',{});};
 discard.onclick=event=>{if(trusted(event,discard))return act('cart-discard',{});};
 cart.onclick=event=>{
  if(canEdit()&&trusted(event,cart)&&current?.allow_existing)return act('order-cart',{});
 };
 check.onclick=event=>{
  if(canEdit()&&trusted(event,check)&&current?.proposal)return act('order-check',{nonce:current.nonce});
 };
 handoff.onclick=event=>{
  if(!canSubmit()&&trusted(event,handoff)&&fresh())return act('order-handoff',{nonce:current.nonce});
  render();
 };
 cancel.onclick=event=>{if(trusted(event,cancel))return act('order-cancel',{nonce:current.nonce});};
 checked.onchange=event=>{acknowledged=event?.isTrusted&&checked.checked;render();};
 resolve.onclick=event=>{if(trusted(event,resolve)&&acknowledged&&checked.checked)return act('order-resolve',{nonce:current.nonce});};
 function clear(){revision++;current=null;emptied=false;handedOff=false;cap.value='';resetExisting();resetConfirmation();setError('');readError=false;render();}
 selector.onchange=()=>{
  const next=selector.value;
  if(next===store||(next!=='vkusvill'&&next!=='lavka'&&!cartOnlyStores.has(next)))return;
  store=next;renderStore();clear();
  return refresh();
 };
 function visibility(){if(visible())void refresh();else clear();}
 renderStore();
 render();
 document.addEventListener('visibilitychange',visibility);
 return {refresh,close(){closed=true;document.removeEventListener('visibilitychange',visibility);clear();}};
}
