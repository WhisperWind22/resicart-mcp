import {captureLentaCatalog} from './lenta-auto.mjs';
import {sendLentaCatalog,readLentaCatalogReceipt,validLentaQuery} from './lenta-catalog.mjs';
import {loadAutoStatus} from './oneclick-auto.mjs';
import {recordDiagnostic} from './oneclick-diagnostics.mjs';
import {jsonEqual} from './json-equal.mjs';
export const LENTA_PENDING='localcart.lenta.catalog.pending.v1';
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const validPending=p=>!!p&&Object.keys(p).sort().join(',')==='capture_id,captured_at,query,request_id,version'&&p.version===1&&typeof p.capture_id==='string'&&typeof p.request_id==='string'&&UUID.test(p.capture_id)&&UUID.test(p.request_id)&&typeof p.captured_at==='number'&&Number.isFinite(p.captured_at)&&p.captured_at>=0&&validLentaQuery(p.query);
export async function mountLentaCatalog(api,doc,{locks=globalThis.navigator?.locks,capture=captureLentaCatalog,send=sendLentaCatalog,read=readLentaCatalogReceipt}={}){
 const el=id=>doc.getElementById(id),out=el('message');let pending=null,invalid=false,running=false,controller=null;
 const render=()=>{el('capture').disabled=running||!!pending||invalid;el('receipt').disabled=running||!pending||invalid;el('cancel').disabled=!running;el('list').disabled=running;el('tab').disabled=running||!!pending||invalid;el('query').disabled=running||!!pending||invalid;};
 const log=(code,imported)=>recordDiagnostic(api.storage.local,{store:'lenta',scope:'catalog',browser_source:'profile',code,imported,request_id:pending?.request_id}).catch(()=>{});
 const busy=async()=>['STARTING','RUNNING'].includes((await loadAutoStatus(api.storage.local)).code);
 const home=t=>{try{return t.incognito===false&&new URL(t.url).href==='https://lenta.com/';}catch{return false;}};
 async function refresh(){
  const window=await api.windows.getCurrent();if(api.extension?.inIncognitoContext!==false||window?.incognito!==false)throw Error('PROFILE_REQUIRED');
  const tabs=await api.tabs.query({windowId:window.id,url:'https://lenta.com/*'});el('tab').replaceChildren();
  for(const tab of tabs.filter(home)){const option=doc.createElement('option');option.value=String(tab.id);option.textContent='Лента — главная';el('tab').append(option);}
  if(!el('tab').options.length){const option=doc.createElement('option');option.value='';option.textContent='Откройте https://lenta.com/ в этом окне';el('tab').append(option);}
 }
 const message=code=>({PROFILE_REQUIRED:'Нужен обычный профиль Chrome.',TAB_CHANGED:'Вкладка изменилась. Откройте главную Ленты в этом окне.',LENTA_HTTP_BLOCKED:'Лента отказала или требует проверку. Передача остановлена.',LENTA_CAPTURE_TIMEOUT:'Свежий ответ поиска не получен. Передачи не было.',LENTA_DEBUGGER_UNAVAILABLE:'Закройте DevTools вкладки Ленты перед захватом.',LENTA_RESPONSE_INVALID:'Формат ответа не подтверждён. Передачи не было.',LENTA_SEARCH_INPUT_UNAVAILABLE:'Обычный поиск Ленты недоступен.',CANCELLED:'Захват остановлен.'})[code]??'Действие остановлено. Проверьте диагностику.';
 try{const stored=(await api.storage.local.get(LENTA_PENDING))[LENTA_PENDING];if(stored!==undefined){if(validPending(stored)){pending=stored;el('query').value=stored.query;}else invalid=true;}}catch{invalid=true;}
 async function start(){
  if(running||pending||invalid||!locks?.request)return false;running=true;controller=new AbortController();render();
  try{
   if(!await api.permissions.request({permissions:['scripting'],origins:['https://lenta.com/*']})){out.textContent='Доступ к Ленте не получен.';return false;}
   if(await busy()){out.textContent='Дождитесь автоматической очереди.';return false;}
   if(!el('tab').value){await refresh();out.textContent='Выберите главную вкладку Ленты и нажмите «Передать товары».';return false;}
   return await locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
    let dispatched=false;
    if(!lock||await busy()){out.textContent='В другом окне идёт обновление.';return false;}
    const prior=(await api.storage.local.get(LENTA_PENDING))[LENTA_PENDING];if(prior!==undefined){if(validPending(prior))pending=prior;else invalid=true;out.textContent='Сначала проверьте существующую квитанцию.';return false;}
    if(!/^[0-9]+$/.test(el('tab').value))throw Error('TAB_CHANGED');
    const query=el('query').value.trim();if(!validLentaQuery(query))throw Error('LENTA_RESPONSE_INVALID');
    if(controller.signal.aborted)throw Error('CANCELLED');
    out.textContent=`Ожидаю свежий обычный поиск «${query}».`;await log('CAPTURING',false);
    const snapshot=await capture(api,Number(el('tab').value),{signal:controller.signal,query});if(controller.signal.aborted)throw Error('CANCELLED');
    if(snapshot.query!==query)throw Error('LENTA_RESPONSE_INVALID');
    pending={version:1,capture_id:snapshot.capture_id,captured_at:snapshot.captured_at,query,request_id:crypto.randomUUID()};await api.storage.local.set({[LENTA_PENDING]:pending});
    if(!jsonEqual((await api.storage.local.get(LENTA_PENDING))[LENTA_PENDING],pending))throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');
    out.textContent='Передаю только товары каталога.';await log('SENDING',null);
    if(controller.signal.aborted){
     // No Native call has started. Only this exact owned record may be removed.
     if(!dispatched&&jsonEqual((await api.storage.local.get(LENTA_PENDING))[LENTA_PENDING],pending)){
      await api.storage.local.remove(LENTA_PENDING);pending=null;
     }
     throw Error('CANCELLED');
    }
    dispatched=true;const receipt=await send(api,snapshot,pending.request_id);
    if(!jsonEqual((await api.storage.local.get(LENTA_PENDING))[LENTA_PENDING],pending))throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');
    await log('IMPORTED_UNVERIFIED',true);await api.storage.local.remove(LENTA_PENDING);pending=null;
    out.textContent=`Принято товаров: ${receipt.items}. Снимок: ${receipt.capture_id}. Запрос: ${query}; срок — 10 минут от исходного ответа.`;return true;
   });
  }catch(e){await log(pending?'UNKNOWN_RESULT':'FAILED',pending?null:false);out.textContent=pending?'Исход импорта неизвестен. Не повторяйте передачу; проверьте квитанцию.':message(e?.message);return false;}
  finally{running=false;controller=null;render();}
 }
 async function reconcile(){
  if(running||!pending||invalid||!locks?.request)return false;running=true;render();
  try{return await locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
   if(!lock){out.textContent='Дождитесь другой очереди.';return false;}
   const stored=(await api.storage.local.get(LENTA_PENDING))[LENTA_PENDING];if(!validPending(stored))throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');pending=stored;
   const receipt=await read(api,pending);if(!jsonEqual((await api.storage.local.get(LENTA_PENDING))[LENTA_PENDING],pending))throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');
   const query=pending.query;await api.storage.local.remove(LENTA_PENDING);pending=null;out.textContent=`Квитанция подтверждена: ${receipt.items} товаров, запрос «${query}». Срок не продлевался.`;return true;
  });}catch{out.textContent='Квитанция не подтверждена. Импорт не повторяется.';return false;}finally{running=false;render();}
 }
 el('capture').onclick=()=>start();el('receipt').onclick=()=>reconcile();el('cancel').onclick=()=>controller?.abort();el('list').onclick=()=>refresh().catch(()=>{out.textContent='Не удалось прочитать вкладки.';});
 globalThis.addEventListener?.('pagehide',()=>controller?.abort(),{once:true});
 out.textContent=invalid?'Журнал не подтверждён; передача заблокирована.':pending?'Сначала проверьте квитанцию незавершённой передачи.':'Выберите главную вкладку Ленты.';
 try{await refresh();}catch{invalid=true;out.textContent='Не удалось проверить обычное окно Chrome.';}render();return {start,reconcile};
}
if(typeof document!=='undefined'&&typeof chrome!=='undefined')void mountLentaCatalog(chrome,document);
