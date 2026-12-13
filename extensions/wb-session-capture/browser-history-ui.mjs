import {createHistoryRecorder} from './browser-history.mjs';
const arm=document.querySelector('#history-browser-arm'),account=document.querySelector('#history-browser-account'),
 status=document.querySelector('#history-browser-status'),receipt=document.querySelector('#history-browser-receipt'),
 capture=document.querySelector('#history-browser-capture'),initial=document.querySelector('#history-browser-initial');
const validCapture=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const profile=chrome.extension?.inIncognitoContext===false;
const browserSource=profile?'profile':'incognito';
const messages={IDLE:'История ещё не подготовлена.',PREPARING:'Подготовка привязки к выбранной личной сессии.',
 CAPTURING_INITIAL:'Чтение начальных заказов и исходного времени загрузки этой страницы.',
 ARMED:'Ожидается свежий ответ истории. В открытой вкладке Лавки нажмите «Показать ещё». Не переходите на другую страницу и не перезагружайте вкладку.',
 IMPORTING:'Передача строк истории на сопряжённый MCP.',IMPORTED:'История принята как экспорт браузера; полнота и статусы получения не подтверждены.',
 INCOGNITO_REQUIRED:'Нужна вкладка Incognito.',BROWSER_HISTORY_DEVTOOLS_REQUIRED:'Откройте DevTools → ResiCart в истории Лавки.',
 BROWSER_HISTORY_PAGE_REQUIRED:'Откройте https://lavka.yandex.ru/history в этой вкладке.',
 BROWSER_HISTORY_ACCOUNT_INVALID:'Проверьте профиль аккаунта и код снимка.',BROWSER_HISTORY_PREPARE_FAILED:'Привязка истории не подтверждена. Проверьте импорт личной сессии на хосте.',
 BROWSER_HISTORY_REQUEST_INVALID:'Запрос истории не соответствует разрешённому формату.',
 BROWSER_HISTORY_IDENTITY_MISMATCH:'Покупатель в запросе не совпал с выбранной сессией. Захват остановлен.',
 BROWSER_HISTORY_RESPONSE_INVALID:'Ответ истории не соответствует проверенной схеме. Передача остановлена.',
 BROWSER_HISTORY_SSR_UNAVAILABLE:'Начальные заказы не найдены в поддерживаемом формате. Перезагрузите историю до нового захвата.',
 BROWSER_HISTORY_SOURCE_EXPIRED:'Страница или её исходные данные старше двух минут. Перезагрузите историю до нажатия «Передать начальные заказы страницы».',
 BROWSER_HISTORY_CAPTURE_EXPIRED:'Запрос или разрешение захвата устарели. Подготовьте новый захват.',
 BROWSER_HISTORY_CAPTURE_TIMEOUT:'Свежий ответ истории не получен за отведённое время.',BROWSER_HISTORY_CANCELLED:'Захват остановлен.',
 BROWSER_HISTORY_RECEIPT_NOT_FOUND:'Квитанция для этого снимка не найдена. Это не разрешение повторять импорт.',
 TAB_CHANGED:'Вкладка перешла на другую страницу или перезагрузилась. Подготовьте захват заново.',
 SESSION_SYNC_OUTCOME_UNKNOWN:'Исход импорта неизвестен. Не отправляйте снимок повторно; проверьте квитанцию.'};
let currentCapture=null,currentAccount=null,uncertain=false;
function show(result){
 const code=result?.code;
 if(code==='SESSION_SYNC_OUTCOME_UNKNOWN')uncertain=true;else if(code==='IMPORTED')uncertain=false;
 if(typeof result?.account==='string'&&/^[a-z0-9][a-z0-9_-]{0,31}$/.test(result.account))currentAccount=result.account;
 status.textContent=typeof code==='string'&&Object.hasOwn(messages,code)?messages[code]:'Захват истории не подтверждён.';
 if(typeof result?.capture_id==='string'&&/^[0-9a-f-]{36}$/i.test(result.capture_id)){
  currentCapture=result.capture_id;status.textContent+=` Код снимка: ${currentCapture}.`;
  if(capture)capture.value=currentCapture;
 }
 if(code==='IMPORTED'&&Number.isInteger(result.rows)&&result.rows>=0&&result.rows<=1000&&
  Number.isInteger(result.orders)&&result.orders>=0&&result.orders<=21)status.textContent+=` Заказов: ${result.orders}; строк: ${result.rows}.`;
 if(code==='IMPORTED'&&result.source_kind==='lavka_ssr_initial')status.textContent+=' Источник: начальные заказы страницы; исходное время загрузки сохранено.';
 const busy=uncertain||['PREPARING','IMPORTING','CAPTURING_INITIAL'].includes(code);
 if(arm)arm.disabled=busy;
 if(initial)initial.disabled=busy;
 if(receipt)receipt.disabled=!validCapture(capture?.value||currentCapture);
}
if(arm&&account&&status&&receipt){
 if(profile&&arm)arm.textContent='Подготовить следующие заказы текущего профиля';
 if(profile&&initial)initial.textContent='Передать начальные заказы текущего профиля';
 const recorder=createHistoryRecorder(chrome,{onStatus:show});
 arm.onclick=async()=>{
  currentAccount=account.value;
  try{show(await recorder.arm({account:currentAccount,browserSource}));}catch(e){show({...recorder.status(),code:e?.message});}
 };
 if(initial)initial.onclick=async()=>{
  currentAccount=account.value;
  try{show(await recorder.captureInitial({account:currentAccount,browserSource}));}catch(e){show({...recorder.status(),code:e?.message});}
 };
 receipt.onclick=async()=>{
  const captureID=capture?.value||currentCapture,profile=account.value;
  if(!validCapture(captureID))return;
  try{show(await recorder.receipt({account:profile,captureID,browserSource}));}
  catch(e){show({code:e?.message,capture_id:captureID});}
 };
 if(capture)capture.oninput=()=>{receipt.disabled=!validCapture(capture.value);};
 receipt.disabled=true;show({code:'IDLE'});
 window.addEventListener('pagehide',()=>recorder.dispose());
}
