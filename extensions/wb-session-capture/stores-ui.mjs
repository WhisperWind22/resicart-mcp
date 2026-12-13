import {STORES,matches,permissions,collect,send} from './stores.mjs';
import * as sessionState from './store-state.mjs';
const store=document.querySelector('#store'),scope=document.querySelector('#scope'),button=document.querySelector('#import-store'),status=document.querySelector('#store-result');
for(const [id,s]of Object.entries(STORES)){const option=document.createElement('option');option.value=id;option.textContent=s.title;store.append(option);}
chrome.tabs.query({active:true,currentWindow:true}).then(([tab])=>{
 const selected=Object.keys(STORES).find(s=>matches(tab,s));if(selected)store.value=selected;
}).catch(()=>{status.textContent='Не удалось определить вкладку. Выберите магазин вручную.';});
button.onclick=async()=>{
 const selected=store.value,usage=scope.value,sso=document.querySelector('#sso').checked;
 button.disabled=true;status.textContent='';
 let snapshot=null;
 try{
  if(usage==='account'&&!document.querySelector('#consent').checked)throw new Error('ACCOUNT_CONSENT_REQUIRED');
  if(sso&&(selected!=='lavka'||usage!=='account'))throw new Error('SSO_CONSENT_INVALID');
  if(selected==='wildberries'&&usage==='catalog')throw new Error('WB_REQUEST_CAPTURE_REQUIRED');
  // Permission prompt starts directly in this click handler, not after an asynchronous lookup.
  if(!await chrome.permissions.request(permissions(selected,sso)))throw new Error('PERMISSION_DENIED');
  snapshot=await collect(chrome,selected,{context:document.querySelector('#store-context').value,scope:usage,
   accountConsent:document.querySelector('#consent').checked,ssoConsent:sso,userAgent:navigator.userAgent});
  const receipt=await send(chrome,snapshot);
  try{await sessionState.save(chrome,sessionState.fromReceipt(snapshot,receipt));}catch{ /* Import receipt remains authoritative; metadata failure is not a failed import. */ }
  snapshot=null;refreshClock();
  status.textContent=receipt.reload_strategy==='restart_required'
    ?'Файл принят. Проверьте поиск: для некоторых установок может потребоваться перезапуск MCP или пересоздание контейнера.'+
      (selected==='lavka'&&usage==='catalog'&&document.querySelector('#store-context').value!=='home'?' Для калиброванного HTTP-контекста Лавки затем выполните delivery_setup bind и подтвердите, что в импортированной сессии выбран тот же адрес.':'')+
      ' Доступ магазина и адрес не проверены.'
    :receipt.reload_strategy==='native_live_reload'
      ?'Сессия каталога передана. Перезапуск не требуется.'
      :'Личная сессия принята. Следующий account-вызов прочитает новый файл. Авторизация магазина ещё не проверена.';
 }catch(e){
  const messages={WB_REQUEST_CAPTURE_REQUIRED:'Для каталога WB используйте DevTools → ResiCart WB: нужны заголовки запроса, не только cookies.',
   ACCOUNT_CONSENT_REQUIRED:'Подтвердите импорт личной сессии.',SSO_CONSENT_INVALID:'Общие cookies Яндекса разрешены только для личного аккаунта Лавки.',
   INCOGNITO_REQUIRED:'Нужна вкладка инкогнито.',NATIVE_HELPER_UNAVAILABLE:'Обновите и установите Native Messaging helper для этого расширения.',
   SESSION_SYNC_OUTCOME_UNKNOWN:'Ответ хоста потерян. Результат импорта неизвестен; не отправляйте повторно без проверки.',
   PERMISSION_DENIED:'Разрешение не выдано.',COOKIE_PARTITION_DENIED:'Cookie относится к неподдерживаемому разделу хранения.'};
  status.textContent=messages[e?.message]??'Импорт не подтверждён. Проверьте выбранную вкладку, настройки helper и приватный журнал без значений cookies.';
 }finally{snapshot=null;button.disabled=false;}
};

let clockRequest=0;
async function refreshClock(){
 const id=++clockRequest,element=document.querySelector('#store-clock');
 try{
  const record=await sessionState.load(chrome,store.value,scope.value,document.querySelector('#store-context').value);
  if(id!==clockRequest)return;
  const state=sessionState.describe(record);
  element.textContent=state.state==='unknown'?'Импорт этого профиля на хост не подтверждён.':state.expired?
    'Локальный срок снимка истёк. Обновите сессию; это не диагноз антибота.':
    `Файл был принят. До локального предела: ${Math.floor(state.remaining_seconds/60)} мин ${state.remaining_seconds%60} с. Авторизация магазина не проверена.`+
    (state.restart_required?' Проверьте поиск: для некоторых установок может потребоваться перезапуск MCP или пересоздание контейнера.':'');
 }catch{if(id===clockRequest)element.textContent='Нет локального статуса для выбранного профиля.';}
}
store.addEventListener('change',refreshClock);scope.addEventListener('change',refreshClock);
document.querySelector('#store-context').addEventListener('input',refreshClock);
document.querySelector('#forget-store').onclick=async()=>{
 try{await sessionState.forget(chrome,store.value,scope.value,document.querySelector('#store-context').value);refreshClock();}
 catch{status.textContent='Не удалось удалить статус.';}
};
document.querySelector('#open-store').onclick=async()=>{
 const selected=store.value;
 if(!Object.hasOwn(STORES,selected))return;
 try{await chrome.windows.create({url:`https://${STORES[selected].hosts[0]}/`,incognito:true});}
 catch{status.textContent='Разрешите расширению инкогнито или откройте магазин вручную.';}
};
refreshClock();
const timer=setInterval(refreshClock,1000);window.addEventListener('pagehide',()=>clearInterval(timer));
