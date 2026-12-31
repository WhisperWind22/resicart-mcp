import {BrowserAdapter,expireIdleTab} from './adapter.mjs';
import {MCP} from './protocol.mjs';
import {selected,plain,safeCode,fail,VERSION} from './schema.mjs';
import {validateConfig} from './tunnel.mjs';
import {ConnectionStore,RECONNECT_ALARM} from './persistence.mjs';
import {CommandJournal} from './command-journal.mjs';
import {OrderService} from './order-service.mjs';

// The service worker owns browser capabilities. The offscreen Worker owns the
// credential and transport; neither shop scripts nor UI pages receive it back.
export class Connection{
 constructor(api,{Adapter=BrowserAdapter,Protocol=MCP}={}){
  this.api=api;this.Adapter=Adapter;this.Protocol=Protocol;this.browser=null;
  this.orders=new Map(['vkusvill','lavka','wildberries','yandex_market','ozon','ozon_fresh','aliexpress'].map(store=>[store,new OrderService(api,{store,connection:()=>this.session&&this.browser?.stores.includes(store)?this.client:null})]));
  this.requests=new Map();this.cancelled=new Set();this.session=null;this.starting=false;this.creating=null;this.generation=0;
  this.saved=new ConnectionStore(api);this.journal=new CommandJournal(api);this.savedSlot=null;this.stopping=false;this.restoreCode=null;
 }
 trusted(sender,page){return sender?.id===this.api.runtime.id&&sender.url===this.api.runtime.getURL(page)&&!sender.tab?.incognito;}
 async exists(){return (await this.api.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT'],documentUrls:[this.api.runtime.getURL('offscreen.html')]})).length>0;}
 async host(action,data={}){
  const r=await this.api.runtime.sendMessage({target:'localcart-host',action,...data});
  if(!r?.ok)fail(r?.error??'BROWSER_REQUEST_FAILED');return r.data;
 }
 async ensureHost(){
  if(!this.creating)this.creating=(async()=>{if(!await this.exists())await this.api.offscreen.createDocument({url:'offscreen.html',reasons:['WORKERS'],justification:'Run the private MCP transport in a dedicated Worker independently of the settings tab.'});})().finally(()=>{this.creating=null;});
  await this.creating;
 }
 adapter(ids,session=this.session){
  ids=selected(ids);
  // Do not carry local test results or product references into a new tunnel.
  if(session!==this.session||!this.browser||this.browser.closed||JSON.stringify(ids)!==JSON.stringify(this.browser.stores)){
   if(this.browser?.busy)fail('BROWSER_REQUEST_FAILED');
   this.browser?.close();this.browser=new this.Adapter(this.api,ids);
   this.browser.orders=this.orders;
   this.session=session;this.client=null;
  }return this.browser;
 }
 async status(){
  const generation=this.generation;
  const host=await this.exists()?await this.host('status'):{active:false,code:'STOPPED'};
  if(generation!==this.generation||this.stopping&&host.active)fail('STOPPED');
  if(host.active){this.adapter(host.stores,host.session);}
  const remembered=await this.saved.view(),stores_status=this.browser&&!this.browser.closed?await this.browser.status():null;
  if(generation!==this.generation)fail('STOPPED');
  return {...host,code:host.active?host.code:this.restoreCode??remembered.code??host.code,remembered,stores_status};
 }
 async activeSavedSlot(host){
  // Optional saved settings cannot disconnect an independently running host.
  // New connections still validate metadata strictly before loading a key.
  try{
   const saved=await this.saved.read();
   return saved?.enabled&&!await this.saved.blocked()&&saved.tunnelId===host.tunnelId?saved.slot:null;
  }catch{return null;}
 }
 async restore({user=false,stores}={}){
  const ids=stores===undefined?null:selected(stores);
  if(ids&&!user)fail('INVALID_ARGUMENTS');
  if(this.starting||this.stopping){if(ids)fail(this.stopping?'STOPPED':'BROWSER_REQUEST_FAILED');return;}
  this.starting=true;const generation=this.generation;let config,r,ownsHost=false,activeHost=false;
  try{
   const host=await this.exists()?await this.host('status'):null;
   if(generation!==this.generation)fail('STOPPED');
   if(host?.active){
    activeHost=true;
    if(ids&&(ids.length!==host.stores?.length||ids.some(id=>!host.stores.includes(id))))fail('BROWSER_REQUEST_FAILED');
    this.adapter(host.stores,host.session);
    const slot=await this.activeSavedSlot(host);
    if(generation!==this.generation)fail('STOPPED');
    this.savedSlot=slot;
    return;
   }
   if(ids)await this.saved.setStores(ids,()=>generation===this.generation&&!this.stopping);
   if(generation!==this.generation)fail('STOPPED');
   if(user)await this.saved.enable();
   if(generation!==this.generation)fail('STOPPED');
   r=await this.saved.attempt();if(!r)return;
   if(generation!==this.generation)fail('STOPPED');
   config=await this.saved.load(r);
   if(generation!==this.generation)fail('STOPPED');
   await this.ensureHost();if(generation!==this.generation)fail('STOPPED');
   this.adapter(r.stores,crypto.randomUUID());this.savedSlot=r.slot;this.restoreCode=null;ownsHost=true;
   await this.host('start',{config,stores:r.stores,session:this.session});config.apiKey='';
   if(generation!==this.generation){await this.host('stop');fail('STOPPED');}
   if(ids){await this.api.storage.local.set({browserMcpPreferences:{stores:r.stores,tunnelId:config.tunnelId}});if(generation!==this.generation)fail('STOPPED');}
  }catch(e){
   if(generation===this.generation&&!activeHost){
    this.restoreCode=safeCode(e);this.cancel();
    if(ownsHost)await this.host('stop').catch(()=>{});
    if(r)await this.saved.failed(r.slot,this.restoreCode);
   }
   if(user||e?.message==='STOPPED')throw e;
  }finally{if(config)config.apiKey='';this.starting=false;}
 }
 async stop({forget=false}={}){
  if(this.stopping)fail('BROWSER_REQUEST_FAILED');
  this.generation++;this.stopping=true;this.restoreCode='STOPPED';this.savedSlot=null;this.cancel();
  try{
   // Both barriers must run, even when the transport or durable storage fails.
   const results=await Promise.allSettled([
    (async()=>{if(await this.exists()){
     try{await this.host('stop');}catch{await this.api.offscreen.closeDocument();return;}
     await this.api.offscreen.closeDocument();
    }})(),
    (async()=>{if(forget)await this.saved.forget();else await this.saved.disable();await this.saved.clearAlarm();})()
   ]);
   const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;
   return await this.status();
  }finally{this.generation++;this.stopping=false;}
 }
 cancel(){this.client=null;this.session=null;for(const c of this.requests.values())c.abort();this.requests.clear();this.cancelled.clear();this.browser?.close();}
 async receive(m,sender){
  if(!plain(m))fail('INVALID_ARGUMENTS');
  if(m.target==='localcart-adapter'){
   if(!this.trusted(sender,'offscreen.html')||sender.tab)fail('INVALID_ARGUMENTS');
   // A restarted service worker may lose references, never the independent
   // transport. Reattach only to the live host's session, without replaying work.
   if(!this.session&&!this.stopping&&['heartbeat','handle','connected'].includes(m.action)){
    const generation=this.generation,host=await this.host('status');
    if(generation!==this.generation)fail('STOPPED');
    if(host.active&&host.session===m.session){
     this.adapter(host.stores,host.session);
     const slot=await this.activeSavedSlot(host);if(generation!==this.generation)fail('STOPPED');
     this.savedSlot=slot;
    }
   }
   if(!this.session||m.session!==this.session)fail('STOPPED');
   if(m.action==='cancel'){this.requests.get(m.id)?.abort();this.cancelled.add(m.id);if(this.cancelled.size>128)this.cancelled.delete(this.cancelled.values().next().value);return null;}
   if(m.action==='heartbeat')return null; // Keep this connection's references alive, no merchant request.
   if(m.action==='connected'){if(this.savedSlot)await this.saved.ready(this.savedSlot);return null;}
   if(m.action==='ended'){
    const slot=this.savedSlot,code=m.code?safeCode(Error(m.code)):m.fatal===true?'BROWSER_REQUEST_FAILED':'STOPPED';
    this.cancel();this.savedSlot=null;this.restoreCode=code;
    if(m.fatal===true)await this.api.offscreen.closeDocument();
    if(slot&&code!=='STOPPED')await this.saved.failed(slot,code);return null;
   }
   if(m.action!=='handle'||!Number.isSafeInteger(m.id)||this.requests.has(m.id)||this.requests.size>=8||!Number.isFinite(m.timeout)||m.timeout<=0||m.timeout>60000)fail('INVALID_ARGUMENTS');
   if(!this.browser||this.browser.closed||this.cancelled.has(m.id))fail('STOPPED');
   if(!Number.isFinite(m.expiresAt))fail('INVALID_ARGUMENTS');
   this.client=m.client??null;
   const remaining=Math.min(m.timeout,m.expiresAt-Date.now());if(remaining<=0)fail('STOPPED');
   const c=new AbortController();this.requests.set(m.id,c);
   const signal=AbortSignal.any([c.signal,AbortSignal.timeout(Math.ceil(remaining))]);
   try{
    if(m.message?.jsonrpc==='2.0'&&m.message?.method==='tools/call'&&Object.hasOwn(m.message,'id')){
     try{
      const host=await this.host('status');
      if(!host.active||host.session!==m.session)fail('STOPPED');
      await this.journal.claim(host.tunnelId,m.requestId);
     }catch(e){
      const error=safeCode(e);
      return {jsonrpc:'2.0',id:m.message.id,result:{isError:true,content:[{type:'text',text:JSON.stringify({error,replayed:false})}],structuredContent:{error,replayed:false}}};
     }
    }
    if(signal.aborted||this.session!==m.session||Date.now()>=m.expiresAt)fail('STOPPED');
    return await new this.Protocol(this.browser).handle(m.message,{signal});
   }
   finally{this.requests.delete(m.id);}
  }
  if(m.target!=='localcart-control'||!this.trusted(sender,'connect.html'))fail('INVALID_ARGUMENTS');
  if(m.uiVersion!==undefined&&m.uiVersion!==VERSION&&!['status','stop'].includes(m.action))fail('EXTENSION_RELOAD_REQUIRED');
  if(m.action==='status')return this.status();
  if(['order-view','order-submit','order-limit','order-cancel','order-resolve','order-handoff','order-cart','order-check','order-plan','order-apply','cart-preview','cart-share','cart-discard'].includes(m.action)){
   if(m.uiVersion!==VERSION||sender.frameId!==0||!sender.tab||sender.tab.url!==sender.url)fail('INVALID_ARGUMENTS');
   const store=m.store===undefined?'vkusvill':m.store;
   const service=this.orders.get(store);
   if(!service||m.action==='order-submit'&&store!=='vkusvill'||m.action==='order-handoff'&&store==='vkusvill')fail('ORDER_INVALID_ACTION');
   return service.control(m.action,m);
  }
  if(this.stopping&&m.action!=='stop')fail('STOPPED');
  if(m.action==='reconnect'){await this.restore({user:true,...(m.stores!==undefined?{stores:m.stores}:{})});return this.status();}
  if(m.action==='forget')return this.stop({forget:true});
  if(m.action==='forget-system-copy'){await this.saved.forgetSystemCopy();return this.status();}
  if(m.action==='start'){
   if(this.starting||this.stopping)fail('BROWSER_REQUEST_FAILED');this.starting=true;
   const generation=this.generation;let config,ownsHost=false;
   try{
    if(m.consent!==true||m.remember!==undefined&&typeof m.remember!=='boolean'||m.storage!==undefined&&!['browser','system'].includes(m.storage))fail('INVALID_ARGUMENTS');const ids=selected(m.stores);config=validateConfig(m.config);
    await this.ensureHost();if(generation!==this.generation)fail('STOPPED');
    const previous=await this.host('status');if(previous.active)return this.status();
    this.restoreCode=null;
    if(m.remember===true){const r=await this.saved.remember(config,ids,()=>generation===this.generation,m.storage??'browser');this.savedSlot=r.slot;}
    else{await this.saved.disable();this.savedSlot=null;}
    if(generation!==this.generation)fail('STOPPED');
    this.adapter(ids,crypto.randomUUID());ownsHost=true;await this.host('start',{config,stores:ids,session:this.session});config.apiKey='';
    if(generation!==this.generation){await this.host('stop');fail('STOPPED');}
    await this.api.storage.local.set({browserMcpPreferences:{stores:ids,tunnelId:config.tunnelId}});
    return this.status();
   }catch(e){if(generation===this.generation){this.cancel();if(ownsHost)await this.host('stop').catch(()=>{});}throw e;}
   finally{if(config)config.apiKey='';this.starting=false;}
  }
  if(m.action==='stop')return this.stop();
  if(!['open','resume','test'].includes(m.action))fail('INVALID_ARGUMENTS');
  const status=await this.status();const a=this.adapter(status.active?status.stores:m.stores);
  if(m.action==='open')return a.open(m.store);
  if(m.action==='resume'){await a.resume(m.store);return null;}
  if(status.active||this.starting)fail('BROWSER_REQUEST_FAILED');
  if(!['search_browser_products','read_browser_catalog','get_browser_delivery_context','get_browser_product','view_browser_product_image'].includes(m.method))fail('INVALID_ARGUMENTS');
  return a.execute(m.method,m.args);
 }
 listen(){this.api.runtime.onMessage.addListener((m,sender,reply)=>{
  if(!['localcart-control','localcart-adapter'].includes(m?.target))return;
  this.receive(m,sender).then(data=>reply({ok:true,data,version:VERSION}),e=>reply({ok:false,error:safeCode(e),version:VERSION}));return true;
 });
 const restore=()=>{this.restore().catch(()=>{});};
 this.api.runtime.onStartup?.addListener(restore);this.api.runtime.onInstalled?.addListener(restore);
 this.api.alarms?.onAlarm?.addListener(alarm=>{
  if(alarm.name===RECONNECT_ALARM)restore();
  else expireIdleTab(this.api,alarm,()=>this.browser).catch(()=>{});
 });
 }
}
