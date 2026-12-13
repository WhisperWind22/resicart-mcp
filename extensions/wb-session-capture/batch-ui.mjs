import {makeRequest as browserRequest,run as browserRefresh} from './browser-refresh.mjs';
import {STORES,matches} from './stores.mjs';
import {ACCOUNT_STORES,runBatch,batchPermissions,preferences,restorePreferences} from './batch.mjs';
import {createWBRecorder} from './batch-wb.mjs';
import {mountReauth} from './reauth-status.mjs';
const $=id=>document.getElementById(id), rows=new Map();
const PREF='localcart.batch.profiles.v1';
let running=false,controller=null,recorder=null,reauthGeneration=0;
const reasons={
 IMPORTED_UNVERIFIED:'Файл принят; доступ магазина не проверен.',ACCOUNT_CONSENT_REQUIRED:'Нужно согласие на личную сессию.',
 SSO_CONSENT_INVALID:'Проверьте отдельное согласие SSO.',INCOGNITO_REQUIRED:'Откройте расширение в инкогнито.',
 PERMISSION_DENIED:'Нет разрешения для магазина.',BATCH_TAB_MISSING:'Откройте магазин и выберите его вкладку.',
 BATCH_TAB_AMBIGUOUS:'Выберите одну вкладку явно.',STORE_TAB_MISMATCH:'Вкладка не соответствует магазину.',
 TAB_CHANGED:'Вкладка изменилась; импорт остановлен.',COOKIE_STORE_CHANGED:'Cookie-хранилище изменилось.',
 COOKIE_STORE_AMBIGUOUS:'Не удалось определить cookie-хранилище.',COOKIES_MISSING_OR_TOO_MANY:'Cookies не найдены или их слишком много.',
 COOKIE_PARTITION_DENIED:'Неподдерживаемый раздел cookies.',SESSION_IMPORT_BUSY:'На хосте уже выполняется импорт.',
 WB_REQUEST_CAPTURE_REQUIRED:'Для WB откройте DevTools этой вкладки → ResiCart.',
 WB_WRONG_INSPECTED_TAB:'Панель должна быть открыта в DevTools выбранной вкладки WB.',
 WB_CAPTURE_TIMEOUT:'Новый успешный запрос WB не получен за 60 секунд.',WB_HEADERS_NOT_EXPOSED:'Chrome не предоставил полный запрос WB.',
 WB_CAPTURE_EXPIRED:'Срок запроса WB истёк.',WB_CAPTURE_ALREADY_ATTEMPTED:'Этот снимок уже отправлялся.',
 SESSION_SYNC_OUTCOME_UNKNOWN:'Ответ потерян: результат неизвестен. Сначала проверьте хост.',
 BATCH_CANCELLED:'Очередь остановлена; ранее отправленные импорты не отменены.',
 SESSION_CAPTURE_FAILED:'Снимок не получен. Проверьте вкладку и helper.'};
function text(tag,value){const el=document.createElement(tag);el.textContent=value;return el;}
function resultKey(r){return `localcart.batch.result.v1.${r.store}.${r.scope}.${r.context_id}`;}
function show(result){
 const row=rows.get(result.store);if(!row)return;
 row.result.textContent=reasons[result.code]??'Импорт не подтверждён.';
 if(result.imported===true&&result.reload_strategy==='restart_required')row.result.textContent+=' Проверьте поиск: для некоторых установок может потребоваться перезапуск MCP или пересоздание контейнера.';
 if(result.valid_until)row.result.append(text('small',`Локальный предел: ${new Date(result.valid_until*1000).toLocaleTimeString()}. Не срок действия аккаунта.`));
 // Whitelist metadata explicitly. Do not persist full receipts or provider replies.
 const safe={store:result.store,scope:result.scope,context_id:result.context_id,code:result.code,
  imported:result.imported,reload_strategy:result.reload_strategy??null,valid_until:result.valid_until??null};
 chrome.storage.local.set({[resultKey(result)]:safe}).catch(()=>{});
}
function selected(){return [...rows].filter(([,r])=>r.enabled.checked).map(([store,r])=>({store,scope:r.scope.value,
 context:r.context.value,...(r.tab.value?{tabId:Number(r.tab.value)}:{}),
 accountConsent:r.scope.value==='account'&&$('account-consent').checked,ssoConsent:r.sso?.checked===true}));}
