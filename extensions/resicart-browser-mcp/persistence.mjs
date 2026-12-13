import {selected,plain,fail,safeCode,permissions} from './schema.mjs';
import {validateConfig} from './tunnel.mjs';

const KEY='browserMcpRemembered',BLOCKED='browserMcpAutoStartBlocked',HOST='com.localcart.browser_vault';
const LOCAL_KEY='browserMcpLocalKey',PENDING_NATIVE='browserMcpPendingNativeCleanup';
export const RECONNECT_ALARM='localcart-browser-reconnect';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const terminal=new Set(['TUNNEL_AUTH_REQUIRED','TUNNEL_CONFLICT','TUNNEL_PROTOCOL_ERROR','STORE_PERMISSION_REQUIRED','NATIVE_PERMISSION_REQUIRED','VAULT_NOT_FOUND','VAULT_DENIED','BROWSER_KEY_NOT_FOUND','BROWSER_KEY_INVALID','SAVED_CONNECTION_INVALID']);
const nativeErrors=new Set(['VAULT_UNAVAILABLE','VAULT_NOT_FOUND','VAULT_DENIED','VAULT_BUSY','INVALID_ARGUMENTS']);
const fields='attempts,consent,enabled,keySaved,lastError,retryAt,slot,stores,tunnelId,version';
const storageOf=value=>value?.version===1?'system':value?.version===2&&['browser','system'].includes(value.storage)?value.storage:null;

function record(value){
 if(value===undefined)return null;
 try{
  const storage=storageOf(value),expected=value?.version===1?fields:fields.replace(',stores,',',storage,stores,');
  if(!plain(value)||!storage||Object.keys(value).sort().join(',')!==expected||!UUID.test(value.slot)||
   value.consent!==true||typeof value.enabled!=='boolean'||typeof value.keySaved!=='boolean'||
   !Number.isSafeInteger(value.attempts)||value.attempts<0||value.attempts>3||
   !Number.isSafeInteger(value.retryAt)||value.retryAt<0||value.retryAt>Date.now()+86400000||
   value.lastError!==null&&safeCode(Error(value.lastError))!==value.lastError)fail('SAVED_CONNECTION_INVALID');
  validateConfig({tunnelId:value.tunnelId,apiKey:'validation-placeholder'});
  return {...value,version:2,storage,stores:selected(value.stores)};
 }catch{fail('SAVED_CONNECTION_INVALID');}
}

