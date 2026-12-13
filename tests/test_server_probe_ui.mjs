import test from 'node:test';
import assert from 'node:assert/strict';
import {probePresentation} from '../extensions/wb-session-capture/server-probes-ui.mjs';
import {emptyResult,makeRequest} from '../extensions/wb-session-capture/server-probes.mjs';
const job={store:'lavka',scope:'catalog',context_id:'home'};
function row(code='PROBE_OK'){
 const request=makeRequest(job),ok=code==='PROBE_OK';
 return {...job,request_id:request.request_id,started_at:1000000,phase:'done',import_stamp:null,
  result:{...emptyResult(request),ok,code,live_verified:ok,checked_at:1000,session_captured_at:900}};
}
test('Lavka success is bootstrap, not login or search proof',()=>{
 const view=probePresentation(row(),job,null,1000100);
 assert.match(view.title,/Стартовая страница/);assert.match(view.detail,/не проверены/);
 assert.equal(view.tone,'good');
});
test('successful current session never reconciles an unknown import',()=>{
 const view=probePresentation(row(),job,{code:'UNKNOWN_RESULT'},1000100);
 assert.match(view.detail,/по-прежнему неизвестен/);
});
test('CAPTCHA is explicit rather than a generic redirected error',()=>{
 const view=probePresentation(row('CHALLENGE_REQUIRED'),job,null,1000100);
 assert.match(view.title,/CAPTCHA/);assert.match(view.detail,/другой сетевой выход/);
 assert.equal(view.tone,'bad');
});
test('results tied to an older import are not shown as current success',()=>{
 const r=row();r.import_stamp=':100';
 const view=probePresentation(r,job,{updated_at:200},1000100);
 assert.notEqual(view.tone,'good');assert.match(view.title,/более свежий/);
});
test('stale running state and old successful results do not remain green or disabled',()=>{
 const r={...row(),phase:'running',result:null};
 assert.equal(probePresentation(r,job,null,1051000).pending,false);
 assert.notEqual(probePresentation(row(),job,null,1400000).tone,'good');
});
