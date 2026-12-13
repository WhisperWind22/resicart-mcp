import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const product='https://aliexpress.ru/item/1005001234567890.html';
function fixture({url=product,pending=null,commitAfter=null}={}){
 let time=1,waits=0;const scripts=[];
 const tab={id:1,url,status:'loading',incognito:false,...(pending?{pendingUrl:pending}:{})};
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{get:async()=>({...tab})},scripting:{executeScript:async options=>{
  scripts.push({url:tab.url,pending:!!tab.pendingUrl,kind:options.args[0].kind});
  return [{frameId:0,documentId:'fixture',result:{page_url:tab.url,delivery_context:{label:'Fixture region'},delivery:{label:'Fixture region',selection_state:'unknown'}}}];
 }}};
 const a=new BrowserAdapter(api,['aliexpress'],{clock:()=>time,sleep:async ms=>{time+=ms;waits++;if(commitAfter===waits){tab.url=tab.pendingUrl??tab.url;delete tab.pendingUrl;}}});a.tabs.set('aliexpress',1);
 return {a,tab,scripts,waits:()=>waits,read:()=>a.execute('get_browser_delivery_context',{store:'aliexpress'})};
}
test('delivery can read a committed AliExpress PDP while non-document assets keep loading',async()=>{
 const f=fixture(),out=await f.read();assert.equal(out.delivery.label,'Fixture region');assert.equal(out.address_verified,false);assert.equal(typeof out.context_revision,'string');
 assert.equal(f.waits(),0);assert.deepEqual(f.scripts,[{url:product,pending:false,kind:'delivery'}]);
});
test('delivery does not read an old PDP while another document is pending',async()=>{
 const f=fixture({pending:product,commitAfter:2});await f.read();assert.equal(f.waits(),2);assert.equal(f.scripts.length,1);assert.equal(f.scripts[0].pending,false);
 const never=fixture({pending:product});await assert.rejects(never.read(),/BROWSER_TIMEOUT/);assert.equal(never.scripts.length,0);
});
test('loading account routes, foreign pages and product-shaped lookalikes never become delivery pages',async()=>{
 for(const url of ['https://aliexpress.ru/account/orders','https://aliexpress.ru/item/not-a-product','https://aliexpress.ru/item/1005001234567890.html/extra','https://evil.test/item/1005001234567890.html']){
  const f=fixture({url});await assert.rejects(f.read(),/BROWSER_TIMEOUT|WRONG_PAGE/);assert.equal(f.scripts.length,0);
 }
});
test('the PDP readiness exception is limited to delivery reads, not catalog reading',async()=>{
 const f=fixture();await assert.rejects(f.a.execute('read_browser_catalog',{store:'aliexpress'}),/BROWSER_TIMEOUT/);assert.equal(f.scripts.length,0);
});
