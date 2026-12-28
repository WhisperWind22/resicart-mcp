const MAX_LIMIT_MINOR=1_000_000;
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
 preparing:'Подготавливаю корзину. Не меняйте её во ВкусВилле.',
 review_required:'Расчёт готов. Заказ ещё не оформлен.',
 expired:'Срок расчёта истёк. Не подтверждайте заказ по этому расчёту.',
 unconfirmed:'Ответ на оформление не получен. Не повторяйте его: проверьте историю заказов и корзину во ВкусВилле.',
 submitting:'Отправляю подтверждение. Не повторяйте оформление.',
 unknown:'Исход операции неизвестен. Нужна ручная сверка во ВкусВилле.',
 failed:'Операция остановлена. Проверьте корзину во ВкусВилле перед новой попыткой.'
};
const errors=new Map(Object.entries({
 EXTENSION_RELOAD_REQUIRED:'Перезагрузите расширение и откройте настройки ResiCart заново.',
 INVALID_ORDER_LIMIT:'Введите сумму больше нуля и не больше 10 000 ₽, с точностью до копеек.',
 ORDER_INVALID_NONCE:'Подтверждение больше не действует. Сверьте актуальное состояние.',
 ORDER_BUSY:'Операция уже выполняется. Дождитесь обновления состояния.',
 ORDER_PENDING:'Сначала отмените или обработайте текущий расчёт.',
 ORDER_OUTCOME_UNKNOWN:'Сначала вручную проверьте историю заказов и корзину.',
 ORDER_ACCOUNT_CHANGED:'Аккаунт ВкусВилла изменился. Проверьте вход и разрешение.',
 ORDER_CART_NOT_EMPTY:'Корзина ВкусВилла не пуста. Проверьте её вручную.',
 ORDER_CART_CHANGED:'Корзина или условия изменились. Проверьте их во ВкусВилле.',
 ORDER_QUOTE_UNAVAILABLE:'Не удалось подтвердить все условия заказа. Проверьте корзину во ВкусВилле.',
 ORDER_LIMIT_EXCEEDED:'Сумма заказа выше разрешённого лимита.',
 ORDER_PAGE_UNAVAILABLE:'Не удалось проверить корзину. Откройте ВкусВилл в Chrome и проверьте вход.',
 ORDER_STORAGE_FAILED:'Не удалось сохранить состояние операции. Проверьте корзину и историю заказов вручную.',
 ORDER_TIMEOUT:'Не удалось получить ответ вовремя. Проверьте корзину и историю заказов вручную.',
 STORE_PERMISSION_REQUIRED:'Выдайте доступ к ВкусВиллу через «Открыть» в списке магазинов.'
}));

