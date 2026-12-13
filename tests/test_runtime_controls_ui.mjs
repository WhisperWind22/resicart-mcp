import test from 'node:test';
import assert from 'node:assert/strict';
import {mountRuntimeControls} from '../extensions/wb-session-capture/runtime-controls-ui.mjs';
import {AUTO_KEY,autoStatusKey} from '../extensions/wb-session-capture/oneclick-auto.mjs';

function fixture({lock=true,response,send,autoStatus}={}){
  const ids=new Map(['reset-cooldown','restart-mcp','cooldown-store','runtime-message'].map(id=>[id,{disabled:false,textContent:'',value:'all'}]));
  const calls=[];
  const api={runtime:{sendNativeMessage:async(host,request)=>{
    calls.push(request);
    if(send)return send(request);
    return {version:1,operation:request.operation,request_id:request.request_id,
      ...(request.operation==='reset_cooldown'?{store:request.store}:{}),ok:true,
      code:request.operation==='reset_cooldown'?'COOLDOWN_RESET_SCHEDULED':'MCP_RESTARTED',live_verified:false,...response};
  }}};
  if(autoStatus){
    const values={[AUTO_KEY]:{version:1,enabled:true,generation:autoStatus.generation,jobs:[{store:'ozon',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}],browserSource:'incognito',nextAt:autoStatus.nextAt},[autoStatusKey(autoStatus.generation)]:autoStatus};
    api.storage={local:{get:async key=>Object.fromEntries([key].flat().map(k=>[k,values[k]]))}};
  }
  const doc={getElementById:id=>ids.get(id)};
  const locks={request:async(name,options,callback)=>{
    assert.equal(name,'localcart-session-refresh');assert.deepEqual(options,{ifAvailable:true});
    return callback(lock?{}:null);
  }};
  mountRuntimeControls(api,doc,{locks});
  return {ids,calls};
}

test('mounting recovery controls does not reset or restart anything automatically',()=>{
  const f=fixture();assert.equal(f.calls.length,0);
});

test('reset button uses selected store and explains that reset applies on next request',async()=>{
  const f=fixture();f.ids.get('cooldown-store').value='ozon';
  await f.ids.get('reset-cooldown').onclick();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].operation,'reset_cooldown');assert.equal(f.calls[0].store,'ozon');
  assert.match(f.ids.get('runtime-message').textContent,/следующ/);
  assert.equal(f.ids.get('restart-mcp').disabled,false);
});

test('restart button reports only an acknowledged service restart',async()=>{
  const f=fixture();await f.ids.get('restart-mcp').onclick();
  assert.equal(f.calls[0].operation,'restart_mcp');assert.match(f.ids.get('runtime-message').textContent,/перезапущен/);
});

test('running session queue prevents controls from interrupting imports',async()=>{
  const f=fixture({lock:false});await f.ids.get('restart-mcp').onclick();
  assert.equal(f.calls.length,0);assert.match(f.ids.get('runtime-message').textContent,/обновление|действие/);
});

test('an automatic queue in the other browser context also blocks MCP controls',async()=>{
  for(const code of ['STARTING','RUNNING']){
    const f=fixture({autoStatus:{version:1,generation:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',code,
      nextAt:Date.now()+3600000,lastAt:Date.now(),nonce:'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',until:Date.now()+120000}});
    await f.ids.get('restart-mcp').onclick();await f.ids.get('reset-cooldown').onclick();
    assert.equal(f.calls.length,0);assert.match(f.ids.get('runtime-message').textContent,/автоматическое обновление/);
  }
});

test('double click while waiting cannot send a second operation',async()=>{
  let finish;
  const f=fixture({send:request=>new Promise(resolve=>{finish=()=>resolve({version:1,operation:request.operation,
    request_id:request.request_id,ok:true,code:'MCP_RESTARTED',live_verified:false});})});
  const pending=f.ids.get('restart-mcp').onclick();await Promise.resolve();
  assert.equal(f.ids.get('reset-cooldown').disabled,true);
  await f.ids.get('restart-mcp').onclick();assert.equal(f.calls.length,1);
  finish();await pending;assert.equal(f.ids.get('reset-cooldown').disabled,false);
});

test('unconfigured restart explains setup instead of reporting success',async()=>{
  const f=fixture({response:{ok:false,code:'CONTROL_NOT_CONFIGURED'}});
  await f.ids.get('restart-mcp').onclick();
  assert.match(f.ids.get('runtime-message').textContent,/не настроен/);
  assert(!f.ids.get('runtime-message').textContent.includes('MCP перезапущен'));
});

test('unconfigured cooldown target does not ask the user to configure a restart service',async()=>{
  const f=fixture({response:{ok:false,code:'CONTROL_NOT_CONFIGURED'}});
  await f.ids.get('reset-cooldown').onclick();
  assert.match(f.ids.get('runtime-message').textContent,/сброса cooldown/);
  assert(!f.ids.get('runtime-message').textContent.includes('служб'));
});

test('unknown outcome warns to check service and does not repeat the request',async()=>{
  const f=fixture({send:async()=>{throw Error('PRIVATE_CREDENTIAL');}});
  await f.ids.get('restart-mcp').onclick();
  assert.equal(f.calls.length,1);assert.match(f.ids.get('runtime-message').textContent,/неизвестен/);
  assert(!f.ids.get('runtime-message').textContent.includes('PRIVATE'));
});

test('without cross-action locking the UI does not dispatch recovery',async()=>{
  const f=fixture();const ids=f.ids;
  mountRuntimeControls({runtime:{sendNativeMessage:()=>assert.fail('must not dispatch')}},{getElementById:id=>ids.get(id)},{locks:null});
  await ids.get('restart-mcp').onclick();assert.match(ids.get('runtime-message').textContent,/Chrome/);
});
