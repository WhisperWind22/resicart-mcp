import {requestedPermissions} from './oneclick.mjs';
import {STORES} from './stores.mjs';
import {AUTO_KEY,AUTO_STATUS,loadAutoRefresh,loadAutoStatus,loadAutoPausedTargets,setAutoRefresh} from './oneclick-auto.mjs';

const REASONS={
 NEEDS_USER:'нужен вход или CAPTCHA',
 PERMISSION_DENIED:'нет доступа к выбранным магазинам',
 INCOGNITO_REQUIRED:'разрешите расширение в режиме инкогнито',
 PROFILE_REQUIRED:'проверьте выбранный профиль Chrome',
 UNKNOWN_RESULT:'проверьте неподтверждённый импорт на MCP',
 IMPORTED_NOT_READY:'проверьте записанную сессию на MCP',
 IMPORT_REJECTED:'MCP отклонил импорт',
 CONFIG_CHANGED:'изменились магазины или источник сессии',
 CONFIG_INVALID:'проверьте сохранённые настройки',
 CONNECTIONS_INVALID:'проверьте сохранённые магазины',
 BROWSER_SOURCE_INVALID:'выберите источник сессии',
 JOURNAL_INVALID:'проверьте историю импортов',
 JOURNAL_FULL:'проверьте незавершённые импорты',
 INTERRUPTED:'предыдущий запуск прерван; проверьте его результат',
 CANCELLED:'обновление остановлено',
 LEGACY_AUTO_ENABLED:'выключите прежнее автообновление отдельного магазина',
 TAB_TIMEOUT:'страница магазина не загрузилась',
 COOKIES_MISSING_OR_TOO_MANY:'войдите в магазин в выбранном режиме браузера',
 WB_HTTP_BLOCKED:'Wildberries отклонил запрос',
 WB_CAPTURE_TIMEOUT:'Wildberries не выдал новый запрос',
 WB_HEADERS_NOT_EXPOSED:'Wildberries не передал данные сессии',
 WB_DEBUGGER_UNAVAILABLE:'проверьте разрешения для Wildberries',
 TAB_CHANGED:'вкладка магазина изменилась',
 SHARED_SOURCE_CHANGED:'обновите личную сессию и каталог вместе',
 COURIER_ADDRESS_UNVERIFIED:'проверьте адрес доставки Ozon',
 FAILED:'не удалось обновить сессии',
};
const selected=(config,status)=>config.enabled===true||config.generation!=null&&status?.generation===config.generation&&Object.hasOwn(REASONS,status.code);

export function autoStatusText(config,status,paused=[]){
 const names=Array.isArray(paused)?paused.filter(id=>Object.hasOwn(STORES,id)).map(id=>STORES[id].title):[];
 const partial=names.length?`Приостановлено подключений: ${names.length} (${names.join(', ')}). Остальные подключения продолжат обновляться. `:'';
 if(Object.hasOwn(REASONS,status?.code))return 'Автообновление приостановлено: '+REASONS[status.code]+'. После проверки снимите и поставьте галочку заново.';
 if(!config?.enabled)return 'Выключено. При включении первый запуск — через 30 минут.';
 if(['STARTING','RUNNING'].includes(status?.code))return partial+'Идёт автоматическое обновление. Галочку можно снять, чтобы остановить очередь.';
 const nextAt=config?.nextAt??status?.nextAt;
 const time=Number.isFinite(nextAt)?new Date(nextAt).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}):null;
 const prefix=status?.code==='DEGRADED'?'Каталог Wildberries не обновлён: изменилось назначение доставки. Автообновление продолжится по обычному расписанию. ':status?.code==='RETRY_SCHEDULED'?'Не все страницы загрузились. Автообновление включено; повтор по расписанию. ':['BUSY','SKIPPED_BUSY'].includes(status?.code)?'Предыдущий запуск пропущен: уже выполнялось другое действие. ':'';
 return partial+prefix+(time?'Следующее обновление: '+time+'.':'Обновление каждые 30 минут при открытом Chrome.');
}

