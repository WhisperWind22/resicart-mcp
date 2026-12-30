import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {productIdentity} from '../extensions/resicart-browser-mcp/schema.mjs';
const products={ozon:'https://www.ozon.ru/product/fixture-123/',ozon_fresh:'https://www.ozon.ru/product/fixture-123/?miniapp=supermarket',wildberries:'https://www.wildberries.ru/catalog/123/detail.aspx',lamoda:'https://www.lamoda.ru/p/fixture123/',aliexpress:'https://aliexpress.ru/item/1005001234567890.html'};
const known={label:'Fixture region',document_ready:'complete'};
function fixture(id='lamoda'){
 const product=products[id],sku=productIdentity(id,product);let time=1,tab,readCost=0,navigationDelay=0,navigationPending=false,onWait=null,onActivate=null,onReveal=null,activationCost=0,activationError=false,allowed=true,onPermission=null,onGet=null;
 const reads=[],waits=[],updates=[],sequences=new Map();
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>{if(onPermission)await onPermission();return allowed;}},tabs:{
  create:async options=>{tab={id:1,status:'complete',incognito:false,...options};navigationPending=true;return {...tab};},
  get:async()=>{if(onGet)await onGet();if(navigationPending){time+=navigationDelay;navigationPending=false;navigationDelay=0;}return {...tab};},
  update:async(tabId,options)=>{updates.push({...options});if(options.url)navigationPending=true;Object.assign(tab,options);if(options.active===true){time+=activationCost;onActivate?.(tab);if(activationError)throw Error('Untrusted activation failure');}return {...tab};}
 },scripting:{executeScript:async options=>{
  if(options.args[0].revealDetails){
   reads.push('reveal');assert.deepEqual(options.target,{tabId:1,documentIds:['fixture-document']});onReveal?.();
   return [{frameId:0,documentId:'fixture-document',result:{page_url:tab.url,details_action:{attempted:true,outcome:'dispatched'}}}];
  }
  const kind=options.args[0].kind,sequence=sequences.get(kind),value=sequence?.length?sequence.length>1?sequence.shift():sequence[0]:known;
  const {widget,error,metadata=true,cost=readCost,priceNotReady,price='100 ₽',foreignProduct,description,characteristics,detailsPending,...header}=value;reads.push(kind);time+=cost;
  if(priceNotReady)return [{frameId:0,documentId:'fixture-document',result:{error:'CATALOG_NOT_READY'}}];
  const common={page_url:tab.url,...(metadata?{delivery_context:header}:{}),...(id==='ozon_fresh'?{fresh_channel_verified:true}:{}),...(error?{error}:{}),...(detailsPending?{product_details_pending:true,product_details_visibility:'visible'}:{})};
  const row={url:foreignProduct??product,price_text:price,name:'Fixture '+kind+' '+reads.length,...(description!==undefined?{description}:{}),...(characteristics!==undefined?{characteristics}:{}),...(id==='ozon_fresh'?{fresh_offer:{sku,delivery_schema:'456',purchase_capacity:2}}:{}),
   ...(kind==='product'&&widget!==false?{delivery:{product_sku:sku,options:[{method_text:'Fixture delivery method',fulfillment_mode:'unknown',when_text:'Завтра',cost_text:'Входит в заказ',selected:null,source:'visible_dom'}]}}:{})};
  const result=kind==='delivery'?{...common,...(header.label?{delivery:{label:header.label,selection_state:'unknown'}}:{error:error??'DELIVERY_NOT_OBSERVED'})}:{...common,items:[row]};
  return [{frameId:0,documentId:'fixture-document',result}];
 }}};
 const a=new BrowserAdapter(api,[id],{clock:()=>time,sleep:async(ms,signal)=>{waits.push(ms);time+=ms;onWait?.(signal);}});
 return {a,product,reads,waits,updates,setActive:value=>tab.active=value,setActivate:value=>onActivate=value,setReveal:value=>onReveal=value,setActivationCost:value=>activationCost=value,setActivationError:value=>activationError=value,setPermission:value=>allowed=value,setPermissionHook:value=>onPermission=value,setGetHook:value=>onGet=value,time:()=>time,setCost:value=>readCost=value,setNavigationDelay:value=>navigationDelay=value,setWait:value=>onWait=value,setSequence:(kind,values)=>sequences.set(kind,[...values]),
  search:()=>a.execute('search_browser_products',{store:id,query:'fixture',limit:1}),productRead:signal=>a.execute('get_browser_product',{store:id,url:product},{signal}),context:()=>a.execute('get_browser_delivery_context',{store:id})};
}
test('fresh Lamoda PDP navigation lets a complete but not mounted header settle before context observation',async()=>{
 const f=fixture();await f.search();const revision=f.a.deliveryContexts.revision('lamoda');f.setSequence('product',[{...known,label:null},{...known,label:null},known]);
 f.setWait(()=>{assert.equal(f.a.deliveryContexts.revision('lamoda'),revision);assert.ok(f.a.refs.has('lamoda|'+f.product));});
 const result=await f.productRead();assert.equal(result.items[0].delivery.status,'observed');assert.equal(result.items[0].delivery.context_revision,revision);assert.equal(f.reads.filter(x=>x==='product').length,3);assert.equal(f.waits.length,2);
 assert.deepEqual(f.a.readDiagnostics.get('lamoda').navigation_settling,{navigated:true,waited_reads:2,budget_exhausted:false});
});
test('fresh search navigation never seeds a complete but still missing native header',async()=>{
 const f=fixture('ozon');f.setSequence('catalog',[...Array(10).fill({...known,label:null}),known]);f.setWait(()=>assert.equal(f.a.deliveryContexts.revision('ozon'),null));
 const result=await f.search();assert.equal(result.items[0].name,'Fixture catalog 11');assert.equal(f.reads.length,11);assert.equal((await f.context()).context_revision,f.a.deliveryContexts.revision('ozon'));
});
test('native PDP delivery widgets can hydrate after document readiness for all supported providers',async()=>{
 for(const id of Object.keys(products)){
  const f=fixture(id);await f.search();f.setSequence('product',[...Array(10).fill({...known,widget:false}),known]);
  const result=await f.productRead();assert.equal(result.items[0].delivery.status,'observed',id);assert.equal(f.reads.filter(x=>x==='product').length,11,id);assert.equal(f.waits.length,id==='lamoda'?9:10,id); // Lamoda's first reread follows activation, not a timer.
 }
});
test('background Ozon PDP awaits description after one activation even when delivery is ready',async()=>{
 for(const id of ['ozon','ozon_fresh']){
  const f=fixture(id);await f.search();f.setActive(false);
  f.setSequence('product',[{...known,description:null}]);
  f.setActivate(()=>f.setSequence('product',[{...known,description:null},{...known,description:'Rendered product description'}]));
  const result=await f.productRead();
  assert.equal(result.items[0].description,'Rendered product description',id);
  assert.deepEqual(activations(f),[{active:true}],id);
  assert.equal(f.waits.length,1,id);
  assert.equal(f.a.readDiagnostics.get(id).description_tab_activated,true,id);
 }
});
test('Ozon retries a read when activating the owned PDP starts its same-SKU share redirect',async()=>{
 for(const id of ['ozon','ozon_fresh']){
  const f=fixture(id);await f.search();
  f.setSequence('product',[{...known,description:null}]);
  f.setActivate(tab=>{tab.pendingUrl=f.product+(id==='ozon'?'?':'&')+'sh=fixture';tab.status='loading';});
  f.setWait(()=>{f.setWait(null);f.setSequence('product',[{...known,description:'Description after redirect'}]);
   // Commit via the tab stub while leaving the first activation response pending.
   f.setGetHook(async()=>{f.setGetHook(null);await f.a.api.tabs.update(1,{url:f.product+(id==='ozon'?'?':'&')+'sh=fixture',pendingUrl:undefined,status:'complete'});});
  });
  const result=await f.productRead();
  assert.equal(result.items[0].description,'Description after redirect');
  assert.equal(activations(f).length,1);
 }
});
test('an already available description does not end a read before the exact Ozon characteristics mount',async()=>{
 const f=fixture('ozon');await f.search();
 const description='Structured description',characteristics=[{name:'Тип',value:'Форма'}];
 const unmounted={...known,description,characteristics:[],detailsPending:true};
 f.setSequence('product',[unmounted]);
 f.setReveal(()=>f.setSequence('product',[{...known,description,characteristics}]));
 const result=await f.productRead();
 assert.deepEqual(result.items[0].characteristics,characteristics);
 assert.equal(f.reads.filter(kind=>kind==='reveal').length,1);
 assert.deepEqual(activations(f),[{active:true}]);
});
test('Ozon PDP without description returns the card after the existing settling budget',async()=>{
 const f=fixture('ozon');await f.search();f.setSequence('product',[{...known,description:null}]);
 const start=f.time(),result=await f.productRead();
 assert.equal(result.items[0].description,null);
 assert.equal(f.time()-start,2500);
 assert.equal(activations(f).length,1);
});
test('a missing widget after the navigation settling budget returns honest unknown without unlimited polling',async()=>{
 const f=fixture('ozon');await f.search();f.setSequence('product',[{...known,widget:false}]);const start=f.time(),result=await f.productRead();
 assert.equal(result.items[0].delivery.status,'not_observed');assert.equal(result.items[0].delivery.context_revision,null);assert.equal(result.items[0].delivery.available,null);assert.equal(f.time()-start,2500);
 assert.ok(f.reads.filter(x=>x==='product').length<=15);assert.equal(f.a.readDiagnostics.get('ozon').navigation_settling.budget_exhausted,true);assert.ok(f.a.readDiagnostics.get('ozon').navigation_settling.waited_reads<=14);
});
test('a real complete header loss on an already-read PDP still revokes immediately',async()=>{
 const f=fixture();await f.search();await f.productRead();const waits=f.waits.length;f.setSequence('product',[{...known,label:null}]);
 await assert.rejects(f.productRead(),/PRODUCT_REFERENCE_EXPIRED/);assert.equal(f.waits.length,waits);assert.equal(f.a.refs.size,0);
});
test('an already-active PDP with no navigation does not receive another widget settling window',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setActive(true);const waits=f.waits.length;f.setSequence('product',[{...known,widget:false}]);
 const result=await f.productRead();assert.equal(result.items[0].delivery.status,'not_observed');assert.equal(f.waits.length,waits);assert.equal(f.a.readDiagnostics.get('lamoda').navigation_settling.navigated,false);
});
test('navigation settling honors the original deadline without another DOM read after expiry',async()=>{
 const f=fixture('ozon');await f.search();const revision=f.a.deliveryContexts.revision('ozon');f.setSequence('product',[{...known,widget:false}]);f.setNavigationDelay(14900);f.setCost(500);
 await assert.rejects(f.productRead(),/BROWSER_TIMEOUT/);assert.equal(f.reads.filter(x=>x==='product').length,1);assert.equal(f.waits.length,0);assert.equal(f.a.deliveryContexts.revision('ozon'),revision);
});
test('navigation settling cancellation cannot return an early widget-free PDP',async()=>{
 const f=fixture('ozon');await f.search();const controller=new AbortController();f.setSequence('product',[{...known,widget:false}]);f.setWait(()=>controller.abort());
 await assert.rejects(f.productRead(controller.signal),/STOPPED/);assert.equal(f.reads.filter(x=>x==='product').length,1);
});
test('legacy readers without native readiness metadata do not start a settling wait',async()=>{
 const f=fixture('ozon');await f.search();f.setSequence('product',[{...known,widget:false,metadata:false}]);const result=await f.productRead();assert.equal(result.items[0].delivery.status,'not_observed');assert.equal(f.waits.length,0);
});

