/** Explicit, read-only status through the paired Native Messaging host.
 * Neither the request nor the result contains credentials or browser URLs.
 */
const HOST='com.localcart.wb_session';
const STORES=new Set(['ozon','ozon_fresh','wildberries','lavka','lamoda','samokat','kuper','lenta',
 'perekrestok','pyaterochka','magnit','dixy','aliexpress']);
const ACCOUNTS=new Set(['ozon','wildberries','lavka','lamoda']);
const PENDING=new Set(['INTERACTIVE_AUTH_REQUIRED','REAUTH_REQUIRED','IDENTITY_CHANGED',
 'IDENTITY_UNVERIFIED','WB_REQUEST_REQUIRED','NO_CREDENTIAL_ROTATION','LIVE_CAPTURE_REQUIRED']);
const BROWSERS=new Set(['lightpanda','chromium','headless-shell',null]);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LABEL=/^[a-z0-9][a-z0-9_-]{0,31}$/;
const STORE_NAMES={ozon:'Ozon',ozon_fresh:'Ozon Fresh',wildberries:'Wildberries',lavka:'Яндекс Лавка',
 lamoda:'Lamoda',samokat:'Самокат',kuper:'Купер',lenta:'Лента',perekrestok:'Перекрёсток',
 pyaterochka:'Пятёрочка',magnit:'Магнит',dixy:'Дикси',aliexpress:'AliExpress'};
const BROWSER_NAMES={lightpanda:'Lightpanda',chromium:'Chromium','headless-shell':'Chromium headless shell'};
const UPDATE_HINT='Обновите локальный помощник Native Messaging и код MCP на целевом хосте; при SSH обновляется и удалённая копия.';
const UNVERIFIED='Доступ к магазинам, авторизация и доставка этой проверкой не подтверждаются.';
const DETAILS={
 UPDATED_UNVERIFIED:['снимок обновлён','Для проверки доступа выполните отдельную проверку магазина.'],
 NOT_DUE:['срок обновления ещё не наступил','Дождитесь штатного срока обновления.'],
 COOLDOWN:['действует пауза после предыдущей попытки','Дождитесь окончания паузы и проверьте предыдущую причину отказа; не сбрасывайте cooldown для повторной попытки.'],
 DISABLED:['обновление выключено','Проверьте выбранные настройки серверного обновления на MCP-хосте.'],
 BUSY:['другое обновление уже выполняется','Дождитесь результата текущего процесса.'],
 CONFIG_INVALID:['конфигурация не прошла проверку','Исправьте конфигурацию серверного обновления на MCP-хосте.'],
 SEED_INVALID:['исходный снимок сессии некорректен','Проверьте источник и назначение снимка; при необходимости импортируйте корректную сессию вручную.'],
 REAUTH_REQUIRED:['требуется повторный вход','Войдите в магазин в браузере и вручную обновите нужную сессию.'],
 IDENTITY_UNVERIFIED:['аккаунт не подтверждён','Проверьте покупателя и профиль перед ручным импортом личной сессии.'],
 IDENTITY_CHANGED:['обнаружена смена аккаунта','Сверьте покупателя и назначение; импортируйте сессию только после проверки аккаунта.'],
 NO_CREDENTIAL_ROTATION:['продление не подтверждено','Проверьте выбранные cookies; при необходимости выполните ручной вход и импорт.'],
 LIVE_CAPTURE_REQUIRED:['нет свежего подтверждённого захвата','Браузер должен получить новый ответ каталога с привязанной сессией; старый снимок не продлевается.'],
 INTERACTIVE_AUTH_REQUIRED:['нужна CAPTCHA или ручной вход','Откройте магазин в браузере, пройдите проверку и вручную обновите сессию.'],
 INSUFFICIENT_MEMORY:['недостаточно памяти','Освободите память на MCP-хосте.'],
 RESOURCE_UNKNOWN:['доступная память не определена','Проверьте доступность данных о памяти на MCP-хосте.'],
 BROWSER_START_FAILED:['серверный браузер не запустился','Проверьте установку, путь и права исполняемого файла выбранного браузера на MCP-хосте.'],
 BROWSER_TIMEOUT:['истекло время работы браузера','Проверьте состояние сервера и причину задержки перед следующей попыткой.'],
 BROWSER_FAILED:['ошибка серверного браузера','Проверьте установку и совместимость выбранного браузера на MCP-хосте.'],
 ROOT_DENIED:['запуск от root запрещён','Запускайте серверное обновление от обычного пользователя.'],
 DEPENDENCY_MISSING:['не установлены зависимости браузера','Установите Playwright и зависимости выбранного браузера на MCP-хосте.'],
 SOURCE_CHANGED:['исходная сессия уже заменена','Проверьте текущий снимок и его назначение перед новым обновлением.'],
 IMPORT_OUTCOME_UNKNOWN:['исход предыдущего импорта неизвестен','Сначала проверьте результат предыдущего импорта на MCP-хосте; автоматически не повторяйте импорт и не сбрасывайте блокировку.'],
 WB_REQUEST_REQUIRED:['нужен свежий запрос Wildberries','Выполните новый поиск WB в браузере и передайте наблюдённый запрос через DevTools.'],
 WB_DESTINATION_CHANGED:['изменилось место доставки Wildberries','Сверьте профиль каталога и место доставки WB перед ручным обновлением исходного снимка.'],
 COOKIE_PARTITION_DENIED:['partitioned cookies не поддерживаются выбранным способом','Проверьте совместимость cookies с Lightpanda или используйте Chromium; атрибуты cookies удалять нельзя.'],
 POLICY_DENIED:['обновление отклонено политикой','Проверьте разрешённые настройки и совместимость cookies; для Lightpanda может потребоваться Chromium.'],
 CLOCK_CHANGED:['обнаружено изменение часов','Проверьте системные часы на MCP-хосте перед следующей попыткой.'],
 NOT_ATTEMPTED:['попытки обновления ещё не было','Проверьте расписание и конфигурацию серверного обновления.'],
 STATUS_UNAVAILABLE:['статус задания недоступен','Проверьте доступ к состоянию задания на MCP-хосте.'],
};
const CODES=new Set(Object.keys(DETAILS));
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const keys=(value,expected)=>object(value)&&Object.keys(value).sort().join(',')===expected;

