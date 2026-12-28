import {STORES,storeURL,fail} from './schema.mjs';
import {addressDigest} from './address-selection.mjs';
import {abort} from './browser-observations.mjs';

export const tabAcquisitions=new WeakMap();
const idlePrefix='localcartIdleTab:';
async function withTabLock(api,id,work){
 let operations=tabAcquisitions.get(api);
 if(!operations){operations=new Map();tabAcquisitions.set(api,operations);}
 const operation=(operations.get(id)??Promise.resolve()).catch(()=>{}).then(work);
 operations.set(id,operation);
 try{return await operation;}finally{if(operations.get(id)===operation)operations.delete(id);}
}
export async function expireIdleTab(api,alarm,current){
 if(!alarm.name.startsWith(idlePrefix))return;
 const key=alarm.name,id=key.slice(idlePrefix.length),owner='localcartOwnedTab:'+id;
 if(!Object.hasOwn(STORES,id))return;
 await withTabLock(api,id,async()=>{
  const session=api.storage.session,saved=await session.get([key,owner]),idle=saved[key];
  if(!idle?.until||idle.until>Date.now()||idle.tabId!==saved[owner])return;
  const adapter=current();
  if(adapter?.requestStores?.has(id)){
   // The request will replace this alarm on completion, even on cancellation.
   adapter.deferredAlarms.add(key);return;
  }
  let tab;
  try{tab=await api.tabs.get(idle.tabId);}
  catch(e){if(e?.message!==`No tab with id: ${idle.tabId}.`)throw e;}
  if(tab){
   if(tab.incognito!==false||tab.pinned||tab.pendingUrl||!storeURL(id,tab.url)||
      await addressDigest(tab.url)!==idle.digest){
    await session.remove(key);return;
   }
   await api.tabs.remove(tab.id);
  }
  if(adapter?.tabs.get(id)===idle.tabId)adapter.tabs.delete(id);
  await session.remove([key,owner]);
 });
}

export class BrowserTabs{
 async ownedTabId(id){
  if(this.tabs.has(id))return this.tabs.get(id);
  const key='localcartOwnedTab:'+id;
  const saved=(await this.api.storage?.session?.get(key))?.[key];
  if(Number.isSafeInteger(saved)&&saved>=0){this.tabs.set(id,saved);return saved;}
 }
 async tab(id,{pending=false,waitForURL=false}={}){const tid=await this.ownedTabId(id);if(tid===undefined)fail('TAB_CLOSED');let tab;try{tab=await this.api.tabs.get(tid);}catch(e){fail(e?.message==='No tab with id: '+tid+'.'?'TAB_CLOSED':'BROWSER_REQUEST_FAILED');}
  if(tab.incognito!==false)fail('WRONG_PAGE');
  const checkURL=pending&&tab.status==='loading'?(tab.pendingUrl||tab.url):tab.url;
  // Between pending and commit Chromium may expose neither URL without "tabs".
  if(waitForURL&&tab.status==='loading'&&!tab.url&&!tab.pendingUrl)return null;
  if(!storeURL(id,checkURL))fail('WRONG_PAGE');return tab;}
 async acquireTab(id,url,active=false,signal,manual=false){
  return withTabLock(this.api,id,async()=>{
   const key=idlePrefix+id,session=this.api.storage?.session;
   abort(signal);if(this.closed)fail('STOPPED');
   try{
    const tab=await this.tab(id,{pending:true});
    if(manual)await session?.remove(key);
    return {tab,created:false};
   }
   catch(e){if(!url||e.message!=='TAB_CLOSED'&&!(active&&e.message==='WRONG_PAGE'))throw e;}
   abort(signal);if(this.closed)fail('STOPPED');
   const tab=await this.api.tabs.create({url,active});
   try{await session?.set({['localcartOwnedTab:'+id]:tab.id,[key]:manual?null:{tabId:tab.id}});}
   catch(e){await this.api.tabs.remove(tab.id).catch(()=>{});throw e;}
   this.tabs.set(id,tab.id);
   return {tab,created:true};
  });
 }
 async scheduleIdleTab(id){
  const session=this.api.storage?.session,key=idlePrefix+id;
  if(!session||!this.api.alarms)return;
  await withTabLock(this.api,id,async()=>{
   const idle=(await session.get(key))[key];
   if(!idle||idle.tabId!==this.tabs.get(id))return;
   if(['CHALLENGE_REQUIRED','LOGIN_REQUIRED','PAGE_CHANGED','WRONG_PAGE'].includes(this.states.get(id))){
    await session.set({[key]:{tabId:idle.tabId}});return;
   }
   const tab=await this.api.tabs.get(idle.tabId),url=tab.pendingUrl||tab.url;
   if(tab.incognito!==false||!storeURL(id,url))return;
   const until=Date.now()+60000;
   await session.set({[key]:{tabId:tab.id,until,digest:await addressDigest(url)}});
   await this.api.alarms.create(key,{when:until});
  });
 }
 async open(id,manual=true){await this.permitted(id);const {tab,created}=await this.acquireTab(id,STORES[id].root,true,undefined,manual);
  if(this.closed)fail('STOPPED');
  if(!created)await this.api.tabs.update(tab.id,{active:true});return tab.id;
 }
 async resume(id){await this.permitted(id);await this.tab(id);this.state(id,'READY');await this.scheduleIdleTab(id);}
}