test('AliExpress title and delivery alone do not finalize a still mounting price',async()=>{
 const f=fixture('aliexpress');await f.search();
 f.setSequence('product',[{...known,price:null},{...known,price:'188 ₽'}]);
 const result=await f.productRead();
 assert.equal(result.items[0].price_text,'188 ₽');
 assert.equal(result.items[0].delivery.status,'observed');
});

test('the one settling window starts at native delivery evidence after slow price hydration, not at navigation',async()=>{
 const f=fixture('aliexpress');await f.search();const start=f.time();
 f.setSequence('product',[...Array(4).fill({...known,priceNotReady:true,cost:800}),{...known,widget:false},known]);
 const result=await f.productRead();assert.equal(result.items[0].delivery.status,'observed');assert.equal(f.reads.filter(x=>x==='product').length,6);assert.ok(f.time()-start>2500);assert.ok(f.time()-start<15000);
 assert.deepEqual(f.a.readDiagnostics.get('aliexpress').navigation_settling,{navigated:true,waited_reads:1,budget_exhausted:false});
});

const activations=f=>f.updates.filter(value=>value.active===true);
test('a mature background Lamoda PDP is activated once and reread without URL navigation',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false},known]);
 const result=await f.productRead();assert.equal(result.items[0].delivery.status,'observed');assert.deepEqual(activations(f),[{active:true}]);assert.equal(f.reads.filter(x=>x==='product').length,3);assert.equal(f.waits.length,0);
 const d=f.a.readDiagnostics.get('lamoda');assert.equal(d.delivery_tab_activated,true);assert.equal(d.navigation_settling.navigated,false);
});
test('a Lamoda activation gets the same one lazy settling window for the subsequent paint',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false},{...known,widget:false},known]);
 const result=await f.productRead();assert.equal(result.items[0].delivery.status,'observed');assert.equal(activations(f).length,1);assert.equal(f.waits.length,1);assert.equal(f.a.readDiagnostics.get('lamoda').navigation_settling.waited_reads,1);
});
test('Lamoda missing delivery forever cannot repeat activation or exceed the one settling window',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false}]);const start=f.time();
 const result=await f.productRead();assert.equal(result.items[0].delivery.status,'not_observed');assert.equal(activations(f).length,1);assert.equal(f.time()-start,2500);assert.ok(f.reads.filter(x=>x==='product').length<=17);assert.equal(f.a.readDiagnostics.get('lamoda').delivery_tab_activated,true);
});
test('Lamoda activation never masks true header loss, foreign SKU, challenge or missing native evidence',async()=>{
 for(const [value,error] of [[{...known,label:null,widget:false},/PRODUCT_REFERENCE_EXPIRED/],[{...known,foreignProduct:products.lamoda.replace('fixture123','foreign456'),widget:false},/PAGE_CHANGED/],[{...known,error:'CHALLENGE_REQUIRED',widget:false},/CHALLENGE_REQUIRED/]]){
  const f=fixture();await f.search();await f.productRead();f.setSequence('product',[value]);await assert.rejects(f.productRead(),error);assert.equal(activations(f).length,0);assert.equal(f.waits.length,0);
 }
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false,metadata:false}]);assert.equal((await f.productRead()).items[0].delivery.status,'not_observed');assert.equal(activations(f).length,0);assert.equal(f.waits.length,0);
});
test('Lamoda activation rechecks the exact owned tab, URL and pending state before another DOM read',async()=>{
 for(const change of [tab=>tab.url=products.lamoda.replace('fixture123','foreign456'),tab=>tab.id=2,tab=>tab.pendingUrl=products.lamoda]){
  const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false}]);f.setActivate(change);
  await assert.rejects(f.productRead(),/PAGE_CHANGED/);assert.equal(activations(f).length,1);assert.equal(f.reads.filter(x=>x==='product').length,2);
 }
});
test('Lamoda activation refusal is terminal and does not retry an ambiguous browser action',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false}]);f.setActivationError(true);
 await assert.rejects(f.productRead(),/BROWSER_REQUEST_FAILED/);assert.equal(activations(f).length,1);assert.equal(f.reads.filter(x=>x==='product').length,2);
});
test('Lamoda activation checks cancellation, permission and deadline before rereading DOM',async()=>{
 for(const reason of ['abort','permission','deadline']){
  const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false}]);const controller=new AbortController();
  if(reason==='abort')f.setActivate(()=>controller.abort());
  if(reason==='permission')f.setActivate(()=>f.setPermission(false));
  if(reason==='deadline')f.setActivationCost(16000);
  await assert.rejects(f.productRead(controller.signal),reason==='abort'?/STOPPED/:reason==='permission'?/STORE_PERMISSION_REQUIRED/:/BROWSER_TIMEOUT/);assert.equal(activations(f).length,1);assert.equal(f.reads.filter(x=>x==='product').length,2);
 }
});