export function mountOrderUI(document,control){
 const get=id=>document.getElementById('order-'+id);
 const state=get('state'),error=get('error'),cap=get('cap'),enable=get('enable'),revoke=get('revoke');
 const details=get('details'),lines=get('lines'),quote=get('quote'),review=get('review');
 const amount=get('amount'),amountHelp=get('amount-help'),amountLabel=get('amount-label'),submit=get('submit'),cancel=get('cancel');
 const unknown=get('unknown'),checked=get('checked'),resolve=get('resolve');
 let current=null,shown='',mutation=null,revision=0,polling=false,closed=false,typed=null,acknowledged=false;
 let readError=false,unconfirmedNonce=null;
 const visible=()=>!closed&&document.visibilityState==='visible';
 const setError=message=>{if(error.textContent!==message)error.textContent=message;error.hidden=!message;};
 const resetConfirmation=()=>{amount.value='';typed=null;checked.checked=false;acknowledged=false;};
 const cell=(tag,text)=>{const node=document.createElement(tag);node.textContent=text;return node;};
 function renderQuote(){
  if(!current?.quote){lines.replaceChildren();quote.replaceChildren();details.hidden=true;return;}
  const q=current.quote;
  lines.replaceChildren(...current.lines.map(line=>{
   const row=document.createElement('tr');
   row.append(...[line.title,line.sku,line.quantity,money(line.unit_minor),money(line.line_minor)].map(value=>cell('td',value)));
   return row;
  }));
  quote.replaceChildren(...[
   ['Продавец',q.seller],['Доставка',money(q.delivery_minor)],['Упаковка',money(q.packaging_minor)],
   ['Адрес',q.address],['Слот доставки',q.slot],['Способ оплаты',q.payment],
   ['Итого',money(q.total_minor)],['Подтвердить до (местное время)',dates.format(current.expires)]
  ].flatMap(([label,value])=>[cell('dt',label),cell('dd',value)]));
  details.hidden=false;
 }
 const fresh=()=>current?.state==='review_required'&&current.nonce&&current.quote&&Date.now()<current.expires;
 function render(){
  let status=current?.state;
  if(mutation==='order-submit')status='submitting';
  else if(status==='review_required'){
   if(current.nonce===unconfirmedNonce)status='unconfirmed';
   else if(!fresh())status='expired';
  }
  // The worker assigns a new nonce whenever it issues a new immutable quote.
  const key=status+':'+(current?.nonce??'')+':'+(current?.expires??'')+':'+(current?.limit_minor??'');
  if(key!==shown){shown=key;resetConfirmation();renderQuote();}
  const message=(states[status]??'Состояние заказа пока не доступно.')+(current?current.limit_minor>0
   ?` Лимит: ${money(current.limit_minor)}.`:' Подготовка заказов выключена.':'');
  if(state.textContent!==message)state.textContent=message;
  const enabled=visible()&&!mutation&&!!current;
  const allowLimit=enabled&&['idle','failed'].includes(status)&&!current.nonce;
  const n=minorAmount(cap.value);
  cap.disabled=!allowLimit;
  enable.disabled=!allowLimit||!(n>0&&n<=MAX_LIMIT_MINOR);
   const enableText=current?.limit_minor>0?'Установить новый лимит':'Разрешить подготовку заказа';
   if(enable.textContent!==enableText)enable.textContent=enableText;
  revoke.disabled=!enabled||!current.limit_minor||status==='submitting';
  const reviewing=status==='review_required';
  const canCancel=(reviewing||['expired','failed','unconfirmed'].includes(status))&&!!current?.nonce;
  review.hidden=!canCancel;
  amount.hidden=!reviewing;
   amountHelp.hidden=!reviewing;
   amountLabel.hidden=!reviewing;
   submit.hidden=!reviewing;
   amount.disabled=!enabled||!reviewing;
   submit.disabled=amount.disabled||typed!==current.quote.total_minor||minorAmount(amount.value)!==typed;
  cancel.disabled=!enabled||!canCancel;
  unknown.hidden=status!=='unknown';
  checked.disabled=!enabled||unknown.hidden||!current.nonce;
  resolve.disabled=checked.disabled||!acknowledged||!checked.checked;
 }
 async function refresh(){
  if(!visible()||mutation)return;
  render(); // Also disables confirmation at expiry if the worker is slow.
  if(polling)return;
  polling=true;
  const before=revision;
  try{
   const view=await control('order-view');
   if(!visible()||before!==revision)return;
   if(readError){setError('');readError=false;}
   current=view;render();
  }catch(e){
   if(!visible()||before!==revision)return;
   current=null;render();
   // Never render arbitrary error strings: they may contain page data.
   if(error.hidden){setError(errors.get(e?.message)??'Не удалось обновить состояние заказа.');readError=true;}
  }finally{polling=false;}
 }
 async function act(action,data){
  mutation=action;revision++;resetConfirmation();setError('');readError=false;render();
  try{
   const view=await control(action,data);
   if(visible()){current=view;if(action==='order-limit')cap.value='';}
  }catch(e){
   current=null;
   const message=errors.get(e?.message);
   if(action==='order-submit'&&!message)unconfirmedNonce=data.nonce;
   if(visible())setError(message??(action==='order-submit'?states.unconfirmed:'Операция не подтверждена. Проверьте состояние заказа.'));
  }finally{
   mutation=null;
   if(visible()){render();if(!current)await refresh();}
  }
 }
 const trusted=(event,button)=>event?.isTrusted&&visible()&&!mutation&&!button.disabled;
 cap.oninput=render;
 enable.onclick=event=>{
  const limit_minor=minorAmount(cap.value);
  if(trusted(event,enable)&&limit_minor>0&&limit_minor<=MAX_LIMIT_MINOR)return act('order-limit',{limit_minor});
 };
 revoke.onclick=event=>{if(trusted(event,revoke))return act('order-limit',{limit_minor:0});};
 amount.oninput=event=>{typed=event?.isTrusted?minorAmount(amount.value):null;render();};
 submit.onclick=event=>{
  if(trusted(event,submit)&&fresh()&&typed===current.quote.total_minor&&minorAmount(amount.value)===typed)return act('order-submit',{nonce:current.nonce});
  render();
 };
 cancel.onclick=event=>{if(trusted(event,cancel))return act('order-cancel',{nonce:current.nonce});};
 checked.onchange=event=>{acknowledged=event?.isTrusted&&checked.checked;render();};
 resolve.onclick=event=>{if(trusted(event,resolve)&&acknowledged&&checked.checked)return act('order-resolve',{nonce:current.nonce});};
 function clear(){revision++;current=null;cap.value='';resetConfirmation();setError('');readError=false;render();}
 function visibility(){if(visible())void refresh();else clear();}
 document.addEventListener('visibilitychange',visibility);
 return {refresh,close(){closed=true;document.removeEventListener('visibilitychange',visibility);clear();}};
}
