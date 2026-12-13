import {collectBundle} from './diagnostic-bundle.mjs';

const LABELS={extension:'Расширение',helper:'Локальный Native Messaging helper',server:'Хост MCP'};
const STATUS={ok:'получен',partial:'получен частично',missing:'записей пока нет',busy:'журнал занят',
 unavailable:'недоступен',timeout:'превышено время ожидания',unsupported:'обновите helper / сервер',invalid:'неверный ответ'};

export function mountDiagnostics({document,chrome,loadBrowser,sendNative,safeBrowserError=()=>null,
    urlAPI=URL,uuid=()=>crypto.randomUUID()}){
 const status=document.getElementById('collect-status');
 const rows=document.getElementById('diagnostic-sources');
 const again=document.getElementById('collect-again');
 const download=document.getElementById('download-bundle');
 let active=false,blobURL=null;
 async function run(){
   if(active)return;
   active=true;again.disabled=true;download.hidden=true;rows.replaceChildren();
   status.textContent='Собираю журналы расширения, helper и MCP. Запросы к магазинам не выполняются.';
   try{
     const bundle=await collectBundle({loadBrowser,sendNative,safeBrowserError,uuid});
     for(const [key,source] of Object.entries(bundle.sources)){
       const row=document.createElement('p');
       row.textContent=`${LABELS[key]}: ${STATUS[source.status]??'недоступен'}; событий: ${source.events.length}`+
         (source.truncated?' (достигнут лимит экспорта)':'');
       if(key==='extension'&&source.timer_log)row.textContent+=
         `; журнал таймеров: ${source.timer_log.events.length} событий, ${source.timer_log.summary.runs_observed} запусков`;
       rows.appendChild(row);
     }
     const summary=document.createElement('p'),incidents=bundle.analysis.timer_summary.incidents;
     summary.textContent=incidents.length?'Остановки таймеров в сохранённом журнале: '+
       incidents.slice(0,5).map(e=>`${e.store}: ${e.code} (${e.count})`).join('; ')+'.':
       'В сохранённом журнале пока нет остановок таймеров. Это не проверка текущего доступа магазинов.';
     rows.appendChild(summary);
     if(bundle.analysis.native_success_with_unknown_legacy_code){
       const note=document.createElement('p');note.textContent=
         'Старые записи UNKNOWN с ok=true не считаются отказами импорта. Серверные ошибки относятся к указанному в файле интервалу наблюдений.';
       rows.appendChild(note);
     }
     if(blobURL)urlAPI.revokeObjectURL(blobURL);
     blobURL=urlAPI.createObjectURL(new Blob([JSON.stringify(bundle,null,2)],{type:'application/json'}));
     download.href=blobURL;
     download.download='localcart-diagnostics-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';
     download.hidden=false;
     status.textContent=bundle.complete?'Диагностика собрана.':
       'Собрано частично. Недоступные источники отмечены ниже.';
     download.click();
   }catch{
     status.textContent='Не удалось сформировать файл диагностики. Повторите сбор.';
   }finally{
     active=false;again.disabled=false;
   }
 }
 again.addEventListener('click',()=>void run());
 return {ready:run(),run,dispose:()=>{if(blobURL)urlAPI.revokeObjectURL(blobURL);}};
}

if(typeof document!=='undefined'&&typeof chrome!=='undefined'){
 // Dynamic imports keep the export controller testable without a browser.
 const {buildDiagnostics,safeDiagnosticCode}=await import('./oneclick-diagnostics.mjs');
 const {HOST}=await import('./native-bridge.mjs');
 const app=mountDiagnostics({document,chrome,safeBrowserError:safeDiagnosticCode,
   loadBrowser:async()=>{
     const key='localcart.oneclick.preferences.v1';
     const saved=(await chrome.storage.local.get(key))?.[key];
     const browserSource=saved?.browserSource??'profile';
     return buildDiagnostics(chrome.storage.local,{version:chrome.runtime.getManifest().version,browserSource});
   },
   sendNative:request=>chrome.runtime.sendNativeMessage(HOST,request)});
 window.addEventListener('pagehide',app.dispose,{once:true});
}