function rowsWithCodes(jobs,codes){
 if(!Array.isArray(jobs)||jobs.length>13)throw Error('STATUS_INVALID');
 const seen=new Set();
 for(const job of jobs){
  if(!keys(job,'code,context_id,scope,store')||typeof job.store!=='string'||!STORES.has(job.store)||
     typeof job.scope!=='string'||!['catalog','account'].includes(job.scope)||
     typeof job.context_id!=='string'||!LABEL.test(job.context_id)||
     typeof job.code!=='string'||!codes.has(job.code)||
     (job.scope==='account'&&!ACCOUNTS.has(job.store)))throw Error('STATUS_INVALID');
  const key=`${job.store}/${job.scope}/${job.context_id}`;
  if(seen.has(key))throw Error('STATUS_INVALID');
  seen.add(key);
 }
 return jobs.map(job=>({...job}));
}

// Keep the original v1 validator for existing callers.
export function checkRows(jobs){return rowsWithCodes(jobs,PENDING);}

function requestId(uuid,previous){
 let value;
 try{value=uuid();}catch{throw Error('STATUS_INVALID');}
 if(typeof value!=='string'||!UUID.test(value)||value===previous)throw Error('STATUS_INVALID');
 return value;
}

async function sendStatus(runtime,version,request_id,timeoutMs){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)throw Error('STATUS_INVALID');
 let timer;
 try{
  return await Promise.race([
   runtime.sendNativeMessage(HOST,{version,operation:'refresh_status',request_id}),
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('STATUS_UNAVAILABLE')),timeoutMs);}),
  ]);
 }catch{throw Error('STATUS_UNAVAILABLE');}
 finally{clearTimeout(timer);}
}

function oldUnsupported(reply){
 // The old Native helper returns this exact envelope before checking a v2 ID.
 return keys(reply,'code,jobs,version')&&reply.version===1&&reply.code==='STATUS_UNAVAILABLE'&&
  Array.isArray(reply.jobs)&&reply.jobs.length===0;
}

function unavailable(reply,version,request_id){
 return keys(reply,'code,jobs,request_id,version')&&reply.version===version&&
  reply.request_id===request_id&&reply.code==='STATUS_UNAVAILABLE'&&
  Array.isArray(reply.jobs)&&reply.jobs.length===0;
}

function parseReply(reply,version,request_id){
 if(unavailable(reply,version,request_id)||(version===1&&oldUnsupported(reply)))throw Error('STATUS_UNAVAILABLE');
 const fields=version===2?'browser,code,enabled,jobs,request_id,version':'code,enabled,jobs,request_id,version';
 if(!keys(reply,fields)||reply.version!==version||reply.request_id!==request_id||reply.code!=='OK'||
    typeof reply.enabled!=='boolean'||(version===2&&!BROWSERS.has(reply.browser)))throw Error('STATUS_INVALID');
 const jobs=rowsWithCodes(reply.jobs,version===2?CODES:PENDING);
 if(!reply.enabled&&jobs.length)throw Error('STATUS_INVALID');
 return {enabled:reply.enabled,browser:version===2?reply.browser:null,jobs,legacy:version===1};
}

export async function readRefreshStatus(runtime,{uuid=()=>crypto.randomUUID(),timeoutMs=45000}={}){
 const first=requestId(uuid);
 const reply=await sendStatus(runtime,2,first,timeoutMs);
 if(!oldUnsupported(reply))return parseReply(reply,2,first);
 const second=requestId(uuid,first);
 return parseReply(await sendStatus(runtime,1,second,timeoutMs),1,second);
}

export async function readPending(runtime,{uuid=()=>crypto.randomUUID(),timeoutMs=45000}={}){
 const request_id=requestId(uuid);
 const reply=await sendStatus(runtime,1,request_id,timeoutMs);
 // Preserve the old v1 API's unavailable/disabled behavior for external callers.
 if(!reply||reply.code==='STATUS_UNAVAILABLE')throw Error('STATUS_UNAVAILABLE');
 const result=parseReply(reply,1,request_id);
 if(!result.enabled)throw Error('STATUS_UNAVAILABLE');
 return result.jobs;
}

