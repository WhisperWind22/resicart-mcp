import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const urls=['https://www.ozon.ru/product/fixture-123/','https://www.ozon.ru/product/fixture-124/'];
const forged='page-supplied-revision';
function fixture(){
 let time=1,tab,label='Fixture region',header=true,delivery=true,labelOnSecond=null,documentReady;
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async options=>{tab={id:1,status:'complete',incognito:false,...options};return {...tab};},
  get:async()=>({...tab}),update:async(id,options)=>{Object.assign(tab,options);return {...tab};}
 },scripting:{executeScript:async options=>{
  const kind=options.args[0].kind,current=kind==='product'?[tab.url]:urls;
  const observed=kind==='product'&&tab.url===urls[1]&&labelOnSecond!==null?labelOnSecond:label;
  const common={page_url:tab.url,...(header?{delivery_context:{label:observed,...(documentReady?{document_ready:documentReady}:{})}}:{})};
  const raw=kind==='delivery'?{...common,delivery:{label:observed,selection_state:'unknown'}}:{...common,items:current.map(url=>({url,name:'Fixture cable',delivery:delivery?{product_sku:url.match(/([0-9]+)\/$/)[1],context_revision:forged,to_text:'Fixture region',options:[{method_text:'Курьером',fulfillment_mode:'courier',when_text:'Завтра',cost_text:'Входит в заказ',selected:true,source:'visible_dom'}]}:undefined}))};
  return [{frameId:0,documentId:'fixture-document',result:raw}];
 }}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>time,sleep:async ms=>time+=ms});
 return {a,setHeader:value=>header=value,setLabel:value=>label=value,setReady:value=>documentReady=value,setDelivery:value=>delivery=value,setSecondLabel:value=>labelOnSecond=value,
  search:()=>a.execute('search_browser_products',{store:'ozon',query:'fixture',limit:2}),
  product:()=>a.execute('get_browser_product',{store:'ozon',url:urls[0]}),
  context:()=>a.execute('get_browser_delivery_context',{store:'ozon'}),
  compare:()=>a.execute('compare_browser_products',{store:'ozon',urls})};
}
test('PDP delivery binds only to the current adapter header revision and discards a raw revision',async()=>{
 const f=fixture();await f.search();const context=await f.context(),pdp=await f.product(),result=pdp.items[0].delivery;
 assert.equal(result.context_revision,context.context_revision);assert.notEqual(result.context_revision,forged);
 assert.equal(result.status,'observed');assert.equal(result.selected,undefined);assert.equal(result.options[0].selected,null);assert.equal(result.address_verified,false);
});
test('catalogue delivery never acquires a PDP context revision from raw or existing state',async()=>{
 const f=fixture(),catalog=await f.search();assert.ok(catalog.items.every(x=>x.delivery.context_revision===null));
});
test('a PDP missing current header evidence cannot borrow the previous known revision',async()=>{
 const f=fixture();await f.search();const known=(await f.context()).context_revision;f.setHeader(false);
 const result=(await f.product()).items[0].delivery;
 assert.equal(f.a.deliveryContexts.revision('ozon'),known);assert.equal(result.status,'observed');assert.equal(result.context_revision,null);assert.equal(result.address_verified,false);
});
test('unobserved delivery stays null-bound even when the current header is observed',async()=>{
 const f=fixture();await f.search();f.setDelivery(false);const result=(await f.product()).items[0].delivery;
 assert.equal(result.status,'not_observed');assert.equal(result.scope,'unknown');assert.equal(result.context_revision,null);
});
test('comparison preserves each PDP delivery binding under the same observed revision',async()=>{
 const f=fixture();await f.search();const known=(await f.context()).context_revision,result=await f.compare();
 assert.equal(result.items.length,2);assert.ok(result.items.every(x=>x.delivery.context_revision===known));assert.deepEqual(result.errors,[]);
});
test('comparison discards all accumulated delivery options when the context changes between PDPs',async()=>{
 const f=fixture();await f.search();f.setSecondLabel('Other fixture region');await assert.rejects(f.compare(),/PRODUCT_REFERENCE_EXPIRED/);
 assert.equal(f.a.refs.size,0);
});

