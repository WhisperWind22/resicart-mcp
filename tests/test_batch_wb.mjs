import assert from 'node:assert/strict';
import test from 'node:test';
let module;try{module=await import('../extensions/wb-session-capture/batch-wb.mjs');}catch{}
function setup(){
 assert.ok(module,'WB batch capture provider missing');
 let callback=null,nav=null,writes=0,reads=0;
 const api={extension:{inIncognitoContext:true},tabs:{get:async()=>({id:7,windowId:9,url:'https://www.wildberries.ru/',incognito:true})},
 devtools:{inspectedWindow:{tabId:7},network:{onRequestFinished:{addListener:fn=>{callback=fn;},removeListener:()=>{callback=null;}},onNavigated:{addListener:fn=>{nav=fn;},removeListener:()=>{nav=null;}}}}};
 const policies={eligible:e=>e.allowed===true,decodeResponseBody:b=>b,
 capture:(e,b)=>{if(b==='bad')throw new Error('WB_RESPONSE_EMPTY');return {captured_at:Date.now()/1000,headers:{cookie:'SECRET',authorization:'SECRET'}};},
 bodyCaptureError:c=>c==='WB_RESPONSE_EMPTY',makeStamp:s=>({version:1,captured_at:s.captured_at,valid_until:s.captured_at+3600}),
 createSender:()=>({setCapture:()=>{},invalidate:()=>{},send:async()=>{writes++;return {receipt:{imported:true,live_verified:false,auth_context_valid:true,reload_strategy:'new_reader_per_request'}};}})};
 const recorder=module.createWBRecorder(api,policies);
 const row={store:'wildberries',scope:'catalog',context:'home',tabId:7};
 return {api,recorder,row,policies,fire:(body='good',allowed=true)=>callback?.({allowed,getContent:fn=>{reads++;fn(body,'');}}),navigate:u=>nav?.(u),writes:()=>writes,reads:()=>reads};
}
test('WB snapshot participates in one native batch update without exporting cookies again',async()=>{
 const x=setup();x.recorder.arm(x.row);x.fire();let dispatched=0;
 const r=await x.recorder.provide(x.row,{id:7},undefined,()=>dispatched++);
 assert.equal(r.imported,true);assert.equal(r.authenticated_verified,false);assert.equal(x.writes(),1);assert.equal(dispatched,1);
 assert.ok(!JSON.stringify(r).includes('SECRET'));
 await assert.rejects(x.recorder.provide(x.row,{id:7}),/ALREADY_ATTEMPTED/);
});
test('ignored endpoint never has response body read',()=>{const x=setup();x.recorder.arm(x.row);x.fire('good',false);assert.equal(x.reads(),0);x.recorder.dispose();});
test('bad body can be followed by a good response in same capture window',async()=>{const x=setup();x.recorder.arm(x.row);x.fire('bad');x.fire();assert.equal((await x.recorder.provide(x.row,{id:7})).imported,true);});
test('no wrong inspected tab or account snapshot reuse',()=>{
 const x=setup();assert.throws(()=>x.recorder.arm({...x.row,tabId:8}),/WRONG_INSPECTED_TAB/);
 assert.throws(()=>x.recorder.arm({...x.row,scope:'account'}),/REQUEST_CAPTURE_REQUIRED/);
});
test('navigation away discards a pending token',async()=>{
 const x=setup();x.recorder.arm(x.row);x.fire();x.navigate('https://evil.invalid/');
 await assert.rejects(x.recorder.provide(x.row,{id:7}),/TAB_CHANGED/);assert.equal(x.writes(),0);
});
test('normal browser profile is never used',()=>{const x=setup();x.api.extension.inIncognitoContext=false;assert.throws(()=>x.recorder.arm(x.row),/INCOGNITO/);});
test('cancellation while awaiting capture does not dispatch to native',async()=>{
 const x=setup();const c=new AbortController();x.recorder.arm(x.row);const p=x.recorder.provide(x.row,{id:7},c.signal);c.abort();
 await assert.rejects(p,/BATCH_CANCELLED/);assert.equal(x.writes(),0);
});
test('token never migrates to a different context',async()=>{
 const x=setup();x.recorder.arm(x.row);x.fire();await assert.rejects(x.recorder.provide({...x.row,context:'work'},{id:7}),/CONTEXT/);assert.equal(x.writes(),0);x.recorder.dispose();
});
test('capture times out without a secret or a native call',async()=>{
 const x=setup();x.recorder.arm(x.row,{timeoutMs:15});await assert.rejects(x.recorder.provide(x.row,{id:7}),/CAPTURE_TIMEOUT/);assert.equal(x.writes(),0);
});
test('changed incognito tab before import invalidates the capture',async()=>{
 const x=setup();x.recorder.arm(x.row);x.fire();x.api.tabs.get=async()=>({id:7,url:'https://www.wildberries.ru/',incognito:false});
 await assert.rejects(x.recorder.provide(x.row,{id:7}),/TAB_CHANGED/);assert.equal(x.writes(),0);
});
test('two simultaneous callers cannot send the same request twice',async()=>{
 const x=setup();x.recorder.arm(x.row);x.fire();
 const a=x.recorder.provide(x.row,{id:7});const b=x.recorder.provide(x.row,{id:7});
 const r=await Promise.allSettled([a,b]);assert.equal(r.filter(v=>v.status==='fulfilled').length,1);assert.equal(x.writes(),1);
});
test('lost native receipt is not reported as a rejected preflight',async()=>{
 const x=setup();x.policies.createSender=()=>({setCapture(){},invalidate(){},send:async()=>null});
 x.recorder.arm(x.row);x.fire();let sent=false;
 await assert.rejects(x.recorder.provide(x.row,{id:7},undefined,()=>{sent=true;}),/OUTCOME_UNKNOWN/);assert.equal(sent,true);
});
