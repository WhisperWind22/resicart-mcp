import test from 'node:test';
import assert from 'node:assert/strict';
import {Connection} from '../extensions/resicart-browser-mcp/connection.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const key='test-local-key-not-real';
const config=()=>({tunnelId:'tunnel_'+'a'.repeat(32),apiKey:key});
class Adapter {
 constructor(api,stores){this.stores=stores;this.closed=false;this.busy=false;}
 close(){this.closed=true;}
 async status(){return {stores:this.stores.map(store=>({store,state:'READY'}))};}
}
function fixture(){
 const local={},vault=new Map(),alarms=new Map(),writes=[],access=[];let exists=false,host={active:false,code:'STOPPED'},starts=0;
 const api={runtime:{id:'a'.repeat(32),getURL:p=>'chrome-extension://'+'a'.repeat(32)+'/'+p,
  getContexts:async()=>exists?[{}]:[],sendNativeMessage:async(name,m)=>{
   assert.equal(name,'com.localcart.browser_vault');
   if(m.action==='save'){vault.set(m.slot,m.secret);return {ok:true};}
   if(m.action==='delete'){vault.delete(m.slot);return {ok:true};}
   return vault.has(m.slot)?{ok:true,secret:vault.get(m.slot)}:{ok:false,error:'VAULT_NOT_FOUND'};
  },sendMessage:async m=>{
   if(m.action==='start'){starts++;assert.equal(m.config.apiKey,key);host={active:true,code:'CONNECTED',stores:[...m.stores],tunnelId:m.config.tunnelId,session:m.session};}
   if(m.action==='stop')host={active:false,code:'STOPPED'};
   return {ok:true,data:structuredClone(host)};
  }},offscreen:{createDocument:async()=>{exists=true;},closeDocument:async()=>{exists=false;host={active:false,code:'STOPPED'};}},
  storage:{local:{setAccessLevel:async options=>{access.push(options);},get:async k=>Object.hasOwn(local,k)?{[k]:structuredClone(local[k])}:{},set:async v=>{writes.push(structuredClone(v));Object.assign(local,structuredClone(v));},remove:async k=>{delete local[k];}}},
  permissions:{contains:async()=>true},alarms:{create:async(name,options)=>alarms.set(name,options),clear:async name=>alarms.delete(name)}};
 const make=()=>new Connection(api,{Adapter,Protocol:class{async handle(){return {ok:true};}}});let c=make();
 const sender={id:api.runtime.id,url:api.runtime.getURL('connect.html')};
 return {api,local,vault,alarms,writes,access,get c(){return c;},get starts(){return starts;},
  control:(action,data={})=>c.receive({target:'localcart-control',action,...data},sender),
  restart(){exists=false;host={active:false,code:'STOPPED'};c=make();return c;},
  newWorker(){c=make();return c;},
  ended:code=>c.receive({target:'localcart-adapter',action:'ended',code,session:c.session},{id:api.runtime.id,url:api.runtime.getURL('offscreen.html')}),
  connected:()=>c.receive({target:'localcart-adapter',action:'connected',session:c.session},{id:api.runtime.id,url:api.runtime.getURL('offscreen.html')})};
}
const start=(f,remember=true,storage='system')=>f.control('start',{config:config(),stores:['ozon'],consent:true,remember,storage});

