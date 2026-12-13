import test from 'node:test';
import assert from 'node:assert/strict';
import {requestRuntimeControl} from '../extensions/wb-session-capture/runtime-controls.mjs';
import {HOST} from '../extensions/wb-session-capture/native-bridge.mjs';

const id='12345678-1234-4234-8234-123456789abc';
const options={uuid:()=>id};
const receipt=(request,changes={})=>({version:1,operation:request.operation,request_id:request.request_id,
  ...(request.operation==='reset_cooldown'?{store:request.store}:{}),ok:true,
  code:request.operation==='reset_cooldown'?'COOLDOWN_RESET_SCHEDULED':'MCP_RESTARTED',live_verified:false,...changes});

test('cooldown reset addresses the paired native host and only the selected store',async()=>{
  const calls=[];
  const result=await requestRuntimeControl({sendNativeMessage:async(host,request)=>{
    calls.push({host,request});return receipt(request);
  }},'reset_cooldown',{...options,store:'lavka'});
  assert.deepEqual(calls,[{host:HOST,request:{version:1,operation:'reset_cooldown',request_id:id,store:'lavka'}}]);
  assert.equal(result.code,'COOLDOWN_RESET_SCHEDULED');assert.equal(result.live_verified,false);
});

test('MCP restart sends no paths, commands, store selection or session data',async()=>{
  const calls=[];
  const result=await requestRuntimeControl({sendNativeMessage:async(host,request)=>{
    calls.push(request);return receipt(request);
  }},'restart_mcp',options);
  assert.deepEqual(calls,[{version:1,operation:'restart_mcp',request_id:id}]);
  assert.equal(result.code,'MCP_RESTARTED');assert.equal(result.ok,true);
});

test('unsupported operation, store or UUID never reaches native messaging',async()=>{
  const runtime={sendNativeMessage:()=>assert.fail('invalid control dispatched')};
  await assert.rejects(()=>requestRuntimeControl(runtime,'shell',options),/CONTROL_REQUEST_INVALID/);
  await assert.rejects(()=>requestRuntimeControl(runtime,'reset_cooldown',{...options,store:'../all'}),/CONTROL_REQUEST_INVALID/);
  await assert.rejects(()=>requestRuntimeControl(runtime,'restart_mcp',{uuid:()=>'/private/token'}),/CONTROL_REQUEST_INVALID/);
});

test('lost response stays unknown and is never retried or leaked',async()=>{
  let calls=0;
  const result=await requestRuntimeControl({sendNativeMessage:async()=>{calls++;throw Error('SECRET_COOKIE=/private/path');}},'restart_mcp',options);
  assert.equal(calls,1);assert.equal(result.ok,null);assert.equal(result.code,'CONTROL_OUTCOME_UNKNOWN');
  assert(!JSON.stringify(result).includes('SECRET'));
});

test('timeout is bounded and a late reply cannot turn an unknown outcome into success',async()=>{
  let calls=0,finish;
  const result=await requestRuntimeControl({sendNativeMessage:(host,request)=>{calls++;return new Promise(resolve=>{finish=()=>resolve(receipt(request));});}},'restart_mcp',{...options,timeoutMs:5});
  assert.equal(result.ok,null);finish();await Promise.resolve();
  assert.equal(result.code,'CONTROL_OUTCOME_UNKNOWN');assert.equal(calls,1);
});

test('invalid or mismatched receipts never confirm an operation',async()=>{
  const mutations=[
    {request_id:'12345678-1234-4234-8234-123456789abd'},
    {operation:'restart_mcp'}, {store:'ozon'}, {version:true}, {live_verified:true},
    {ok:1}, {code:'MCP_RESTARTED'}, {code:'COOLDOWN_RESET_SCHEDULED',ok:false},
    {code:'CONTROL_FAILED',ok:true}, {code:'PRIVATE_SECRET=123',ok:false}, {cookies:'SECRET'},
  ];
  for(const changes of mutations){
    const result=await requestRuntimeControl({sendNativeMessage:async(host,request)=>receipt(request,changes)},'reset_cooldown',{...options,store:'lavka'});
    assert.equal(result.ok,null,JSON.stringify(changes));assert.equal(result.code,'CONTROL_OUTCOME_UNKNOWN');
    assert(!JSON.stringify(result).includes('SECRET'));
  }
});

test('safe explicit rejection retains its code without claiming a restart',async()=>{
  const result=await requestRuntimeControl({sendNativeMessage:async(host,request)=>receipt(request,{ok:false,code:'CONTROL_NOT_CONFIGURED'})},'restart_mcp',options);
  assert.equal(result.ok,false);assert.equal(result.code,'CONTROL_NOT_CONFIGURED');
});