/** Local Chrome storage is the default; the system vault remains an explicit option. */
export class ConnectionStore{
 constructor(api){this.api=api;this.queue=Promise.resolve();}
 serial(operation){const next=this.queue.then(operation);this.queue=next.catch(()=>{});return next;}
 async raw(){return (await this.api.storage.local.get?.(KEY))?.[KEY];}
 async read(){return record(await this.raw());}
 async blocked(){const value=(await this.api.storage.local.get?.(BLOCKED))?.[BLOCKED];return value!==undefined&&value!==false;}
 async write(r){await this.api.storage.local.set({[KEY]:r,[BLOCKED]:!r.enabled});}
 async browser(action,r,secret){
  let value,payload;
  try{
   await this.api.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
   if(action==='save'){
    payload={version:1,slot:r.slot,tunnelId:r.tunnelId,apiKey:secret};
    await this.api.storage.local.set({[LOCAL_KEY]:payload});
   }
   if(action==='delete')await this.api.storage.local.remove(LOCAL_KEY);
   value=(await this.api.storage.local.get(LOCAL_KEY))?.[LOCAL_KEY];
   if(action==='delete'){if(value!==undefined)fail('BROWSER_STORAGE_UNAVAILABLE');return;}
   if(value===undefined)fail(action==='save'?'BROWSER_STORAGE_UNAVAILABLE':'BROWSER_KEY_NOT_FOUND');
   if(!plain(value)||Object.keys(value).sort().join(',')!=='apiKey,slot,tunnelId,version'||value.version!==1||
    value.slot!==r.slot||value.tunnelId!==r.tunnelId)fail('BROWSER_KEY_INVALID');
   try{validateConfig({tunnelId:r.tunnelId,apiKey:value.apiKey});}catch{fail('BROWSER_KEY_INVALID');}
   if(action==='save'&&value.apiKey!==secret)fail('BROWSER_STORAGE_UNAVAILABLE');
   if(action==='load')return value.apiKey;
  }catch(e){fail(['BROWSER_KEY_NOT_FOUND','BROWSER_KEY_INVALID'].includes(e?.message)?e.message:'BROWSER_STORAGE_UNAVAILABLE');}
  finally{if(payload)payload.apiKey='';if(plain(value))value.apiKey='';}
 }
 async pendingSystem(){
  const value=(await this.api.storage.local.get?.(PENDING_NATIVE))?.[PENDING_NATIVE];
  if(value===undefined)return null;
  if(!plain(value)||Object.keys(value).sort().join(',')!=='slot,version'||value.version!==1||typeof value.slot!=='string'||!UUID.test(value.slot))fail('SAVED_CONNECTION_INVALID');
  return value;
 }
 async retainSystem(slot){
  const pending=await this.pendingSystem();
  // New system saves clear the old copy first, so there is at most one locator.
  if(pending&&pending.slot!==slot)fail('SAVED_CONNECTION_INVALID');
  await this.api.storage.local.set({[PENDING_NATIVE]:{version:1,slot}});
 }
 async clearSystemCopy(){
  const pending=await this.pendingSystem();if(!pending)return;
  await this.native('delete',pending.slot);
  const raw=await this.raw();
  if(storageOf(raw)==='system'&&raw.slot===pending.slot){
   await this.api.storage.local.set({[BLOCKED]:true});
   let r;try{r=record(raw);}catch{}
   if(r){r.enabled=false;r.keySaved=false;r.lastError='VAULT_NOT_FOUND';r.retryAt=0;await this.write(r);}
  }
  await this.api.storage.local.remove(PENDING_NATIVE);
 }
 forgetSystemCopy(){return this.serial(()=>this.clearSystemCopy());}
 async native(action,slot,secret){
  if(!await this.api.permissions?.contains({permissions:['nativeMessaging']}))fail('NATIVE_PERMISSION_REQUIRED');
  let timer;const message={action,slot,...(action==='save'?{secret}: {})};
  try{
   const response=await Promise.race([this.api.runtime.sendNativeMessage(HOST,message),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('VAULT_UNAVAILABLE')),10000);})]);
   if(!plain(response)||response.ok!==true)fail(nativeErrors.has(response?.error)?response.error:'VAULT_UNAVAILABLE');
   if(action==='load'){
    const key=response.secret;response.secret='';
    if(typeof key!=='string'||key.length<16||key.length>512||/[^\x21-\x7e]/.test(key))fail('VAULT_DENIED');
    return key;
   }
  }catch(e){fail(nativeErrors.has(e?.message)?e.message:'VAULT_UNAVAILABLE');}
  finally{clearTimeout(timer);if(action==='save')message.secret='';}
 }
 async view(){
  let pending,pendingError=false;try{pending=await this.pendingSystem();}catch{pendingError=true;}
  // A failed switch may have retained the still-current system locator.
  const retired=r=>pendingError||!!pending&&!(storageOf(r)==='system'&&r.slot===pending.slot);
  try{const r=await this.read();return {saved:!!r?.keySaved,enabled:!!r?.enabled&&!await this.blocked(),can_forget:!!r,storage:r?.storage??null,system_cleanup_pending:retired(r),code:r?.lastError??null,
   stores:r?.stores??[],tunnelId:r?.tunnelId??null,retry_at:r?.retryAt??null};}
  catch{let raw;try{raw=await this.raw();}catch{}return {saved:false,enabled:false,can_forget:plain(raw)&&typeof raw.slot==='string'&&UUID.test(raw.slot)&&!!storageOf(raw),storage:storageOf(raw),system_cleanup_pending:retired(raw),code:'SAVED_CONNECTION_INVALID',stores:[],tunnelId:null,retry_at:null};}
 }
 remember(config,stores,current,storage='browser'){return this.serial(async()=>{
  if(!['browser','system'].includes(storage))fail('INVALID_ARGUMENTS');
  if(!current())fail('STOPPED');
  await this.api.storage.local.set({[BLOCKED]:true});
  if(storage==='system')await this.clearSystemCopy();
  const old=await this.raw();
  if(old!==undefined){
   if(!plain(old)||typeof old.slot!=='string'||!UUID.test(old.slot)||!storageOf(old))fail('SAVED_CONNECTION_INVALID');
   if(storageOf(old)==='system'){
    if(storage==='browser')await this.retainSystem(old.slot);
    else await this.native('delete',old.slot);
   }else if(storage==='system')await this.browser('delete',old);
  }
  if(!current())fail('STOPPED');
  // Retired slots cannot be written again by a delayed native process.
  const r={version:2,storage,slot:crypto.randomUUID(),tunnelId:config.tunnelId,stores:selected(stores),consent:true,
   enabled:false,keySaved:false,attempts:0,retryAt:0,lastError:storage==='browser'?'BROWSER_SAVE_UNCONFIRMED':'VAULT_SAVE_UNCONFIRMED'};
  // Keep a disabled locator even if native save's reply is lost, so Forget can remove it.
  await this.write(r);if(!current())fail('STOPPED');
  try{if(storage==='browser')await this.browser('save',r,config.apiKey);else await this.native('save',r.slot,config.apiKey);r.keySaved=true;}
  catch(e){r.lastError=safeCode(e);await this.write(r);throw e;}
  r.enabled=current();r.lastError=r.enabled?null:'STOPPED';
  try{await this.write(r);}catch(e){
   // A lost reply can follow a successful write; restore the disabled barrier.
   r.enabled=false;r.lastError=storage==='browser'?'BROWSER_STORAGE_UNAVAILABLE':safeCode(e);
   await this.api.storage.local.set({[BLOCKED]:true}).catch(()=>{});
   await this.write(r).catch(()=>{});fail(r.lastError);
  }
  if(!current())fail('STOPPED');return r;
 });}
 disable(){return this.serial(async()=>{
  await this.api.storage.local.set({[BLOCKED]:true});
  let r;try{r=await this.read();}catch(e){if(e?.message==='SAVED_CONNECTION_INVALID')return null;throw e;}
  if(r){r.enabled=false;r.retryAt=0;r.lastError='STOPPED';await this.write(r);}return r;
 });}
 forget(){return this.serial(async()=>{
  await this.api.storage.local.set({[BLOCKED]:true});
  const raw=await this.raw();if(raw===undefined)return;
  if(!plain(raw)||typeof raw.slot!=='string'||!UUID.test(raw.slot)||!storageOf(raw))fail('SAVED_CONNECTION_INVALID');
  let r;try{r=record(raw);}catch{}
  if(r){r.enabled=false;r.retryAt=0;r.lastError='STOPPED';await this.write(r);}
  try{if(storageOf(raw)==='browser')await this.browser('delete',raw);else await this.native('delete',raw.slot);}catch(e){if(r){r.lastError=safeCode(e);await this.write(r);}throw e;}
  await this.api.storage.local.remove(KEY);
  if(storageOf(raw)==='system'&&(await this.pendingSystem())?.slot===raw.slot)await this.api.storage.local.remove(PENDING_NATIVE);
 });}
 setStores(stores,current){
  const ids=selected(stores);
  return this.serial(async()=>{
   if(!current())fail('STOPPED');
   if(!await this.api.permissions?.contains(permissions(ids)))fail('STORE_PERMISSION_REQUIRED');
   if(!current())fail('STOPPED');
   const r=await this.read();
   if(!current())fail('STOPPED');
   if(!r?.keySaved)fail(r?.storage==='browser'?'BROWSER_KEY_NOT_FOUND':'VAULT_NOT_FOUND');
   if(JSON.stringify(r.stores)!==JSON.stringify(ids)){
    await this.api.storage.local.set({[BLOCKED]:true});if(!current())fail('STOPPED');
    r.stores=ids;r.enabled=false;r.retryAt=0;r.lastError='STOPPED';await this.write(r);
   }
   if(!current())fail('STOPPED');return r;
  });
 }
 enable(){return this.serial(async()=>{
  const r=await this.read();if(!r?.keySaved)fail(r?.storage==='browser'?'BROWSER_KEY_NOT_FOUND':'VAULT_NOT_FOUND');
  r.enabled=true;r.attempts=0;r.retryAt=0;r.lastError=null;await this.write(r);return r;
 });}
 attempt(){return this.serial(async()=>{
  if(await this.blocked())return null;
  const r=await this.read();if(!r?.enabled||!r.keySaved||r.attempts>=3)return null;
  if(r.retryAt>Date.now()){await this.schedule(r);return null;}
  r.attempts++;r.retryAt=0;await this.write(r);return r;
 });}
 async load(r){
  if(!await this.api.permissions?.contains(permissions(r.stores)))fail('STORE_PERMISSION_REQUIRED');
  return validateConfig({tunnelId:r.tunnelId,apiKey:r.storage==='browser'?await this.browser('load',r):await this.native('load',r.slot)});
 }
 ready(slot){return this.serial(async()=>{
  const r=await this.read();if(!r?.enabled||r.slot!==slot)return;
  r.attempts=0;r.retryAt=0;r.lastError=null;await this.write(r);await this.clearAlarm();
 });}
 failed(slot,code){return this.serial(async()=>{
  const r=await this.read();if(!r?.enabled||r.slot!==slot)return;
  r.lastError=code;
  if(terminal.has(code)||r.attempts>=3){r.enabled=false;r.retryAt=0;}
  else r.retryAt=Date.now()+[30000,120000,300000][Math.max(0,r.attempts-1)];
  await this.write(r);if(r.enabled)await this.schedule(r);else await this.clearAlarm();
 });}
 async schedule(r){await this.api.alarms?.create(RECONNECT_ALARM,{when:r.retryAt});}
 async clearAlarm(){await this.api.alarms?.clear(RECONNECT_ALARM);}
}
