import assert from 'node:assert/strict';
import test from 'node:test';
import {capture, decodeResponseBody} from '../extensions/wb-session-capture/capture.mjs';
function entry(body, encoding='') {
 return {startedDateTime:new Date().toISOString(),request:{method:'GET',url:'https://www.wildberries.ru/__internal/u-card/cards/v4/detail?dest=-1',
  headers:Object.entries({deviceid:'fixture-device','x-userid':'1','x-spa-version':'1.2.3','user-agent':'Fixture',cookie:'fixture=secret'}).map(([name,value])=>({name,value}))},
 response:{status:200,content:{mimeType:'text/plain'}},getContent: callback=>callback(body,encoding)};
}
test('body failures have safe distinct codes and valid base64 card decodes',()=>{
 for (const [body,encoding,code] of [['','','EMPTY'],['<html>SECRET</html>','','NON_JSON'],['x'.repeat(4*1024*1024+1),'','TOO_LARGE'],['{}','gzip','ENCODING'],['!!!','base64','ENCODING']]) {
  assert.throws(()=>capture(entry(body),decodeResponseBody(body,encoding)), error=>error.message==='WB_RESPONSE_'+code && !error.message.includes('SECRET'));
 }
 assert.equal(decodeResponseBody(btoa('{"products":[]}'),'base64'),'{"products":[]}');
});
test('invalid body preserves original deadline and accepts a subsequent browser request; hard errors stop',async()=>{
 const nodes=new Map(),timers=new Map(),events={};let next=0,listener;
 const node=id=>{if(!nodes.has(id))nodes.set(id,{value:id==='#context'?'home':'',hidden:false,disabled:false,textContent:'',addEventListener(){},removeAttribute(){}});return nodes.get(id);};
 globalThis.document={hidden:false,querySelector:node,addEventListener(){}};
 globalThis.window={addEventListener(){}};
 globalThis.chrome={runtime:{},extension:{inIncognitoContext:true},storage:{local:{get:async()=>({}),set:async()=>{},remove:async()=>{}},onChanged:{addListener(){},removeListener(){}}},devtools:{network:{onRequestFinished:{addListener:f=>listener=f},onNavigated:{addListener(){}}}}};
 const originals={setTimeout,clearTimeout,setInterval,clearInterval};
 globalThis.setTimeout=(f,ms)=>{const id=++next;timers.set(id,{f,ms});return id;};globalThis.clearTimeout=id=>timers.delete(id);
 globalThis.setInterval=()=>++next;globalThis.clearInterval=()=>{};
 try {
  await import('../extensions/wb-session-capture/panel.mjs?body-lifecycle');
  node('#arm').onclick();const first=[...timers].find(([,t])=>t.ms===60000);assert.ok(first);
  listener(entry(''));assert.match(node('#status').textContent,/WB_RESPONSE_EMPTY/);assert.equal(node('#arm').disabled,true);assert.ok(timers.has(first[0]));
  listener(entry('{"products":[]}'));assert.equal(node('#send').hidden,false);assert.ok(!timers.has(first[0]));
  node('#arm').onclick();const second=[...timers].find(([,t])=>t.ms===60000);
  listener(entry('not JSON'));assert.ok(timers.has(second[0]));second[1].f();
  listener(entry('{"products":[]}'));assert.equal(node('#send').hidden,true);assert.match(node('#status').textContent,/NON_JSON/);
  node('#arm').onclick();const bad=entry('{"products":[]}');bad.request.url=bad.request.url.replace('dest=-1','dest=bad');listener(bad);
  assert.equal(node('#arm').disabled,false);assert.match(node('#status').textContent,/WB_DEST_REQUIRED/);
 } finally {Object.assign(globalThis,originals);delete globalThis.chrome;delete globalThis.document;delete globalThis.window;}
});
