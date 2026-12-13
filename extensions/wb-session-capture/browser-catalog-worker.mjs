/** Normal-profile catalogue alarms. Fixed DOM projections; no DevTools lifetime. */
import {createCatalogAuto,INTERVAL} from './browser-catalog-auto.mjs';
import {capture,projectCatalog,projectWbCatalog} from './browser-catalog.mjs';
import {bounded} from './oneclick.mjs';
import {safeCatalogFailure} from './oneclick-diagnostics.mjs';
import {recordTimerEvent} from './timer-diagnostics.mjs';
export const WORKER_KEY='localcart.catalog.worker.v1.';
export const ALARM='localcart.catalog.worker.';
export const SESSION_KEY='localcart.catalog.browser-session.v1';
const metadataWrites=new WeakMap();
const serialMetadata=(storage,fn)=>{const previous=metadataWrites.get(storage)??Promise.resolve();const next=previous.catch(()=>{}).then(fn);metadataWrites.set(storage,next.catch(()=>{}));return next;};
const stores=['lamoda','wildberries'];
const canonical=(tab,store)=>{const t=catalogTab(tab,store);return `https://www.${store==='lamoda'?'lamoda':'wildberries'}.ru${store==='lamoda'?'/catalogsearch/result/?q=':'/catalog/0/search.aspx?search='}${encodeURIComponent(t.query)}`;};
export const RECOVERY_INTERVAL=20000,MAX_RECOVERY=3;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const integer=x=>Number.isSafeInteger(x)&&x>=0;
export function catalogTab(tab,store){
 let u;try{u=new URL(tab?.url||'');}catch{throw Error('TAB_CHANGED');}
 const keys=store==='lamoda'?['q','oirutpspca','oirutpspsc','oirutpspid']:['search'];
 const parameter=store==='lamoda'?'q':'search',query=u.searchParams.get(parameter)?.trim();
 if(!stores.includes(store)||!Number.isInteger(tab?.id)||!Number.isInteger(tab.windowId)||tab.incognito!==false||
  u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.href.length>12000||
  !(store==='lamoda'?['lamoda.ru','www.lamoda.ru']:['wildberries.ru','www.wildberries.ru']).includes(u.hostname)||
  u.pathname!==(store==='lamoda'?'/catalogsearch/result/':'/catalog/0/search.aspx')||
  [...u.searchParams.keys()].some(k=>!keys.includes(k)||u.searchParams.getAll(k).length!==1)||
  u.searchParams.getAll(parameter).length!==1||!query||query.length>200||/[\x00-\x1f]/.test(query))throw Error('TAB_CHANGED');
 return {id:tab.id,windowId:tab.windowId,incognito:false,query,url:u.href};
}
function documentStamp(){return {origin:performance.timeOrigin,age:Date.now()-performance.timeOrigin,ready:document.readyState};}
export function createCatalogWorker(api,{now:clock=()=>Date.now(),controller=createCatalogAuto,take=capture}={}){
 const now=()=>{const value=clock();if(!integer(value))throw Error('BROWSER_CATALOG_CLOCK_INVALID');return value;};
 const running=new Map(),admitting=new Set(),intents=new Map(),enabling=new Set();
 const normal=()=>{if(api.extension?.inIncognitoContext!==false)throw Error('BROWSER_CATALOG_SEARCH_PAGE_REQUIRED');};
 const key=store=>WORKER_KEY+store;
 const pendingKey=(store,id)=>`${store==='lamoda'?'lamoda':'wb'}CatalogAutoPending:${id}`;
 const read=async store=>{
  normal();if(!stores.includes(store))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  const r=(await api.storage.local.get(key(store)))[key(store)];
  if(!r)return null;
  if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join(',')!==(r.version===2?'active,attempts,binding,enabled,generation,message,nextAt,phase,recovery,store,unknown,version':'active,attempts,binding,enabled,generation,message,nextAt,phase,store,unknown,version')||
   ![1,2].includes(r.version)||r.store!==store||!r.binding||typeof r.binding!=='object'||Array.isArray(r.binding)||
   Object.keys(r.binding).sort().join(',')!=='context,id,incognito,query,windowId'||
   !integer(r.binding.id)||!integer(r.binding.windowId)||r.binding.incognito!==false||
   typeof r.binding.query!=='string'||!r.binding.query.trim()||r.binding.query.length>200||/[\x00-\x1f]/.test(r.binding.query)||
   typeof r.binding.context!=='string'||!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(r.binding.context)||
   typeof r.generation!=='string'||!UUID.test(r.generation)||typeof r.active!=='boolean'||typeof r.enabled!=='boolean'||typeof r.unknown!=='boolean'||
   !['waiting','running','paused','recovery','reconciling'].includes(r.phase)||!integer(r.attempts)||r.attempts>MAX_RECOVERY||
   typeof r.message!=='string'||r.message.length>2000||!(r.nextAt===null||integer(r.nextAt))||
   (r.active&&(!r.enabled||r.unknown||!['waiting','running'].includes(r.phase)))||
   (['waiting','recovery'].includes(r.phase)&&!integer(r.nextAt))||
   (['running','paused','reconciling'].includes(r.phase)&&r.nextAt!==null)||
   (['recovery','reconciling'].includes(r.phase)&&(!r.enabled||!r.unknown||r.active)))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  if(r.version===2&&(Object.keys(r.recovery??{}).sort().join(',')!=='epoch,url'||!UUID.test(r.recovery.epoch)||
   r.recovery.url!==canonical({...r.binding,url:r.recovery.url},store)||
   catalogTab({...r.binding,url:r.recovery.url},store).query!==r.binding.query))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  return r;
 };
 const session=async(startup=false)=>{
  if(!api.storage.session)return null;
  return serialMetadata(api.storage.session,async()=>{
  const s=api.storage.session,current=(await s.get(SESSION_KEY))[SESSION_KEY];
  if(!startup&&current&&Object.keys(current).sort().join(',')==='id,startup'&&UUID.test(current.id)&&typeof current.startup==='boolean')return current;
  const witness={id:crypto.randomUUID(),startup};await s.set({[SESSION_KEY]:witness});return witness;
  });
 };
 // Serialize only small metadata writes. Stop invalidates intent immediately,
 // then waits for any older in-flight write before persisting its durable opt-out.
 const intended=r=>!intents.has(r.store)||intents.get(r.store)===r.generation;
 const write=r=>serialMetadata(api.storage.local,async()=>{
  if(!intended(r))return false;
  await api.storage.local.set({[key(r.store)]:r});return true;
 });
 const current=async r=>intended(r)&&(await read(r.store))?.generation===r.generation&&intended(r);
 const clear=store=>api.alarms.clear(ALARM+store);
 const trace=(r,event)=>recordTimerEvent(api.storage.local,{engine:'browser_catalog',store:r.store,scope:'catalog',browser_source:'profile',context_is_home:r.binding.context==='home',generation_id:r.generation,...event});
 const arm=async r=>{if(!await current(r))return;if(r.enabled&&((r.active&&r.phase==='waiting')||(r.unknown&&r.phase==='recovery'))&&integer(r.nextAt)){await api.alarms.create(ALARM+r.store,{when:Math.max(now()+1000,r.nextAt)});void trace(r,{event:'scheduled',trigger:'alarm',stage:'schedule',code:'SCHEDULED',scheduled_at:r.nextAt});}};
 const tab=async r=>{
  normal();let selected;
  try{selected=await bounded(api.tabs.get(r.binding.id),10000);}catch{throw Error('TAB_UNAVAILABLE');}
  selected=catalogTab(selected,r.store);
  if(!['id','windowId','incognito','query'].every(k=>selected[k]===r.binding[k]))throw Error('TAB_CHANGED');
  return selected;
 };
 // Only an explicit enable writes v2 recovery consent. A trusted browser startup
 // can replace a missing tab with one exact normal-profile search, never a receipt.
 const recoverBinding=async r=>{
  if(r.version!==2)return r;
  const epoch=await session();if(!epoch?.startup||epoch.id===r.recovery.epoch)return r;
  if(!await current(r))return r;
  // Consume this startup even if recovery is refused, so a later user closure
  // or a later receipt cannot activate a stale startup allowance.
  r={...r,recovery:{...r.recovery,epoch:epoch.id}};await write(r);
  if(!r.enabled||!r.active||r.unknown||r.phase!=='waiting')return r;
  try{await tab(r);return r;}catch(e){if(e.message!=='TAB_UNAVAILABLE')return r;}
  if((await api.storage.local.get(pendingKey(r.store,r.binding.id)))[pendingKey(r.store,r.binding.id)])return r;
  const tabs=await api.tabs.query({});
  const matches=tabs.filter(t=>{try{return canonical(t,r.store)===r.recovery.url;}catch{return false;}});
  if(matches.length!==1)return r;
  const selected=catalogTab(matches[0],r.store);
  if((await api.storage.local.get(pendingKey(r.store,selected.id)))[pendingKey(r.store,selected.id)])return r;
  const origin=r.store==='lamoda'?'https://*.lamoda.ru/*':'https://*.wildberries.ru/*';
  if(!await api.permissions.contains({permissions:['scripting'],origins:[origin]})||!await current(r))return r;
  const latest=await read(r.store);
  if(!['version','store','generation','enabled','active','unknown','phase','nextAt','attempts','message'].every(k=>latest?.[k]===r[k])||
   !['context','id','windowId','incognito','query'].every(k=>latest.binding[k]===r.binding[k])||
   !['epoch','url'].every(k=>latest.recovery[k]===r.recovery[k]))return latest;
  const {url,...binding}=selected;
  const next={...r,binding:{...binding,context:r.binding.context},recovery:{...r.recovery,epoch:epoch.id}};
  if(!await current(r))return await read(r.store);
  await write(next);return next;
 };
 const execute=async(r,func)=>{
  await tab(r);
  const frames=await bounded(api.scripting.executeScript({target:{tabId:r.binding.id},func,world:'ISOLATED'}),15000);
  if(!Array.isArray(frames)||frames.length!==1||frames[0].frameId!==0||frames[0].error)throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  await tab(r);return frames[0].result;
 };
 const readStamp=async r=>{
  let value;
  try{value=await execute(r,documentStamp);}
  catch(e){
   if(['TAB_CHANGED','BROWSER_CATALOG_SEARCH_PAGE_REQUIRED','BROWSER_CATALOG_CLOCK_INVALID','NATIVE_TIMEOUT'].includes(e?.message))throw e;
   throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  }
  // Chrome can remove the old frame before its replacement becomes injectable.
  if(value==null)throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  if(!Number.isFinite(value.origin))throw Error('BROWSER_CATALOG_CLOCK_INVALID');
  return value;
 };
 const options=r=>({store:r.store,tabId:r.binding.id,
  readTab:()=>tab(r),readStamp:()=>readStamp(r),reloadPage:async()=>{
   await tab(r);if(!intended(r))return;
   await api.tabs.reload(r.binding.id,{});
  },
  take:(_,opts)=>take(api,{...opts,readTab:()=>tab(r),project:func=>{
   if(func!==(r.store==='lamoda'?projectCatalog:projectWbCatalog))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
   return execute(r,func);
  }}),
  onState:s=>{const owned=running.get(r.store);if(owned)owned.state={...s,message:s.message??owned.state?.message};}
 });
 const run=async (r,eventTrigger='user')=>{
  if(running.has(r.store)||admitting.has(r.store))return;
  admitting.add(r.store);
  try{if(!await current(r))return;
  r={...r,phase:'running',nextAt:null};await write(r);
  // Recheck synchronously at admission: stop may arrive during the storage read
  // or before this continuation, while no controller exists for it to stop.
  if(!await current(r)||!intended(r))return;
  const owned={auto:controller(api,options(r)),state:null};running.set(r.store,owned);
  try{
   await owned.auto.start(r.binding.context,{expectedBinding:r.binding,scheduleNext:false,eventTrigger,generationId:r.generation});
   if(!await current(r))return;
   const s=owned.auto.state();
   r={...r,enabled:s.active||s.unknown,active:s.active&&!s.unknown,unknown:s.unknown,attempts:0,
    phase:s.unknown?'recovery':s.active?'waiting':'paused',
    nextAt:s.unknown?now()+RECOVERY_INTERVAL:s.active?now()+INTERVAL:null,message:owned.state?.message||''};
   await write(r);await arm(r);
  }catch(e){
   if(await current(r)){
    const code=safeCatalogFailure(e?.message);
    await write({...r,enabled:false,active:false,phase:'paused',nextAt:null,message:code});
    // start() can reject its first tab read before the controller emits a run.
    if(['TAB_UNAVAILABLE','TAB_CHANGED','BROWSER_CATALOG_SEARCH_PAGE_REQUIRED'].includes(code))
     await trace(r,{event:'paused',trigger:eventTrigger,stage:'tab',code});
   }
  }finally{if(running.get(r.store)===owned)running.delete(r.store);}
  }finally{admitting.delete(r.store);}
 };
 const enable=async(store,context,tabId)=>{
  normal();if(!stores.includes(store)||!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context)||!Number.isInteger(tabId))throw Error('BROWSER_CATALOG_CAPTURE_FAILED');
  if(running.has(store)||enabling.has(store))return status(store);
  enabling.add(store);const generation=crypto.randomUUID();intents.set(store,generation);
  try{const previous=await read(store);
  if(previous?.active||previous?.unknown){if(intents.get(store)===generation)intents.set(store,previous.generation);return status(store);}
  const selected=catalogTab(await api.tabs.get(tabId),store);
  const origin=store==='lamoda'?'https://*.lamoda.ru/*':'https://*.wildberries.ru/*';
  if(!await api.permissions.contains({permissions:['scripting'],origins:[origin]}))throw Error('PERMISSION_DENIED');
  const {url,...binding}=selected;
  if(intents.get(store)!==generation)return status(store);
  const epoch=await session();
  const r={version:epoch?2:1,...(epoch?{recovery:{epoch:epoch.id,url:canonical(selected,store)}}:{}),store,binding:{...binding,context},generation,enabled:true,active:true,unknown:false,attempts:0,phase:'waiting',nextAt:now(),message:''};
  await write(r);await run(r);return status(store);
  }finally{enabling.delete(store);}
 };
 const disable=async store=>{
  const generation=crypto.randomUUID();intents.set(store,generation);
  // Keep the stopping controller even if it settles and leaves running while
  // storage is pending; its uncertain dispatch must survive this opt-out.
  const owned=running.get(store);owned?.auto?.stop();
  // The first enable may still be writing its initial record. Read only after
  // older metadata writes finish, or a missing row would discard this opt-out.
  const r=await serialMetadata(api.storage.local,()=>read(store));if(!r)return null;
  const unknown=r.unknown||Boolean(owned?.auto?.state().unknown)||Boolean((await api.storage.local.get(pendingKey(store,r.binding.id)))[pendingKey(store,r.binding.id)]);
  await write({...r,generation,enabled:false,active:false,unknown,phase:'paused',nextAt:null,message:'Автообновление остановлено.'});
  await clear(store);return status(store);
 };
 const status=async store=>{
  const r=await read(store);if(!r)return {active:false,busy:false,unknown:false};
  return {enabled:r.enabled,active:r.active,busy:running.has(store),unknown:r.unknown,context:r.binding.context,tabId:r.binding.id,nextAt:r.nextAt,message:r.message};
 };
 const reconcile=async(store,{automatic=false}={})=>{
  let r=await read(store);if(!r||running.has(store)||r.active||admitting.has(store))return status(store);
  if(automatic&&(!r.enabled||!r.unknown||r.attempts>=MAX_RECOVERY))return status(store);
  const owned={auto:controller(api,options(r)),state:null};running.set(store,owned);
  try{
   if(automatic){r={...r,attempts:r.attempts+1,phase:'reconciling',nextAt:null};await write(r);}
   if(!await current(r))return status(store);
   try{await owned.auto.reconcile(r.binding.context);}catch{owned.failed=true;}
   if(await current(r)){
    const unknown=owned.failed||owned.auto.state().unknown;
    // Guard-clear permits a new future capture, never replay or TTL renewal.
    // Validate the immutable tab binding again before restoring enabled intent.
    let valid=true;try{await tab(r);}catch{valid=false;}
    const enabled=r.enabled&&valid;
    const resume=enabled&&!unknown,retry=enabled&&unknown&&automatic&&r.attempts<MAX_RECOVERY;
    const next={...r,enabled,unknown,active:resume,phase:resume?'waiting':retry?'recovery':'paused',
     nextAt:resume?now()+INTERVAL:retry?now()+RECOVERY_INTERVAL:null,message:owned.state?.message||''};
    if(await current(r)){await write(next);await clear(store);await arm(next);}
   }
  }finally{if(running.get(store)===owned)running.delete(store);}
  return status(store);
 };
 const restore=async()=>{
  if(api.extension?.inIncognitoContext!==false)return;
  for(const store of stores){try{
   let r=await read(store);if(!r)continue;
   r=await recoverBinding(r);
   if(['running','reconciling'].includes(r.phase)&&!running.has(store)){
    // A killed worker cannot know whether native dispatch had begun. Reconcile only.
    const unknown=true;
    const retry=r.enabled&&r.attempts<MAX_RECOVERY;
    const next={...r,active:false,unknown,phase:retry?'recovery':'paused',nextAt:retry?now()+RECOVERY_INTERVAL:null,message:'Предыдущее обновление прервано. Проверяю только исход передачи.'};
    await write(next);await clear(store);await arm(next);
    void trace(r,{event:'paused',trigger:'restore',stage:'restore',code:unknown?'SESSION_SYNC_OUTCOME_UNKNOWN':'INTERRUPTED'});
   }else await arm(r);
  }catch{await clear(store);}}
 };
 const tick=async store=>{const r=await read(store);if(!r||!r.enabled||!integer(r.nextAt)||r.nextAt>now())return;
  if(r.active&&r.phase==='waiting')await run(r,'alarm');
  else if(r.unknown&&r.phase==='recovery')await reconcile(store,{automatic:true});
 };
 const startup=async()=>{await session(true);await restore();};
 return {enable,disable,status,reconcile,restore,tick,startup};
}
export function registerCatalogWorker(api){
 if(api.extension?.inIncognitoContext!==false)return;
 const worker=createCatalogWorker(api);
 api.runtime.onStartup?.addListener(()=>{void worker.startup().catch(()=>{});});
 api.alarms.onAlarm.addListener(alarm=>{if(alarm.name.startsWith(ALARM))void worker.tick(alarm.name.slice(ALARM.length)).catch(()=>{});});
 api.tabs.onRemoved.addListener(id=>{for(const store of stores)void worker.status(store).then(s=>s.tabId===id?worker.disable(store):null).catch(()=>{});});
 api.runtime.onMessage.addListener((m,sender,respond)=>{
  if(sender.id!==api.runtime.id||!m?.operation?.startsWith('catalog_worker_'))return;
  const action=m.operation.slice('catalog_worker_'.length);
  const keys=action==='enable'?'context,operation,store,tabId':'operation,store';
  if(!['enable','disable','status','reconcile'].includes(action)||Object.keys(m).sort().join(',')!==keys||!stores.includes(m.store)){respond({error:'BROWSER_CATALOG_CAPTURE_FAILED'});return;}
  const promise=action==='enable'?worker.enable(m.store,m.context,m.tabId):worker[action](m.store);
  promise.then(respond).catch(e=>respond({error:safeCatalogFailure(e?.message)}));return true;
 });
 void worker.restore();return worker;
}
