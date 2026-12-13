import test from 'node:test';
import assert from 'node:assert/strict';
import * as probes from '../extensions/wb-session-capture/server-probes.mjs';
const job={store:'lavka',scope:'catalog',context_id:'home'};
const event=()=>{const listeners=[];return {listeners,addListener:f=>listeners.push(f),emit:(...a)=>Promise.all(listeners.map(f=>f(...a)))};};
function fixture(){
 const data={'localcart.connections.v1':{version:1,jobs:[{store:'lavka',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}]}},changed=event(),messages=event();
 const calls=[];
 const api={extension:{inIncognitoContext:false},runtime:{id:'extension',getURL:p=>'chrome-extension://extension/'+p,
  onMessage:messages,sendNativeMessage:async(host,request)=>{calls.push(request);return {...probes.emptyResult(request),ok:true,code:'PROBE_OK',live_verified:true,session_captured_at:1000};}},
  storage:{onChanged:changed,local:{get:async keys=>Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]])),
   set:async values=>{const changes={};for(const [k,v]of Object.entries(values)){changes[k]={oldValue:data[k],newValue:v};data[k]=v;}void changed.emit(changes,'local');}}}};
 return {api,data,calls,changed,messages};
}

test('strict receipt accepts correlated read-only proof and no extra data',()=>{
 const request=probes.makeRequest(job),good={...probes.emptyResult(request),ok:true,code:'PROBE_OK',live_verified:true,session_captured_at:1000};
 assert.ok(probes.validResult(good,request));
 assert.equal(probes.validResult({...good,request_id:crypto.randomUUID()},request),false);
 assert.equal(probes.validResult({...good,cookies:'SECRET'},request),false);
 assert.equal(probes.validResult({...good,address_verified:true},request),false);
 assert.equal(probes.validResult({...good,import_verified:true},request),false);
});

test('old helper receipt is a probe error, not a mutation of the import outcome',async()=>{
 const f=fixture();f.api.runtime.sendNativeMessage=async()=>({version:1,imported:false,error:'WB_NATIVE_INVALID_REQUEST'});
 const out=await probes.requestProbe(f.api.runtime,job);
 assert.equal(out.code,'PROBE_REPLY_INVALID');assert.equal(out.ok,null);
});

test('timeout is bounded and has no unhandled late reply',async()=>{
 const out=await probes.requestProbe({sendNativeMessage:()=>new Promise(()=>{})},job,{timeoutMs:5});
 assert.equal(out.code,'PROBE_TIMEOUT');
});

test('new successful import triggers exactly one separate check without touching journal',async()=>{
 const f=fixture(),worker=probes.registerServerProbes(f.api);
 const row={store:'lavka',scope:'catalog',context:'home',run_id:'run',updated_at:123,code:'IMPORTED_UNVERIFIED',imported:true};
 const journal={version:1,rows:[row]};f.data[probes.JOURNAL]=journal;
 const change={[probes.JOURNAL]:{oldValue:{version:1,rows:[]},newValue:journal}};
 await f.changed.emit(change,'local');await worker.idle();
 await f.changed.emit(change,'local');await worker.idle();
 assert.equal(f.calls.length,1);assert.deepEqual(f.data[probes.JOURNAL],journal);
 assert.equal(f.data[probes.PROBES].rows[0].result.code,'PROBE_OK');
});

test('unknown import is never replayed or promoted to imported',async()=>{
 const f=fixture(),worker=probes.registerServerProbes(f.api);
 const journal={version:1,rows:[{...job,context:'home',code:'UNKNOWN_RESULT',imported:null,updated_at:123}]};
 f.data[probes.JOURNAL]=journal;
 await f.changed.emit({[probes.JOURNAL]:{newValue:journal}},'local');await worker.idle();
 assert.equal(f.calls.length,0);
 await worker.check(job);assert.equal(f.calls.length,1);
 assert.deepEqual(f.data[probes.JOURNAL],journal);
});

test('incognito worker never duplicates automatic checks',async()=>{
 const f=fixture();f.api.extension.inIncognitoContext=true;
 probes.registerServerProbes(f.api);assert.equal(f.changed.listeners.length,0);assert.equal(f.messages.listeners.length,0);
});

test('manual checks use shared storage so incognito UI reaches the normal coordinator',async()=>{
 const f=fixture(),worker=probes.registerServerProbes(f.api);
 await probes.queueManualProbe(f.api.storage.local,job);await worker.idle();
 assert.equal(f.calls.length,1);
 assert.equal(f.messages.listeners.length,0);
});

test('unselected connection cannot be probed',async()=>{
 const f=fixture(),worker=probes.registerServerProbes(f.api);
 const out=await worker.check({...job,context_id:'different'});
 assert.equal(out.code,'PROBE_INVALID_REQUEST');assert.equal(f.calls.length,0);
});

test('malformed stored results are discarded without exposing payloads',()=>{
 assert.deepEqual(probes.safeRows({version:1,rows:[{result:{secret:'SECRET'}}]}),[]);
});
