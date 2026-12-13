import {matches,permissions} from './stores.mjs';
import {autoTabMatches} from './lavka-auto.mjs';
function mountAuto(store,title){
const enable=document.querySelector(`#${store}-auto-enable`),disable=document.querySelector(`#${store}-auto-disable`),
 status=document.querySelector(`#${store}-auto-status`);
const messages={DISABLED:'Автообновление выключено.',ENABLED:'Автообновление включено.',
 IMPORTED_UNVERIFIED:'Свежий снимок принят. Доступ магазина и адрес этим не проверены.',
 SESSION_SYNC_OUTCOME_UNKNOWN:'Исход передачи неизвестен. Автообновление остановлено; сначала проверьте импорт на хосте.',
 HOURLY_AUTO_ENABLED:'Сессия занята общим автообновлением или незавершённой очередью. Проверьте результат очереди; используйте общее расписание либо выключите его перед включением прежнего.',
 TAB_UNAVAILABLE:`Выбранная вкладка ${title} закрыта или изменилась. Выберите её заново.`,
 PERMISSION_DENIED:`Нет разрешения cookies для ${title}.`,CAPTURE_FAILED:'Снимок не получен. Автообновление остановлено.',
 RESELECT_REQUIRED:'После перезапуска Chrome выберите вкладку заново.',CONFIG_INVALID:'Не удалось прочитать настройки автообновления.'};
function show(r){
 const fields=['enabled','code','tab_id','next_at','captured_at','valid_until','authenticated_verified'];
 const error=r&&Object.keys(r).length===1&&typeof r.error==='string'&&Object.hasOwn(messages,r.error);
 const record=r&&Object.keys(r).length===fields.length&&Object.keys(r).every(k=>fields.includes(k))&&
  typeof r.enabled==='boolean'&&r.authenticated_verified===false&&Object.hasOwn(messages,r.code)&&
  (r.tab_id===null||Number.isInteger(r.tab_id)&&r.tab_id>=0)&&
  [r.next_at,r.captured_at,r.valid_until].every(x=>x===null||Number.isFinite(x)&&x>0)&&
  (r.captured_at===null?r.valid_until===null:r.valid_until===r.captured_at+3600);
 if(!error&&!record)r=null;
 status.textContent=r?messages[error?r.error:r.code]:'Автообновление не подтверждено.';
 if(r?.enabled&&Number.isFinite(r.next_at))status.textContent+=` Следующая передача: ${new Date(r.next_at*1000).toLocaleTimeString()}.`;
 if(Number.isFinite(r?.valid_until))status.textContent+=` Срок последнего снимка: ${new Date(r.valid_until*1000).toLocaleTimeString()}.`;
}
async function refresh(){try{show(await chrome.runtime.sendMessage({operation:`${store}_auto_status`}));}catch{show(null);}}
if(enable&&disable&&status){
 enable.onclick=async()=>{
  enable.disabled=true;
  try{
   const incognito=chrome.extension?.inIncognitoContext;
   if(incognito!==true&&!(store==='ozon'&&incognito===false))throw Error();
   if(!await chrome.permissions.request(permissions(store))){show({error:'PERMISSION_DENIED'});return;}
   const chosen=document.querySelector(`select[aria-label="Вкладка ${title}"]`)?.value;
   let tab;
   if(chosen)tab=await chrome.tabs.get(Number(chosen));
   else{
    if(store==='ozon'){show({error:'TAB_UNAVAILABLE'});return;}
    const tabs=(await chrome.tabs.query({})).filter(t=>matches(t,store));
    if(tabs.length!==1){show({error:'TAB_UNAVAILABLE'});return;}tab=tabs[0];
   }
   if(!(store==='ozon'?autoTabMatches(tab,store,incognito):matches(tab,store))){show({error:'TAB_UNAVAILABLE'});return;}
   show(await chrome.runtime.sendMessage({operation:`${store}_auto_enable`,tabId:tab.id}));
  }catch{show(null);}finally{enable.disabled=false;}
 };
 disable.onclick=async()=>{try{show(await chrome.runtime.sendMessage({operation:`${store}_auto_disable`}));}catch{show(null);}};
 refresh();const timer=setInterval(refresh,30000);window.addEventListener('pagehide',()=>clearInterval(timer));
}

}
mountAuto('lavka','Яндекс Лавка');
mountAuto('ozon','Ozon');
