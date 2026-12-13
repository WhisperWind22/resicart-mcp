import test from 'node:test';
import assert from 'node:assert/strict';
import {setLavkaQuery} from '../extensions/resicart-browser-mcp/lavka-search.mjs';
function withPage(destination,run){
 const keys=['location','document','getComputedStyle','HTMLInputElement'];
 const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const location={href:'https://lavka.yandex.ru/'};const events=[];
 class Input{get value(){return this.current??'';}set value(v){this.current=v;}}
 const input=new Input();Object.assign(input,{type:'search',getClientRects:()=>[{}],closest:()=>null,
  dispatchEvent(event){events.push(event.type);if(destination)location.href=destination;}});
 try{
  globalThis.location=location;globalThis.HTMLInputElement=Input;
  globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
  globalThis.document={title:'Catalog',readyState:'complete',body:{innerText:''},querySelectorAll:selector=>selector.startsWith('input[type="search"]')?[input]:[]};
  return run({location,input,events});
 }finally{for(const[k,d]of saved){if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k];}}
}
test('Lavka input permits its observed synchronous root to exact query route only',()=>{
 for(const destination of ['https://lavka.yandex.ru/search?text=milk','https://lavka.yandex.ru/search/?text=milk'])withPage(destination,({events})=>{
  const result=setLavkaQuery({expectedURL:'https://lavka.yandex.ru/',query:'milk'});
  assert.equal(result.page_url,destination);assert.equal(result.query,'milk');assert.equal(result.changed,true);
  assert.deepEqual(events,['input','change']);
 });
});
test('Lavka input rejects a changed query, extra parameter or foreign destination',()=>{
 for(const destination of ['https://lavka.yandex.ru/search?text=other','https://lavka.yandex.ru/search?text=milk&text=milk','https://lavka.yandex.ru/search?text=milk&filter=1','https://lavka.yandex.ru/cart?text=milk','https://evil.test/search?text=milk'])withPage(destination,()=>{
  assert.deepEqual(setLavkaQuery({expectedURL:'https://lavka.yandex.ru/',query:'milk'}),{error:'PAGE_CHANGED'});
 });
});
test('Lavka input diagnostics distinguish document readiness, prior value and detached input without exposing their text',()=>{
 for(const ready of ['loading','interactive','complete','unexpected'])for(const prior of ['','private previous query'])for(const connected of [true,false])withPage(null,({input})=>{
  document.readyState=ready;input.value=prior;input.isConnected=connected;
  const result=setLavkaQuery({expectedURL:'https://lavka.yandex.ru/',query:'private requested query'});
  const diagnostics={document_ready:result.document_ready,previous_query_empty:result.previous_query_empty,input_connected:result.input_connected,post_input_matches_query:result.post_input_matches_query};
  assert.deepEqual(diagnostics,{document_ready:ready==='unexpected'?null:ready,previous_query_empty:prior==='',input_connected:connected,post_input_matches_query:ready==='complete'});
  assert.equal(JSON.stringify(diagnostics).includes('private'),false);
 });
});
test('Lavka does not mutate or dispatch into a document before it is complete',()=>{
 for(const ready of ['loading','interactive',undefined,'unexpected'])withPage(null,({input,events,location})=>{
  document.readyState=ready;input.value='previous query';input.isConnected=true;
  const result=setLavkaQuery({expectedURL:location.href,query:'milk'});
  assert.equal(result.error,'CATALOG_NOT_READY');
  assert.equal(result.mutation_started,false);
  assert.equal(input.value,'previous query');assert.deepEqual(events,[]);
  assert.equal(location.href,'https://lavka.yandex.ru/');
  assert.equal(JSON.stringify(result).includes('previous query'),false);
  assert.equal(JSON.stringify(result).includes('milk'),false);
 });
});
