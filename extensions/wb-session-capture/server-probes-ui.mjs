import {PROBES,JOURNAL,safeRows,selectedJobs,queueManualProbe,importStamp} from './server-probes.mjs';
const CONNECTIONS='localcart.connections.v1';
const TITLES={ozon:'Ozon',wildberries:'Wildberries',lavka:'Яндекс Лавка',lamoda:'Lamoda',aliexpress:'AliExpress',
 samokat:'Самокат',kuper:'Купер',lenta:'Лента',perekrestok:'Перекрёсток',pyaterochka:'Пятёрочка',magnit:'Магнит',dixy:'Дикси'};
const MESSAGES={
 PROBE_UNSUPPORTED:'Для этого магазина или личного аккаунта серверная проверка пока не поддерживается.',
 PROBE_CONFIG_REQUIRED:'На хосте нужен probe-config.json: задайте тот же SOCKS-прокси, что использует MCP, или явно разрешите прямое соединение.',
 PROBE_CONFIG_INVALID:'Проверьте session-target.json и приватный probe-config.json на хосте.',
 PROBE_HELPER_UNAVAILABLE:'Native Messaging helper недоступен. Обновите helper и проверьте его установку.',
 PROBE_REPLY_INVALID:'Ответ проверки не подтверждён. Обновите helper и сервер до той же версии, что расширение.',
 PROBE_TIMEOUT:'Сервер не ответил в срок. Импорт не повторяется.',
 PROBE_BUSY:'На хосте выполняется другая проверка или занят журнал.',
 PROBE_RATE_LIMITED:'Повторная проверка ограничена по частоте. Результат импорта не меняется.',
 STORE_COOLDOWN:'На сервере действует пауза запросов. Проверка её не сбрасывает.',
 CHALLENGE_REQUIRED:'Сервер получил CAPTCHA. Обычный браузер может работать через другой сетевой выход. Автоматического обхода или повторного импорта нет.',
 SESSION_REAUTH_REQUIRED:'Магазин требует вход. Обновите сессию в выбранном профиле браузера.',
 ACCESS_BLOCKED:'Магазин ограничил серверный запрос. Свежие cookies сами по себе не гарантируют доступ.',
 SESSION_MISSING:'На хосте нет импортированного снимка этого подключения.',
 SESSION_EXPIRED:'Срок серверного снимка истёк. Обновите сессию.',
 SESSION_INVALID:'Сервер не смог использовать снимок. Для WB проверьте захват запроса и код ошибки импорта.',
 SESSION_CHANGED_DURING_PROBE:'Снимок сменился во время проверки. Успех для новой сессии не подтверждён.',
 DEPENDENCY_MISSING:'На хосте не хватает зависимостей или модулей. Обновите серверную установку.',
 UPSTREAM_ERROR:'Ответ магазина не прошёл проверку.',
 PROBE_INVALID_REQUEST:'Проверьте сохранённые подключения и версии расширения/helper.',
 PROBE_FAILED:'Проверка не завершилась успешно. Подробности — в журнале хоста.',
};
const key=j=>`${j.store}/${j.scope}/${j.context_id}`;
export function probePresentation(row,job,importRow,now=Date.now()){
 if(!row)return {title:'Ещё не проверяли',detail:'После нового подтверждённого импорта проверка запускается отдельно.',tone:'',pending:false};
 if(row.phase==='running')return now-row.started_at<50000?
  {title:'Проверяю на сервере…',detail:'Один ограниченный запрос; корзина и заказы не изменяются.',tone:'wait',pending:true}:
  {title:'Проверка прервана или ответ потерян',detail:'Результат импорта не изменён. Проверку можно запустить вручную.',tone:'wait',pending:false};
 const r=row.result;
 if(row.import_stamp&&importRow&&row.import_stamp!==importStamp(importRow))return {
  title:'Есть более свежий импорт',detail:'Этот результат относится к предыдущей проверке. Дождитесь новой или запустите её вручную.',tone:'wait',pending:false};
 if(r.ok===true&&now-r.checked_at*1000>300000)return {
  title:'Результат проверки устарел',detail:'Последний запрос был успешен, но он не доказывает текущую доступность.',tone:'wait',pending:false};
 const title=r.ok===true?(job.store==='lavka'?'Стартовая страница Лавки доступна':'Пробный поиск прошёл'):
  r.code==='CHALLENGE_REQUIRED'?'Серверу нужна CAPTCHA':r.ok===false?'Серверная проверка не прошла':'Проверка не подтверждена';
 let detail=r.ok===true?'Проверена сохранённая сессия новым процессом на хосте. Вход, адрес доставки и уже запущенный MCP не проверены.':MESSAGES[r.code]??MESSAGES.PROBE_FAILED;
 if(importRow?.code==='UNKNOWN_RESULT')detail+=' Результат прежней передачи по-прежнему неизвестен; успешный запрос не подтверждает её запись.';
 if(r.retry_after_seconds)detail+=` Повтор не раньше чем через ${r.retry_after_seconds} с от времени проверки.`;
 detail+=' Код: '+r.code+'. Проверено: '+new Date(r.checked_at*1000).toLocaleString('ru-RU')+'.';
 return {title,detail,tone:r.ok===true?'good':r.ok===false?'bad':'wait',pending:false};
}
export async function mountProbeUI(api,doc){
 const open=doc.getElementById('open-server-probes');
 if(open)open.onclick=()=>api.tabs.create({url:api.runtime.getURL('connect.html')});
 const box=doc.getElementById('server-probe-results'),out=doc.getElementById('probe-message');
 if(!box||!out)return;
 const element=(tag,text,cls)=>{const e=doc.createElement(tag);if(text)e.textContent=text;if(cls)e.className=cls;return e;};
 let revision=0,timer=null;
 async function render(){
  const own=++revision;
  const data=await api.storage.local.get([CONNECTIONS,PROBES,JOURNAL]);
  if(own!==revision)return;
  const jobs=selectedJobs(data[CONNECTIONS]),rows=safeRows(data[PROBES]);
  const imports=Array.isArray(data[JOURNAL]?.rows)?data[JOURNAL].rows:[];
  box.replaceChildren();clearTimeout(timer);let next=Infinity;
  for(const job of jobs){
   const row=rows.find(r=>key(r)===key(job)),importRow=imports.find(r=>r.store===job.store&&r.scope===job.scope&&r.context===job.context_id);
   const view=probePresentation(row,job,importRow);
   const card=element('article','','connection'),head=element('div','','connection-head');
   head.append(element('strong',TITLES[job.store]+' · '+(job.scope==='account'?'Личный аккаунт':'Каталог')),
    element('span','','status-dot '+view.tone));
   card.append(head,element('p',view.title,'status-title'),element('p',view.detail,'status-detail'));
   const button=element('button','Проверить текущую сессию','secondary');button.disabled=view.pending;
   button.onclick=async()=>{
    button.disabled=true;out.textContent='Запрос проверки передан координатору расширения…';
    try{await queueManualProbe(api.storage.local,job);}
    catch{out.textContent='Не удалось передать запрос проверки. Перезагрузите расширение.';button.disabled=false;}
   };
   const actions=element('div','','actions');actions.append(button);card.append(actions);box.append(card);
   if(view.pending)next=Math.min(next,Math.max(1,row.started_at+50001-Date.now()));
  }
  if(!jobs.length)box.append(element('p','Сначала сохраните подключения к магазинам.','muted'));
  if(Number.isFinite(next)){timer=setTimeout(()=>void render().catch(()=>{}),next);timer.unref?.();}
 }
 api.storage.onChanged?.addListener((changes,area)=>{
  if(area==='local'&&[CONNECTIONS,PROBES,JOURNAL].some(k=>Object.hasOwn(changes,k))){
   if(changes[PROBES])out.textContent='Результаты проверки обновлены. Статусы импорта показаны отдельно выше.';
   return render().catch(()=>{out.textContent='Не удалось прочитать результаты проверок.';});
  }
 });
 const download=doc.getElementById('download-probes');
 if(download)download.onclick=async()=>{
  try{
   const rows=safeRows((await api.storage.local.get(PROBES))[PROBES]);
   const url=URL.createObjectURL(new Blob([JSON.stringify({format:'localcart.server.probes',version:1,rows},null,2)],{type:'application/json'}));
   const a=element('a');a.href=url;a.download='localcart-server-probes-'+Date.now()+'.json';doc.body.append(a);a.click();a.remove();
   setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch{out.textContent='Не удалось сохранить результаты проверок.';}
 };
 await render();
}
if(typeof chrome!=='undefined'&&typeof document!=='undefined')void mountProbeUI(chrome,document).catch(()=>{
 const out=document.getElementById('probe-message');if(out)out.textContent='Проверки сервера недоступны. Перезагрузите расширение.';
});
