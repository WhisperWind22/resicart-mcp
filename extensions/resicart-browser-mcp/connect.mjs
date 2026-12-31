import {imagePermissions} from './product-image.mjs';
import {STORES,selected,permissions,safeCode,VERSION} from './schema.mjs';
import {validateConfig} from './tunnel.mjs';
import {readLocalConfig} from './config-file.mjs';
import {diagnosticSummary} from './diagnostics.mjs';
import {startNativeBridge} from './native-port.mjs';
import {mountOrderUI} from './order-ui.mjs';
import {showLocalResults} from './local-results.mjs';
const $=id=>document.getElementById(id),checks=new Map(),labels=new Map();
const allIds=Object.keys(STORES),allButton=$('enable-all-stores'),allStatus=$('all-stores-status');
const labelsRU={EXTENSION_RELOAD_REQUIRED:'Фоновый код и страница ResiCart имеют разные версии. Перезагрузите расширение в chrome://extensions и откройте ResiCart заново.',CONNECTED:'Туннель отвечает. Ожидаю команды из чата.',READY:'Готов к чтению',READING:'Читаю страницу…',READ:'Данные прочитаны; доставка не проверена',PARTIAL_READ:'Прочитана часть карточек; ошибки перечислены в результате',
 NATIVE_PERMISSION_REQUIRED:'Разрешите работу с помощником системного хранилища.',VAULT_UNAVAILABLE:'Помощник системного хранилища недоступен. Для подключения без помощника выберите сохранение в Chrome.',VAULT_DENIED:'Системное хранилище отказало в доступе. Разблокируйте его на компьютере.',VAULT_NOT_FOUND:'Сохранённый ключ не найден. Импортируйте подключение заново.',VAULT_SAVE_UNCONFIRMED:'Сохранение ключа не подтверждено. Автозапуск выключен; повторно импортируйте ключ или нажмите «Забыть».',SAVED_CONNECTION_INVALID:'Сохранённые настройки повреждены; автоматическое подключение остановлено.',TUNNEL_CONFLICT:'Этот туннель уже занят другим исполнителем. Отключите его перед новым подключением.',TUNNEL_REQUEST_ALREADY_SEEN:'Запрос уже был принят ранее и не выполнялся повторно.',TUNNEL_REPLAY_GUARD_FULL:'Журнал защиты от повторов заполнен; новые запросы временно остановлены до истечения суточного срока записей.',TUNNEL_REPLAY_GUARD_FAILED:'Не удалось сохранить защиту от повторов. Запрос магазина не выполнен.',
 BROWSER_STORAGE_UNAVAILABLE:'Не удалось прочитать или записать подключение в профиле Chrome.',BROWSER_KEY_NOT_FOUND:'Ключ в Chrome не найден. Импортируйте подключение заново.',BROWSER_KEY_INVALID:'Сохранённый в Chrome ключ не соответствует подключению. Импортируйте его заново.',BROWSER_SAVE_UNCONFIRMED:'Сохранение в Chrome не подтверждено. Автозапуск выключен; повторите подключение или нажмите «Забыть».',
 VAULT_BUSY:'Предыдущая операция системного хранилища ещё выполняется. Подключение остановлено; удаление ключа пока не подтверждено.',
 CHALLENGE_REQUIRED:'Нужна проверка в магазине или сайт закрыл доступ. Нажмите «Открыть». Если видите ошибку 403, дождитесь восстановления доступа. Затем нажмите «Проверка пройдена».',LOGIN_REQUIRED:'Войдите в магазин в его вкладке.',
 WRONG_PAGE:'Откройте нужный магазин в обычном профиле Chrome.',PAGE_CHANGED:'Страница изменилась. Проверьте вкладку магазина.',TAB_CLOSED:'Вкладка магазина закрыта. Нажмите «Открыть».',
 CATALOG_NOT_READY:'Не удалось распознать карточки. Дождитесь загрузки каталога.',SEARCH_UI_REQUIRED:'Откройте поиск Лавки вручную, затем читайте открытый каталог.',
 FRESH_CHANNEL_UNVERIFIED:'Не удалось подтвердить витрину Ozon Fresh. Откройте Fresh и проверьте, что в поиске выбран именно этот раздел. Обычные товары Ozon не подставлены.',
 FRESH_OFFER_UNVERIFIED:'Не удалось связать карточки с предложениями Ozon Fresh. Это не означает, что товаров нет.',
 REVIEWS_NOT_OBSERVED:'Загруженные отзывы не найдены. Это не означает, что отзывов нет.',FILTERS_NOT_OBSERVED:'Видимые фильтры не распознаны; скрытые варианты не угадываются.',DELIVERY_NOT_OBSERVED:'Подпись выбранной доставки не найдена.',SEARCH_QUERY_UNVERIFIED:'Запрос введён, но обновление выдачи не подтверждено. Старые товары не возвращены.',
 STORE_PERMISSION_REQUIRED:'Нет разрешения читать этот магазин.',STORE_NOT_CONNECTED:'Магазин не выбран для подключения.',
 TUNNEL_AUTH_REQUIRED:'Ключ отклонён. Проверьте Tunnel ID и права runtime key.',TUNNEL_RATE_LIMITED:'OpenAI ограничил частоту. Соединение делает паузу.',TUNNEL_NETWORK_ERROR:'Сеть недоступна. Переподключение с паузой.',
 TUNNEL_PROTOCOL_ERROR:'Неподдержанный ответ туннеля. Проверьте версию и отдельный Tunnel ID.',TUNNEL_REPLY_UNCONFIRMED:'Результат не подтверждён OpenAI. Операция магазина не повторяется.',
 TUNNEL_DUPLICATE_CONFLICT:'Туннель повторил ID с другим содержимым. Запрос отклонён.',STOPPED:'Подключение остановлено.',INVALID_ARGUMENTS:'Проверьте выбранные магазины, Tunnel ID и ключ.',
 BROWSER_TIMEOUT:'Страница не загрузилась вовремя.',BROWSER_REQUEST_FAILED:'Не удалось прочитать страницу. Подробности и секреты не выводятся.',PRODUCT_REFERENCE_EXPIRED:'Сначала получите свежую ссылку из каталога.'};