test('a complete unknown header state cannot become a public revision for valid delivery options',async()=>{
 const f=fixture();f.setLabel(null);f.setReady('complete');await f.search();const internal=f.a.deliveryContexts.revision('ozon');
 const result=(await f.product()).items[0].delivery;assert.equal(typeof internal,'string');assert.equal(result.status,'observed');assert.equal(result.context_revision,null);assert.equal(result.address_verified,false);
});

test('Ozon checks the exact building and courier on one pinned document without selecting anything',async()=>{
 const f=fixture(),address='Тестоград, Тестовский проспект, 24к3',header='Тестовский пр-кт, 24 корпус 3';
 f.setLabel(header);await f.search();
 const execute=f.a.api.scripting.executeScript;let opened=false;const steps=[];
 f.a.api.scripting.executeScript=async options=>{
  const {step}=options.args[0];if(!step)return execute(options);
  assert.deepEqual(options.target,{tabId:1,documentIds:['fixture-document']});
  steps.push(step);if(step==='read_open')opened=true;
  const result=step==='read_open'?{state:'dispatched'}:opened?{state:'selected',building:address,header,mode:'courier'}:{state:'waiting'};
  return [{frameId:0,documentId:'fixture-document',result}];
 };
 const context=expected_address=>f.a.execute('get_browser_delivery_context',{store:'ozon',expected_address});
 const positive=await context(address);
 assert.deepEqual(steps,['read_selected','read_open','read_selected']);
 assert.equal(positive.selection_verified,true);assert.equal(positive.address_verified,true);
 assert.equal(positive.delivery.address_check.status,'match');assert.equal(positive.delivery.stock_verified,false);
 const wrong=await context(address.replace('24к3','24'));
 assert.equal(wrong.delivery.address_check.status,'mismatch');assert.equal(wrong.selection_verified,true);assert.equal(wrong.address_verified,false);
 const changed=f.a.api.scripting.executeScript;
 f.a.api.scripting.executeScript=async options=>{
  const frames=await changed(options);return options.args[0].step?[{...frames[0],documentId:'changed'}]:frames;
 };
 await assert.rejects(context(address),/PAGE_CHANGED/);
});

test('Fresh verifies stock only with the same addressed native courier quote and PDP offer',async()=>{
 const store='ozon_fresh',url=urls[0]+'?miniapp=supermarket',address='Тестоград, Тестовский проспект, 24к3',header='Тестовский проспект, 24к3';
 for(const quote of ['match','other_corpus','no_quote','no_selection','generic_option']){
  const f=fixture(),a=new BrowserAdapter(f.a.api,[store],{sleep:async()=>{}});
  a.refs.set(store+'|'+url,performance.now()+600000);
  f.a.api.scripting.executeScript=async ({args:[{kind,expectedURL,step}]})=>{
   const result=step?quote==='no_selection'?{state:'not_selected'}:{state:'selected',building:address,header,mode:'courier'}:{
    page_url:expectedURL,fresh_channel_verified:true,delivery_context:{label:header},
    items:[{url,name:'Fixture milk',fresh_offer:{sku:'123',delivery_schema:'131',purchase_capacity:2},fresh_membership_source:'native_product_offer',
     ...(quote==='no_quote'?{}:{delivery:{product_sku:'123',to_text:quote==='other_corpus'?address.replace('к3',''):address,options:[{
      method_text:quote==='generic_option'?'Курьером':'Курьером Ozon Fresh',fulfillment_mode:'courier',when_text:'Сегодня',source:'visible_dom'
     }]}})}]
   };
   return [{frameId:0,documentId:'fixture-document',result}];
  };
  const result=await a.execute('get_browser_product',{store,url,expected_address:address});
  const item=result.items[0],positive=quote==='match';
  assert.equal(item.available,positive?true:null,quote);
  assert.equal(item.stock_verified,positive,quote);
  assert.equal(item.delivery.stock_verified,positive,quote);
  assert.equal(item.delivery.quote_address_status,quote==='other_corpus'?'mismatch':['match','generic_option'].includes(quote)?'match':'unverified',quote);
  const comparison=await a.execute('compare_browser_products',{store,urls:[url],expected_address:address});
  assert.equal(comparison.items[0].delivery.quote_address_status,item.delivery.quote_address_status,quote);
  assert.equal(comparison.items[0].stock_verified,positive,quote);
 }
});
