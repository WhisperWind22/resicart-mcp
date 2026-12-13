import {registerCatalogWorker} from './browser-catalog-worker.mjs';
registerCatalogWorker(chrome);
import {registerServerProbes} from './server-probes.mjs';
registerServerProbes(chrome);
import {registerWatchdog} from './oneclick-watchdog.mjs';
registerWatchdog(chrome);
import {registerAutoRefresh} from './oneclick-auto.mjs';
registerAutoRefresh(chrome);
import {registerLavkaAuto,registerStoreAuto} from './lavka-auto.mjs';
registerLavkaAuto(chrome);
registerStoreAuto(chrome,'ozon');
/** Metadata-only broker for DevTools, which cannot call chrome.tabs directly. */
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
 if(sender.id!==chrome.runtime.id||!['lamoda_catalog_tab','wb_catalog_tab','lavka_history_tab','lavka_history_profile_tab','wb_history_tab','wb_history_profile_tab','ozon_order_history_profile_tab','lamoda_order_history_profile_tab'].includes(message?.operation))return;
 const orderStore=message.operation==='ozon_order_history_profile_tab'?'ozon':message.operation==='lamoda_order_history_profile_tab'?'lamoda':null;
 const wbCatalog=message.operation==='wb_catalog_tab';
 const wbHistory=['wb_history_tab','wb_history_profile_tab'].includes(message.operation);
 const profileHistory=orderStore!==null||['lavka_history_profile_tab','wb_history_profile_tab'].includes(message.operation);
 const history=message.operation==='lavka_history_tab'||profileHistory||wbHistory;
 if(Object.keys(message).sort().join(',')!=='operation,tabId'||!Number.isInteger(message.tabId)){
  respond({error:history?'BROWSER_HISTORY_PAGE_REQUIRED':'BROWSER_CATALOG_CAPTURE_FAILED'});return;
 }
 chrome.tabs.get(message.tabId).then(tab=>{
  const u=new URL(tab.url||'');
  const args=[...u.searchParams.keys()],unique=new Set(args).size===args.length;
  const orderPage=orderStore==='ozon'?u.hostname==='www.ozon.ru'&&unique&&(['/my/orderlist/','/my/orderlist'].includes(u.pathname)?
   args.every(k=>k==='selectedTab')&&(!u.searchParams.has('selectedTab')||u.searchParams.get('selectedTab')==='archive'):
   u.pathname==='/my/orderdetails/'&&args.includes('order')&&args.every(k=>['order','selectedTab'].includes(k))&&/^\d{6,20}-\d{3,20}$/.test(u.searchParams.get('order')||'')&&(!u.searchParams.has('selectedTab')||u.searchParams.get('selectedTab')==='archive')):
   orderStore==='lamoda'&&u.hostname==='www.lamoda.ru'&&!u.search&&(u.pathname==='/sales/order/history/'||/^\/sales\/order\/view\/order_id\/[A-Za-z0-9_-]{1,128}\/?$/.test(u.pathname));
  const pageMatches=orderStore?orderPage:wbHistory?['wildberries.ru','www.wildberries.ru'].includes(u.hostname)&&
    u.pathname==='/lk/myorders/archive'&&!u.search:history?u.href==='https://lavka.yandex.ru/history':wbCatalog?
    ['wildberries.ru','www.wildberries.ru'].includes(u.hostname)&&u.pathname==='/catalog/0/search.aspx'&&
    [...u.searchParams.keys()].every(k=>k==='search')&&u.searchParams.getAll('search').length===1:
    ['lamoda.ru','www.lamoda.ru'].includes(u.hostname)&&u.pathname==='/catalogsearch/result/'&&
    u.href.length<=12000&&[...u.searchParams.keys()].every(k=>
     ['q','oirutpspca','oirutpspsc','oirutpspid'].includes(k)&&u.searchParams.getAll(k).length===1)&&
    u.searchParams.getAll('q').length===1;
  const incognito=chrome.extension?.inIncognitoContext;
  if(typeof incognito!=='boolean'||tab.incognito!==incognito||history&&(profileHistory?incognito:!incognito)||u.protocol!=='https:'||u.username||u.password||u.port||u.hash||!pageMatches)
   throw Error();
  respond({id:tab.id,windowId:tab.windowId,incognito,url:u.href});
 }).catch(()=>respond({error:history?'BROWSER_HISTORY_PAGE_REQUIRED':'BROWSER_CATALOG_SEARCH_PAGE_REQUIRED'}));
 return true;
});
