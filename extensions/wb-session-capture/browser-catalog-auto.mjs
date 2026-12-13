import {recordTimerEvent} from './timer-diagnostics.mjs';
import {capture,send,reconcileGuard} from './browser-catalog.mjs';
import {bounded} from './oneclick.mjs';
import {recordDiagnostic,safeCatalogFailure} from './oneclick-diagnostics.mjs';

export const INTERVAL=300000;
const stampExpression='({origin:performance.timeOrigin,age:Date.now()-performance.timeOrigin,ready:document.readyState})';
export function createCatalogAuto(api,{clock=()=>performance.now(),schedule=setTimeout,cancel=clearTimeout,
 wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),take=capture,deliver=send,guardCheck=reconcileGuard,onState=()=>{},nativeTimeout=60000,store='lamoda',
 readTab,readStamp,reloadPage,tabId=api.devtools?.inspectedWindow?.tabId}={}){
 const incognito=api.extension?.inIncognitoContext;
 const browserSource=incognito===true?'incognito':'profile';
 let generationID=null,runID=null,startedAt=null,scheduledAt=null,scheduledClock=null,trigger='user';
 const trace=event=>recordTimerEvent(api.storage.local,{engine:'browser_catalog',store,scope:'catalog',browser_source:browserSource,context_is_home:binding?.context==='home',generation_id:generationID,...(runID?{run_id:runID}:{}),trigger,...event});
 let active=false,busy=false,unknown=false,timer=null,generation=0,binding=null;
 if(!['lamoda','wildberries'].includes(store))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
 const title=store==='lamoda'?'Lamoda':'WB';
 let autoSchedule=true;
 const state=()=>({active,busy,unknown,context:binding?.context});
 const publish=(message)=>onState({...state(),message});
 const record=(phase,result,imported)=>bounded(recordDiagnostic(api.storage.local,{store,scope:'catalog',
  browser_source:browserSource,code:'CATALOG_AUTO_RESULT',catalog_phase:phase,catalog_result:result,imported}),1000).catch(()=>{});
 const tab=async()=>{
  const t=await bounded(readTab?readTab():api.runtime.sendMessage({operation:store==='lamoda'?'lamoda_catalog_tab':'wb_catalog_tab',tabId}),10000);
  if(api.extension?.inIncognitoContext!==incognito||t?.error||t?.incognito!==incognito)throw Error('BROWSER_CATALOG_SEARCH_PAGE_REQUIRED');
  return {...t,query:new URL(t.url).searchParams.get(store==='lamoda'?'q':'search')?.trim()};
 };
 const same=t=>t.id===binding.id&&t.windowId===binding.windowId&&t.incognito===binding.incognito&&t.query===binding.query;
 const stamp=()=>readStamp?bounded(readStamp(),5000):bounded(new Promise((resolve,reject)=>api.devtools.inspectedWindow.eval(stampExpression,(r,e)=>{
  if(e)reject(Error('BROWSER_CATALOG_CAPTURE_FAILED'));
  else if(!Number.isFinite(r?.origin))reject(Error('BROWSER_CATALOG_CLOCK_INVALID'));else resolve(r);
 })),5000);
 const stop=()=>{const running=active;active=false;generation++;if(timer!==null)cancel(timer);timer=null;
  if(running){void record('stop','STOPPED',unknown?null:false);void trace({event:'disabled',trigger:'user',stage:'stop',code:'STOPPED'});}publish('Автообновление остановлено.');};
 const run=async()=>{
  if(!active||busy||unknown)return;
  const own=generation;busy=true;let captureID=null,stage='tab';
  runID=crypto.randomUUID();startedAt=Date.now();const startedClock=clock();
  void trace({event:'started',stage,code:'RUNNING',started_at:startedAt,...(scheduledAt!==null?{scheduled_at:scheduledAt,lag_ms:Math.max(0,Math.round(startedClock-scheduledClock))}:{})});
  const current=()=>active&&generation===own;
  publish(`Обновляю выбранный поиск ${title}.`);
  try{
   stage='preflight';await bounded(guardCheck(api,{store,context:binding.context}),nativeTimeout);if(!current())return;
   stage='tab';
   if(!same(await tab()))throw Error('TAB_CHANGED');
   // One normal reload per cycle; never re-date an unchanged document.
   stage='before_reload';const before=await stamp();if(!current())return;
   stage='reload';
   if(reloadPage)await bounded(reloadPage(),5000);else api.devtools.inspectedWindow.reload({});
   // Lamoda's automatic JS check can finish after a minute. Observe this one
   // navigation only; a manual challenge still stops immediately.
   const checkDeadline=clock()+90000;let deadline=clock()+30000,fresh=null;
   while(current()&&clock()<deadline){
    await wait(1000);if(!current())return;
    if(!same(await tab()))throw Error('TAB_CHANGED');
    stage='navigation';let after;
    try{after=await stamp();}
    catch(e){
     // Chrome can destroy the old evaluation context during this one reload.
     // Wait for its replacement within the same budget; never reload/retry HTTP.
     if(e?.message==='BROWSER_CATALOG_CAPTURE_FAILED'){
      await trace({event:'skipped',stage:'navigation',code:'BROWSER_CATALOG_CAPTURE_FAILED'});
      continue;
     }
     throw e;
    }
    if(after.origin!==before.origin&&after.ready==='complete'){fresh=after;break;}
   }
   if(!current())return;
   if(!fresh)throw Error('BROWSER_CATALOG_RELOAD_TIMEOUT');
   let snapshot,lastError;
   while(current()&&clock()<deadline){
    if(!same(await tab()))throw Error('TAB_CHANGED');
    stage='capture';let candidate;
    try{candidate=await bounded(take(api,{context:binding.context,store}),15000);}
    catch(e){
     if(!['BROWSER_CATALOG_LAYOUT_UNSUPPORTED','BROWSER_CATALOG_PRODUCTS_MISSING'].includes(e?.message)&&
        !(store==='lamoda'&&e?.message==='BROWSER_CATALOG_CHECK_PENDING'))throw e;
     if(store==='lamoda'&&e?.message==='BROWSER_CATALOG_CHECK_PENDING'&&deadline<checkDeadline){
      deadline=checkDeadline;
      publish('Lamoda выполняет автоматическую проверку. Ожидаю появления товаров до 90 секунд.');
     }
     lastError=e;await wait(1000); // React may mount its grid after document.readyState=complete.
     continue;
    }
    if(!current())return;
    if(!same(await tab())||candidate.query!==binding.query)throw Error('TAB_CHANGED');
    stage='freshness';const latest=await stamp();
    if(!Number.isFinite(latest.age)||latest.age<0)throw Error('BROWSER_CATALOG_CLOCK_INVALID');
    if(latest.age>60000)throw Error('BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED');
    if(latest.origin===fresh.origin){snapshot=candidate;break;}
    // Discard the projection, then wait for a new ready document and capture
    // it from scratch within the original budget. Never reload or send here.
    lastError=Error('BROWSER_CATALOG_DOCUMENT_CHANGED');
    await trace({event:'skipped',stage:'freshness',code:'BROWSER_CATALOG_DOCUMENT_CHANGED'});
    fresh=null;stage='navigation';
    while(current()&&clock()<deadline){
     await wait(1000);if(!current())return;
     if(!same(await tab()))throw Error('TAB_CHANGED');
     let next;
     try{next=await stamp();}
     catch(e){if(e?.message==='BROWSER_CATALOG_CAPTURE_FAILED')continue;throw e;}
     if(next.origin!==before.origin&&next.ready==='complete'){fresh=next;break;}
    }
    if(!fresh)break;
   }
   if(!current())return;
   if(!snapshot||clock()>deadline)throw lastError||Error('BROWSER_CATALOG_RELOAD_TIMEOUT');
   if(!current())return;
   if(clock()>deadline)throw Error('BROWSER_CATALOG_RELOAD_TIMEOUT');
   captureID=snapshot.capture_id;
   // The native guard reserves durable custody before dispatch.
   stage='dispatch';unknown=true;
   publish(`Передаю каталог. Код снимка: ${captureID}. Ожидаю подтверждение не более 60 секунд.`);
   const receipt=await bounded(deliver(api,snapshot,{mayDispatch:()=>current()&&clock()<=deadline}),nativeTimeout);unknown=false;
   await record('dispatch','IMPORTED',true);
   await trace({event:'finished',stage:'receipt',code:'IMPORTED',capture_id:captureID,started_at:startedAt,finished_at:Date.now(),duration_ms:Math.max(0,Math.round(clock()-startedClock))});
   publish(`Принято товаров: ${receipt.items}. Код снимка: ${receipt.capture_id}. Срок — 10 минут.`);
   if(current()&&autoSchedule){scheduledAt=Date.now()+INTERVAL;scheduledClock=clock()+INTERVAL;timer=schedule(()=>{trigger='alarm';return run();},INTERVAL);await trace({event:'scheduled',stage:'schedule',code:'SCHEDULED',scheduled_at:scheduledAt});}
  }catch(e){
   active=false;generation++;
   if(['BROWSER_CATALOG_FENCE_PENDING','BROWSER_CATALOG_FENCE_UNAVAILABLE'].includes(e?.message))unknown=true;
   const code=safeCatalogFailure(e?.message);
   await record(stage,code,unknown?null:false);
   await trace({event:'paused',stage,code,...(captureID?{capture_id:captureID}:{}),started_at:startedAt,finished_at:Date.now(),duration_ms:Math.max(0,Math.round(clock()-startedClock))});
   if(unknown)await trace({event:'paused',stage:'dispatch',code:'SESSION_SYNC_OUTCOME_UNKNOWN',...(captureID?{capture_id:captureID}:{}),started_at:startedAt,finished_at:Date.now(),duration_ms:Math.max(0,Math.round(clock()-startedClock))});
   publish(`Автообновление остановлено: ${code} (${stage}).${captureID?` Код снимка: ${captureID}.`:''}${unknown?' Исход передачи неизвестен; проверьте импорт на хосте.':''}`);
  }finally{busy=false;publish();}
 };
 const start=async (context,{expectedBinding,scheduleNext=true,eventTrigger='user',generationId}={})=>{
  if(active||busy||unknown)return;
  if(typeof incognito!=='boolean'||api.extension?.inIncognitoContext!==incognito||(!api.devtools?.inspectedWindow&&!(readTab&&readStamp&&reloadPage))||
   !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context))throw Error('BROWSER_CATALOG_DEVTOOLS_REQUIRED');
  if(!['user','alarm'].includes(eventTrigger)||(generationId!==undefined&&(typeof generationId!=='string'||
   !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(generationId))))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  autoSchedule=scheduleNext;generationID=generationId??crypto.randomUUID();runID=null;scheduledAt=null;scheduledClock=null;trigger=eventTrigger;
  const own=++generation;busy=true;publish(`Проверяю выбранную вкладку ${title}.`);
  try{
   const selected=await tab();if(own!==generation)return;
   if(expectedBinding&&!['id','windowId','incognito','query'].every(key=>selected[key]===expectedBinding[key]))throw Error('TAB_CHANGED');
   binding={...selected,context};active=true;if(trigger==='user')void trace({event:'enabled',stage:'intent',code:'ENABLED'});
  }finally{busy=false;publish();}
  if(!active||own!==generation)return;
  publish(`Обновляю выбранный поиск ${title}.`);
  await run();
 };
 const reconcile=async(context=binding?.context)=>{
  if(active||busy)return;
  busy=true;publish('Проверяю квитанцию на хосте. Новая передача не выполняется.');
  try{
   if(typeof context!=='string'||!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context))throw Error('BROWSER_CATALOG_FENCE_UNAVAILABLE');
   unknown=true;
   await bounded(guardCheck(api,{store,context}),nativeTimeout);unknown=false;
   await trace({event:'recovered',trigger:'receipt',stage:'receipt',code:'FENCE_CLEAR'});
   publish('Неподтверждённых передач нет. Срок снимка не продлён; автообновление можно включить снова.');
  }catch{unknown=true;await trace({event:'paused',trigger:'receipt',stage:'receipt',code:'SESSION_SYNC_OUTCOME_UNKNOWN'});publish('Квитанция не подтверждена. Повтор передачи заблокирован; исход остаётся неизвестным.');}
  finally{busy=false;publish();}
 };
 return {start,stop,state,reconcile};
}
