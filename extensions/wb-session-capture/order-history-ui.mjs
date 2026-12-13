import {createOrderHistoryRecorder} from './order-history.mjs';
const get=id=>document.querySelector('#order-history-'+id),store=get('store'),account=get('account'),bind=get('bind'),check=get('check-binding'),arm=get('arm'),receipt=get('receipt'),capture=get('capture'),status=get('status');
const messages={IDLE:'Только обычный профиль Chrome. Сначала обновите страницу истории и при необходимости явно привяжите покупателя. Запросы автоматически не запускаются.',
 BOUND:'Привязка покупателя подтверждена. Доступ API этим не проверен.',PREPARING:'Проверяется вкладка и личная привязка.',
 ARMED:'В течение двух минут обновите эту страницу истории обычной кнопкой браузера. В Ozon выберите «Завершённые». Дождитесь подтверждения списка, затем откройте один заказ.',
 LIST_READY:'Свежий список получен. Откройте один заказ обычным нажатием на его карточку. Автоматического перехода нет.',
 IMPORTING:'Передаётся один снимок заказа.',IMPORTED:'Один снимок заказа сохранён. Полнота истории и свежесть данных сервера магазина не подтверждены.',
 SESSION_SYNC_OUTCOME_UNKNOWN:'Исход операции неизвестен. Новый захват запрещён. Проверьте точную квитанцию или привязку; повторной отправки нет.'};
const errors={BROWSER_HISTORY_PAGE_REQUIRED:'Откройте страницу истории выбранного магазина в этой вкладке и снова проверьте привязку.',
 BROWSER_HISTORY_IDENTITY_MISMATCH:'Не удалось подтвердить покупателя текущей вкладки. Обновите страницу истории и проверьте вход.',
 BROWSER_HISTORY_IDENTITY_EVAL_EXCEPTION:'Проверка данных страницы завершилась исключением. Обновите страницу истории.',
 BROWSER_HISTORY_IDENTITY_EVAL_ERROR:'Chrome не подтвердил выполнение проверки данных страницы.',
 BROWSER_HISTORY_IDENTITY_EVAL_CALLBACK:'Chrome вернул нераспознанный результат проверки страницы.',
 BROWSER_HISTORY_IDENTITY_SHAPE_INVALID:'Структура данных пользователя на странице не распознана.',
 BROWSER_HISTORY_IDENTITY_URL_MISMATCH:'Адрес страницы изменился во время проверки покупателя.',
 BROWSER_HISTORY_IDENTITY_TIME_INVALID:'Браузер не вернул корректное время наблюдения страницы.',
 BROWSER_HISTORY_RESPONSE_INVALID:'Ответ заказа не соответствует проверенному формату. Передача остановлена.',
 BROWSER_HISTORY_REQUEST_INVALID:'Запрос страницы не соответствует проверенному маршруту истории.',
 BROWSER_HISTORY_CAPTURE_TIMEOUT:'Новый ответ истории не получен за отведённое время.',
 BROWSER_HISTORY_INVALID:'Снимок истории не прошёл проверку на хосте. Передача не подтверждена.',
 BROWSER_HISTORY_TOO_LARGE:'Снимок заказа превышает допустимый размер.',
 BROWSER_HISTORY_NOT_PREPARED:'Хост не нашёл подготовку этого снимка.',
 BROWSER_HISTORY_NONCE_INVALID:'Подготовка снимка не совпала с текущей сессией.',
 BROWSER_HISTORY_CAPTURE_CONFLICT:'Код снимка уже использован с другими данными. Новый импорт запрещён.',
 BROWSER_HISTORY_RECEIPT_NOT_FOUND:'Квитанция снимка не найдена. Не отправляйте его повторно.',
 NATIVE_REQUEST_INVALID:'Локальный компонент отклонил формат запроса истории.',
 TAB_CHANGED:'Вкладка или документ изменились во время захвата. Передача остановлена.',
 BROWSER_HISTORY_SOURCE_EXPIRED:'Страница истории устарела. Обновите её обычной кнопкой браузера перед проверкой привязки.',
 BROWSER_HISTORY_CAPTURE_EXPIRED:'Истекло время захвата. После проверки результата подготовьте новый снимок.',
 BROWSER_HISTORY_DEVTOOLS_REQUIRED:'Откройте ResiCart в DevTools вкладки истории обычного профиля Chrome.',
 BROWSER_HISTORY_BUSY:'Дождитесь завершения другой очереди ResiCart, затем повторите подготовку.',
 BROWSER_HISTORY_DISABLED:'Личный доступ к истории не настроен на сервере. Проверьте настройки этого магазина.',
 BROWSER_HISTORY_BINDING_CHANGED:'Сессия или привязка на сервере изменилась. Проверьте текущую личную сессию.',
 BROWSER_HISTORY_PREPARE_FAILED:'Сервер не подтвердил подготовку снимка. Проверьте связь и личную сессию.',
 SESSION_EXPIRED:'Личная сессия истекла. Дождитесь её автоматической передачи из Chrome.',
 SESSION_IMPORT_BUSY:'Передача сессии ещё выполняется. Дождитесь завершения очереди.',
 BUYER_BINDING_CONFLICT:'Этот профиль истории уже привязан к другому покупателю. Автоматическая замена запрещена.'};
if(store&&account&&bind&&check&&arm&&receipt&&capture&&status){
 let uncertain=false,busy=false,kind=null;
 const buttons=[bind,check,arm,receipt];
 function show(r){
  uncertain=r.code==='SESSION_SYNC_OUTCOME_UNKNOWN';if(r.kind)kind=r.kind;
  busy=['PREPARING','ARMED','LIST_READY','IMPORTING'].includes(r.code);
  const code=Object.hasOwn(messages,r.code)||Object.hasOwn(errors,r.code)?r.code:'UNKNOWN';
  status.dataset.code=code;
  status.textContent=messages[code]??errors[code]??'Захват остановлен. Проверьте страницу, личную привязку и журнал без значений cookies.';
  if(r.store)store.value=r.store;if(r.account)account.value=r.account;
  if(r.capture_id)capture.value=r.capture_id;
  if(r.code==='IMPORTED')status.textContent+=` Заказов: ${r.orders}; строк: ${r.rows}.`;
  store.disabled=busy||uncertain;account.disabled=true;bind.disabled=busy||uncertain;arm.disabled=busy||uncertain;
  check.disabled=busy||!uncertain||kind!=='bind';receipt.disabled=busy||!uncertain||kind==='bind';
 }
 buttons.forEach(b=>b.disabled=true);store.disabled=true;account.disabled=true;
 const recorder=createOrderHistoryRecorder(chrome,{onStatus:show});
 async function run(action){buttons.forEach(b=>b.disabled=true);try{show(await action());}catch(e){
  try{const r=await recorder.restore();show(r.code==='SESSION_SYNC_OUTCOME_UNKNOWN'?r:{...recorder.status(),code:e?.message});}
  catch{show({code:'SESSION_SYNC_OUTCOME_UNKNOWN'});}
 }}
 bind.onclick=()=>run(()=>recorder.bind({store:store.value,account:'primary'}));
 arm.onclick=()=>run(()=>recorder.arm({store:store.value,account:'primary'}));
 check.onclick=()=>run(()=>recorder.checkBinding({store:store.value,account:'primary'}));
 receipt.onclick=()=>run(()=>recorder.receipt());
 void recorder.restore().then(show).catch(()=>show({code:'SESSION_SYNC_OUTCOME_UNKNOWN'}));
 window.addEventListener('pagehide',()=>recorder.dispose());
}
