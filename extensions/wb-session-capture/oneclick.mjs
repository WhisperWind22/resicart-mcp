import {captureLentaSession} from './lenta-auto.mjs';
/** One queue for manual and explicitly enabled scheduled refreshes. No purchases or credentials in storage. */
import {STORES, permissions, collect, send, matches,validateBrowserSource} from './stores.mjs';
export {validateBrowserSource} from './stores.mjs';
import {NativeImportError} from './native-bridge.mjs';
import {recordDiagnostic,safeDiagnosticCode} from './oneclick-diagnostics.mjs';
import {recordTimerEvent} from './timer-diagnostics.mjs';
import {observeLegacy,legacyAcknowledgements} from './oneclick-legacy.mjs';
export const CONNECTIONS='localcart.connections.v1';
export const JOURNAL='localcart.oneclick.results.v1';
export const MAX_JOURNAL_ROWS=100;
const ACCOUNTS=new Set(['ozon','wildberries','lavka','lamoda']);
const LABEL=/^[a-z0-9][a-z0-9_-]{0,31}$/;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const UNCERTAIN=new Set(['UNKNOWN_RESULT','IMPORTED_NOT_READY']);
const STALE_SEND_MS=120000; // Longer than the 55s browser/native wait; not proof of remote completion.
export const TEXT=Object.freeze({
 OPENING:['Открываю магазин','Вкладки открываются по очереди.'],
 CHECKING:['Проверяю страницу','Пароли и коды расширение не вводит.'],
 CAPTURING:['Обновляю доступ','Для Wildberries Chrome временно покажет уведомление об отладке.'],
 SENDING:['Передаю на MCP','Сессия отправляется только на ваш настроенный хост.'],
 IMPORTED_UNVERIFIED:['Сессия передана','Доступ магазина и адрес доставки проверяются отдельным запросом MCP.'],
 LENTA_SEARCH_INPUT_UNAVAILABLE:['Не найдено поле поиска Ленты','Откройте каталог и повторите обновление.'],
 LENTA_CAPTURE_TIMEOUT:['Не удалось подтвердить новый запрос каталога Ленты','Обновление остановлено; повторите явно после проверки страницы.'],
 LENTA_HEADERS_NOT_EXPOSED:['Лента не передала данные сессии','Нужен свежий запрос каталога из выбранной вкладки.'],
 LENTA_HTTP_BLOCKED:['Лента отклонила запрос','Проверьте страницу магазина; автоматического обхода нет.'],
 LENTA_DEBUGGER_UNAVAILABLE:['Не удалось наблюдать каталог Ленты','Проверьте разрешение Chrome и закройте DevTools этой вкладки.'],
 LENTA_RESPONSE_INVALID:['Лента вернула неподтверждённый каталог','Данные сессии не переданы.'],
 NEEDS_USER:['Нужен вход или CAPTCHA','Откройте проверку, завершите её и нажмите «Продолжить». Остальные магазины уже обрабатываются.'],
 TAB_TIMEOUT:['Страница не загрузилась','Откройте магазин, проверьте соединение и продолжите.'],
 WB_HTTP_BLOCKED:['Wildberries отклонил запрос','403/498 не доказывает истечение токена. Проверьте страницу; бесконечных повторов нет.'],
 WB_CAPTURE_TIMEOUT:['WB не выдал новый запрос','Откройте вкладку и проверьте каталог. Успешная сессия не заменена пустым снимком.'],
 WB_HEADERS_NOT_EXPOSED:['WB не передал нужные данные','Нельзя подставлять токен или заголовки из другого запроса.'],
 WB_DEBUGGER_UNAVAILABLE:['Chrome не разрешил подключение к WB','Закройте DevTools этой вкладки и проверьте разрешения расширения.'],
 TAB_CHANGED:['Вкладка изменилась','Передача остановлена, чтобы не смешать магазины или аккаунты.'],
 COOKIES_MISSING_OR_TOO_MANY:['Нет подходящей сессии','Войдите в магазин в окне выбранного источника сессии.'],
 PERMISSION_DENIED:['Нет разрешения','Откройте настройки подключений и разрешите выбранные магазины.'],
 INCOGNITO_REQUIRED:['Нужно приватное окно','Разрешите ResiCart в режиме инкогнито один раз в настройках Chrome.'],
 PROFILE_REQUIRED:['Нужно обычное окно','Откройте ResiCart в текущем профиле Chrome или выберите источник «Инкогнито».'],
 BROWSER_SOURCE_INVALID:['Не выбран источник сессии','Выберите текущий профиль или инкогнито и сохраните настройки.'],
 SHARED_SOURCE_CHANGED:['Нужно обновить обе сессии','Выбран другой источник браузера. Верните прежний источник и нажмите «Продолжить» или запустите обычное обновление, чтобы передать личную сессию и каталог вместе.'],
 JOURNAL_INVALID:['История импортов повреждена','Проверьте результаты на MCP перед повтором. История не очищается автоматически.'],
 JOURNAL_FULL:['Журнал импортов заполнен','Проверьте незавершённые передачи на MCP и подтвердите результат в настройках соответствующих подключений.'],
 UNKNOWN_RESULT:['MCP не подтвердил результат','Файл мог быть принят. Нажмите «Обновить» или «Продолжить», чтобы передать свежую сессию.'],
 IMPORT_REJECTED:['MCP отклонил импорт','Снимок не записан. Проверьте код ошибки и настройки; затем можно явно продолжить.'],
 IMPORTED_NOT_READY:['Сессия записана, но не готова','Импортёр подтвердил запись, но проверка не прошла. Можно обновить свежую сессию ещё раз.'],
 CANCELLED:['Пропущено','Уже переданные сессии не отменяются.'],
 FAILED:['Не удалось обновить','Прежняя сессия не объявляется новой. Подробности — в диагностике.'],
 COURIER_ADDRESS_UNVERIFIED:['Нужно проверить адрес Ozon','Это не CAPTCHA. Выберите доставку на сайте и проверьте адрес через MCP.']
});
export const canResume=code=>['UNKNOWN_RESULT','IMPORTED_NOT_READY','NEEDS_USER','TAB_TIMEOUT','WB_HTTP_BLOCKED','WB_CAPTURE_TIMEOUT','WB_HEADERS_NOT_EXPOSED','WB_DEBUGGER_UNAVAILABLE','TAB_CHANGED','COOKIES_MISSING_OR_TOO_MANY','SHARED_SOURCE_CHANGED','IMPORT_REJECTED','FAILED','CANCELLED','LENTA_SEARCH_INPUT_UNAVAILABLE','LENTA_CAPTURE_TIMEOUT','LENTA_HEADERS_NOT_EXPOSED','LENTA_HTTP_BLOCKED','LENTA_DEBUGGER_UNAVAILABLE','LENTA_RESPONSE_INVALID'].includes(code);
export function connections(value){
 if(!Array.isArray(value)||value.length>13)throw Error('CONNECTIONS_INVALID');
 const seen=new Set();
 return value.map(r=>{
  if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!['store','scope','context','accountConsent','ssoConsent','sharedSession','catalogContext'].includes(k))||
   !Object.hasOwn(STORES,r.store)||!['catalog','account'].includes(r.scope)||typeof r.context!=='string'||!LABEL.test(r.context)||
   typeof r.accountConsent!=='boolean'||typeof r.ssoConsent!=='boolean'||
   ('sharedSession'in r&&typeof r.sharedSession!=='boolean')||
   ('catalogContext'in r&&(!r.sharedSession||typeof r.catalogContext!=='string'||!LABEL.test(r.catalogContext))))throw Error('CONNECTIONS_INVALID');
  if(r.accountConsent!==(r.scope==='account')||r.scope==='account'&&!ACCOUNTS.has(r.store)||
   r.ssoConsent&&(r.store!=='lavka'||r.scope!=='account')||r.sharedSession&&r.scope!=='account')throw Error('CONSENT_REQUIRED');
  const connection={...r,...(r.sharedSession?{catalogContext:r.catalogContext??'home'}:{})};
  if(seen.has(r.store))throw Error('DUPLICATE_CONNECTION');
  for(const target of connectionTargets(connection)){
   const key=keyOf(target);
   if(seen.has(key))throw Error('DUPLICATE_CONNECTION');
   seen.add(key);
   if(['ozon','ozon_fresh'].includes(target.store)&&target.scope==='catalog'&&target.context!=='home')throw Error('OZON_ROOT_HOME_ONLY');
  }
  seen.add(r.store);
  return connection;
 });
}
export function connectionTargets({sharedSession,catalogContext,...job}){
 return sharedSession?[job,{store:job.store,scope:'catalog',context:catalogContext??'home',accountConsent:false,ssoConsent:false}]:[job];
}
export function requestedPermissions(jobs){
 const origins=new Set();
 for(const r of connections(jobs))for(const origin of permissions(r.store,r.ssoConsent).origins)origins.add(origin);
 return {permissions:['cookies','scripting'],origins:[...origins]};
}
export const keyOf=r=>`${r.store==='ozon_fresh'?'ozon':r.store}/${r.scope}/${r.context??r.context_id}`;
export async function loadConnections(storage){
 const data=(await storage.get(CONNECTIONS))[CONNECTIONS];
 if(!data)return [];
 if(data.version!==1||Object.keys(data).sort().join(',')!=='jobs,version')throw Error('CONNECTIONS_INVALID');
 return connections(data.jobs);
}
export function safeRow(r){
 const code=Object.hasOwn(TEXT,r.code)?r.code:'FAILED';
 const errorCode=safeDiagnosticCode(r.error_code);
 return {store:r.store,scope:r.scope,context:r.context,code,imported:r.imported===true?true:r.imported===null?null:false,
  browser_source:r.browser_source==='profile'?'profile':'incognito',
  ...(typeof r.run_id==='string'&&UUID.test(r.run_id)?{run_id:r.run_id}:{}),
  updated_at:Number.isFinite(r.updated_at)?r.updated_at:Date.now(),tabId:Number.isInteger(r.tabId)?r.tabId:null,
  reload_required:r.reload_required===true,live_verified:false,authenticated_verified:false,
  ...(errorCode?{error_code:errorCode}:{})};
}
async function readJournal(storage,{recover=true,preserveOtherThan=null}={}){
 const value=(await storage.get(JOURNAL))[JOURNAL];
 if(value===undefined)return [];
 if(!value||typeof value!=='object'||Array.isArray(value)||value.version!==1||Object.keys(value).sort().join(',')!=='rows,version'||!Array.isArray(value.rows))throw Error('JOURNAL_INVALID');
 if(value.rows.length>MAX_JOURNAL_ROWS)throw Error('JOURNAL_FULL');
 const seen=new Set();
 return value.rows.map(r=>{
  if(!r||typeof r!=='object'||Array.isArray(r)||!Object.hasOwn(STORES,r.store)||!['catalog','account'].includes(r.scope)||r.scope==='account'&&!ACCOUNTS.has(r.store)||typeof r.context!=='string'||!LABEL.test(r.context)||
   !Object.hasOwn(TEXT,r.code)||('imported'in r&&![true,false,null].includes(r.imported))||
   ('browser_source'in r&&!['profile','incognito'].includes(r.browser_source))||
   ('run_id'in r&&(typeof r.run_id!=='string'||!UUID.test(r.run_id)))||
   ('tabId'in r&&r.tabId!==null&&(!Number.isInteger(r.tabId)||r.tabId<0))||
   ('updated_at'in r&&(!Number.isFinite(r.updated_at)||r.updated_at<0)))throw Error('JOURNAL_INVALID');
  const imported=r.code==='UNKNOWN_RESULT'?null:['IMPORTED_UNVERIFIED','IMPORTED_NOT_READY'].includes(r.code);
  if('imported'in r&&r.imported!==imported)throw Error('JOURNAL_INVALID');
  const key=keyOf(r);if(seen.has(key))throw Error('JOURNAL_INVALID');seen.add(key);
  if(!recover&&preserveOtherThan&&!preserveOtherThan.has(key))return r;
  return safeRow({...r,imported,...(r.code==='SENDING'&&!('updated_at'in r)?{updated_at:0}:{}),...(recover&&r.code==='SENDING'?{code:'UNKNOWN_RESULT',imported:null}:
   recover&&['OPENING','CHECKING','CAPTURING'].includes(r.code)?{code:'CANCELLED',imported:false}:{})});
 });
}
export const loadJournal=storage=>readJournal(storage);
class JournalConflict extends Error{
 constructor(row){super('JOURNAL_OWNERSHIP_LOST');this.row=row;}
}
export function inspectPage(allowAliInteractive=false){
 // Serialized by chrome.scripting in an isolated world; no page-provided code.
 const visible=e=>Boolean(e&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0&&getComputedStyle(e).visibility!=='hidden');
 const challenge=/captcha|подозрительная активность|доступ ограничен|почти готово|проверка браузера|just a moment|access denied|verify you are human/i.test(document.title)||
  [...document.querySelectorAll('#__wbaas_captcha_container,#smart-captcha-container,[data-testid="captcha"],iframe[src*="/captcha/"]')].some(visible);
 const login=[...document.querySelectorAll('input[type="password"]')].some(visible)||
  /\/(?:login|signin|auth)(?:\/|$)/i.test(location.pathname)&&[...document.querySelectorAll('input[type="tel"],input[autocomplete="one-time-code"]')].some(visible);
 const aliCatalog=allowAliInteractive&&document.readyState==='interactive'&&
  [...document.querySelectorAll('a[href*="/item/0_"]')].some(e=>{
   if(!visible(e))return false;
   try{const u=new URL(e.href);return u.origin==='https://aliexpress.ru'&&!u.username&&!u.password&&!u.hash&&/^\/item\/0_\d+\.html$/.test(u.pathname);}catch{return false;}
  });
 return {challenge,login,ready:document.readyState==='complete'||aliCatalog};
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const aborted=signal=>{if(signal?.aborted)throw Error('CANCELLED');};
export async function waitPage(api,tabId,job,{signal,timeout=25000,sleep=delay,browserSource='incognito',windowId,retryNavigation=false}={}){
 const incognito=validateBrowserSource(browserSource)==='incognito';
 const until=Date.now()+timeout;
 while(Date.now()<until){
  aborted(signal);
  const tab=await api.tabs.get(tabId);
  if(tab.id!==tabId||tab.incognito!==incognito||windowId!==undefined&&tab.windowId!==windowId)throw Error('TAB_CHANGED');
  if(!matches(tab,job.store,{browserSource})){
   // A freshly created tab can briefly have no committed URL while its target
   // is still pending. Never inspect that document or accept a foreign target.
   const blank=tab.url===undefined||tab.url===null||tab.url===''||tab.url==='about:blank';
   const pending=typeof tab.pendingUrl==='string'&&tab.pendingUrl!=='';
   const pendingMatches=pending&&matches({...tab,url:tab.pendingUrl},job.store,{browserSource});
   if(tab.status==='loading'&&(blank&&(!pending||pendingMatches)||tab.url==='chrome://newtab/'&&pendingMatches)){
    await sleep(250);continue;
   }
   return 'NEEDS_USER'; // Never inspect/export a redirected SSO page.
  }
  if(job.store==='aliexpress'&&tab.pendingUrl){
   if(!matches({...tab,url:tab.pendingUrl},job.store,{browserSource}))return 'NEEDS_USER';
   await sleep(250);continue;
  }
  if(tab.status==='complete'){
   const results=await api.scripting.executeScript({target:{tabId},func:inspectPage});
   const current=await api.tabs.get(tabId);
   if(current.id!==tab.id||current.windowId!==tab.windowId||current.incognito!==incognito||current.url!==tab.url)throw Error('TAB_CHANGED');
   if(job.store==='aliexpress'&&current.pendingUrl)return matches({...current,url:current.pendingUrl},job.store,{browserSource})?'TAB_TIMEOUT':'NEEDS_USER';
   const p=results?.[0]?.result;
   if(!p||typeof p.challenge!=='boolean'||typeof p.login!=='boolean'||typeof p.ready!=='boolean')throw Error('FAILED');
   if(p.challenge||p.login)return 'NEEDS_USER';
   if(p.ready)return 'READY';
  }
  await sleep(250);
 }
 // AliExpress may finish rendering its catalog while image requests keep the
 // tab loading. Inspect the existing document before considering a reload.
 if(job.store==='aliexpress'){
  aborted(signal);
  const tab=await api.tabs.get(tabId);
  if(tab.id!==tabId||tab.incognito!==incognito||windowId!==undefined&&tab.windowId!==windowId)throw Error('TAB_CHANGED');
  if(!matches(tab,job.store,{browserSource}))return 'NEEDS_USER';
  if(tab.pendingUrl)return matches({...tab,url:tab.pendingUrl},job.store,{browserSource})?'TAB_TIMEOUT':'NEEDS_USER';
  let results;
  try{results=await bounded(api.scripting.executeScript({target:{tabId},func:inspectPage,args:[true],injectImmediately:true}),5000);}
  catch{aborted(signal);return 'TAB_TIMEOUT';}
  const current=await api.tabs.get(tabId),p=results?.[0]?.result;
  if(current.id!==tab.id||current.windowId!==tab.windowId||current.incognito!==incognito||current.url!==tab.url)throw Error('TAB_CHANGED');
  if(current.pendingUrl)return matches({...current,url:current.pendingUrl},job.store,{browserSource})?'TAB_TIMEOUT':'NEEDS_USER';
  if(!p||typeof p.challenge!=='boolean'||typeof p.login!=='boolean'||typeof p.ready!=='boolean')throw Error('FAILED');
  if(p.challenge||p.login)return 'NEEDS_USER';
  aborted(signal);
  if(p.ready)return 'READY';
  if(!retryNavigation||typeof api.tabs.reload!=='function')return 'TAB_TIMEOUT';
  aborted(signal);await api.tabs.reload(tabId);
  return waitPage(api,tabId,job,{signal,timeout,sleep,browserSource,windowId});
 }
 return 'TAB_TIMEOUT';
}
export const bounded=(promise,ms)=>{let t;return Promise.race([promise,new Promise((_,reject)=>{t=setTimeout(()=>reject(Error('NATIVE_TIMEOUT')),ms);})]).finally(()=>clearTimeout(t));};
export async function runConnections(api,jobs,{windowId,signal,onUpdate=()=>{},resume=false,wbCapture,browserSource='incognito',
 collectSession=collect,lentaCapture=captureLentaSession,sendSession=send,wait=waitPage,nativeTimeout=55000,retryUncertain=false,automatic=false,preserveUnselected=false,diagnosticContext={},validateDispatch=null}={}){
 jobs=connections(jobs);
 const incognito=validateBrowserSource(browserSource)==='incognito';
 if(api.extension?.inIncognitoContext!==incognito)throw Error(incognito?'INCOGNITO_REQUIRED':'PROFILE_REQUIRED');
 if(!Number.isInteger(windowId))throw Error('WINDOW_REQUIRED');
 const window=await api.windows.get(windowId);
 if(window?.id!==windowId||window.incognito!==incognito)throw Error('TAB_CHANGED');
 if(!await api.permissions.contains(requestedPermissions(jobs)))throw Error('PERMISSION_DENIED');
 const selected=new Set(jobs.flatMap(connectionTargets).map(keyOf)),runId=crypto.randomUUID();
 const diagnosticRun=UUID.test(diagnosticContext?.run_id)?diagnosticContext.run_id:runId;
 const generation=UUID.test(diagnosticContext?.generation_id)?diagnosticContext.generation_id:undefined;
 const requestIDs=new Map(),startedAt=new Map();
 const logJob=(row,event,stage,request_id=requestIDs.get(keyOf(row)))=>recordTimerEvent(api.storage.local,{
  engine:'oneclick',event,trigger:automatic?'alarm':'user',stage,code:row.code,cause_code:row.error_code,store:row.store,
  scope:row.scope,browser_source:browserSource,context_is_home:row.context==='home',
  run_id:diagnosticRun,generation_id:generation,request_id,
  ...(startedAt.has(keyOf(row))?{started_at:startedAt.get(keyOf(row)),
    ...(!['started'].includes(event)?{finished_at:Date.now(),duration_ms:Math.max(0,Date.now()-startedAt.get(keyOf(row)))}:{})}:{})});
 const retained=rows=>rows.filter(r=>preserveUnselected||selected.has(keyOf(r))||UNCERTAIN.has(r.code)||r.code==='SENDING');
 const initial=await readJournal(api.storage.local,{recover:false,preserveOtherThan:preserveUnselected?selected:null});
 // Manual retry can supersede only the exact earlier outcome observed at start.
 // An old SENDING is uncertain, not proof that the remote receiver finished.
 const oldSend=r=>r.code==='SENDING'&&Number.isFinite(r.updated_at)&&r.updated_at<=Date.now()-STALE_SEND_MS;
 const permitted=new Map(retryUncertain?initial.filter(r=>selected.has(keyOf(r))&&(UNCERTAIN.has(r.code)||oldSend(r))).map(r=>[keyOf(r),JSON.stringify(r)]):[]);
 const supersedable=r=>Boolean(r&&(UNCERTAIN.has(r.code)||oldSend(r))&&permitted.get(keyOf(r))===JSON.stringify(r));
 const blocked=r=>Boolean(r&&(r.code==='SENDING'&&r.run_id!==runId&&!supersedable(r)||UNCERTAIN.has(r.code)&&!supersedable(r)));
 const display=r=>r?.code==='SENDING'?safeRow({...r,code:'UNKNOWN_RESULT',imported:null,error_code:'SESSION_IMPORT_BUSY'}):r;
 if(selected.size+initial.filter(r=>!selected.has(keyOf(r))&&(preserveUnselected||UNCERTAIN.has(r.code)||r.code==='SENDING')).length>MAX_JOURNAL_ROWS)throw Error('JOURNAL_FULL');
 const report=[],owned=new Set();
 const remember=row=>{const index=report.findIndex(r=>keyOf(r)===keyOf(row));if(index<0)report.push(row);else report[index]=row;};
 const emit=async (row,related,wbObservation=null,legacy=[],lentaObservation=null)=>{
  const safe=safeRow(row),key=keyOf(safe);
  let acknowledgements={};
  if(safe.code==='IMPORTED_UNVERIFIED'&&legacy.length)
   try{acknowledgements=await legacyAcknowledgements(api.storage.local,safe,legacy,safe,[safe],{automatic});}catch{}
  // ACK preparation may yield; re-read ownership afterwards so it cannot replace
  // a different run's unknown outcome that arrived during those reads.
  let latest=await readJournal(api.storage.local,{recover:false,preserveOtherThan:preserveUnselected?selected:null});
  const previous=latest.find(r=>keyOf(r)===key);
  const missingOwner=safe.code!=='OPENING'&&owned.has(key)&&previous&&previous.run_id!==runId;
  const conflict=missingOwner?(previous??safeRow({...safe,code:'CANCELLED',imported:false})):blocked(previous)?previous:
   ['OPENING','CHECKING','CAPTURING','SENDING'].includes(safe.code)?latest.find(r=>related.has(keyOf(r))&&blocked(r)):null;
  if(conflict){
   // A different run's unresolved import is a stronger blocker than this run's
   // stale progress or late receipt. Retain its result; keep our receipt in diagnostics.
   if(['IMPORTED_UNVERIFIED','IMPORTED_NOT_READY','UNKNOWN_RESULT','IMPORT_REJECTED'].includes(safe.code))
    try{await recordDiagnostic(api.storage.local,safe);}catch{}
   throw new JournalConflict(display(conflict));
  }
  if(safe.code==='OPENING'&&supersedable(previous)){
   // Record the exact prior outcome before replacing its journal row.
   try{if(!await recordDiagnostic(api.storage.local,previous.code==='SENDING'?safeRow({...previous,code:'UNKNOWN_RESULT',imported:null}):previous))throw Error('failed');}
   catch{throw Error('JOURNAL_WRITE_FAILED');}
   latest=await readJournal(api.storage.local,{recover:false,preserveOtherThan:preserveUnselected?selected:null});
   const current=latest.find(r=>keyOf(r)===key);
   if(!supersedable(current))throw new JournalConflict(display(current??previous));
   const lateConflict=latest.find(r=>related.has(keyOf(r))&&blocked(r));
   if(lateConflict)throw new JournalConflict(display(lateConflict));
  }
  const rows=retained(latest.filter(r=>keyOf(r)!==key)).concat(safe);
  if(rows.length>MAX_JOURNAL_ROWS)throw Error('JOURNAL_FULL');
  const journal={[JOURNAL]:{version:1,rows}};
  // The worker must never see a new successful receipt with the old chain head.
  // If ACK storage fails, preserve the confirmed receipt and let preflight pause.
  try{await api.storage.local.set({...journal,...acknowledgements});}
  catch(error){
   if(!Object.keys(acknowledgements).length)throw error;
   // Retry the receipt alone through the same fresh ownership check.
   return emit(safe,related,wbObservation,[],lentaObservation);
  }
  if(safe.code==='OPENING')owned.add(key);
  if(safe.code==='OPENING')startedAt.set(key,Date.now());
  if(!['OPENING','CHECKING','CAPTURING','SENDING'].includes(safe.code))
   await logJob(safe,safe.code==='IMPORTED_UNVERIFIED'?'finished':safe.code==='CANCELLED'?'skipped':'paused',
    safe.code==='IMPORTED_UNVERIFIED'?'finalize':
     ['UNKNOWN_RESULT','IMPORT_REJECTED','IMPORTED_NOT_READY'].includes(safe.code)?'receipt':'preflight');
  try{await recordDiagnostic(api.storage.local,{...safe,run_id:diagnosticRun,generation_id:generation,
   request_id:requestIDs.get(key),wb_observation:wbObservation,lenta_observation:lentaObservation});}catch{} // Diagnostics must never prevent a durable import outcome.
  try{onUpdate(safe);}catch{}return safe;
 };
 for(const connection of jobs){
  const targets=connectionTargets(connection),related=new Set(targets.map(keyOf));
  let tab=null,created=false,sharedSnapshot=null,complete=true;
  for(const job of targets){
   const latest=await readJournal(api.storage.local,{recover:false,preserveOtherThan:preserveUnselected?selected:null}),previous=latest.find(r=>keyOf(r)===keyOf(job));
   // Keep a live SENDING blocked, including when another browser context owns it.
   if(latest.some(r=>related.has(keyOf(r))&&blocked(r))){
    for(const target of targets){const row=display(latest.find(r=>keyOf(r)===keyOf(target)));if(row){remember(row);try{onUpdate(row);}catch{}}}
    complete=false;break;
   }
   if(resume&&previous&&!canResume(previous.code)&&!supersedable(previous)){
    remember(previous);try{onUpdate(previous);}catch{}complete&&=previous.code==='IMPORTED_UNVERIFIED';continue;
   }
   let row={...job,browser_source:browserSource,run_id:runId,code:'OPENING',imported:false},dispatched=false,snapshot=null,legacy=[];
   const observeRequest=id=>{
    if(typeof id!=='string'||!UUID.test(id))return;
    requestIDs.set(keyOf(job),id);void logJob({...row,code:'SENDING'},'started','dispatch',id);
   };
   try{
    if(resume&&connection.sharedSession&&latest.some(r=>related.has(keyOf(r))&&r.code==='IMPORTED_UNVERIFIED'&&r.browser_source!==browserSource)){
     row.code='SHARED_SOURCE_CHANGED';remember(await emit(row,related));complete=false;continue;
    }
    if(retryUncertain||automatic)try{legacy=await observeLegacy(api.storage.local,job,{acknowledgedOnly:automatic});}catch{/* A failed observation leaves the legacy fence in place. */}
    aborted(signal);await emit(row,related);
    // A resume reuses only this queue's tab in the same selected browser context/window.
    if(!tab&&resume&&previous?.browser_source===browserSource&&Number.isInteger(previous.tabId)){
     try{const t=await api.tabs.get(previous.tabId);if(t.id===previous.tabId&&t.incognito===incognito&&t.windowId===windowId&&matches(t,job.store,{browserSource}))tab=t;}catch{}
    }
    if(!tab){tab=await api.tabs.create({windowId,url:`https://${STORES[job.store].hosts[0]}/`,active:false});created=true;}
    if(!Number.isInteger(tab.id)||tab.incognito!==incognito||tab.windowId!==windowId)throw Error('TAB_CHANGED');
    row.tabId=tab.id;row.code='CHECKING';await emit(row,related);
    const readiness=await wait(api,tab.id,job,{signal,browserSource,windowId,retryNavigation:automatic&&job.store==='aliexpress'});
    if(readiness!=='READY'){row.code=readiness;remember(await emit(row,related));complete=false;continue;}
    aborted(signal);row.code='CAPTURING';await emit(row,related);
    let receipt,dispatch;
    if(job.store==='wildberries'&&job.scope==='catalog'){
     if(typeof wbCapture!=='function')throw Error('WB_DEBUGGER_UNAVAILABLE');
     snapshot=await wbCapture(api,tab.id,{signal,browserSource});
     const {sendWBCapture}=await import('./wb-auto.mjs');
     dispatch=()=>sendWBCapture(api,snapshot,job.context,{onRequest:observeRequest});
    }else if(job.store==='lenta'&&job.scope==='catalog'){
     snapshot=await lentaCapture(api,tab.id,{signal,browserSource,context:job.context,scope:job.scope,userAgent:globalThis.navigator?.userAgent});
     dispatch=()=>sendSession(api,snapshot,{onRequest:observeRequest});
    }else if(connection.sharedSession&&job.store!=='wildberries'){
     // Keep one capture in memory for both native imports. The catalog never gets
     // account-only SSO cookies, consent flags, or the account's destination name.
     if(!sharedSnapshot)sharedSnapshot=await collectSession(api,job.store,{...targets[0],tabId:tab.id,browserSource,userAgent:globalThis.navigator?.userAgent??'ResiCart'});
     const domains=new Set(STORES[job.store].hosts.flatMap(host=>[host,'.'+host]));
     snapshot=job.scope==='account'?sharedSnapshot:{...sharedSnapshot,scope:'catalog',context_id:job.context,
      account_consent:false,yandex_sso_consent:false,cookies:sharedSnapshot.cookies.filter(cookie=>domains.has(cookie.domain))};
     if(!snapshot.cookies.length)throw Error('COOKIES_MISSING_OR_TOO_MANY');
     dispatch=()=>sendSession(api,snapshot,{onRequest:observeRequest});
    }else{
     snapshot=await collectSession(api,job.store,{...job,tabId:tab.id,browserSource,userAgent:globalThis.navigator?.userAgent??'ResiCart'});
     dispatch=()=>sendSession(api,snapshot,{onRequest:observeRequest});
    }
    aborted(signal);
    const current=await api.tabs.get(tab.id);
    if(current.id!==tab.id||current.windowId!==windowId||current.incognito!==incognito||!matches(current,job.store,{browserSource}))throw Error('TAB_CHANGED');
    row.code='SENDING';await emit(row,related); // Durable uncertainty marker BEFORE native dispatch.
    const dispatchTab=await api.tabs.get(tab.id);
    if(dispatchTab.id!==current.id||dispatchTab.windowId!==current.windowId||dispatchTab.incognito!==incognito||dispatchTab.url!==current.url)throw Error('TAB_CHANGED');
    if(validateDispatch){await validateDispatch(job);aborted(signal);}
    const owners=await readJournal(api.storage.local,{recover:false,preserveOtherThan:preserveUnselected?selected:null}),owner=owners.find(r=>keyOf(r)===keyOf(job));
    const sibling=owners.find(r=>related.has(keyOf(r))&&keyOf(r)!==keyOf(job)&&blocked(r));
    if(owner?.code!=='SENDING'||owner.run_id!==runId||owner.browser_source!==browserSource||sibling){
     const current=(await loadJournal(api.storage.local)).find(r=>keyOf(r)===keyOf(sibling??job));
     throw new JournalConflict(current??safeRow({...row,code:'CANCELLED',imported:false}));
    }
    aborted(signal);
    dispatched=true;
    receipt=await bounded(dispatch(),nativeTimeout);
    snapshot=null;
    if(receipt?.imported!==true)throw Error('UNKNOWN_RESULT');
    row={...row,code:'IMPORTED_UNVERIFIED',imported:true,reload_required:receipt.reload_strategy==='restart_required',updated_at:Date.now()};
    remember(await emit(row,related,null,legacy));
   }catch(error){
    snapshot=null;complete=false;
    if(error instanceof JournalConflict){
     remember(error.row);try{onUpdate(error.row);}catch{}break;
    }
    if(['JOURNAL_INVALID','JOURNAL_FULL','JOURNAL_WRITE_FAILED'].includes(error?.message))throw error;
    const confirmed=dispatched&&error instanceof NativeImportError;
    row.code=confirmed&&error.imported===false?'IMPORT_REJECTED':
     confirmed&&error.imported===true?'IMPORTED_NOT_READY':
     dispatched?'UNKNOWN_RESULT':Object.hasOwn(TEXT,error?.message)?error.message:'FAILED';
    row.imported=confirmed?error.imported:dispatched?null:false;
    const errorCode=safeDiagnosticCode(error?.message);
    if(errorCode)row.error_code=errorCode;
    try{remember(await emit(row,related,error?.wb_observation,[],error?.lenta_observation));}catch(journalError){
     if(journalError instanceof JournalConflict){remember(journalError.row);try{onUpdate(journalError.row);}catch{}}
     else if(['JOURNAL_INVALID','JOURNAL_FULL'].includes(journalError?.message))throw journalError;
     else throw Error('JOURNAL_WRITE_FAILED');
    }
   }
  }
  sharedSnapshot=null;
  // Both destinations use this tab; close it only after all requested imports succeed.
  if(created&&complete)try{await api.tabs.remove(tab.id);}catch{}
  // Do not accumulate timed-out automatic AliExpress windows on every cycle.
  // Retain redirected or user-navigated pages for inspection.
  else if(created&&automatic&&connection.store==='aliexpress'&&targets.length===1&&
   report.find(r=>keyOf(r)===keyOf(targets[0]))?.code==='TAB_TIMEOUT')try{
   const current=await api.tabs.get(tab.id);
   if(current.id===tab.id&&current.windowId===windowId&&current.incognito===incognito&&
    current.url===`https://${STORES.aliexpress.hosts[0]}/`)await api.tabs.remove(tab.id);
  }catch{}
 }
 return report;
}
