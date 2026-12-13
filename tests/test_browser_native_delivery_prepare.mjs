import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';

const url='https://lavka.yandex.ru/search?text=fixture';
const product='https://lavka.yandex.ru/good/fixture';
const terms={source:'lavka_delivery_conditions_modal',title_text:'Условия доставки',options:[{method_text:'Быстрее',when_text:'10–30 мин',cost_text:'149 ₽'}],tariffs:[{order_total_text:'0 ₽',delivery_cost_text:'Доставка 149 ₽'}]};
function fixture(){
 let time=1,tab={id:1,url,status:'complete',incognito:false,active:false},doc='fixture-document',metadata=true,available=true,open=false,hasTerms=false,missingDoc=false,permission=true;
 let actionOutcome='dispatched',actionAttempted=true,actionError=null,actionResultError=null,onAction=null,onPermission=null,onGet=null,onWait=null,readCount=0,termsAfter=1;
 const calls=[],waits=[];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>{await onPermission?.();return permission;}},tabs:{get:async()=>{await onGet?.();return {...tab};},update:async(id,value)=>{Object.assign(tab,value);return {...tab};}},scripting:{executeScript:async request=>{
  const args=request.args[0];calls.push(request);
  if(args.kind==='delivery_prepare'){
   if(actionResultError)return [{frameId:0,documentId:doc,result:{error:actionResultError}}];
   await onAction?.();if(actionError)throw Error(actionError);open=actionAttempted||actionOutcome==='already_open';
   return [{frameId:0,documentId:doc,result:{page_url:tab.url,delivery_action:{attempted:actionAttempted,outcome:actionOutcome}}}];
  }
  readCount++;hasTerms=open&&readCount>termsAfter;
  return [{frameId:0,...(missingDoc?{}:{documentId:doc}),result:{page_url:tab.url,delivery_context:{label:'Fixture house',document_ready:'complete'},
   ...(metadata?{delivery_ui:{prepare_available:available&&!open,terms_modal_open:open}}:{}),...(args.kind==='delivery'?{delivery:{label:'Fixture house',selection_state:'unknown',...(hasTerms?{terms}:{})}}:{items:[{url:product,name:'Fixture product'}]})}}];
 }}};
 const a=new BrowserAdapter(api,['lavka'],{clock:()=>time,sleep:async(ms,signal)=>{waits.push(ms);time+=ms;await onWait?.(signal);}});a.tabs.set('lavka',1);
 return {a,calls,waits,actions:()=>calls.filter(x=>x.args[0].kind==='delivery_prepare'),read:signal=>a.execute('get_browser_delivery_context',{store:'lavka'},{signal}),
  catalog:()=>a.execute('read_browser_catalog',{store:'lavka',limit:1}),product:()=>a.execute('get_browser_product',{store:'lavka',url:product}),
  setMetadata:v=>metadata=v,setAvailable:v=>available=v,setOpen:v=>open=v,setMissingDoc:v=>missingDoc=v,setTermsAfter:v=>termsAfter=v,
  setOutcome:(outcome,attempted=false)=>{actionOutcome=outcome;actionAttempted=attempted;},setActionError:v=>actionError=v,setActionResultError:v=>actionResultError=v,
  setAction:v=>onAction=v,setPermissionHook:v=>onPermission=v,setGetHook:v=>onGet=v,setWait:v=>onWait=v,setPermission:v=>permission=v,
  setTab:v=>Object.assign(tab,v),setDoc:v=>doc=v,setTime:v=>time=v};
}
test('explicit Lavka delivery read opens one exact-document native terms dialog and returns its observed terms',async()=>{
 const f=fixture(),r=await f.read();assert.equal(f.actions().length,1);assert.deepEqual(f.actions()[0].target,{tabId:1,documentIds:['fixture-document']});
 assert.equal(r.delivery.terms.status,'observed');assert.equal(r.delivery.terms.scope,'storefront_order');assert.equal(r.delivery.terms.available,null);assert.equal(r.delivery.selection_verified,false);
 assert.deepEqual(f.a.readDiagnostics.get('lavka').delivery_action,{dispatch_started:true,attempted:true,outcome:'dispatched'});
});
test('already-visible terms, unsupported metadata, absent button and missing document ID never dispatch',async()=>{
 for(const variant of ['open','legacy','unavailable','missing-document']){
  const f=fixture();if(variant==='open')f.setOpen(true);if(variant==='legacy')f.setMetadata(false);if(variant==='unavailable')f.setAvailable(false);if(variant==='missing-document')f.setMissingDoc(true);
  const result=await f.read();assert.equal(f.actions().length,0,variant);assert.equal(result.delivery.label,'Fixture house');
 }
});
test('a dispatched dialog gets one bounded hydration window and never another click',async()=>{
 const f=fixture();f.setTermsAfter(100);const r=await f.read();assert.equal(r.delivery.terms,null);assert.equal(f.actions().length,1);assert.ok(f.waits.length>0);assert.ok(f.waits.reduce((a,b)=>a+b,0)<=2500);assert.ok(f.calls.length<=33);
});
test('an action refusal returns the existing header without a second dispatch or a wait',async()=>{
 for(const outcome of ['unavailable','blocked','ambiguous']){
  const f=fixture();f.setOutcome(outcome);const result=await f.read();assert.equal(result.delivery.terms,null);assert.equal(f.actions().length,1);assert.equal(f.waits.length,0);
 }
});
test('unknown, malformed and lost action acknowledgements are terminal and never replayed',async()=>{
 for(const variant of ['unknown','contradiction','throw']){
  const f=fixture();if(variant==='unknown')f.setOutcome('unknown',true);if(variant==='contradiction')f.setOutcome('dispatched',false);if(variant==='throw')f.setActionError('lost acknowledgement');
  await assert.rejects(f.read(),/BROWSER_REQUEST_FAILED/);assert.equal(f.actions().length,1,variant);
 }
});
test('navigation or document replacement during the action cannot return a stale delivery observation',async()=>{
 for(const variant of ['url','pending','document']){
  const f=fixture();f.setAction(()=>{if(variant==='url')f.setTab({url:'https://lavka.yandex.ru/'});if(variant==='pending')f.setTab({pendingUrl:url});if(variant==='document')f.setDoc('replacement-document');});
  await assert.rejects(f.read(),/PAGE_CHANGED/);assert.equal(f.actions().length,1,variant);
 }
});
test('cancellation, close, permission loss and deadline during the pre-action permission wait cannot dispatch',async()=>{
 for(const variant of ['abort','close','permission','deadline']){
  const f=fixture(),controller=new AbortController();f.setPermissionHook(()=>{if(f.a.stages.get('lavka')!=='delivery_prepare')return;f.setPermissionHook(null);if(variant==='abort')controller.abort();if(variant==='close')f.a.close();if(variant==='permission')f.setPermission(false);if(variant==='deadline')f.setTime(16001);});
  await assert.rejects(f.read(controller.signal),variant==='permission'?/STORE_PERMISSION_REQUIRED/:variant==='deadline'?/BROWSER_TIMEOUT/:/STOPPED/);assert.equal(f.actions().length,0,variant);
 }
});
test('fresh owned-tab checks precede dispatch and repeat cancellation/deadline checks after the last await',async()=>{
 for(const variant of ['url','pending','abort','close','deadline']){
  const f=fixture(),controller=new AbortController();f.setGetHook(()=>{if(f.a.stages.get('lavka')!=='delivery_prepare')return;f.setGetHook(null);if(variant==='url')f.setTab({url:'https://lavka.yandex.ru/'});if(variant==='pending')f.setTab({pendingUrl:url});if(variant==='abort')controller.abort();if(variant==='close')f.a.close();if(variant==='deadline')f.setTime(16001);});
  await assert.rejects(f.read(controller.signal),['url','pending'].includes(variant)?/PAGE_CHANGED/:variant==='deadline'?/BROWSER_TIMEOUT/:/STOPPED/);assert.equal(f.actions().length,0,variant);
 }
});
test('post-dispatch cancellation and deadline cannot trigger a further DOM read',async()=>{
 for(const variant of ['abort','deadline']){
  const f=fixture(),controller=new AbortController();f.setAction(()=>variant==='abort'?controller.abort():f.setTime(16001));
  await assert.rejects(f.read(controller.signal),variant==='abort'?/STOPPED/:/BROWSER_TIMEOUT/);assert.equal(f.actions().length,1);assert.equal(f.calls.length,2);
 }
});
test('ordinary Lavka catalogue and PDP reads never open delivery UI even if raw metadata suggests it',async()=>{
 const f=fixture();assert.equal((await f.catalog()).items.length,1);assert.equal((await f.product()).items.length,1);assert.equal(f.actions().length,0);
});
test('a same-URL document replacement during the hydration wait cannot return foreign terms',async()=>{
 const f=fixture();f.setWait(()=>f.setDoc('replacement-document'));
 await assert.rejects(f.read(),/PAGE_CHANGED/);assert.equal(f.actions().length,1);assert.equal(f.calls.length,3);
});
test('a native challenge refusal before the information click retains its error without replay',async()=>{
 const f=fixture();f.setActionResultError('CHALLENGE_REQUIRED');await assert.rejects(f.read(),/CHALLENGE_REQUIRED/);assert.equal(f.actions().length,1);assert.equal(f.waits.length,0);
});