test('default browser storage restores after restart without a native host, permission or status key exposure',async()=>{
 const f=fixture();delete f.api.runtime.sendNativeMessage;
 f.api.permissions.contains=async options=>!options.permissions?.includes('nativeMessaging');
 await f.control('start',{config:config(),stores:['ozon'],consent:true,remember:true});
 assert.equal(f.vault.size,0);assert.equal(f.local.browserMcpLocalKey.apiKey,key);
 assert.equal(f.local.browserMcpRemembered.storage,'browser');
 assert.deepEqual(f.access[0],{accessLevel:'TRUSTED_CONTEXTS'});
 assert.ok(!JSON.stringify(await f.control('status')).includes(key));
 f.restart();await f.c.restore();assert.equal(f.starts,2);
 await Promise.all([f.c.restore(),f.c.restore()]);assert.equal(f.starts,2);
 const r=await f.control('status');assert.equal(r.active,true);assert.equal(r.remembered.storage,'browser');
});
test('browser Stop survives restart, explicit reconnect works, and Forget deletes only the local key',async()=>{
 const f=fixture();f.api.runtime.sendNativeMessage=async()=>assert.fail('browser mode cannot invoke the helper');
 await start(f,true,'browser');await f.control('stop');f.restart();await f.c.restore();assert.equal(f.starts,1);
 assert.equal(f.local.browserMcpLocalKey.apiKey,key);await f.control('reconnect');assert.equal(f.starts,2);
 await f.control('forget');assert.equal(f.local.browserMcpLocalKey,undefined);
 assert.equal(f.local.browserMcpRemembered,undefined);f.restart();await f.c.restore();assert.equal(f.starts,2);
});
for(const action of ['stop','forget'])test(`${action} racing a delayed browser key write wins durably`,async()=>{
 const f=fixture();let entered,release;const seen=new Promise(r=>entered=r),write=f.api.storage.local.set;
 f.api.storage.local.set=async data=>{if(data.browserMcpLocalKey){entered();await new Promise(r=>release=r);}return write(data);};
 const pending=start(f,true,'browser');await seen;const stopped=f.control(action);release();
 await assert.rejects(pending,/STOPPED/);await stopped;f.restart();await f.c.restore();assert.equal(f.starts,0);
 if(action==='forget')assert.equal(f.local.browserMcpLocalKey,undefined);
});
test('browser key deletion failure leaves a disabled locator and permits an explicit retry',async()=>{
 const f=fixture();await start(f,true,'browser');const remove=f.api.storage.local.remove;
 f.api.storage.local.remove=async name=>{if(name==='browserMcpLocalKey')throw Error('storage temporarily unavailable');return remove(name);};
 await assert.rejects(f.control('forget'),/BROWSER_STORAGE_UNAVAILABLE/);
 assert.equal((await f.control('status')).remembered.can_forget,true);f.restart();await f.c.restore();assert.equal(f.starts,1);
 f.api.storage.local.remove=remove;await f.control('forget');assert.equal(f.local.browserMcpLocalKey,undefined);
});
test('browser save readback failure does not enable startup and keeps the key removable',async()=>{
 const f=fixture(),get=f.api.storage.local.get;let fail=true;
 f.api.storage.local.get=async name=>{if(name==='browserMcpLocalKey'&&fail)throw Error('readback unavailable');return get(name);};
 await assert.rejects(start(f,true,'browser'),/BROWSER_STORAGE_UNAVAILABLE/);assert.equal(f.starts,0);
 assert.equal(f.local.browserMcpRemembered.enabled,false);fail=false;
 f.restart();await f.c.restore();assert.equal(f.starts,0);await f.control('forget');assert.equal(f.local.browserMcpLocalKey,undefined);
});
test('a rejected final metadata write cannot leave browser autostart enabled',async()=>{
 const f=fixture(),write=f.api.storage.local.set;let fail=true;
 f.api.storage.local.set=async data=>{await write(data);if(data.browserMcpRemembered?.enabled&&fail){fail=false;throw Error('reply lost after write');}};
 let failure;await assert.rejects(start(f,true,'browser'),e=>{failure=e;return true;});
 assert.equal((await f.control('status')).remembered.enabled,false);
 assert.equal(failure.message,'BROWSER_STORAGE_UNAVAILABLE');
 f.restart();await f.c.restore();assert.equal(f.starts,0);await f.control('forget');assert.equal(f.local.browserMcpLocalKey,undefined);
});
test('legacy system records remain readable and switching to browser never needs system permission',async()=>{
 const f=fixture();await start(f);await f.control('stop');
 const legacy={...f.local.browserMcpRemembered,version:1};delete legacy.storage;f.local.browserMcpRemembered=legacy;
 f.restart();await f.control('reconnect');assert.equal(f.starts,2);await f.control('stop');
 f.api.runtime.sendNativeMessage=async()=>assert.fail('migration to browser cannot invoke helper');
 f.api.permissions.contains=async options=>!options.permissions?.includes('nativeMessaging');
 await start(f,true,'browser');assert.equal(f.starts,3);assert.equal(f.vault.size,1);
 assert.equal(f.local.browserMcpPendingNativeCleanup.slot,legacy.slot);
 assert.equal((await f.control('status')).remembered.system_cleanup_pending,true);
 await f.control('forget');assert.equal(f.local.browserMcpLocalKey,undefined);assert.equal(f.vault.size,1);
 assert.equal((await f.control('status')).remembered.system_cleanup_pending,true);
});
test('retired native copy can be removed explicitly without disabling an active browser connection',async()=>{
 const f=fixture();await start(f);await f.control('stop');await start(f,true,'browser');
 const session=f.c.session,starts=f.starts;await f.control('forget-system-copy');
 assert.equal(f.vault.size,0);assert.equal(f.c.session,session);assert.equal((await f.control('status')).active,true);
 assert.equal(f.starts,starts);
 assert.equal(f.local.browserMcpRemembered.enabled,true);assert.equal(f.local.browserMcpLocalKey.apiKey,key);
 assert.equal((await f.control('status')).remembered.system_cleanup_pending,false);
});
test('a failed retired-system cleanup preserves its locator and the active browser transport',async()=>{
 const f=fixture();await start(f);await f.control('stop');await start(f,true,'browser');
 const session=f.c.session,starts=f.starts,pending=structuredClone(f.local.browserMcpPendingNativeCleanup);
 f.api.runtime.sendNativeMessage=async()=>({ok:false,error:'VAULT_DENIED'});
 await assert.rejects(f.control('forget-system-copy'),/VAULT_DENIED/);
 assert.equal(f.c.session,session);assert.equal(f.starts,starts);assert.equal((await f.control('status')).active,true);
 assert.deepEqual(f.local.browserMcpPendingNativeCleanup,pending);assert.equal(f.local.browserMcpRemembered.enabled,true);
});
test('choosing system storage again clears the retained system copy and the Chrome key before saving',async()=>{
 const f=fixture();await start(f);const first=f.local.browserMcpRemembered.slot;
 await f.control('stop');await start(f,true,'browser');await f.control('stop');await start(f,true,'system');
 assert.equal(f.local.browserMcpRemembered.storage,'system');assert.equal(f.vault.size,1);assert.equal(f.vault.has(first),false);
 assert.equal(f.local.browserMcpLocalKey,undefined);assert.equal(f.local.browserMcpPendingNativeCleanup,undefined);
 f.restart();await f.c.restore();assert.equal((await f.control('status')).active,true);
});
test('an interrupted switch never labels the still-current system credential as an unused copy',async()=>{
 const f=fixture();await start(f);await f.control('stop');const slot=f.local.browserMcpRemembered.slot,write=f.api.storage.local.set;
 f.api.storage.local.set=async data=>{if(data.browserMcpRemembered?.storage==='browser')throw Error('metadata write failed');return write(data);};
 await assert.rejects(start(f,true,'browser'));assert.equal(f.local.browserMcpPendingNativeCleanup.slot,slot);
 f.api.storage.local.set=write;await f.control('reconnect');const state=await f.control('status');
 assert.equal(state.active,true);assert.equal(state.remembered.storage,'system');assert.equal(state.remembered.system_cleanup_pending,false);
 assert.equal(f.vault.has(slot),true);assert.equal(f.local.browserMcpRemembered.enabled,true);
});
test('corrupt current browser metadata does not prevent cleanup of a retired system copy',async()=>{
 const f=fixture();await start(f);await f.control('stop');await start(f,true,'browser');
 f.local.browserMcpRemembered.attempts='invalid';const session=f.c.session;
 await f.control('forget-system-copy');assert.equal(f.vault.size,0);assert.equal(f.c.session,session);
 assert.equal((await f.control('status')).active,true);assert.equal(f.local.browserMcpPendingNativeCleanup,undefined);
});
test('browser key must belong to the saved tunnel and slot before it reaches transport',async()=>{
 for(const field of ['slot','tunnelId']){
  const f=fixture();await start(f,true,'browser');f.local.browserMcpLocalKey[field]=field==='slot'?crypto.randomUUID():'tunnel_'+'b'.repeat(32);
  f.restart();await f.c.restore();assert.equal(f.starts,1);assert.equal((await f.control('status')).remembered.code,'BROWSER_KEY_INVALID');
 }
});
test('a failure to restrict Chrome storage prevents saving or reading a browser credential',async()=>{
 const f=fixture();let touched=false;f.api.storage.local.setAccessLevel=async()=>{throw Error('unavailable');};
 const get=f.api.storage.local.get,set=f.api.storage.local.set;
 f.api.storage.local.get=async name=>{if(name==='browserMcpLocalKey')touched=true;return get(name);};
 f.api.storage.local.set=async data=>{if(data.browserMcpLocalKey)touched=true;return set(data);};
 await assert.rejects(start(f,true,'browser'),/BROWSER_STORAGE_UNAVAILABLE/);assert.equal(touched,false);assert.equal(f.starts,0);
});

