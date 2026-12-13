import {jsonEqual} from './json-equal.mjs';
import {STORES,matches,validateBrowserSource} from './stores.mjs';
import {CONNECTIONS,JOURNAL,TEXT,connections,connectionTargets,requestedPermissions,loadConnections,loadJournal,keyOf,canResume,runConnections,safeRow} from './oneclick.mjs';
import {captureWB} from './wb-auto.mjs';
import {readRefreshStatus,statusText,statusDescription} from './reauth-status.mjs';
import {buildDiagnostics} from './oneclick-diagnostics.mjs';
import {mountRuntimeControls} from './runtime-controls-ui.mjs';
import {AUTO_KEY,AUTO_STATUS,autoStatusKey,autoPauseKey,loadAutoRefresh,loadAutoStatus,consumeAutoTicket,markAutoRunning,finishAutoRefresh} from './oneclick-auto.mjs';
import {mountAutoRefresh,closeAutomaticDashboard} from './oneclick-auto-ui.mjs';
import {TICKET,PREFERENCES,loadBrowserSource,consumeTicket} from './oneclick-config.mjs';
export {TICKET,PREFERENCES,loadBrowserSource,consumeTicket} from './oneclick-config.mjs';
export const sourceLabel=source=>source==='profile'?'Текущий профиль':'Инкогнито';
export function friendly(code,job){
 if(code==='IMPORTED_UNVERIFIED'&&job){
  if(job.sharedSession)return job.scope==='account'?
   ['Личная сессия передана','Результат каталога показан отдельно. Доступ аккаунта и адрес проверяются отдельным запросом MCP.']:
   ['Сессия каталога передана','Результат личной сессии показан отдельно. Поиск и адрес доставки проверяются отдельным запросом MCP.'];
  if(job.scope==='account')return ['Личная сессия передана',`${job.store==='ozon'?'Каталог и Ozon Fresh не обновлены':'Каталог не обновлён'}. Для поиска выберите «Только каталог» и обновите подключение. Доступ аккаунта и адрес проверяются отдельным запросом MCP.`];
  return ['Сессия каталога передана','Личная сессия аккаунта не обновлена. Поиск и адрес доставки проверяются отдельным запросом MCP.'];
 }
 return TEXT[code]??TEXT.FAILED;
}
export async function mount(api,doc){
 const $=id=>doc.getElementById(id),popup=doc.body.dataset.page==='popup';
 const element=(tag,text,cls)=>{const e=doc.createElement(tag);if(text)e.textContent=text;if(cls)e.className=cls;return e;};
 let jobs=[],journal=[],running=false,controller=null,browserSource=null,autoUI=null;
 let serverStatusGeneration=0,serverStatusReading=false;
 const invalidateServerStatus=()=>{
  serverStatusGeneration++;
  if(!popup&&$('server-message').textContent)$('server-message').textContent='Состояние подключений изменилось. Проверьте серверное обновление ещё раз.';
 };
 const message=(text,error=false)=>{$('message').textContent=text;$('message').classList.toggle('error',error);};
 try{jobs=await loadConnections(api.storage.local);journal=await loadJournal(api.storage.local);}catch{message('Не удалось прочитать подключения. Откройте настройки и сохраните их заново.',true);}
 try{browserSource=await loadBrowserSource(api.storage.local);}catch{message('Источник сессии не сохранён корректно. Выберите «Текущий профиль» или «Инкогнито».',true);}
 const stateFor=j=>journal.find(r=>keyOf(r)===keyOf(j));
 const badge=code=>code==='IMPORTED_UNVERIFIED'?'good':['UNKNOWN_RESULT','IMPORTED_NOT_READY'].includes(code)?'bad':canResume(code)?'wait':'';
 async function openAction(job,row){
  try{
   const tab=await api.tabs.get(row.tabId);
   const source=row.browser_source??'incognito';
   if(!matches(tab,job.store,{browserSource:source})||tab.incognito!==(source==='incognito'))throw Error();
   await api.windows.update(tab.windowId,{focused:true});await api.tabs.update(tab.id,{active:true});
  }catch{message('Вкладка закрыта или изменилась. Нажмите «Продолжить»: нужный магазин откроется заново.');}
 }
 function render(){
  $('browser-source').value=browserSource??'';$('browser-source').disabled=running;
  $('source-help').textContent=browserSource==='profile'?'Используются входы и cookies обычного профиля Chrome, в котором установлено это расширение.':browserSource==='incognito'?'Используется отдельная сессия инкогнито. При первом запуске может потребоваться вход.':'Выберите, откуда передавать сессии магазинов.';
  $('summary').replaceChildren();
  if(!jobs.length){$('summary').append(element('p','Выберите магазины в настройках. После этого обновление займёт одно нажатие.','empty'));}
  for(const connection of jobs)for(const j of connectionTargets(connection)){
   const statusJob={...j,sharedSession:connection.sharedSession};
   const row=stateFor(j),code=row?.code;const name=STORES[j.store].title+(j.store==='ozon'&&j.scope==='catalog'?' + Fresh':'');
   const box=element('article','',popup?'compact-row':'connection');const head=popup?box:element('div','','connection-head');
   head.append(element('span',name.slice(0,2).toUpperCase(),'store-mark'));
   const titles=element('div');titles.append(element('strong',name),element('span',(j.scope==='account'?'Личный аккаунт':'Каталог')+(connection.sharedSession?' · общая сессия':''),'muted'));
   head.append(titles,element('span','','status-dot '+badge(code)));
   if(!popup){box.append(head);const [title,detail]=code?friendly(code,statusJob):['Готов к обновлению',browserSource==='profile'?'Откроется магазин с сессией текущего профиля Chrome.':'Первый вход в инкогнито может потребовать подтверждения.'];
    box.append(element('p',title,'status-title'),element('p',detail,'status-detail'));
    if(row)box.append(element('p','Источник последнего действия: '+sourceLabel(row.browser_source??'incognito')+'.','status-detail'));
    if(row?.error_code)box.append(element('p','Код ошибки: '+row.error_code,'status-detail'));
    if(row?.updated_at)box.append(element('span','Последнее действие: '+new Date(row.updated_at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}),'time'));
    if(code==='IMPORTED_UNVERIFIED'&&row.reload_required)box.append(element('p','Некоторым установкам нужен перезапуск MCP. Проверка адреса и доступа остаётся отдельной.','status-detail'));
    if(canResume(code)&&Number.isInteger(row?.tabId)){
     const actions=element('div','','actions'),button=element('button','Открыть проверку','secondary');button.onclick=()=>openAction(j,row);actions.append(button);box.append(actions);
    }

   }else titles.append(element('span',code?friendly(code,statusJob)[0]:'Ещё не обновляли','muted'));
   $('summary').append(box);
  }
  $('start').textContent=jobs.length?`Обновить ${jobs.length===1?'магазин':'всё · '+jobs.length}`:'Выбрать магазины';
  $('start').disabled=running;
  if(!popup){$('stop').hidden=!running;$('resume').hidden=running||!journal.some(r=>canResume(r.code));$('settings').disabled=running;$('save').disabled=running;$('server-status').disabled=running||serverStatusReading;
   for(const control of $('choices').querySelectorAll('input,select'))control.disabled=running;
  }
  autoUI?.render();
 }
 async function incognitoAllowed(){return await new Promise(resolve=>api.extension.isAllowedIncognitoAccess(resolve));}
 async function openDashboard(start,resume=false){
  if(!start){await api.tabs.create({url:api.runtime.getURL('connect.html')});return;}
  // Called from the button: request optional permissions before any unrelated await.
  const granted=await api.permissions.request(requestedPermissions(jobs));
  if(!granted){message('Разрешение не получено. Ни одна сессия не передана.',true);return;}
  if(['STARTING','RUNNING'].includes((await loadAutoStatus(api.storage.local)).code)){
   message('Уже выполняется автоматическое обновление. Дождитесь его завершения.',true);return;
  }
  if(browserSource==='incognito'&&!await incognitoAllowed()){
   message('Один раз разрешите ResiCart в режиме инкогнито. Затем снова нажмите «Обновить всё».',true);
   const b=element('button','Открыть настройки Chrome','secondary');b.onclick=()=>api.tabs.create({url:`chrome://extensions/?id=${api.runtime.id}`});$('message').append(doc.createElement('br'),b);return;
  }
  const nonce=crypto.randomUUID();await api.storage.local.set({[PREFERENCES]:{version:1,browserSource},[TICKET]:{version:2,nonce,until:Date.now()+120000,jobs:connections(jobs),browserSource,resume}});
  const url=api.runtime.getURL('connect.html')+'#'+nonce;
  await api.windows.create({url,incognito:browserSource==='incognito',focused:true});
  if(popup)globalThis.close();
 }
 async function execute(resume=false,pregranted=false,automatic=null){
  if(!browserSource){message('Сначала выберите источник сессий.',true);return;}
  if(!jobs.length){if(popup)await openDashboard(false);else{$('configuration').open=true;$('configuration').scrollIntoView();}return;}
  if(popup||api.extension.inIncognitoContext!==(browserSource==='incognito')){
   if(automatic){await finishAutoRefresh(api,automatic,{success:false,code:'BROWSER_SOURCE_INVALID'});return;}
   await openDashboard(true,resume);return;
  }
  if(!pregranted&&!await api.permissions.request(requestedPermissions(jobs))){message('Доступ к выбранным магазинам не разрешён.',true);return;}
  if(!globalThis.navigator.locks?.request){
   if(automatic)await finishAutoRefresh(api,automatic,{success:false,code:'FAILED'});
   message('Chrome не поддерживает блокировку очереди. Обновите браузер.',true);return;
  }
  let closeAutomatic=false;
  await navigator.locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
   if(!lock){
    if(automatic){await finishAutoRefresh(api,automatic,{success:false,busy:true,code:'SKIPPED_BUSY'});closeAutomatic=true;}
    message('В другом окне ResiCart уже идёт обновление.',true);return;
   }
   if(!automatic&&['STARTING','RUNNING'].includes((await loadAutoStatus(api.storage.local)).code)){
    message('Уже выполняется автоматическое обновление. Дождитесь его завершения.',true);return;
   }
   if(automatic&&!await markAutoRunning(api,automatic)){closeAutomatic=true;return;}
   invalidateServerStatus();running=true;controller=new AbortController();render();message('Источник: '+sourceLabel(browserSource)+'. Открываю магазины по очереди. Если потребуется вход или CAPTCHA, откройте проверку.');
   const abortOnChange=(changes,area)=>{
    if(!automatic||area!=='local')return;
    const changed=[AUTO_KEY,CONNECTIONS,PREFERENCES].some(key=>Object.hasOwn(changes,key)&&!jsonEqual(changes[key].oldValue,changes[key].newValue));
    const ownState=changes[autoStatusKey(automatic.generation)],paused=changes[autoPauseKey(automatic.generation)];
    if(changed||paused?.newValue!==undefined||ownState&&ownState.newValue?.code!=='RUNNING')controller?.abort();
   };
   if(automatic)api.storage.onChanged?.addListener(abortOnChange);
   let outcome={success:false,code:'INTERRUPTED'},queueRunId=null;
   try{
    if(automatic){
     const current=await loadAutoRefresh(api.storage.local);
     if(!current.enabled||current.generation!==automatic.generation)controller.abort();
    }
    const w=await api.windows.getCurrent();
    const runJobs=automatic?.jobs??jobs;
    const rows=await runConnections(api,runJobs,{windowId:w.id,browserSource,resume,retryUncertain:!automatic,automatic:Boolean(automatic),preserveUnselected:Boolean(automatic),signal:controller.signal,wbCapture:captureWB,
     diagnosticContext:automatic?{run_id:automatic.nonce,generation_id:automatic.generation}:{},
     onUpdate:row=>{if(queueRunId===null&&row.code==='OPENING'&&typeof row.run_id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.run_id))queueRunId=row.run_id;journal=journal.filter(r=>keyOf(r)!==keyOf(row)).concat(row);render();}});
    const sent=rows.filter(r=>r.code==='IMPORTED_UNVERIFIED'&&r.imported===true).length,notReady=rows.filter(r=>r.code==='IMPORTED_NOT_READY').length,pending=rows.filter(r=>canResume(r.code)).length,unknown=rows.filter(r=>r.imported===null).length,busy=rows.filter(r=>r.error_code==='SESSION_IMPORT_BUSY').length;
    const success=rows.length===runJobs.flatMap(connectionTargets).length&&rows.every(r=>r.code==='IMPORTED_UNVERIFIED'&&r.imported===true);
    outcome={success,queueRunId,code:success?'IMPORTED_UNVERIFIED':rows.find(r=>r.code==='UNKNOWN_RESULT')?.code??rows.find(r=>r.code==='IMPORTED_NOT_READY')?.code??rows.find(r=>r.code!=='IMPORTED_UNVERIFIED')?.code??'FAILED'};
    message(`Передано: ${sent} из ${rows.length}.${notReady?' Записано, но не готово: '+notReady+'.':''}${pending?' Требуют действия: '+pending+'.':''}${unknown?' Неизвестный результат: '+unknown+'.':''}${busy?' Передача ещё выполняется; повторите позже.':''} Доступ магазина и адрес не считаются проверенными.`,unknown>0||notReady>0);
   }catch(error){
    outcome={success:false,code:Object.hasOwn(TEXT,error?.message)?error.message:'INTERRUPTED'};
    const known=['JOURNAL_INVALID','JOURNAL_FULL'].includes(error?.message)?TEXT[error.message]:null;
    message(known?known.join('. '):'Очередь остановлена. Уже начатая передача могла завершиться; проверьте результаты перед повтором.',true);
   }
   finally{
    if(automatic)api.storage.onChanged?.removeListener(abortOnChange);
    running=false;controller=null;
    try{journal=await loadJournal(api.storage.local);}catch{outcome={success:false,code:'JOURNAL_INVALID'};message('Журнал результатов недоступен. Новые импорты остановлены до восстановления журнала.',true);}
    if(automatic){
     const persisted=await finishAutoRefresh(api,automatic,outcome),current=await loadAutoRefresh(api.storage.local);
     closeAutomatic=persisted&&current.enabled&&current.generation===automatic.generation;
     await autoUI?.refresh();
    }
    render();
   }
  });
  if(automatic&&closeAutomatic)await closeAutomaticDashboard(api,browserSource);
 }
 $('browser-source').onchange=async()=>{
  if(running){render();return;}
  const previous=browserSource;
  try{const next=validateBrowserSource($('browser-source').value);if(next!==browserSource){invalidateServerStatus();await autoUI?.disable();}await api.storage.local.set({[PREFERENCES]:{version:1,browserSource:next}});browserSource=next;render();message('Источник сохранён: '+sourceLabel(next)+'. Будет использован при следующем обновлении.');}
  catch{browserSource=previous;render();message('Не удалось сохранить источник сессии. Попробуйте ещё раз.',true);}
 };
 $('start').onclick=()=>execute(false).catch(()=>message('Не удалось открыть очередь. Проверьте разрешения расширения.',true));
 $('settings').onclick=()=>popup?openDashboard(false):($('configuration').open=true,$('configuration').scrollIntoView());
 if(!popup){
  const fields=new Map();
  for(const [store,spec]of Object.entries(STORES)){
   if(store==='ozon_fresh')continue;
   const supportsAccount=['ozon','wildberries','lavka','lamoda'].includes(store);
   const previous=jobs.find(j=>j.store===store||store==='ozon'&&j.store==='ozon_fresh');
   const card=element('div','','choice'),label=element('label'),check=doc.createElement('input');check.type='checkbox';check.checked=Boolean(previous);
   label.append(check,doc.createTextNode(spec.title+(store==='ozon'?' (каталог включает Ozon Fresh)':'')));card.append(label);
   const options=element('div','','options'),scope=doc.createElement('select');scope.setAttribute('aria-label','Доступ: '+spec.title);
   let accountOption;
   for(const [value,text]of [['catalog','Только каталог'],...(supportsAccount?[['account','Только личная сессия']]:[])]){const o=element('option',text);o.value=value;scope.append(o);if(value==='account')accountOption=o;}
   scope.value=previous?.scope??'catalog';const context=doc.createElement('input');context.type='text';context.maxLength=32;context.value=previous?.context??'home';context.setAttribute('aria-label','Имя подключения на MCP: '+spec.title);context.title='Имя подключения на сервере MCP: home для каталога, primary для личного аккаунта. Это не профиль Chrome.';
   const scopeHelp=element('p','','status-detail');
   const consent=element('label','','consent'),account=doc.createElement('input');account.type='checkbox';account.checked=previous?.accountConsent===true;
   consent.append(account,doc.createTextNode('Разрешаю передавать личную сессию при обновлении. Она может давать полный доступ к аккаунту.'));
   const ssoLabel=element('label','','consent'),sso=doc.createElement('input');sso.type='checkbox';sso.checked=previous?.ssoConsent===true;
   ssoLabel.append(sso,doc.createTextNode('Также передавать SSO Яндекса. Это может дать доступ к другим сервисам Яндекса.'));
   const sharedLabel=element('label','','consent'),shared=doc.createElement('input');shared.type='checkbox';shared.id='shared-session-'+store;shared.checked=previous?.sharedSession===true;
   sharedLabel.append(shared,doc.createTextNode('Использовать одну сессию для личного аккаунта и каталога'));
   const catalogLabel=element('label','Имя подключения каталога на MCP','status-detail'),catalogContext=doc.createElement('input');
   catalogContext.type='text';catalogContext.id='catalog-context-'+store;catalogContext.maxLength=32;catalogContext.value=previous?.catalogContext??'home';
   catalogContext.readOnly=store==='ozon';catalogContext.setAttribute('aria-label','Имя каталога на MCP: '+spec.title);catalogLabel.append(catalogContext);
   const toggle=()=>{options.hidden=!check.checked;consent.hidden=scope.value!=='account';ssoLabel.hidden=store!=='lavka'||scope.value!=='account';
    sharedLabel.hidden=scope.value!=='account';catalogLabel.hidden=scope.value!=='account'||!shared.checked;
    if(accountOption)accountOption.textContent=shared.checked?'Личный аккаунт и каталог':'Только личная сессия';
    scopeHelp.textContent=scope.value==='account'?(shared.checked?
     `При обновлении одна браузерная сессия передаётся в личный аккаунт и каталог${store==='ozon'?' с Ozon Fresh':''}. Результат каждого назначения показывается отдельно.`:
     `Личная сессия не обновляет каталог${store==='ozon'?' и Ozon Fresh':''}. Для поиска выберите «Только каталог» и обновите подключение.`):'Обновляется только сессия поиска по каталогу. Личная сессия аккаунта хранится отдельно.';
   };
   check.onchange=toggle;shared.onchange=toggle;scope.onchange=()=>{context.value=scope.value==='account'?'primary':'home';account.checked=false;sso.checked=false;shared.checked=false;catalogContext.value='home';toggle();};
   options.append(scope,scopeHelp,context,consent,ssoLabel);if(supportsAccount)options.append(sharedLabel,catalogLabel);
   card.append(options);toggle();$('choices').append(card);fields.set(store,{check,scope,context,account,sso,shared,catalogContext});
  }
  $('save').onclick=async()=>{
   try{
    const next=[...fields].filter(([,f])=>f.check.checked).map(([store,f])=>({store,scope:f.scope.value,context:f.context.value,
     accountConsent:f.scope.value==='account'&&f.account.checked,ssoConsent:store==='lavka'&&f.scope.value==='account'&&f.sso.checked,
     ...(f.scope.value==='account'&&f.shared.checked?{sharedSession:true,catalogContext:f.catalogContext.value}:{})}));
    const checked=connections(next);if(!jsonEqual(checked,jobs)){invalidateServerStatus();await autoUI?.disable();}await api.storage.local.set({[CONNECTIONS]:{version:1,jobs:checked}});jobs=checked;
    $('configuration').open=false;render();message('Подключения сохранены. Нажмите «Обновить всё». Удаление подключения останавливает новые импорты, но не отзывает сессию на сервере.');
   }catch{message('Проверьте имя профиля и разрешение на личные сессии. Для каталога Ozon используйте home.',true);}
  };
  $('resume').onclick=()=>execute(true).catch(()=>message('Продолжение не запущено.',true));
  $('stop').onclick=()=>{controller?.abort();message('Останавливаю очередь. Уже отправленный импорт не отменяется.');};
  $('server-status').onclick=async()=>{
   if(running||serverStatusReading)return;
   serverStatusReading=true;$('server-status').disabled=true;
   const generation=++serverStatusGeneration;
   $('server-message').textContent='Читаю состояние серверного обновления…';
   try{
    const status=await readRefreshStatus(api.runtime);
    if(generation!==serverStatusGeneration||running)return;
    $('server-message').textContent=`${statusText(status)} ${statusDescription(status)}`;
   }catch{
    if(generation===serverStatusGeneration&&!running)$('server-message').textContent='Статус недоступен. Проверьте Native Messaging и связь с MCP-хостом. Обновите checkout helper на компьютере и checkout на сервере; затем перезагрузите расширение.';
   }finally{serverStatusReading=false;$('server-status').disabled=running;}
  };
  $('download-diagnostics').onclick=async()=>{
   $('download-diagnostics').disabled=true;
   try{
    const report=await buildDiagnostics(api.storage.local,{version:api.runtime.getManifest().version,browserSource});
    const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));
    const a=element('a');a.href=url;a.download='localcart-diagnostics-'+new Date().toISOString().slice(0,10)+'.json';
    doc.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    $('server-message').textContent='Диагностика сохранена: последние этапы и коды ошибок, без cookies, токенов и адресов.';
   }catch{$('server-message').textContent='Не удалось сохранить диагностику. Повторите после завершения очереди.';}
   finally{$('download-diagnostics').disabled=false;}
  };
  globalThis.addEventListener('pagehide',()=>controller?.abort());
  if(!jobs.length)$('configuration').open=true;
 }
 if(!popup)mountRuntimeControls(api,doc);
 autoUI=await mountAutoRefresh(api,doc,{getJobs:()=>jobs,getBrowserSource:()=>browserSource,isRunning:()=>running});
 api.storage.onChanged?.addListener((changes,area)=>{
  if(area!=='local')return;
  if(Object.keys(changes).some(key=>[CONNECTIONS,PREFERENCES,JOURNAL,AUTO_KEY].includes(key)||key.startsWith(AUTO_STATUS+'.')))invalidateServerStatus();
  if(running)return;
  const finished=Object.entries(changes).some(([key,change])=>key.startsWith(AUTO_STATUS+'.')&&!['STARTING','RUNNING'].includes(change.newValue?.code));
  const rows=changes[JOURNAL]?.newValue?.rows;
  const idleJournal=Array.isArray(rows)&&rows.every(r=>!['OPENING','CHECKING','CAPTURING','SENDING'].includes(r.code));
  if(!finished&&!idleJournal)return;
  return loadJournal(api.storage.local).then(rows=>{if(!running){journal=rows;render();}}).catch(()=>message('Не удалось прочитать результаты автоматического обновления.',true));
 });
 render();
 if(!popup&&typeof location!=='undefined'){
  const nonce=location.hash.slice(1);history.replaceState(null,'',location.pathname);
  if(nonce&&api.extension.inIncognitoContext===(browserSource==='incognito')){
   if(nonce.startsWith('auto-')){
    const ticket=await consumeAutoTicket(api,nonce.slice(5),jobs,browserSource);
    if(ticket)await execute(false,true,ticket);
    else message('Автоматический запуск отменён или устарел. Проверьте расписание.',true);
   }else{
    const ticket=await consumeTicket(api.storage.local,nonce,jobs,browserSource);
    if(ticket)await execute(ticket.resume,true);
   }
  }
 }
}
if(typeof document!=='undefined'&&typeof chrome!=='undefined')void mount(chrome,document).catch(()=>{
 const out=document.getElementById('message');if(out)out.textContent='Не удалось прочитать настройки. Перезагрузите расширение и проверьте разрешения.';
});