$('parser-version').textContent=VERSION;
let connected=false,connecting=false,stopping=false,localBusy=false,diagnosticBusy=false,generation=0,remembered=null,settingsLoaded=false,workerVerified=false,reloadRequired=false;
let allBusy=false,allSelected=false,activeStores=[];
const control=async(action,data={})=>{
 // A cached old worker may ignore new settings. Verify it before sending a key
 // or dispatching browser work; Stop remains available for cleanup.
 if(!['status','stop'].includes(action)&&!workerVerified)throw Error('EXTENSION_RELOAD_REQUIRED');
 const r=await chrome.runtime.sendMessage({target:'localcart-control',action,uiVersion:VERSION,...data});
 if(action==='status'){workerVerified=r?.version===VERSION;if(!workerVerified)throw Error('EXTENSION_RELOAD_REQUIRED');}
 if(!r?.ok)throw Error(r?.error??'BROWSER_REQUEST_FAILED');return r.data;
};
const grants=ids=>({origins:[...new Set([...permissions(ids).origins,...imagePermissions(ids,true).origins])]});
const chosen=()=>selected(connected?activeStores:[...checks].filter(([,c])=>c.checked).map(([id])=>id));
const say=code=>{$('status').textContent=labelsRU[code]??'Операция остановлена.';$('code').textContent=code;if(code==='EXTENSION_RELOAD_REQUIRED'){reloadRequired=true;$('saved-status').textContent='Сохранённое подключение не проверено: требуется перезагрузка расширения.';lockUI(true);}};
const state=r=>{const out=labels.get(r.store);if(out)out.textContent=labelsRU[r.code]??r.code;};
function lockUI(value){value=value||stopping||reloadRequired;for(const c of checks.values())c.disabled=value||allBusy;for(const id of ['tunnel-id','runtime-key','config-file','consent','remember-connection','connection-storage'])$(id).disabled=value;$('connect').disabled=value||allBusy;$('disconnect').disabled=!value||stopping;$('test').disabled=value||localBusy||allBusy;
 if(allButton)allButton.disabled=!workerVerified||connecting||stopping||reloadRequired||localBusy||allBusy;
 $('reconnect-saved').disabled=value||localBusy||allBusy||!remembered?.saved;$('forget-connection').disabled=connecting||stopping||allBusy||!remembered?.can_forget;
 $('forget-system-copy').disabled=connecting||stopping||localBusy||allBusy||!remembered?.system_cleanup_pending;
 $('copy-diagnostics').disabled=diagnosticBusy||connecting||stopping;
}
function showStatus(r){
 if(connected!==r.active)clearLocal(r.active?'Проверка без облака недоступна при активном туннеле.':'');
 connected=r.active;remembered=r.remembered??null;lockUI(connected||connecting);if(r.tunnelId)$('tunnel-id').value=r.tunnelId;
 if(!settingsLoaded||connected){$('remember-connection').checked=!!remembered?.enabled;$('connection-storage').value=remembered?.storage??(remembered?.saved?'system':'browser');settingsLoaded=true;}
 const savedWhere=remembered?.storage==='browser'?'в Chrome':'в системном хранилище';
 $('saved-status').textContent=remembered?.saved?`Подключение сохранено ${savedWhere}. Автозапуск ${remembered.enabled?'включён':'выключен'}.`:
  remembered?.can_forget?'Сохранение не подтверждено. Автозапуск выключен; запись можно удалить кнопкой «Забыть».':'Сохранённого подключения нет.';
 $('forget-system-copy').hidden=$('system-copy-status').hidden=!remembered?.system_cleanup_pending;
 if(remembered?.retry_at>Date.now())$('saved-status').textContent+=' Повторное подключение запланировано с задержкой.';
 activeStores=connected?r.stores:[];
 if(connected){
  if(!allSelected||activeStores.length===allIds.length)for(const [id,c] of checks)c.checked=activeStores.includes(id);
  $('consent').checked=true;
  filterStores();
 }
 showAllSelection();
 if(r.code==='CONNECTING'){$('status').textContent='Подключаюсь к OpenAI…';$('code').textContent='';}else say(r.code);
 for(const s of r.stores_status?.stores??[])state({store:s.store,code:s.state});
}
async function refresh(){if(connecting||stopping)return;const attempt=generation;try{const status=await control('status');if(attempt===generation)showStatus(status);}catch(e){if(attempt===generation)say(safeCode(e));}}
const storeRows=new Map();
function filterStores(){
 const term=$('store-filter').value.trim().toLowerCase().replaceAll('ё','е');
 let visible=0,enabled=0;
 for(const [id,row] of storeRows){
  row.hidden=!`${STORES[id].title} ${id}`.toLowerCase().replaceAll('ё','е').includes(term);
  if(!row.hidden)visible++;
  if(checks.get(id).checked)enabled++;
 }
 $('store-summary').textContent=`Показано: ${visible} из ${checks.size}. Выбрано: ${enabled}.`;
}
function showAllSelection(){
 if(!allSelected)return;
 let message;
 if(connected&&activeStores.length===allIds.length){allSelected=false;message='Все магазины выбраны в текущем подключении.';}
 else{
  const connect=remembered?.saved?'нажмите «Подключить сохранённое»':'введите ключ и нажмите «Подключить MCP»';
  message=connected?`Доступ выдан. Сейчас в туннеле ${activeStores.length} из ${allIds.length} магазинов. Чтобы применить новый выбор, нажмите «Отключить», затем ${connect}.`
   :`Доступ выдан, выбраны все магазины. Чтобы применить выбор в туннеле, ${connect}.`;
 }
 if(allStatus.textContent!==message)allStatus.textContent=message;
}
if(allButton&&allStatus)allButton.onclick=async event=>{
 if(!event?.isTrusted||allButton.disabled||allBusy)return;
 allBusy=true;lockUI(connected||connecting);
 try{
  if(!await chrome.permissions.request(grants(allIds)))throw Error('STORE_PERMISSION_REQUIRED');
  allSelected=true;
  if(!connected)clearLocal();
  for(const c of checks.values())c.checked=true;
  filterStores();showAllSelection();
 }catch{allStatus.textContent='Не удалось получить доступ. Выбор магазинов и подключение не изменились.';}
 finally{allBusy=false;lockUI(connected||connecting);}
};
$('store-filter').oninput=filterStores;
for(const [id,s]of Object.entries(STORES)){
 const row=document.createElement('div');row.className='store';const label=document.createElement('label'),box=document.createElement('input');box.type='checkbox';checks.set(id,box);label.append(box,document.createTextNode(s.title));row.append(label);
 storeRows.set(id,row); box.onchange=()=>{allSelected=false;if(allStatus)allStatus.textContent='';filterStores();clearLocal();};
 const actions=document.createElement('div');actions.className='store-actions';const open=document.createElement('button');open.textContent='Открыть';
 open.onclick=async()=>{try{const ids=chosen();if(!ids.includes(id))throw Error('STORE_NOT_CONNECTED');if(!await chrome.permissions.request(grants([id])))throw Error('STORE_PERMISSION_REQUIRED');await control('open',{stores:ids,store:id});}catch(e){say(safeCode(e));}};
 const resume=document.createElement('button');resume.textContent='Проверка пройдена';resume.onclick=async()=>{try{await control('resume',{stores:chosen(),store:id});}catch(e){say(safeCode(e));}};
 actions.append(open,resume);row.append(actions);const status=document.createElement('div');status.className='store-state';status.textContent='Не проверено';labels.set(id,status);row.append(status);$('stores').append(row);
 const option=document.createElement('option');option.value=id;option.textContent=s.title;$('test-store').append(option);
}
// UI reads non-secret preferences only; saved credentials stay in the controller.
try{const s=await chrome.storage.local.get('browserMcpPreferences');const p=s.browserMcpPreferences;
 if(p){for(const id of selected(p.stores))checks.get(id).checked=true;if(typeof p.tunnelId==='string'&&p.tunnelId.length<80)$('tunnel-id').value=p.tunnelId;}
 else{for(const [id,c] of checks)c.checked=id!=='samokat'&&!STORES[id].catalog;}
}catch{checks.get('ozon').checked=true;}
$('connect').onclick=async()=>{
 if(connecting||stopping||connected||localBusy||allBusy)return;connecting=true;lockUI(true);let config;const attempt=++generation;
 try{
  if(!$('consent').checked)throw Error('INVALID_ARGUMENTS');const ids=chosen();
  config=validateConfig({tunnelId:$('tunnel-id').value.trim(),apiKey:$('runtime-key').value.trim()});
  const remember=$('remember-connection').checked,storage=$('connection-storage').value,system=remember&&storage==='system';
  if(!['browser','system'].includes(storage))throw Error('INVALID_ARGUMENTS');
  if(!await chrome.permissions.request({...grants(ids),...(system?{permissions:['nativeMessaging']}: {})}))throw Error(system?'NATIVE_PERMISSION_REQUIRED':'STORE_PERMISSION_REQUIRED');
  if(attempt!==generation)throw Error('STOPPED');
  const status=await control('start',{config,stores:ids,consent:true,remember,storage});if(attempt===generation)showStatus(status);
 }catch(e){if(attempt===generation)say(safeCode(e));}
 finally{if(config)config.apiKey='';$('runtime-key').value='';connecting=false;lockUI(connected);}
};
$('disconnect').onclick=async()=>{
 if(stopping)return;stopping=true;const attempt=++generation;lockUI(true);$('runtime-key').value='';
 try{const status=await control('stop');if(attempt===generation)showStatus(status);}catch(e){if(attempt===generation)say(safeCode(e));}
 finally{generation++;stopping=false;lockUI(connected||connecting);}
};
$('reconnect-saved').onclick=async()=>{
 if(connected||connecting||stopping||localBusy||allBusy||!remembered?.saved)return;
 connecting=true;lockUI(true);const attempt=++generation;
 try{
  const ids=chosen(),system=remembered.storage!=='browser';
  if(!await chrome.permissions.request({...grants(ids),...(system?{permissions:['nativeMessaging']}: {})}))throw Error(system?'NATIVE_PERMISSION_REQUIRED':'STORE_PERMISSION_REQUIRED');
  if(attempt!==generation)throw Error('STOPPED');
  const status=await control('reconnect',{stores:ids});if(attempt===generation)showStatus(status);
 }catch(e){if(attempt===generation)say(safeCode(e));}finally{connecting=false;lockUI(connected);}
};
$('forget-connection').onclick=async()=>{
 if(connecting||stopping||allBusy||!remembered?.can_forget)return;
 const attempt=++generation;connecting=true;lockUI(true);$('runtime-key').value='';
 try{
  const stopped=control('stop');
  // Browser storage never needs native permission, including deletion.
  const allowed=remembered.storage==='browser'?Promise.resolve(true):chrome.permissions.request({permissions:['nativeMessaging']}).catch(()=>false);
  showStatus(await stopped);
  if(!await allowed)throw Error('NATIVE_PERMISSION_REQUIRED');
  if(attempt!==generation)throw Error('STOPPED');
  showStatus(await control('forget'));$('remember-connection').checked=false;
 }catch(e){say(safeCode(e));}finally{connecting=false;lockUI(connected);}
};
$('forget-system-copy').onclick=async()=>{
 if(connecting||stopping||localBusy||allBusy||!remembered?.system_cleanup_pending)return;
 const attempt=++generation;connecting=true;lockUI(true);
 try{
  if(!await chrome.permissions.request({permissions:['nativeMessaging']}))throw Error('NATIVE_PERMISSION_REQUIRED');
  if(attempt!==generation)throw Error('STOPPED');
  showStatus(await control('forget-system-copy'));
 }catch(e){say(safeCode(e));}finally{connecting=false;lockUI(connected);}
};
$('config-file').onchange=async()=>{
 if(connecting||stopping||connected||localBusy){$('config-file').value='';return;}
 const attempt=++generation;$('runtime-key').value='';
 try{const config=await readLocalConfig($('config-file').files?.[0]);
  if(attempt!==generation)throw Error('STOPPED');
  $('tunnel-id').value=config.tunnelId;$('runtime-key').value=config.apiKey;config.apiKey='';
  $('status').textContent='Личное подключение загружено в память. Для запуска нажмите «Подключить MCP».';$('code').textContent='';
 }catch(e){say(safeCode(e));}finally{$('config-file').value='';}
};
let localRevision=0;
const storeHelp=$('test-store-help');
storeHelp.onclick=()=>{
 const id=$('test-store').value;
 $('store-filter').value=STORES[id].title;
 filterStores();
 const row=storeRows.get(id);
 row.scrollIntoView({block:'center'});
 (checks.get(id).checked?row.querySelector('button'):checks.get(id)).focus({preventScroll:true});
};
function clearLocal(message=''){
 localRevision++;
 storeHelp.hidden=true;
 $('test-results').textContent='';$('test-status').textContent=message;
 $('test-result').textContent='';$('test-debug').hidden=true;$('test-debug').open=false;
}
async function runLocal(method,args,status,render){
 if(localBusy||connected||connecting||stopping||allBusy)return;
 const revision=localRevision;
 localBusy=true;lockUI(false);status.textContent='Читаю данные магазина…';
 try{
  const ids=chosen();
  if(!ids.includes(args.store))throw Error('STORE_NOT_CONNECTED');
  if(!await chrome.permissions.request(grants([args.store])))throw Error('STORE_PERMISSION_REQUIRED');
  if(revision!==localRevision)return;
  const data=await control('test',{stores:ids,method,args});
  if(revision!==localRevision)return;
  $('test-result').textContent=JSON.stringify(method==='view_browser_product_image'?data.metadata:data,null,2);
  $('test-debug').hidden=false;status.textContent='';
  await render(data);
 }catch(e){
  if(revision!==localRevision)return;
  const code=safeCode(e);
  const hint=code==='STORE_NOT_CONNECTED'?'Отметьте магазин в разделе «Разрешите магазины» ниже.':
   code==='IMAGE_NOT_AVAILABLE'?'Не удалось получить фото. Проверьте его на сайте магазина.':labelsRU[code];
  status.textContent=(hint??'Не удалось получить данные.')+' · '+code;
  if(['STORE_NOT_CONNECTED','STORE_PERMISSION_REQUIRED','CHALLENGE_REQUIRED','LOGIN_REQUIRED','TAB_CLOSED'].includes(code)){
   storeHelp.textContent=`Перейти к настройкам: ${STORES[args.store].title}`;
   storeHelp.hidden=false;
  }
  $('test-result').textContent=JSON.stringify({error:code});$('test-debug').hidden=false;
 }finally{localBusy=false;lockUI(connecting||connected);}
}
$('test-store').value=checks.get('ozon').checked?'ozon':[...checks].find(([,box])=>box.checked)?.[0]??'ozon';
$('test').onclick=()=>{
 if(localBusy||connected||connecting||stopping||allBusy)return;
 clearLocal();
 const store=$('test-store').value,mode=$('test-mode').value;
 const method={search:'search_browser_products',catalog:'read_browser_catalog',delivery:'get_browser_delivery_context'}[mode];
 const args={store,...(mode==='delivery'?{}:{limit:3}),...(mode==='search'?{query:$('test-query').value.trim()}:{})};
 return runLocal(method,args,$('test-status'),data=>{
  if(mode==='delivery'){
   $('test-status').textContent='Подпись доставки не подтверждает наличие товара.';
   $('test-debug').open=true;return;
  }
  $('test-status').textContent=data.items?.length?
   'Показана часть каталога. Сверьте вариант, условия цены и доставку на сайте.':
   'Товары не показаны. Это не подтверждает их отсутствие.';
  showLocalResults($('test-results'),store,data.items??[],runLocal);
 });
};
function syncTestMode(){
 const entry=STORES[$('test-store').value];
 const catalogOnly=entry&&!entry.search&&entry!==STORES.lavka;
 const noDelivery=!!entry?.catalog||entry===STORES.samokat;
 for(const option of $('test-mode').options)option.disabled=catalogOnly?option.value!=='catalog':noDelivery&&option.value==='delivery';
 if(catalogOnly)$('test-mode').value='catalog';
 else if(noDelivery&&$('test-mode').value==='delivery')$('test-mode').value='search';
 $('test-query').disabled=$('test-mode').value!=='search';
}
filterStores();
$('test-store').onchange=$('test-mode').onchange=()=>{clearLocal();syncTestMode();};
$('test-query').oninput=()=>clearLocal();
$('test-query').onkeydown=event=>{if(event.key==='Enter'&&!event.isComposing)$('test').click();};
if($('test-store').value!=='ozon')syncTestMode();
$('copy-diagnostics').onclick=async()=>{
 if(diagnosticBusy||connecting||stopping)return;diagnosticBusy=true;$('copy-diagnostics').disabled=true;
 const attempt=generation;$('diagnostic-output').value='';$('diagnostic-output').hidden=true;$('diagnostic-status').textContent='Получаю текущий статус…';
 try{
  const status=await control('status');
  if(attempt!==generation){$('diagnostic-status').textContent='Состояние изменилось. Получите диагностику заново.';return;}
  const text=JSON.stringify(diagnosticSummary(status,{version:VERSION,now:Date.now()}),null,2);
  $('diagnostic-output').value=text;$('diagnostic-output').hidden=false;
  try{await navigator.clipboard.writeText(text);if(attempt===generation)$('diagnostic-status').textContent='Диагностика скопирована.';}
  catch{if(attempt===generation)$('diagnostic-status').textContent='Не удалось скопировать автоматически. Выделите текст ниже и скопируйте вручную.';}
 }catch(e){if(attempt===generation)$('diagnostic-status').textContent='Не удалось получить статус: '+safeCode(e);}
 finally{diagnosticBusy=false;$('copy-diagnostics').disabled=connecting||stopping;}
};
const orders=document.querySelector?.('#order-panel')?mountOrderUI(document,control):null;
if(document.querySelector?.('#native-bridge'))mountNativeBridge();
// The tunnel stays in the background; the local bridge has its own page lifetime.
window.addEventListener('pagehide',()=>{generation++;$('runtime-key').value='';orders?.close();},{once:true});
await refresh();
void orders?.refresh();
const statusTimer=setInterval(()=>{void refresh();void orders?.refresh();},2000);
window.addEventListener('pagehide',()=>clearInterval(statusTimer),{once:true});

 function mountNativeBridge(){
  const stores=$('native-stores'),connect=$('native-connect'),disconnect=$('native-disconnect');
  const tabControls=$('native-tab-controls'),tabStore=$('native-tab-store'),tabStatus=$('native-tab-status');
  const messages={
   STOPPED:'Локальный MCP отключён.',
   BRIDGE_PERMISSION_REQUIRED:'Нужно разрешение для помощника и выбранных магазинов.',
   BRIDGE_UNAVAILABLE:'Локальный помощник недоступен. Проверьте его установку и запуск ResiCart по stdio.',
   BRIDGE_DISCONNECTED:'Локальный MCP завершил подключение. Повторно подключитесь вручную.',
   BRIDGE_CONNECT_TIMEOUT:'Локальный MCP не подтвердил подключение. Проверьте запуск клиента по stdio.',
   BRIDGE_PROTOCOL_ERROR:'Ошибка обмена с локальным MCP. Подключение остановлено.',
   BRIDGE_TIMEOUT:'Локальный запрос не завершился вовремя. Подключение остановлено.'
  };
  const selection=new Map();
  let attempt=null,bridge=null,ready=false;
  function sync(){
   stores.disabled=!!(bridge||attempt);
   disconnect.disabled=!stores.disabled;
   connect.disabled=stores.disabled||![...selection.values()].some(box=>box.checked);
   tabControls.hidden=!ready;
  }
  function say(text){$('native-status').textContent=text;}
  for(const [id,store] of Object.entries(STORES)){
   const label=document.createElement('label'),box=document.createElement('input');
   label.className='check';box.type='checkbox';box.value=id;box.onchange=sync;
   label.append(box,document.createTextNode(store.title));stores.append(label);selection.set(id,box);
  }
  function stopped(reason='STOPPED'){
   bridge=null;attempt=null;ready=false;tabStatus.textContent='';say(messages[reason]);sync();
  }
  connect.onclick=async event=>{
   if(!event?.isTrusted||connect.disabled)return;
   const current=attempt={};sync();say('Запрашиваю доступ для локального подключения…');
   try{
    const ids=selected([...selection].filter(([,box])=>box.checked).map(([id])=>id));
    const required={...grants(ids),permissions:['nativeMessaging']};
    const granted=await chrome.permissions.request(required);
    if(attempt!==current)return;
    if(!granted){stopped('BRIDGE_PERMISSION_REQUIRED');return;}
    tabStore.replaceChildren(...ids.map(id=>{
     const option=document.createElement('option');option.value=id;option.textContent=STORES[id].title;return option;
    }));
    bridge=startNativeBridge(chrome,ids,required,{
     onReady:()=>{ready=true;say('Локальный MCP подключён. Не закрывайте эту страницу.');sync();},
     onClose:stopped
    });
    attempt=null;say('Ожидаю подтверждения от локального MCP…');sync();
   }catch{if(attempt===current)stopped('BRIDGE_UNAVAILABLE');}
  };
  function end(){if(bridge)bridge.close();else if(attempt)stopped();}
  disconnect.onclick=event=>{if(event?.isTrusted)end();};
  for(const [button,method,success] of [
   ['native-open','open','Вкладка открыта.'],
   ['native-resume','resume','Готово к чтению.']
  ])$(button).onclick=async event=>{
   if(!ready||!event?.isTrusted)return;
   const current=bridge;
   try{await current[method](tabStore.value);if(current===bridge)tabStatus.textContent=success;}
   catch(e){if(current===bridge)tabStatus.textContent=labelsRU[safeCode(e)];}
  };
  window.addEventListener('pagehide',end);
  sync();
}
