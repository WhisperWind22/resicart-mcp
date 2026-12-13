import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const product='https://www.lamoda.ru/p/fixture123/';
const known={label:'Fixture region',document_ready:'complete'};
const early={label:null,document_ready:'interactive'};
function fixture(){
 let time=1,tab,readCost=0,onWait=null;const reads=[],waits=[],sequences=new Map();
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async options=>{tab={id:1,status:'complete',incognito:false,...options};return {...tab};},
  get:async()=>({...tab}),update:async(id,options)=>{Object.assign(tab,options);return {...tab};}
 },scripting:{executeScript:async options=>{
  const kind=options.args[0].kind,sequence=sequences.get(kind),value=sequence?.length?sequence.length>1?sequence.shift():sequence[0]:known;
  reads.push(kind);time+=readCost;
  const {error,...delivery_context}=value;
  const common={page_url:tab.url,delivery_context,...(error?{error}:{})};
  const result=kind==='delivery'?{...common,...(value.label?{delivery:{label:value.label,selection_state:'unknown'}}:{error:error??'DELIVERY_NOT_OBSERVED'})}:
   {...common,items:[{url:product,name:'Fixture '+kind+' '+reads.length,delivery:{product_sku:'fixture123',options:[],summary_text:'Caption from read '+reads.length,source:'visible_dom'}}]};
  return [{frameId:0,documentId:'fixture-document',result}];
 }}};
 const a=new BrowserAdapter(api,['lamoda'],{clock:()=>time,sleep:async(ms,signal)=>{waits.push(ms);time+=ms;onWait?.(signal);}});
 return {a,reads,waits,time:()=>time,setCost:value=>readCost=value,setWait:value=>onWait=value,setSequence:(kind,values)=>sequences.set(kind,[...values]),
  search:()=>a.execute('search_browser_products',{store:'lamoda',query:'fixture',limit:1}),
  product:signal=>a.execute('get_browser_product',{store:'lamoda',url:product},{signal}),
  delivery:()=>a.execute('get_browser_delivery_context',{store:'lamoda'}),
  catalog:()=>a.execute('read_browser_catalog',{store:'lamoda',limit:1})};
}
test('Lamoda PDP waits for a ready header without revoking refs or returning its early DOM',async()=>{
 const f=fixture();await f.search();const revision=f.a.deliveryContexts.revision('lamoda');
 f.setSequence('product',[{...early,document_ready:'loading'},early,known]);f.setWait(()=>{assert.equal(f.a.deliveryContexts.revision('lamoda'),revision);assert.ok(f.a.refs.has('lamoda|'+product));});
 const result=await f.product();assert.equal(f.reads.filter(x=>x==='product').length,3);assert.equal(result.items[0].name,'Fixture product 4');assert.equal(result.items[0].delivery.summary_text,'Caption from read 4');assert.equal(result.items[0].delivery.context_revision,revision);
});
test('initial Lamoda search cannot seed an interactive null header and has a bounded longer read budget',async()=>{
 const f=fixture();f.setSequence('catalog',[...Array(9).fill(early),known]);
 f.setWait(()=>{assert.equal(f.a.deliveryContexts.revision('lamoda'),null);assert.equal(f.a.refs.size,0);});
 const result=await f.search();assert.equal(f.reads.length,10);assert.equal(result.items[0].name,'Fixture catalog 10');
 const revision=f.a.deliveryContexts.revision('lamoda');assert.equal((await f.delivery()).context_revision,revision);assert.equal((await f.product()).items[0].delivery.context_revision,revision);
});
test('explicit delivery and catalog reads wait on an unready missing header instead of recording its loss',async()=>{
 for(const kind of ['delivery','catalog']){
  const f=fixture();await f.search();const revision=f.a.deliveryContexts.revision('lamoda');f.setSequence(kind,[early,known]);
  const result=await f[kind]();assert.equal(f.a.deliveryContexts.revision('lamoda'),revision);assert.ok(f.a.refs.has('lamoda|'+product));
  if(kind==='delivery')assert.equal(result.context_revision,revision);
  assert.equal(f.waits.length,1);
 }
});
test('a complete missing header remains real loss and revokes old references',async()=>{
 for(const kind of ['product','delivery']){
  const f=fixture();await f.search();const revision=f.a.deliveryContexts.revision('lamoda');if(kind==='product')await f.product();f.setSequence(kind,[{label:null,document_ready:'complete'}]);
  await assert.rejects(f[kind](),kind==='product'?/PRODUCT_REFERENCE_EXPIRED/:/DELIVERY_NOT_OBSERVED/);
  assert.notEqual(f.a.deliveryContexts.revision('lamoda'),revision);assert.equal(f.a.refs.size,0);assert.equal(f.waits.length,0);
 }
});
test('an unready missing header forever is bounded and does not replace previously observed state',async()=>{
 const f=fixture();await f.search();const revision=f.a.deliveryContexts.revision('lamoda');f.setSequence('product',[early]);
 await assert.rejects(f.product(),/CATALOG_NOT_READY|BROWSER_TIMEOUT/);assert.equal(f.reads.filter(x=>x==='product').length,32);assert.ok(f.time()<=15001);assert.equal(f.a.deliveryContexts.revision('lamoda'),revision);assert.ok(f.a.refs.has('lamoda|'+product));
});
test('header-readiness retries use the original deadline and never start another DOM read after it',async()=>{
 const f=fixture();await f.search();const revision=f.a.deliveryContexts.revision('lamoda');f.setSequence('product',[early]);f.setCost(6000);
 await assert.rejects(f.product(),/BROWSER_TIMEOUT/);assert.equal(f.reads.filter(x=>x==='product').length,3);assert.equal(f.a.deliveryContexts.revision('lamoda'),revision);assert.ok(f.a.refs.has('lamoda|'+product));
});
test('cancellation stops header-readiness retries without another DOM read or reference mutation',async()=>{
 const f=fixture();await f.search();const revision=f.a.deliveryContexts.revision('lamoda'),controller=new AbortController();f.setSequence('product',[early]);f.setWait(()=>controller.abort());
 await assert.rejects(f.product(controller.signal),/STOPPED/);assert.equal(f.reads.filter(x=>x==='product').length,1);assert.equal(f.a.deliveryContexts.revision('lamoda'),revision);assert.ok(f.a.refs.has('lamoda|'+product));
});
test('a complete page without an address remains readable and does not require address selection',async()=>{
 const f=fixture();f.setSequence('catalog',[{label:null,document_ready:'complete'}]);f.setSequence('product',[{label:null,document_ready:'complete'}]);await f.search();
 const result=await f.product();assert.equal(result.items.length,1);assert.equal(result.items[0].delivery.address_verified,false);assert.ok(f.time()<=5001);
});
test('known challenge errors are never masked by header-readiness waits',async()=>{
 const f=fixture();await f.search();f.setSequence('product',[{...early,error:'CHALLENGE_REQUIRED'}]);await assert.rejects(f.product(),/CHALLENGE_REQUIRED/);assert.equal(f.waits.length,0);
});
