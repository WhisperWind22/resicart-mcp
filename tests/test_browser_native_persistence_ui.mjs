import {VERSION,STORES} from '../extensions/resicart-browser-mcp/schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

let instance=0;
const tunnelId='tunnel_'+'a'.repeat(32),key='test-local-key-not-real';
const saved=(storage='browser')=>({saved:true,enabled:false,can_forget:true,storage,stores:['ozon'],tunnelId});
async function withUI(initial,run){
 const elements=new Map(),timeline=[],messages=[],requested=[],inputs=[];let allowed=true,permissionGate=null;
 let status={active:false,code:'STOPPED',remembered:{saved:false,enabled:false,can_forget:false},...initial};
 const element=()=>({value:'',checked:false,disabled:false,append(){}});
 const names=['document','window','chrome','setInterval','clearInterval'];
 const globals=new Map(names.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 try{
  globalThis.document={getElementById:id=>{if(!elements.has(id)){const e=element();if(id==='connection-storage')e.value='browser';elements.set(id,e);}return elements.get(id);},createElement:tag=>{const e=element();if(tag==='input')inputs.push(e);return e;},createTextNode:()=>({})};
  globalThis.window={addEventListener(){}};
  globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
  globalThis.chrome={storage:{local:{get:async()=>({})}},permissions:{request:async options=>{
   timeline.push('permission');requested.push(structuredClone(options));if(permissionGate)await permissionGate;return allowed;
  }},runtime:{sendMessage:async m=>{
   timeline.push(m.action);messages.push(structuredClone(m));
   if(m.action==='stop')status={...status,active:false,code:'STOPPED'};
   if(m.action==='start')status={...status,active:true,code:'CONNECTED',stores:m.stores,tunnelId,remembered:{...saved(m.storage),enabled:true}};
   if(m.action==='reconnect')status={...status,active:true,code:'CONNECTED',stores:['ozon'],tunnelId};
   if(m.action==='forget')status={...status,remembered:{saved:false,enabled:false,can_forget:false,system_cleanup_pending:status.remembered?.system_cleanup_pending}};
   if(m.action==='forget-system-copy')status={...status,remembered:{...status.remembered,system_cleanup_pending:false}};
   return {ok:true,version:Object.hasOwn(initial,'workerVersion')?initial.workerVersion:VERSION,data:structuredClone(status)};
  }}};
  await import('../extensions/resicart-browser-mcp/connect.mjs?local-storage-test='+ ++instance);
  timeline.length=0;messages.length=0;
  await run({elements,timeline,messages,requested,deny(){allowed=false;},allow(){allowed=true;},selectStores(ids){Object.keys(STORES).forEach((id,i)=>inputs[i].checked=ids.includes(id));},deferPermission(){let release;permissionGate=new Promise(r=>release=r);return release;}});
 }finally{for(const [k,v]of globals)if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
}

test('remembering in Chrome requests only store permissions and explicitly selects browser storage',async()=>{
 await withUI({},async f=>{
  f.elements.get('tunnel-id').value=tunnelId;f.elements.get('runtime-key').value=key;
  f.elements.get('consent').checked=true;f.elements.get('remember-connection').checked=true;
  await f.elements.get('connect').onclick();
  assert.equal(f.requested.length,1);assert.ok(f.requested[0].origins.length>0);
  assert.equal(f.requested[0].permissions,undefined);
  assert.equal(f.messages.at(-1).action,'start');assert.equal(f.messages.at(-1).storage,'browser');
  assert.equal(f.elements.get('runtime-key').value,'');
  assert.match(f.elements.get('saved-status').textContent,/Chrome/);
 });
});
test('browser reconnect never requests nativeMessaging',async()=>{
 await withUI({remembered:saved()},async f=>{
  await f.elements.get('reconnect-saved').onclick();
  assert.deepEqual(f.timeline,['permission','reconnect']);assert.equal(f.requested[0].permissions,undefined);
 });
});
test('browser Forget needs no permission dialog even when all new grants would be refused',async()=>{
 await withUI({remembered:saved()},async f=>{
  f.deny();await f.elements.get('forget-connection').onclick();
  assert.deepEqual(f.timeline,['stop','forget']);assert.equal(f.requested.length,0);
  assert.equal(f.elements.get('forget-connection').disabled,true);
 });
});
test('system Forget still requests only native permission and preserves the locator when declined',async()=>{
 await withUI({remembered:saved('system')},async f=>{
  f.deny();await f.elements.get('forget-connection').onclick();
  assert.deepEqual(f.timeline,['stop','permission']);assert.deepEqual(f.requested[0],{permissions:['nativeMessaging']});
  assert.equal(f.elements.get('forget-connection').disabled,false);assert.equal(f.elements.get('code').textContent,'NATIVE_PERMISSION_REQUIRED');
  f.timeline.length=0;f.allow();await f.elements.get('forget-connection').onclick();
  assert.deepEqual(f.timeline,['stop','permission','forget']);assert.equal(f.elements.get('forget-connection').disabled,true);
 });
});
test('an explicit system selection requests nativeMessaging and sends that backend',async()=>{
 await withUI({},async f=>{
  f.elements.get('tunnel-id').value=tunnelId;f.elements.get('runtime-key').value=key;
  f.elements.get('consent').checked=true;f.elements.get('remember-connection').checked=true;
  f.elements.get('connection-storage').value='system';await f.elements.get('connect').onclick();
  assert.deepEqual(f.requested[0].permissions,['nativeMessaging']);assert.equal(f.messages.at(-1).storage,'system');
 });
});
test('optional old-system cleanup requests only native permission and leaves the Chrome connection active',async()=>{
 await withUI({active:true,code:'CONNECTED',stores:['ozon'],tunnelId,remembered:{...saved(),enabled:true,system_cleanup_pending:true}},async f=>{
  assert.equal(f.elements.get('forget-system-copy').hidden,false);
  await f.elements.get('forget-system-copy').onclick();
  assert.deepEqual(f.timeline,['permission','forget-system-copy']);assert.deepEqual(f.requested[0],{permissions:['nativeMessaging']});
  assert.equal(f.elements.get('disconnect').disabled,false);assert.equal(f.elements.get('forget-system-copy').hidden,true);
 });
});


test('stale or unversioned worker blocks start before credentials are sent but permits Stop',async()=>{
 for(const workerVersion of [undefined,'0.2.2','99.0.0'])await withUI({workerVersion},async f=>{
  assert.equal(f.elements.get('code').textContent,'EXTENSION_RELOAD_REQUIRED');
  assert.match(f.elements.get('saved-status').textContent,/не проверено/);
  assert.equal(f.elements.get('connect').disabled,true);
  assert.equal(f.elements.get('disconnect').disabled,false);
  f.elements.get('tunnel-id').value=tunnelId;f.elements.get('runtime-key').value=key;
  f.elements.get('consent').checked=true;
  await f.elements.get('connect').onclick();
  assert.ok(!f.messages.some(m=>m.action==='start'));
  assert.ok(!JSON.stringify(f.messages).includes(key));
  assert.equal(f.elements.get('runtime-key').value,'');
  await f.elements.get('disconnect').onclick();
  assert.equal(f.messages.at(-1).action,'stop');
 });
});


test('saved reconnect grants and sends explicitly selected stores without sending the key',async()=>{
 await withUI({remembered:saved()},async f=>{
  f.selectStores(['ozon','lamoda']);await f.elements.get('reconnect-saved').onclick();
  assert.deepEqual(f.messages.at(-1).stores,['ozon','lamoda']);
  assert.ok(f.requested[0].origins.some(origin=>origin.includes('lamoda')));
  assert.ok(!f.requested[0].origins.some(origin=>origin.includes('wildberries')));
  assert.ok(!JSON.stringify(f.messages).includes(key));
 });
});
test('declined store permission sends no saved reconnect or metadata change',async()=>{
 await withUI({remembered:saved()},async f=>{
  f.selectStores(['ozon','lamoda']);f.deny();await f.elements.get('reconnect-saved').onclick();
  assert.deepEqual(f.timeline,['permission']);assert.equal(f.elements.get('code').textContent,'STORE_PERMISSION_REQUIRED');
 });
});
test('Stop while selected-store permission is pending prevents reconnect',async()=>{
 await withUI({remembered:saved()},async f=>{
  f.selectStores(['ozon','lamoda']);const release=f.deferPermission(),reconnect=f.elements.get('reconnect-saved').onclick();
  await Promise.resolve();await f.elements.get('disconnect').onclick();release();await reconnect;
  assert.deepEqual(f.timeline,['permission','stop']);assert.ok(!f.messages.some(m=>m.action==='reconnect'));
 });
});
