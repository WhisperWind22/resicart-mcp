import test from 'node:test';
import assert from 'node:assert/strict';

// Exercise the actual DevTools panel entry point with synthetic requests only.
test('manual WB capture works in either selected Chrome profile and rejects an unknown profile',async()=>{
 const saved={};const nodes=new Map(),handlers={};
 for(const id of ['status','download','send','arm','cancel','context','session-clock','import-status','forget-clock'])
  nodes.set(id,{value:id==='context'?'home':'',textContent:'',hidden:false,disabled:false,addEventListener(){},removeAttribute(k){delete this[k];}});
 const old={document:globalThis.document,window:globalThis.window,chrome:globalThis.chrome};
 globalThis.document={hidden:true,querySelector:s=>nodes.get(s.slice(1)),addEventListener(){}};
 globalThis.window={addEventListener(){}};
 globalThis.chrome={extension:{inIncognitoContext:false},runtime:{},storage:{local:{get:async k=>({[k]:saved[k]}),set:async x=>Object.assign(saved,x),remove:async k=>delete saved[k]},onChanged:{addListener(){},removeListener(){}}},
  devtools:{network:{onRequestFinished:{addListener:f=>handlers.request=f},onNavigated:{addListener:f=>handlers.navigate=f}}}};
 try{
  await import('../extensions/wb-session-capture/panel.mjs');
  for(const incognito of [false,true]){
   chrome.extension.inIncognitoContext=incognito;nodes.get('arm').onclick();
   assert.equal(nodes.get('arm').disabled,true);
   const entry={startedDateTime:new Date(Date.now()+1).toISOString(),request:{method:'GET',url:'https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search?dest=-1',
    headers:Object.entries({deviceid:'fixture-device','x-userid':'1','x-spa-version':'1.2.3','user-agent':'Fixture Browser',cookie:'fixture=private'}).map(([name,value])=>({name,value}))},
    response:{status:200,content:{mimeType:'application/json'}},getContent:cb=>cb('{"products":[{"id":1}]}','')};
   handlers.request(entry);
   assert.equal(nodes.get('download').hidden,false);assert.equal(nodes.get('send').disabled,false);
   const snapshot=await (await fetch(nodes.get('download').href)).json();
   assert.equal(snapshot.store,'wildberries');assert.equal(snapshot.dest,'-1');assert.equal(snapshot.status,200);
   nodes.get('cancel').onclick();
  }
  chrome.extension.inIncognitoContext=false;nodes.get('arm').onclick();let deliverBody;
  handlers.request({startedDateTime:new Date(Date.now()+1).toISOString(),request:{method:'GET',url:'https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search?dest=-1',headers:[]},
   response:{status:200,content:{mimeType:'application/json'}},getContent:cb=>{deliverBody=cb;}});
  assert.equal(typeof deliverBody,'function');chrome.extension.inIncognitoContext=true;deliverBody('{\"products\":[{\"id\":1}]}','');
  assert.equal(nodes.get('download').hidden,true);assert.equal(nodes.get('send').disabled,true);assert.equal(nodes.get('arm').disabled,false);
  chrome.extension.inIncognitoContext=undefined;nodes.get('arm').onclick();assert.equal(nodes.get('arm').disabled,false);
 }finally{
  nodes.get('cancel').onclick();
  for(const [key,value] of Object.entries(old))if(value===undefined)delete globalThis[key];else globalThis[key]=value;
 }
});