test('remember stores the key only in the native vault and restores without settings or a second poller',async()=>{
 const f=fixture();await start(f);
 assert.equal(f.vault.size,1);
 assert.ok(!JSON.stringify(f.writes).includes(key));
 assert.ok(!JSON.stringify(await f.control('status')).includes(key));
 f.restart();await f.c.restore();assert.equal(f.starts,2);
 await Promise.all([f.c.restore(),f.c.restore()]);assert.equal(f.starts,2);
 assert.equal((await f.control('status')).active,true);
});
test('memory-only start never invokes the vault or enables autostart',async()=>{
 const f=fixture();f.api.runtime.sendNativeMessage=async()=>assert.fail('No native host in memory-only mode');
 await start(f,false);f.restart();await f.c.restore();assert.equal(f.starts,1);
});
test('explicit stop remains stopped after Chrome restart and saved key reconnect is explicit',async()=>{
 const f=fixture();await start(f);await f.control('stop');f.restart();await f.c.restore();
 assert.equal(f.starts,1);assert.equal(f.vault.size,1);
 await f.control('reconnect');assert.equal(f.starts,2);
});
test('forget stops the connection, deletes the native key, and never restores it',async()=>{
 const f=fixture();await start(f);await f.control('forget');assert.equal(f.vault.size,0);
 f.restart();await f.c.restore();assert.equal(f.starts,1);
 assert.equal((await f.control('status')).remembered.can_forget,false);
});
test('stop racing a delayed vault save wins durably',async()=>{
 const f=fixture();let release,entered;const seen=new Promise(r=>entered=r),native=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(name,m)=>{if(m.action==='save'){entered();await new Promise(r=>release=r);}return native(name,m);};
 const pending=start(f);await seen;const stop=f.control('stop');release();
 await assert.rejects(pending,/STOPPED/);await stop;f.restart();await f.c.restore();assert.equal(f.starts,0);
});
test('forget racing a delayed key load cannot resurrect a connection',async()=>{
 const f=fixture();await start(f);f.restart();let release,entered;const seen=new Promise(r=>entered=r),native=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(name,m)=>{const r=await native(name,m);if(m.action==='load'){entered();await new Promise(r=>release=r);}return r;};
 const pending=f.c.restore();await seen;const forget=f.control('forget');release();
 await pending.catch(e=>assert.match(e.message,/STOPPED/));await forget;
 assert.equal(f.starts,1);assert.equal(f.vault.size,0);f.restart();await f.c.restore();assert.equal(f.starts,1);
});
test('missing permission and native storage failures never fall back to Chrome key storage',async()=>{
 for(const failure of ['permission','VAULT_DENIED','VAULT_UNAVAILABLE']){
  const f=fixture();if(failure==='permission')f.api.permissions.contains=async()=>false;
  else f.api.runtime.sendNativeMessage=async()=>({ok:false,error:failure});
  await assert.rejects(start(f),/VAULT_|NATIVE_PERMISSION_REQUIRED/);
  assert.equal(f.starts,0);assert.ok(!JSON.stringify(f.local).includes(key));
  f.restart();await f.c.restore();assert.equal(f.starts,0);
 }
});
test('authentication failure disables automatic retries until explicit reconnect',async()=>{
 const f=fixture();await start(f);await f.ended('TUNNEL_AUTH_REQUIRED');
 f.restart();await f.c.restore();assert.equal(f.starts,1);assert.equal(f.alarms.size,0);
 const r=await f.control('status');assert.equal(r.remembered.code,'TUNNEL_AUTH_REQUIRED');
 await f.control('reconnect');assert.equal(f.starts,2);
});
test('revoked store permission is detected before loading a saved credential',async()=>{
 const f=fixture();await start(f);f.restart();let loaded=0;
 const native=f.api.runtime.sendNativeMessage;f.api.runtime.sendNativeMessage=async(n,m)=>{if(m.action==='load')loaded++;return native(n,m);};
 f.api.permissions.contains=async options=>!options.origins;
 await f.c.restore();assert.equal(f.starts,1);assert.equal(loaded,0);
 assert.equal((await f.control('status')).remembered.code,'STORE_PERMISSION_REQUIRED');
});
test('failed key deletion leaves autostart disabled and reports that forgetting is incomplete',async()=>{
 const f=fixture();await start(f);const native=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(n,m)=>m.action==='delete'?{ok:false,error:'VAULT_DENIED'}:native(n,m);
 await assert.rejects(f.control('forget'),/VAULT_DENIED/);f.restart();await f.c.restore();assert.equal(f.starts,1);
 assert.equal((await f.control('status')).remembered.can_forget,true);
});
test('malformed saved metadata cannot prevent explicit stop or a fresh memory-only connection',async()=>{
 const f=fixture();await start(f);f.local.browserMcpRemembered.attempts='invalid';
 await f.control('stop');f.restart();await f.c.restore();assert.equal(f.starts,1);
 await start(f,false);assert.equal(f.starts,2);assert.equal(f.vault.size,1);
 assert.equal((await f.control('status')).remembered.can_forget,true);
 await f.control('forget');assert.equal(f.vault.size,0);
});
for(const resume of ['startup','heartbeat'])test(`corrupt optional metadata does not disconnect an active memory transport on ${resume}`,async()=>{
 const f=fixture();await start(f,false);f.local.browserMcpRemembered={attempts:'invalid'};
 const session=f.c.session;f.newWorker();
 if(resume==='startup')await f.c.restore();
 else await f.c.receive({target:'localcart-adapter',action:'heartbeat',session},{id:f.api.runtime.id,url:f.api.runtime.getURL('offscreen.html')});
 assert.equal(f.c.browser.closed,false);assert.ok(f.c.session);
 const r=await f.control('status');assert.equal(r.active,true);assert.equal(f.starts,1);
 assert.equal(r.remembered.code,'SAVED_CONNECTION_INVALID');
});
test('alarm clearing failure cannot undo the durable stop barrier',async()=>{
 const f=fixture();await start(f);f.api.alarms.clear=async()=>{throw Error('Unavailable');};
 await f.control('stop').catch(()=>{});f.restart();await f.c.restore();assert.equal(f.starts,1);
});
test('a timed-out vault mutation keeps its locator and refuses to claim deletion while busy',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=fixture();let release,entered,pendingNative=false;const seen=new Promise(r=>entered=r),native=f.api.runtime.sendNativeMessage;
 f.api.runtime.sendNativeMessage=async(n,m)=>{
  if(m.action==='save'){pendingNative=true;const copy=structuredClone(m);entered();await new Promise(r=>release=r);pendingNative=false;return native(n,copy);}
  if(pendingNative)return {ok:false,error:'VAULT_BUSY'};
  return native(n,m);
 };
 const pending=start(f);await seen;t.mock.timers.tick(10000);await assert.rejects(pending,/VAULT_UNAVAILABLE/);
 await assert.rejects(f.control('forget'),/VAULT_BUSY/);
 assert.equal((await f.control('status')).remembered.can_forget,true);
 release();await new Promise(r=>setImmediate(r));await f.control('forget');assert.equal(f.vault.size,0);
 f.restart();await f.c.restore();assert.equal(f.starts,0);
});
test('explicit re-pair retires the previous slot before saving a new UUID',async()=>{
 const f=fixture();await start(f);const old=f.local.browserMcpRemembered.slot;await f.control('stop');
 await start(f);const next=f.local.browserMcpRemembered.slot;assert.notEqual(old,next);assert.equal(f.vault.has(old),false);assert.equal(f.vault.size,1);
});
test('forget closes the offscreen transport if its stop RPC fails',async()=>{
 const f=fixture();await start(f);const send=f.api.runtime.sendMessage;
 f.api.runtime.sendMessage=async m=>{if(m.action==='stop')throw Error('IPC unavailable');return send(m);};
 await f.control('forget');assert.equal((await f.control('status')).active,false);assert.equal(f.vault.size,0);
});
test('the real Connection and MCP return a fixed error without repeating a shop call after restart',async()=>{
 const f=fixture();let calls=0;
 const prepare=()=>{f.c.Protocol=MCP;f.c.browser.execute=async()=>{calls++;return {items:[],complete:false};};};
 const incoming=()=>f.c.receive({target:'localcart-adapter',action:'handle',session:f.c.session,id:1,requestId:'opaque-fixture-command',
  timeout:5000,expiresAt:Date.now()+5000,message:{jsonrpc:'2.0',id:0,method:'tools/call',params:{name:'search_products',arguments:{query:'fixture'}}}},
  {id:f.api.runtime.id,url:f.api.runtime.getURL('offscreen.html')});
 await start(f);prepare();assert.equal((await incoming()).result.isError,false);assert.equal(calls,1);
 f.restart();await f.c.restore();prepare();const duplicate=await incoming();
 assert.equal(duplicate.id,0);assert.equal(duplicate.result.isError,true);
 assert.equal(duplicate.result.structuredContent.error,'TUNNEL_REQUEST_ALREADY_SEEN');assert.equal(calls,1);
});
test('deadline elapsed during the durable claim cannot dispatch a late shop operation',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 const f=fixture();await start(f);f.c.Protocol=MCP;let calls=0,entered,release;
 f.c.browser.execute=async()=>{calls++;return {};};
 const seen=new Promise(r=>entered=r),set=f.api.storage.local.set;
 f.api.storage.local.set=async value=>{if(value.browserMcpCommandJournal){entered();await new Promise(r=>release=r);}return set(value);};
 const pending=f.c.receive({target:'localcart-adapter',action:'handle',session:f.c.session,id:1,requestId:'slow-write-fixture',
  timeout:5000,expiresAt:Date.now()+5000,message:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_products',arguments:{query:'fixture'}}}},
  {id:f.api.runtime.id,url:f.api.runtime.getURL('offscreen.html')});
 await seen;t.mock.timers.tick(6000);release();await assert.rejects(pending,/STOPPED/);
 assert.equal(calls,0);assert.equal(f.local.browserMcpCommandJournal.entries.length,1);
});

