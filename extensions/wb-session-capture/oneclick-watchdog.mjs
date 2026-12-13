/** Metadata-only debugger cleanup survives the dashboard closing. No traffic/cookies here. */
import {validateBrowserSource} from './stores.mjs';
const KEY='localcart.wb.capture.lease.v1',PREFIX='localcart-wb-capture-';
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function createWatchdog(api,{now=Date.now,store='wildberries'}={}){
 if(!['wildberries','lenta','kuper','samokat','perekrestok','pyaterochka'].includes(store))throw Error('CONFIG_INVALID');
 const lenta=store==='lenta',kuper=store==='kuper',samokat=store==='samokat',perekrestok=store==='perekrestok',pyaterochka=store==='pyaterochka',x5=perekrestok||pyaterochka,manual=kuper||samokat||x5;
 const leaseKey=manual?`localcart.${store}.capture.lease.v1`:lenta?'localcart.lenta.capture.lease.v1':KEY,leasePrefix=manual?`localcart-${store}-capture-`:lenta?'localcart-lenta-capture-':PREFIX;
 const watch=manual?`localcart_${store}_watch`:lenta?'localcart_lenta_watch':'localcart_wb_watch',unwatch=manual?`localcart_${store}_unwatch`:lenta?'localcart_lenta_unwatch':'localcart_wb_unwatch';
 // Chrome shares storage.session between split contexts. Keep each worker's
 // cleanup lease separate so closing a normal dashboard cannot erase a private lease.
 const contextIncognito=api.extension?.inIncognitoContext;
 const key=contextIncognito===true?leaseKey:contextIncognito===false?leaseKey+'.profile':null;
 const prefix=contextIncognito===false?leasePrefix+'profile-':leasePrefix;
 let chain=Promise.resolve();const serial=f=>{const p=chain.then(f);chain=p.catch(()=>{});return p;};
 const read=async()=>{if(key===null)return null;const r=(await api.storage.session.get(key))[key];return r&&UUID.test(r.leaseId)&&Number.isInteger(r.tabId)&&Number.isInteger(r.ownerTabId)?r:null;};
 async function remove(r,detach){
  if(detach)try{await api.debugger.detach({tabId:r.tabId});}catch{}
  await api.alarms.clear(prefix+r.leaseId);await api.storage.session.remove(key);
 }
 const ownerURL=url=>typeof url==='string'&&(manual?url===api.runtime.getURL(`${store}-catalog.html`):url.split('#')[0]===api.runtime.getURL('connect.html')||lenta&&(url===api.runtime.getURL('store-refresh.html')+'?store=lenta'||url===api.runtime.getURL('lenta-catalog.html'))||!lenta&&contextIncognito===false&&url===api.runtime.getURL('store-refresh.html')+'?store=wildberries');
 const caller=s=>s?.id===api.runtime.id&&ownerURL(s.url);
 const refuse=reason=>store==='wildberries'?{ok:false,reason}:{ok:false};
 return {
  handle:(q,s)=>serial(async()=>{
   let failureStage='internal_other';
   try{
    if(s?.id!==api.runtime.id)return refuse('sender_id');
    if(!caller(s))return refuse('sender_url');
    if(!q||!UUID.test(q.leaseId))return refuse('request_invalid');
    failureStage='internal_read';
    const r=await read();
    if(q.operation===unwatch){
     if(Object.keys(q).sort().join(',')!=='leaseId,operation')return refuse('request_invalid');
     if(r?.leaseId!==q.leaseId)return refuse('lease_mismatch');failureStage='internal_cleanup';await remove(r,false);return {ok:true};
    }
    if(q.operation!==watch||!['leaseId,operation,ownerTabId,tabId','browserSource,leaseId,operation,ownerTabId,tabId'].includes(Object.keys(q).sort().join(','))||
     !Number.isInteger(q.tabId)||!Number.isInteger(q.ownerTabId)||q.ownerTabId===q.tabId)return refuse('request_invalid');
    if(Object.hasOwn(q,'browserSource')&&!['profile','incognito'].includes(q.browserSource))return refuse('request_invalid');
    const incognito=validateBrowserSource(Object.hasOwn(q,'browserSource')?q.browserSource:'incognito')==='incognito';
    if((samokat||x5)&&incognito)return refuse('request_invalid');
    if(contextIncognito!==incognito||api.extension?.inIncognitoContext!==incognito)return refuse('worker_profile');
    if(r){if(r.until>now())return refuse('active_lease');failureStage='internal_cleanup';await remove(r,true);}
    failureStage='internal_lookup';
    const [owner,tab]=await Promise.all([api.tabs.get(q.ownerTabId),api.tabs.get(q.tabId)]);
    const u=new URL(tab.url);
    const queryParam=x5?'text':samokat?'value':'q';
    const page=manual?(pyaterochka?u.origin==='https://5ka.ru':perekrestok?['https://perekrestok.ru','https://www.perekrestok.ru'].includes(u.origin):u.origin===(samokat?'https://samokat.ru':'https://web.kuper.ru'))&&u.pathname===(pyaterochka?'/search/':kuper?'/multisearch':'/search')&&[...u.searchParams.keys()].join(',')===queryParam&&u.searchParams.getAll(queryParam).length===1&&Boolean(u.searchParams.get(queryParam)?.trim())&&u.searchParams.get(queryParam).length<=200:lenta?u.origin==='https://lenta.com'&&!u.search&&(u.pathname==='/'||/^\/search\/[^/]{1,1200}\/$/.test(u.pathname)):
     u.origin==='https://www.wildberries.ru'&&(u.pathname==='/'||/^\/catalog\/(?:0\/search\.aspx|[0-9]+\/detail\.aspx)$/.test(u.pathname));
    if(owner.id!==q.ownerTabId)return refuse('owner_id');
    if(tab.id!==q.tabId)return refuse('target_id');
    if(owner.incognito!==incognito)return refuse('owner_profile');
    if(tab.incognito!==incognito)return refuse('target_profile');
    if(owner.windowId!==tab.windowId)return refuse('owner_window');
    if(!ownerURL(owner.url))return refuse('owner_url');
    if(u.username||u.password||u.hash||!page)return refuse('target_page');
    const record={leaseId:q.leaseId,tabId:q.tabId,ownerTabId:q.ownerTabId,browser_source:incognito?'incognito':'profile',until:now()+60000};
    failureStage='internal_write';
    await api.storage.session.set({[key]:record});
    failureStage='internal_alarm';
    await api.alarms.create(prefix+q.leaseId,{when:record.until});return {ok:true};
   }catch{return refuse(failureStage);}
  }),
  removed:tabId=>serial(async()=>{const r=await read();if(r&&(r.ownerTabId===tabId||r.tabId===tabId))await remove(r,true);}),
  alarm:a=>serial(async()=>{const r=await read();if(r&&a.name===prefix+r.leaseId)await remove(r,true);}),
  detached:source=>serial(async()=>{const r=await read();if(r&&r.tabId===source.tabId)await remove(r,false);})
 };
}
export function registerWatchdog(api){
 const w=createWatchdog(api),lenta=createWatchdog(api,{store:'lenta'}),kuper=createWatchdog(api,{store:'kuper'}),samokat=createWatchdog(api,{store:'samokat'}),perekrestok=createWatchdog(api,{store:'perekrestok'}),pyaterochka=createWatchdog(api,{store:'pyaterochka'});
 api.runtime.onMessage.addListener((q,s,respond)=>{
  const worker=['localcart_wb_watch','localcart_wb_unwatch'].includes(q?.operation)?w:['localcart_lenta_watch','localcart_lenta_unwatch'].includes(q?.operation)?lenta:['localcart_kuper_watch','localcart_kuper_unwatch'].includes(q?.operation)?kuper:['localcart_samokat_watch','localcart_samokat_unwatch'].includes(q?.operation)?samokat:['localcart_perekrestok_watch','localcart_perekrestok_unwatch'].includes(q?.operation)?perekrestok:['localcart_pyaterochka_watch','localcart_pyaterochka_unwatch'].includes(q?.operation)?pyaterochka:null;
  if(!worker)return;
  worker.handle(q,s).then(respond,()=>respond({ok:false}));return true;
 });
 api.tabs.onRemoved.addListener(id=>{void w.removed(id).catch(()=>{});void lenta.removed(id).catch(()=>{});void kuper.removed(id).catch(()=>{});void samokat.removed(id).catch(()=>{});void perekrestok.removed(id).catch(()=>{});void pyaterochka.removed(id).catch(()=>{});});
 api.alarms.onAlarm.addListener(a=>{if(a.name.startsWith(PREFIX))void w.alarm(a).catch(()=>{});if(a.name.startsWith('localcart-lenta-capture-'))void lenta.alarm(a).catch(()=>{});if(a.name.startsWith('localcart-kuper-capture-'))void kuper.alarm(a).catch(()=>{});if(a.name.startsWith('localcart-samokat-capture-'))void samokat.alarm(a).catch(()=>{});if(a.name.startsWith('localcart-perekrestok-capture-'))void perekrestok.alarm(a).catch(()=>{});if(a.name.startsWith('localcart-pyaterochka-capture-'))void pyaterochka.alarm(a).catch(()=>{});});
 api.debugger.onDetach.addListener(s=>{void w.detached(s).catch(()=>{});void lenta.detached(s).catch(()=>{});void kuper.detached(s).catch(()=>{});void samokat.detached(s).catch(()=>{});void perekrestok.detached(s).catch(()=>{});void pyaterochka.detached(s).catch(()=>{});});
}