export function selectPending(pending,rows,{onAccountSelectionChange=()=>{}}={}){
 const checked=rowsWithCodes(pending,CODES);
 if(typeof onAccountSelectionChange!=='function')throw Error('STATUS_INVALID');
 const seen=new Set();
 for(const job of checked){
  if(!PENDING.has(job.code)||seen.has(job.store))continue;
  const row=rows.get(job.store);if(!row)continue;
  const changed=row.scope.value!==job.scope||row.context.value!==job.context_id;
  if((changed||!row.enabled.checked)&&(row.scope.value==='account'||job.scope==='account'))onAccountSelectionChange();
  if(changed&&row.sso)row.sso.checked=false;
  if(changed&&row.account)row.account.checked=false;
  seen.add(job.store);row.enabled.checked=true;row.scope.value=job.scope;row.context.value=job.context_id;
  // No permissions or account/SSO consent are granted by status suggestions.
 }
 return seen.size;
}

function statusValue(status){
 if(!keys(status,'browser,enabled,jobs,legacy')||typeof status.enabled!=='boolean'||
    typeof status.legacy!=='boolean'||!BROWSERS.has(status.browser)||
    (status.legacy&&status.browser!==null))throw Error('STATUS_INVALID');
 const jobs=rowsWithCodes(status.jobs,status.legacy?PENDING:CODES);
 if(!status.enabled&&jobs.length)throw Error('STATUS_INVALID');
 return {...status,jobs};
}

export function statusText(value){
 const status=statusValue(value);
 return `Серверное обновление ${status.enabled?'включено':'выключено'}. Браузер: ${BROWSER_NAMES[status.browser]??'не указан'}.`+
  (status.legacy?' Старый серверный помощник сообщает только запросы повторного входа.':'');
}

export function statusDescription(value){
 const status=statusValue(value),parts=[];
 if(!status.enabled)parts.push('Эта проверка не включает серверный таймер и не меняет согласия. Включение настраивается отдельно на MCP-хосте.');
 else if(!status.jobs.length)parts.push('Записи о заданиях не получены; отсутствие записей не подтверждает исправность серверного обновления.');
 for(const job of status.jobs){
  const [name,action]=DETAILS[job.code];
  parts.push(`${STORE_NAMES[job.store]} / ${job.scope==='account'?'личный аккаунт':'каталог'} / профиль ${job.context_id}: ${job.code} — ${name}. ${action}`);
 }
 if(status.legacy)parts.push(UPDATE_HINT);
 if(status.browser==='lightpanda'&&status.jobs.some(job=>job.store==='wildberries'&&job.scope==='catalog')){
  parts.push('Lightpanda 1.0.4 и каталог Wildberries: CDP искажает заголовок Cookie, поэтому такой захват отклоняется. Используйте Chromium для этого подключения.');
 }
 parts.push(UNVERIFIED);
 return parts.join(' ');
}

const SELECTION_FIELDS=['enabled','scope','context','tab','sso','account'];
function snapshotRows(rows){
 return [...rows].map(([store,row])=>({store,row,fields:SELECTION_FIELDS.map(name=>{
  const control=row[name];return {name,control,checked:control?.checked,value:control?.value};
 })}));
}
function sameRows(rows,before){
 return rows.size===before.length&&before.every(({store,row,fields})=>rows.get(store)===row&&
  fields.every(({name,control,checked,value})=>row[name]===control&&
   Object.is(row[name]?.checked,checked)&&Object.is(row[name]?.value,value)));
}

export function mountReauth(runtime,rows,button,output,{isBusy=()=>false,getSelectionState=()=>null,
 onAccountSelectionChange=()=>{},uuid,timeoutMs}={}){
 let checking=false;
 button.onclick=async()=>{
  if(checking||isBusy())return;
  checking=true;button.disabled=true;output.textContent='Проверяю статусы на MCP-хосте…';
  try{
   const before=snapshotRows(rows),state=getSelectionState();
   const status=await readRefreshStatus(runtime,{uuid,timeoutMs});
   const text=`${statusText(status)} ${statusDescription(status)}`;
   if(isBusy()||!sameRows(rows,before)||!Object.is(state,getSelectionState())){
    output.textContent='Результат мог устареть: очередь или выбор изменились во время проверки. Проверьте статус ещё раз после завершения изменений. '+text;
    return;
   }
   const selected=status.enabled?selectPending(status.jobs,rows,{onAccountSelectionChange}):0;
   output.textContent=text+(selected?' Для отмеченных строк проверьте профиль и нужные согласия перед ручным обновлением.':'');
  }catch(error){
   output.textContent=(error?.message==='STATUS_INVALID'?'Ответ сервера не прошёл проверку. ':'Статус сервера недоступен. ')+UPDATE_HINT+' '+UNVERIFIED;
  }finally{checking=false;button.disabled=Boolean(isBusy());}
 };
}