test('Lamoda cannot activate after cancellation while the pre-input permission check awaits',async()=>{
 const f=fixture();await f.search();await f.productRead();const controller=new AbortController();f.setSequence('product',[{...known,widget:false}]);
 f.setPermissionHook(async()=>{if(f.a.stages.get('lamoda')==='delivery_ready'){f.setPermissionHook(null);await Promise.resolve();controller.abort();}});
 await assert.rejects(f.productRead(controller.signal),/STOPPED/);assert.equal(activations(f).length,0);
});
test('Lamoda cannot activate after adapter close while the pre-input permission check awaits',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false}]);
 f.setPermissionHook(async()=>{if(f.a.stages.get('lamoda')==='delivery_ready'){f.setPermissionHook(null);await Promise.resolve();f.a.close();}});
 await assert.rejects(f.productRead(),/STOPPED/);assert.equal(activations(f).length,0);
});
test('Lamoda cannot activate a page navigated away during the pre-input permission check',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false}]);
 f.setPermissionHook(async()=>{if(f.a.stages.get('lamoda')==='delivery_ready'){f.setPermissionHook(null);await f.a.api.tabs.update(1,{url:products.lamoda.replace('fixture123','foreign456')});}});
 await assert.rejects(f.productRead(),/PAGE_CHANGED/);assert.equal(activations(f).length,0);
});
test('Lamoda pre-input owned-tab read must be followed by fresh cancellation and close guards',async()=>{
 for(const reason of ['abort','close']){
  const f=fixture();await f.search();await f.productRead();const controller=new AbortController();f.setSequence('product',[{...known,widget:false}]);
  f.setGetHook(async()=>{if(f.a.stages.get('lamoda')==='delivery_ready'){f.setGetHook(null);await Promise.resolve();if(reason==='abort')controller.abort();else f.a.close();}});
  await assert.rejects(f.productRead(controller.signal),/STOPPED/);assert.equal(activations(f).length,0);
 }
});
test('Lamoda cannot activate after the deadline expires during the pre-input owned-tab read',async()=>{
 const f=fixture();await f.search();await f.productRead();f.setSequence('product',[{...known,widget:false}]);
 f.setGetHook(async()=>{if(f.a.stages.get('lamoda')==='delivery_ready'){f.setGetHook(null);await Promise.resolve();f.a.clock=()=>16001;}});
 await assert.rejects(f.productRead(),/BROWSER_TIMEOUT/);assert.equal(activations(f).length,0);
});