for(const [store,spec]of Object.entries(STORES)){
 const tr=document.createElement('tr'),name=document.createElement('td'),settings=document.createElement('td'),tabCell=document.createElement('td'),out=document.createElement('td');
 const enabled=document.createElement('input');enabled.type='checkbox';enabled.setAttribute('aria-label',`Обновлять ${spec.title}`);
 const label=document.createElement('label');label.append(enabled,document.createTextNode(' '+spec.title));name.append(label);
 const scope=document.createElement('select');scope.setAttribute('aria-label',`Назначение ${spec.title}`);
 for(const [id,title]of [['catalog','Каталог'],...(ACCOUNT_STORES.has(store)?[['account','Личный аккаунт']]:[])]){const o=text('option',title);o.value=id;scope.append(o);}
 const context=document.createElement('input');context.type='text';context.value='home';context.maxLength=32;context.setAttribute('aria-label',`Профиль ${spec.title}`);
 settings.append(scope,text('br',''),context);
 let sso=null;
 if(store==='lavka'){sso=document.createElement('input');sso.type='checkbox';const l=document.createElement('label');l.append(sso,document.createTextNode('Передать общие SSO-cookies Яндекса (доступ и к другим сервисам)'));settings.append(l);}
 const tab=document.createElement('select');tab.setAttribute('aria-label',`Вкладка ${spec.title}`);const empty=text('option','Выберите вкладку');empty.value='';tab.append(empty);
 const open=text('button','Открыть магазин');open.type='button';open.onclick=async()=>{
  if(running)return;
  try{if(chrome.extension.inIncognitoContext!==true)throw new Error();await chrome.tabs.create({url:`https://${spec.hosts[0]}/`,active:false});await discover();}
  catch{$('summary').textContent='Откройте магазин вручную в инкогнито.';}
 };
 tabCell.append(tab,text('br',''),open);out.textContent='Не обновлялось в этом запуске.';
 if(store==='wildberries')name.append(text('small','Каталог: cookies + заголовки запроса; аккаунт: только cookies.'));
 tr.append(name,settings,tabCell,out);$('stores').append(tr);rows.set(store,{enabled,scope,context,tab,result:out,sso,open});
}
async function discover(){
 const normal=chrome.extension.inIncognitoContext===false;
 const tabs=await chrome.tabs.query(normal?{url:['https://ozon.ru/*','https://www.ozon.ru/*']}:{});
 for(const [store,row]of rows){
  const previous=row.tab.value;row.tab.replaceChildren();const empty=text('option','Выберите вкладку');empty.value='';row.tab.append(empty);
  const candidates=tabs.filter(t=>matches(t,store,{allowRegularOzon:store==='ozon'&&chrome.extension.inIncognitoContext===false,scope:'catalog',context:'home'}));
  for(const t of candidates){const o=text('option',`Вкладка ${t.id}, окно ${t.windowId}`);o.value=String(t.id);row.tab.append(o);}
  if(candidates.some(t=>String(t.id)===previous))row.tab.value=previous;
  else if(candidates.length===1)row.tab.value=String(candidates[0].id);
 }
}
function lockUI(locked){
 if(locked)reauthGeneration++;
 running=locked;
 for(const row of rows.values())for(const k of ['enabled','scope','context','tab','sso','open'])if(row[k])row[k].disabled=locked;
 for(const id of ['account-consent','grant','rescan','refresh-all','browser-refresh','check-reauth'])$(id).disabled=locked;
 $('stop').disabled=!locked;
}
$('grant').onclick=async()=>{
 try{const p=batchPermissions(selected());if(!await chrome.permissions.request(p))throw new Error();await discover();$('summary').textContent='Разрешения получены. Проверьте вкладки и профили.';}
 catch{$('summary').textContent='Выберите магазины, проверьте профили и разрешения.';}
};
$('rescan').onclick=()=>discover().catch(()=>{$('summary').textContent='Не удалось прочитать вкладки.';});
$('stop').onclick=()=>controller?.abort();
$('refresh-all').onclick=async()=>{
 if(running)return;
 let entries;
 try{
  if(chrome.extension.inIncognitoContext!==true)throw new Error('INCOGNITO_REQUIRED');
  entries=selected();const p=batchPermissions(entries);
  // Must run in the user gesture, BEFORE awaiting storage or tab discovery.
  const granted=chrome.permissions.request(p);lockUI(true);
  if(!await granted)throw new Error('PERMISSION_DENIED');
  controller=new AbortController();
  // Resolve previously missing tabs only if there is exactly one match.
  await discover();
  entries=entries.map(r=>({...r,...(r.tabId===undefined&&rows.get(r.store).tab.value?{tabId:Number(rows.get(r.store).tab.value)}:{})}));
  const execute=async()=>{
   try{await chrome.storage.local.set({[PREF]:preferences(entries)});}catch{}
   let wbProvider;
   const wb=entries.find(r=>r.store==='wildberries'&&r.scope==='catalog');
   if(wb&&chrome.devtools?.network){
    const [capture,clock,native]=await Promise.all([import('./capture.mjs'),import('./session-clock.mjs'),import('./native-bridge.mjs')]);
    recorder=createWBRecorder(chrome,{...capture,...clock,...native});
    try{recorder.arm(wb);wbProvider=recorder.provide;rows.get('wildberries').result.textContent='Выполните новый поиск WB в этой вкладке в течение 60 секунд.';}
    catch(error){wbProvider=async()=>{throw error;};}
   }
   $('summary').textContent='Передача выбранных сессий. Не закрывайте эту панель до результата.';
   const r=await runBatch(chrome,entries,{userAgent:navigator.userAgent,wbProvider,signal:controller.signal,onResult:show});
   $('summary').textContent=`Принято: ${r.imported}/${r.results.length}. Неизвестный исход: ${r.unknown}. Доступ магазинов не проверен.`;
  };
  if(!navigator.locks?.request)throw new Error('BATCH_LOCK_UNAVAILABLE');
  await navigator.locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
   if(!lock)throw new Error('BATCH_BUSY');await execute();
  });
 }catch(error){$('summary').textContent=reasons[error?.message]??'Обновление не запущено. Проверьте выбор магазинов; возможно, уже открыта другая очередь обновления.';}
 finally{recorder?.dispose();recorder=null;controller=null;lockUI(false);}
};
$('browser-refresh').onclick=async()=>{
 if(running)return;
 try{
  if(chrome.extension.inIncognitoContext!==true)throw Error('INCOGNITO_REQUIRED');
  const request=browserRequest(selected());
  if(!navigator.locks?.request)throw Error('BATCH_LOCK_UNAVAILABLE');
  lockUI(true);$('stop').disabled=true;
  $('summary').textContent='Резервное обновление: завершите вход в отдельном временном браузере. Остановка — в окне ResiCart этого браузера. Не закрывайте экран расширения.';
  await navigator.locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
   if(!lock)throw Error('BATCH_BUSY');
   const report=await browserRefresh(chrome.runtime,request);
   for(const r of report.results){
    show(r);
    if(r.code.startsWith('BROWSER_'))rows.get(r.store).result.textContent=r.code==='BROWSER_DISABLED'
     ?'Резервный браузер не включён на ПК. Настройка: START-BROWSER-REFRESH.ru.md.'
     :`Резервное обновление не завершено: ${r.code}.`;
   }
   $('summary').textContent=`Принято: ${report.results.filter(r=>r.imported===true).length}/${report.results.length}. `+
    (report.browser_closed?'Браузер закрыт. ':'При неизвестном исходе проверьте helper перед повтором. ')+
    'Доступ магазинов и применение сессий ещё не проверены.';
  });
 }catch(error){$('summary').textContent=reasons[error?.message]??'Проверьте выбор и согласия. Ozon и Fresh используют одну сессию: выберите только один.';}
 finally{lockUI(false);}
};
mountReauth(chrome.runtime,rows,$('check-reauth'),$('reauth-result'),{
 isBusy:()=>running,getSelectionState:()=>`${reauthGeneration}:${$('account-consent').checked}`,
 onAccountSelectionChange:()=>{$('account-consent').checked=false;}
});
const invalidateReauth=(_changes,area)=>{if(area==='local')reauthGeneration++;};
chrome.storage.onChanged?.addListener(invalidateReauth);
window.addEventListener('pagehide',()=>{controller?.abort();recorder?.dispose();chrome.storage.onChanged?.removeListener(invalidateReauth);});
try{
 const saved=(await chrome.storage.local.get(PREF))[PREF];
 if(saved)for(const p of restorePreferences(saved)){const row=rows.get(p.store);row.enabled.checked=true;row.scope.value=p.scope;row.context.value=p.context;}
}catch{$('summary').textContent='Сохранённые настройки не загружены. Выберите магазины заново.';}
if(chrome.extension.inIncognitoContext!==true)$('browser-warning').textContent='В обычном Chrome доступны каталоги Lamoda и WB из этой вкладки и обновление сессий через страницу подключений. Личные сессии в этой расширенной панели передаются только из инкогнито.';
await discover().catch(()=>{});
