/** Explicit one-store action; never writes saved connections or automatic intent. */
import {runConnections,requestedPermissions,loadConnections,connectionTargets,TEXT} from './oneclick.mjs';
import {loadAutoStatus} from './oneclick-auto.mjs';
import {STORES} from './stores.mjs';
import {captureWB} from './wb-auto.mjs';
import {jsonEqual} from './json-equal.mjs';
const ALLOWED=new Set(['lenta','lamoda','wildberries','aliexpress','lavka']);
export function selectedStore(href,ownURL){
 try{const u=new URL(href),own=new URL(ownURL);
  if(u.protocol!=='chrome-extension:'||u.protocol!==own.protocol||u.host!==own.host||u.pathname!==own.pathname||u.hash||u.username||u.password||
   [...u.searchParams.keys()].join(',')!=='store'||u.searchParams.getAll('store').length!==1||!ALLOWED.has(u.searchParams.get('store')))throw Error();
  return u.searchParams.get('store');
 }catch{throw Error('CONFIG_INVALID');}
}
export function mountStoreRefresh(api,doc,{href=globalThis.location?.href,locks=globalThis.navigator?.locks,runOptions={}}={}){
 const start=doc.getElementById('start'),cancel=doc.getElementById('cancel'),message=doc.getElementById('message'),result=doc.getElementById('result');
 let running=false,controller=null,store=null;
 try{store=selectedStore(href,api.runtime.getURL('store-refresh.html'));if(api.extension?.inIncognitoContext!==false)throw Error('PROFILE_REQUIRED');}
 catch{start.disabled=true;message.textContent='Откройте отдельное обновление магазина в обычном профиле Chrome.';return {start:async()=>false};}
 const title=STORES[store].title;
 doc.title=`ResiCart — ${title}`;
 doc.getElementById('store-heading').textContent=`Обновить отдельно: ${title}`;
 doc.getElementById('store-description').textContent=store==='lavka'?
  'Обновляются только сохранённые подключения Лавки из текущего профиля Chrome, с выбранным согласием и отдельными результатами аккаунта и каталога.':
  `Передаётся только каталог ${title} в контекст home из текущего обычного профиля Chrome. Личные аккаунты и SSO не запрашиваются.`;
 start.textContent=`Обновить: ${title}`;
 const job={store,scope:'catalog',context:'home',accountConsent:false,ssoConsent:false};
 const busy=async()=>['STARTING','RUNNING'].includes((await loadAutoStatus(api.storage.local)).code);
 const render=()=>{start.disabled=running;cancel.disabled=!running;};
 async function run(){
  if(running)return false;
  if(!locks?.request){message.textContent='Блокировка общей очереди недоступна; обновление не начато.';return false;}
  running=true;controller=new AbortController();render();result.textContent='';
  try{
   const selected=store==='lavka'?(await loadConnections(api.storage.local)).find(r=>r.store===store):job;
   if(!selected)throw Error('CONNECTIONS_INVALID');
   const targets=connectionTargets(selected);
   const validateDispatch=async()=>{
    if(store==='lavka'&&!jsonEqual(selected,(await loadConnections(api.storage.local)).find(r=>r.store===store)))throw Error('CANCELLED');
   };
   // Saved Lavka consent uses pregranted access; no permission prompt after the storage await.
   const granted=store==='lavka'?await api.permissions.contains(requestedPermissions([selected])):
    await api.permissions.request(requestedPermissions([selected]));
   if(!granted){message.textContent=`Разрешите доступ к ${title} в настройках подключений, затем повторите отдельное обновление.`;return false;}
   if(await busy()){message.textContent='Выполняется автоматическая очередь; дождитесь её завершения.';return false;}
   return await locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
    if(!lock||await busy()){message.textContent='В другом окне выполняется обновление; дождитесь его завершения.';return false;}
    if(store==='lavka'&&!jsonEqual(selected,(await loadConnections(api.storage.local)).find(r=>r.store===store)))throw Error('CONFIG_CHANGED');
    if(controller.signal.aborted)return false;
    const window=await api.windows.getCurrent();
    if(window?.incognito!==false||!Number.isInteger(window.id))throw Error('PROFILE_REQUIRED');
    message.textContent=`Обновляю подключения: ${title}. Расписание других магазинов сохраняется.`;
    const rows=await runConnections(api,[selected],{...runOptions,windowId:window.id,browserSource:'profile',signal:controller.signal,
     ...(store==='wildberries'?{wbCapture:runOptions.wbCapture??captureWB}:{}),
     resume:false,retryUncertain:false,automatic:false,preserveUnselected:true,validateDispatch,
     onUpdate:row=>{result.textContent=TEXT[row.code]?.[0]??'Обновление выполняется.';}});
    const selectedRows=targets.map(target=>rows.find(r=>r.store===target.store&&r.scope===target.scope&&r.context===target.context));
    const imported=selectedRows.every(row=>row?.code==='IMPORTED_UNVERIFIED'&&row.imported===true);
    message.textContent=imported?`${title}: сессия передана. Сохранённое расписание не изменено.`:
     selectedRows.some(row=>row?.imported===null)?'Исход передачи неизвестен. Повтор заблокирован; проверьте существующую квитанцию.':`Обновление остановлено: ${title}. Подробности — в журнале диагностики.`;
    return imported;
   });
  }catch(error){message.textContent=TEXT[error?.message]?.[0]??'Обновление остановлено. Проверьте диагностику перед повтором.';return false;}
  finally{running=false;controller=null;render();}
 }
 start.onclick=()=>run();
 cancel.onclick=()=>{controller?.abort();message.textContent='Останавливаю очередь. Уже начатая передача может завершиться; её исход будет сохранён.';};
 globalThis.addEventListener?.('pagehide',()=>controller?.abort(),{once:true});
 return {start:run};
}
if(typeof document!=='undefined'&&typeof chrome!=='undefined')mountStoreRefresh(chrome,document);
