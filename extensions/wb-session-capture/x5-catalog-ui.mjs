import {createX5Catalog,x5Profile} from './x5-catalog.mjs';
import {loadAutoStatus} from './oneclick-auto.mjs';
import {recordDiagnostic} from './oneclick-diagnostics.mjs';
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function validPending(v){return !!v&&Object.keys(v).sort().join(',')==='capture_id,captured_at,request_id,version'&&v.version===1&&UUID.test(v.capture_id)&&UUID.test(v.request_id)&&typeof v.captured_at==='number'&&Number.isFinite(v.captured_at)&&v.captured_at>=0;}
export async function mountX5Catalog(store,api,doc,options={}){
 const profile=x5Profile(store),catalog=createX5Catalog(store),PENDING='localcart.'+store+'.catalog.pending.v1',error=value=>profile.prefix+'_'+value;
 const {locks=globalThis.navigator?.locks,capture=catalog.capture,send=catalog.send,read=catalog.readReceipt}=options;
 const el=id=>doc.getElementById(id),out=el('message');let running=false,pending=null,invalid=false,controller=null,run_id=null;
 const codes=new Set([error('CAPTURE_TIMEOUT'),error('HTTP_BLOCKED'),error('DEBUGGER_UNAVAILABLE'),error('RESPONSE_INVALID'),error('CAPTURE_INVALID'),'BROWSER_CATALOG_RECEIPT_UNCONFIRMED','CANCELLED','TAB_CHANGED','PROFILE_REQUIRED']);
 const log=async(code,imported,request_id,error_code)=>{try{await recordDiagnostic(api.storage.local,{store,scope:'catalog',browser_source:'profile',code,imported,run_id,request_id,error_code});}catch{}};
 function render(){el('capture').disabled=running||!!pending||invalid;el('cancel').disabled=!running;el('list').disabled=running;el('tab').disabled=running;el('receipt').disabled=running||!pending||invalid;}
 function text(code){return ({TAB_CHANGED:`Вкладка изменилась: откройте результаты поиска ${profile.genitive} в этом же окне.`,PROFILE_REQUIRED:'Используйте обычный профиль Chrome.',[error('CAPTURE_TIMEOUT')]:'Свежий ответ поиска не получен. Передачи на сервер не было.',[error('HTTP_BLOCKED')]:'Магазин отказал в запросе или показывает проверку. Передача остановлена.',[error('DEBUGGER_UNAVAILABLE')]:'Отладчик вкладки недоступен. Закройте DevTools этой вкладки перед новым захватом.',[error('RESPONSE_INVALID')]:'Ответ каталога не соответствует наблюдённому формату. Передача остановлена.',CANCELLED:'Обновление остановлено.',SESSION_SYNC_OUTCOME_UNKNOWN:'Исход импорта неизвестен. Новый импорт заблокирован; проверьте квитанцию.',BROWSER_CATALOG_RECEIPT_UNCONFIRMED:'Квитанция не подтверждена. Импорт не повторяется.'})[code]??'Действие остановлено. Подробности результата не подтверждены.';}
 async function refresh(){
  const window=await api.windows.getCurrent();if(api.extension?.inIncognitoContext!==false||window?.incognito!==false){invalid=true;out.textContent=text('PROFILE_REQUIRED');render();return;}
  const tabs=await api.tabs.query({windowId:window.id,url:profile.origins.map(origin=>origin+profile.searchPath+'*')});el('tab').replaceChildren();
  for(const tab of tabs){let query;try{query=new URL(tab.url).searchParams.get('text');}catch{continue;}if(!catalog.page(tab,query))continue;
   const option=doc.createElement('option');option.value=String(tab.id);option.textContent=query;el('tab').append(option);
  }
  if(!el('tab').options.length){const option=doc.createElement('option');option.value='';option.textContent=`Откройте поиск ${profile.genitive} в этом окне`;el('tab').append(option);}
 }
 try{const v=(await api.storage.local.get(PENDING))[PENDING];if(v!==undefined){if(validPending(v))pending=v;else invalid=true;}}
 catch{invalid=true;}
 out.textContent=invalid?'Журнал передачи не удалось проверить. Импорт остановлен.':pending?'Есть передача без подтверждённого исхода. Сначала проверьте её квитанцию.':'Выберите вкладку и нажмите «Передать товары».';
 const busy=async()=>['STARTING','RUNNING'].includes((await loadAutoStatus(api.storage.local)).code);
 async function start(){
  if(running||pending||invalid)return false;
  if(!locks?.request){out.textContent='Блокировка очереди недоступна.';return false;}
  running=true;controller=new AbortController();run_id=crypto.randomUUID();render();
  try{
   if(!await api.permissions.request({origins:profile.origins.map(origin=>origin+'/*')})){out.textContent=`Доступ к ${profile.dative} не получен.`;return false;}
   if(await busy()){out.textContent='Дождитесь автоматической очереди.';return false;}
   if(el('tab').value===''){await refresh();out.textContent='Доступ проверен. Выберите вкладку поиска и нажмите «Передать товары».';return false;}
   return await locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
    if(!lock||await busy()){out.textContent='В другом окне идёт обновление.';return false;}
    if(controller.signal.aborted)return false;
    // Re-read durable uncertainty inside the shared lock; never supersede a foreign panel.
    const prior=(await api.storage.local.get(PENDING))[PENDING];if(prior!==undefined){if(validPending(prior))pending=prior;else invalid=true;out.textContent='Сначала проверьте существующую передачу.';return false;}
    const id=el('tab').value;if(!/^[0-9]+$/.test(id))throw Error('TAB_CHANGED');const tab=await api.tabs.get(Number(id)),query=new URL(tab.url).searchParams.get('text');
    out.textContent=`Подключаю наблюдение к вкладке ${profile.genitive}.`;
    await log('CAPTURING',false);
    const snapshot=await capture(api,Number(id),query,{signal:controller.signal,onReady:()=>{out.textContent=`Наблюдение включено на 45 секунд. Перейдите в выбранную вкладку ${profile.genitive} и повторите ту же поисковую фразу в обычном поле поиска. Страницу не перезагружайте.`;}});if(controller.signal.aborted)throw Error('CANCELLED');
    pending={version:1,capture_id:snapshot.capture_id,captured_at:snapshot.captured_at,request_id:crypto.randomUUID()};
    await api.storage.local.set({[PENDING]:pending});out.textContent='Передаю снимок каталога.';
    await log('SENDING',null,pending.request_id);
    const receipt=await send(api,snapshot,pending.request_id);
    await log('IMPORTED_UNVERIFIED',true,pending.request_id);
    await api.storage.local.remove(PENDING);pending=null;
    out.textContent=`Принято товаров: ${receipt.items}.${snapshot.source_items>receipt.items?' Выдача усечена: в исходном ответе '+snapshot.source_items+' товаров.':''} Код снимка: ${receipt.capture_id}. Исходный срок действия — 10 минут. Запрос: ${query}.`;return true;
   });
  }catch(e){await log(pending?'UNKNOWN_RESULT':codes.has(e?.message)?e.message:'FAILED',pending?null:false,pending?.request_id,pending?'SESSION_SYNC_OUTCOME_UNKNOWN':undefined);out.textContent=text(pending?'SESSION_SYNC_OUTCOME_UNKNOWN':e?.message);return false;}
  finally{running=false;controller=null;render();}
 }
 async function reconcile(){
  if(running||!pending||invalid||!locks?.request)return false;running=true;run_id=crypto.randomUUID();render();
  try{return await locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
   if(!lock){out.textContent='Дождитесь другой очереди.';return false;}
   const stored=(await api.storage.local.get(PENDING))[PENDING];if(!validPending(stored)){invalid=true;throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');}pending=stored;
   const r=await read(api,pending);const current=(await api.storage.local.get(PENDING))[PENDING];if(JSON.stringify(current)!==JSON.stringify(pending))throw Error('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');await log('IMPORTED_UNVERIFIED',true,pending.request_id);await api.storage.local.remove(PENDING);pending=null;out.textContent=`Квитанция подтверждена. Снимок: ${r.capture_id}; товаров: ${r.items}. Срок не продлевался.`;return true;
  });}catch(e){await log('BROWSER_CATALOG_RECEIPT_UNCONFIRMED',false,pending?.request_id);out.textContent=text('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');return false;}finally{running=false;render();}
 }
 el('capture').onclick=()=>start();el('receipt').onclick=()=>reconcile();el('cancel').onclick=()=>controller?.abort();el('list').onclick=()=>refresh().catch(()=>{out.textContent='Не удалось прочитать вкладки.';});
 globalThis.addEventListener?.('pagehide',()=>controller?.abort(),{once:true});try{await refresh();}catch{invalid=true;out.textContent='Не удалось проверить окно и вкладки. Передача остановлена.';}render();return {start,reconcile};
}
