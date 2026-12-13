import {capture,send,reconcileGuard} from './browser-catalog.mjs';
function bind(store,prefix){
const button=document.querySelector(`#capture-${prefix}-catalog`),status=document.querySelector(`#${prefix}-catalog-result`);
let attempted=false;
button.onclick=async()=>{
 if(attempted)return;
 button.disabled=true;
 let captureID=null;
 try{
  const context=document.querySelector(`#${prefix}-catalog-context`).value;
  await reconcileGuard(chrome,{context,store});
  const snapshot=await capture(chrome,{context,store});
  captureID=snapshot.capture_id;
  attempted=true; // A lost native reply is uncertain; do not automatically resend.
  status.textContent=`Передача товаров из открытой вкладки магазина. Код снимка: ${snapshot.capture_id}`;
  const receipt=await send(chrome,snapshot);
  status.textContent=`Принято товаров: ${receipt.items}. Код снимка: ${receipt.capture_id}. Снимок действует 10 минут. В MCP выберите source=browser_snapshot с тем же запросом. Это не новая проверка наличия или доставки.`;
  attempted=false; // A new click captures a new page revision and a new capture id.
 }catch(e){
  // A guard preflight/refusal never dispatches an import; the next click still
  // checks shared custody before any capture or native transmission.
  if(['BROWSER_CATALOG_FENCE_PENDING','BROWSER_CATALOG_FENCE_UNAVAILABLE'].includes(e?.message))attempted=false;
  const messages={BROWSER_CATALOG_DEVTOOLS_REQUIRED:'Откройте эту панель в DevTools вкладки магазина.',
   BROWSER_CATALOG_CHECK_PENDING:'Страница ещё выполняет автоматическую проверку. Дождитесь товаров или включите автообновление каталога.',
   BROWSER_CATALOG_SEARCH_PAGE_REQUIRED:'Откройте результаты поиска магазина без дополнительных фильтров.',
   INCOGNITO_REQUIRED:'Откройте панель и поиск в одном профиле Chrome.',CHALLENGE_REQUIRED:'Вкладка показывает проверку. Передача остановлена.',
   BROWSER_CATALOG_PRODUCTS_MISSING:'В открытой вкладке не найдены видимые карточки товаров.',
   BROWSER_CATALOG_LAYOUT_UNSUPPORTED:'Разметка поискового каталога не распознана. Передача остановлена.',
   BROWSER_CATALOG_QUERY_MISMATCH:'Запрос страницы не совпал с адресом вкладки. Передача остановлена.',
   BROWSER_CATALOG_FENCE_PENDING:'Есть неподтверждённая передача этого каталога. Новая передача заблокирована.',
   BROWSER_CATALOG_FENCE_UNAVAILABLE:'Проверка предыдущей передачи недоступна. Новая передача заблокирована.',
   TAB_CHANGED:'Вкладка изменилась. Передача остановлена.',CONTEXT_INVALID:'Проверьте имя профиля.',
   SESSION_SYNC_OUTCOME_UNKNOWN:'Ответ импорта не подтверждён. Проверьте хост перед повтором.'};
  status.textContent=(messages[e?.message]||'Снимок не получен. Передача не подтверждена.')+
   (captureID?` Код снимка для сверки: ${captureID}.`:'');
 }finally{if(!attempted)button.disabled=false;}
};

}
bind('lamoda','lamoda');
bind('wildberries','wb');