export async function mountAutoRefresh(api,doc,{getJobs,getBrowserSource,isRunning=()=>false}={}){
 const checkbox=doc.getElementById('auto-refresh'),out=doc.getElementById('auto-status');
 if(!checkbox||!out)return {render(){},refresh:async()=>{},disable:async()=>{}};
 let config={enabled:false},status=null,paused=[],changing=false,revision=0,lastError=null;
 function render(){
  if(changing){checkbox.disabled=true;return;}
  checkbox.checked=selected(config,status);
  checkbox.disabled=false; // Setting a future schedule does not start another import.
  out.textContent=lastError??autoStatusText(config,status,paused);
 }
 async function refresh(){
  const own=++revision;
  try{
   const values=await Promise.all([loadAutoRefresh(api.storage.local),loadAutoStatus(api.storage.local),loadAutoPausedTargets(api.storage.local)]);
   if(own!==revision)return;
   [config,status,paused]=values;render();
  }catch{
   if(own!==revision)return;
   config={enabled:false};status=null;paused=[];render();
   if(!changing)out.textContent='Не удалось прочитать расписание. Выключите и включите автообновление заново.';
  }
 }
 async function disable(){
  let owned=true;
  try{owned=selected(await loadAutoRefresh(api.storage.local),await loadAutoStatus(api.storage.local));}catch{/* Saving new selections can also turn off an invalid old schedule. */}
  if(owned)await setAutoRefresh(api,false);
  await refresh();
 }
 checkbox.onchange=async()=>{
  if(changing)return;
  const enabled=checkbox.checked;let errorText=null;
  changing=true;lastError=null;++revision;checkbox.disabled=true;
  out.textContent='Сохраняю расписание…';
  try{
   const jobs=getJobs(),browserSource=getBrowserSource();
   if(enabled){
    if(!jobs.length)throw Error('Сначала выберите и сохраните магазины.');
    if(!['profile','incognito'].includes(browserSource))throw Error('Сначала выберите источник сессии.');
    // Called directly from the checkbox gesture, before unrelated asynchronous work.
    if(!await api.permissions.request(requestedPermissions(jobs)))throw Error('Разрешение не получено. Автообновление не включено.');
    if(browserSource==='incognito'&&!await new Promise(resolve=>api.extension.isAllowedIncognitoAccess(resolve)))
     throw Error('Один раз разрешите ResiCart в режиме инкогнито в настройках Chrome.');
   }
   await setAutoRefresh(api,enabled,{jobs,browserSource});await refresh();
  }catch(error){
   await refresh();
   const allowed=['Дождитесь завершения текущего обновления.','Сначала выберите и сохраните магазины.','Сначала выберите источник сессии.',
    'Разрешение не получено. Автообновление не включено.','Один раз разрешите ResiCart в режиме инкогнито в настройках Chrome.'];
   errorText=allowed.includes(error?.message)?error.message:Object.hasOwn(REASONS,error?.message)?
    autoStatusText({enabled:false},{code:error.message}):'Не удалось сохранить расписание. Проверьте подключения и повторите.';
  }finally{changing=false;lastError=errorText;render();}
 };
 api.storage.onChanged?.addListener((changes,area)=>{
  if(area==='local'&&(Object.hasOwn(changes,AUTO_KEY)||Object.keys(changes).some(key=>key.startsWith(AUTO_STATUS+'.'))))return refresh();
 });
 await refresh();return {render,refresh,disable};
}

/** Close only our own successful runner, retaining the last private cookie store. */
export async function closeAutomaticDashboard(api,browserSource){
 try{
  const current=await api.tabs.getCurrent(),incognito=browserSource==='incognito';
  if(!Number.isInteger(current?.id)||current.incognito!==incognito)return;
  if(incognito){
   const windows=await api.windows.getAll({populate:true,windowTypes:['normal']});
   if(!windows.some(w=>w.incognito===true&&w.tabs?.some(t=>t.id!==current.id)))return;
  }
  await api.tabs.remove(current.id);
 }catch{/* A retained dashboard is safer than closing an unverified browser context. */}
}
