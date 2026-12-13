import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=(await readFile(new URL('../extensions/wb-session-capture/order-history-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
async function rejected(code){
 const c=Object.fromEntries(['store','account','bind','check-binding','arm','receipt','capture','status'].map(k=>['#order-history-'+k,{value:k==='store'?'lamoda':'primary',disabled:false,textContent:'',dataset:{}}]));
 vm.runInNewContext(source,{chrome:{},document:{querySelector:k=>c[k]},window:{addEventListener:()=>{}},createOrderHistoryRecorder:()=>({restore:async()=>({code:'IDLE'}),status:()=>({code:'IDLE'}),bind:async()=>{throw Error(code);}})});
 await new Promise(r=>setImmediate(r));await c['#order-history-bind'].onclick();return c['#order-history-status'];
}
for(const code of ['BROWSER_HISTORY_PAGE_REQUIRED','BROWSER_HISTORY_IDENTITY_MISMATCH','BROWSER_HISTORY_SOURCE_EXPIRED','BROWSER_HISTORY_BUSY','BROWSER_HISTORY_RESPONSE_INVALID','TAB_CHANGED','BROWSER_HISTORY_INVALID'])test(`known pre-dispatch ${code} remains visible and actionable`,async()=>{
 const s=await rejected(code);assert.equal(s.dataset.code,code);assert(!s.textContent.startsWith('Захват остановлен.'));assert(s.textContent.length>15);
});
test('arbitrary error values are never exposed through diagnostic text or attributes',async()=>{
 const s=await rejected('PRIVATE-cookie-token-details');assert.equal(s.dataset.code,'UNKNOWN');assert(!JSON.stringify(s).includes('PRIVATE'));
});
