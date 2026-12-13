import {createCatalogAuto} from './browser-catalog-auto.mjs';
function bind(store,prefix){
const start=document.querySelector(`#${prefix}-catalog-auto-start`),stop=document.querySelector(`#${prefix}-catalog-auto-stop`),
 status=document.querySelector(`#${prefix}-catalog-auto-status`),context=document.querySelector(`#${prefix}-catalog-context`),
 manual=document.querySelector(`#capture-${prefix}-catalog`),recover=document.querySelector(`#${prefix}-catalog-auto-recover`);
const normal=chrome.extension?.inIncognitoContext===false;
const render=s=>{
 if(s.message)status.textContent=s.message;
 start.disabled=s.active||s.busy||s.unknown;
 stop.disabled=!s.active&&!s.enabled;
 context.disabled=s.active||s.busy||s.unknown;
 manual.disabled=s.active||s.busy||s.unknown;
 recover.disabled=s.active||s.busy;
};
const request=async(action,extra={})=>{const result=await chrome.runtime.sendMessage({operation:'catalog_worker_'+action,store,...extra});if(result?.error)throw Error(result.error);render(result||{});return result;};
const auto=normal?{start:async context=>{
 let tabId=chrome.devtools?.inspectedWindow?.tabId;
 if(!Number.isInteger(tabId)){
  const tabs=await chrome.tabs.query({url:store==='lamoda'?['https://lamoda.ru/catalogsearch/result/*','https://www.lamoda.ru/catalogsearch/result/*']:['https://wildberries.ru/catalog/0/search.aspx*','https://www.wildberries.ru/catalog/0/search.aspx*']});
  const selected=tabs.filter(t=>t.incognito===false);if(selected.length!==1)throw Error('TAB_CHANGED');tabId=selected[0].id;
 }
 return request('enable',{context,tabId});
},stop:()=>request('disable'),reconcile:()=>request('reconcile'),state:()=>({unknown:true})}:createCatalogAuto(chrome,{store,onState:render});
if(normal){void request('status').catch(()=>{});setInterval(()=>{void request('status').catch(()=>{});},2000);}
start.onclick=async()=>{
 if(manual.disabled)return;
 try{await auto.start(context.value);}catch{status.textContent=normal?'Откройте одну поисковую вкладку магазина в обычном профиле и проверьте разрешение scripting.':'Откройте DevTools → ResiCart в поисковой вкладке магазина того же профиля Chrome.';}
};
stop.onclick=()=>auto.stop();
recover.onclick=async()=>{
 if(manual.disabled&&!auto.state().unknown)return;
 await auto.reconcile();
};
if(!normal)window.addEventListener('pagehide',()=>auto.stop(),{once:true});

}
bind('lamoda','lamoda');
bind('wildberries','wb');
