import {createWBHistoryRecorder} from './wb-history.mjs';
const bind=document.querySelector('#wb-history-bind'),arm=document.querySelector('#wb-history-arm'),
 account=document.querySelector('#wb-history-account'),capture=document.querySelector('#wb-history-capture'),
 receipt=document.querySelector('#wb-history-receipt'),status=document.querySelector('#wb-history-status');
const browserSource=chrome.extension?.inIncognitoContext===false?'profile':'incognito';
const validCapture=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const messages={IDLE:'Откройте архив покупок WB в выбранной вкладке обычного профиля или Incognito. Явно привяжите текущего покупателя перед первым захватом.',
 PREPARING:'Проверяется вкладка и привязка покупателя WB.',BOUND:'Хеш текущего покупателя привязан к личной истории WB. Авторизация API этим не проверена.',
 ARMED:'Ожидание свежего ответа WB. Введите или очистите поиск покупок на этой странице. Фильтр статуса меняет URL и отменяет захват. Запросы автоматически не запускаются.',
 IMPORTING:'Передача нормализованной истории WB.',IMPORTED:'Снимок WB сохранён. Полнота истории и авторизация API не подтверждены.',
 INCOGNITO_REQUIRED:'Откройте расширение в Incognito.',BROWSER_HISTORY_DEVTOOLS_REQUIRED:'Откройте панель расширения в DevTools выбранной вкладки WB.',
 BROWSER_HISTORY_PAGE_REQUIRED:'Нужна открытая страница WB /lk/myorders/archive без дополнительных параметров.',
 BROWSER_HISTORY_ACCOUNT_INVALID:'Поддерживается только личный профиль primary.',
 BROWSER_HISTORY_PREPARE_FAILED:'Привязка или подготовка не подтверждена. Проверьте настройку личной истории WB на хосте.',
 BROWSER_HISTORY_REQUEST_INVALID:'Ответ WB не соответствует разрешённому успешному запросу истории.',
 BROWSER_HISTORY_IDENTITY_MISMATCH:'Покупатель страницы, запроса или личной привязки изменился. Захват остановлен.',
 BROWSER_HISTORY_RESPONSE_INVALID:'Ответ WB не соответствует проверенной схеме. Передача остановлена.',
 BROWSER_HISTORY_CAPTURE_EXPIRED:'Запрос или разрешение устарели. Подготовьте новый захват.',
 BROWSER_HISTORY_CAPTURE_TIMEOUT:'Свежий ответ WB не получен за отведённое время.',BROWSER_HISTORY_CANCELLED:'Захват остановлен.',
 BROWSER_HISTORY_RECEIPT_NOT_FOUND:'Квитанция не найдена. Это не разрешение повторить импорт.',
 TAB_CHANGED:'Страница или документ изменились. Подготовьте новый захват.',
 SESSION_SYNC_OUTCOME_UNKNOWN:'Исход импорта неизвестен. Не отправляйте снимок повторно; проверьте квитанцию по коду снимка.'};
let currentCapture=null,uncertain=false,unknownCapture=null;
function show(result){
 const code=result?.code;
 if(code==='SESSION_SYNC_OUTCOME_UNKNOWN'){uncertain=true;if(!unknownCapture)unknownCapture=result?.capture_id||currentCapture;}
 if(code==='IMPORTED'&&(!uncertain||result?.capture_id===unknownCapture)){uncertain=false;unknownCapture=null;}
 status.textContent=Object.hasOwn(messages,code)?messages[code]:'Действие с историей WB не подтверждено.';
 if(validCapture(result?.capture_id)){currentCapture=result.capture_id;if(capture)capture.value=currentCapture;status.textContent+=` Код снимка: ${currentCapture}.`;}
 if(code==='IMPORTED'&&Number.isInteger(result.rows)&&result.rows>=0&&result.rows<=1000&&Number.isInteger(result.orders)&&result.orders>=0&&result.orders<=1000)
  status.textContent+=` Заказов с номером: ${result.orders}; строк: ${result.rows}.`;
 if(code==='IMPORTED'&&Number.isInteger(result.unknown_order_lines)&&result.unknown_order_lines>=0&&result.unknown_order_lines<=result.rows)status.textContent+=` Без номера заказа: ${result.unknown_order_lines} строк.`;
 const busy=uncertain||['PREPARING','IMPORTING','ARMED'].includes(code);
 bind.disabled=busy;arm.disabled=busy;account.disabled=busy;
 receipt.disabled=!validCapture(capture?.value||currentCapture);
}
if(bind&&arm&&account&&receipt&&status){
 if(browserSource==='profile'){bind.textContent='Привязать покупателя текущего профиля';arm.textContent='Подготовить покупки текущего профиля';}
 const recorder=createWBHistoryRecorder(chrome,{onStatus:show});
 bind.onclick=async()=>{try{show(await recorder.bind({account:account.value,browserSource}));}catch(e){show({...recorder.status(),code:e?.message});}};
 arm.onclick=async()=>{try{show(await recorder.arm({account:account.value,browserSource}));}catch(e){show({...recorder.status(),code:e?.message});}};
 receipt.onclick=async()=>{
  const captureID=capture?.value||currentCapture;if(!validCapture(captureID))return;
  try{show(await recorder.receipt({account:account.value,captureID,browserSource}));}catch(e){show({code:e?.message,capture_id:captureID});}
 };
 if(capture)capture.oninput=()=>{receipt.disabled=!validCapture(capture.value);};
 show({code:'IDLE'});window.addEventListener('pagehide',()=>recorder.dispose());
}