for(const storage of ['browser','system'])test(`explicit reconnect updates selected stores without replacing the ${storage} key or slot`,async()=>{
 const f=fixture();await start(f,true,storage);await f.control('stop');
 const before=structuredClone(f.local.browserMcpRemembered),localKey=structuredClone(f.local.browserMcpLocalKey),vault=[...f.vault];
 const result=await f.control('reconnect',{stores:['ozon','lamoda']});
 assert.equal(result.active,true);assert.deepEqual(result.stores,['ozon','lamoda']);
 assert.equal(f.local.browserMcpRemembered.slot,before.slot);assert.equal(f.local.browserMcpRemembered.storage,before.storage);
 assert.deepEqual(f.local.browserMcpLocalKey,localKey);assert.deepEqual([...f.vault],vault);
 assert.deepEqual(f.local.browserMcpPreferences.stores,['ozon','lamoda']);assert.ok(!JSON.stringify(result).includes(key));
 f.restart();await f.c.restore();assert.deepEqual((await f.control('status')).stores,['ozon','lamoda']);
});
test('denied permission leaves saved stores, autostart state and key untouched',async()=>{
 const f=fixture();await start(f,true,'browser');await f.control('stop');
 const before=structuredClone(f.local),writes=f.writes.length;
 f.api.permissions.contains=async options=>!options.origins?.some(origin=>origin.includes('lamoda'));
 await assert.rejects(f.control('reconnect',{stores:['ozon','lamoda']}),/STORE_PERMISSION_REQUIRED/);
 assert.deepEqual(f.local,before);assert.equal(f.writes.length,writes);assert.equal(f.starts,1);
});
test('changed stores cannot silently reconfigure or cancel an active host',async()=>{
 const f=fixture();await start(f,true,'browser');const before=structuredClone(f.local),session=f.c.session,adapter=f.c.browser;
 await assert.rejects(f.control('reconnect',{stores:['ozon','lamoda']}),/BROWSER_REQUEST_FAILED/);
 assert.equal(f.c.session,session);assert.equal(f.c.browser,adapter);assert.equal(adapter.closed,false);
 assert.deepEqual(f.local,before);assert.equal(f.starts,1);assert.equal((await f.control('status')).active,true);
});
test('Stop racing store permission preflight prevents mutation and a new host',async()=>{
 const f=fixture();await start(f,true,'browser');await f.control('stop');
 let release,entered;const seen=new Promise(r=>entered=r);
 f.api.permissions.contains=async options=>{if(options.origins?.some(origin=>origin.includes('lamoda'))){entered();await new Promise(r=>release=r);}return true;};
 const reconnect=f.control('reconnect',{stores:['ozon','lamoda']});const rejected=assert.rejects(reconnect,/STOPPED/);await seen;
 const stop=f.control('stop');release();await rejected;await stop;
 assert.deepEqual(f.local.browserMcpRemembered.stores,['ozon']);assert.equal(f.local.browserMcpRemembered.enabled,false);assert.equal(f.starts,1);
 f.restart();await f.c.restore();assert.equal(f.starts,1);
});
test('Stop racing a selected-store write wins durably without importing or deleting the key',async()=>{
 const f=fixture();await start(f,true,'browser');await f.control('stop');
 const slot=f.local.browserMcpRemembered.slot,write=f.api.storage.local.set;let release,entered;
 const seen=new Promise(r=>entered=r);let blocked=false;
 f.api.storage.local.set=async data=>{if(!blocked&&data.browserMcpRemembered?.stores.includes('lamoda')){blocked=true;entered();await new Promise(r=>release=r);}return write(data);};
 const reconnect=f.control('reconnect',{stores:['ozon','lamoda']});const rejected=assert.rejects(reconnect,/STOPPED/);await seen;
 const stop=f.control('stop');release();await rejected;await stop;
 assert.equal(f.local.browserMcpRemembered.enabled,false);assert.equal(f.local.browserMcpAutoStartBlocked,true);assert.equal(f.local.browserMcpRemembered.slot,slot);
 assert.equal(f.local.browserMcpLocalKey.apiKey,key);assert.equal(f.starts,1);f.restart();await f.c.restore();assert.equal(f.starts,1);
});
test('an uncertain selected-store metadata write cannot enable automatic reconnect',async()=>{
 const f=fixture();await start(f,true,'browser');f.restart();const write=f.api.storage.local.set;
 f.api.storage.local.set=async data=>{await write(data);if(data.browserMcpRemembered?.stores.includes('lamoda'))throw Error('write acknowledgement lost');};
 await assert.rejects(f.control('reconnect',{stores:['ozon','lamoda']}));
 assert.equal(f.local.browserMcpRemembered.enabled,false);assert.equal(f.local.browserMcpAutoStartBlocked,true);assert.equal(f.starts,1);
 f.api.storage.local.set=write;f.restart();await f.c.restore();assert.equal(f.starts,1);
});
