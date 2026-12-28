import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {OrderService} from '../extensions/resicart-browser-mcp/order-service.mjs';

const cart='https://vkusvill.ru/cart/';
const sku='103071', other='103072';
const pdp=s=>`https://vkusvill.ru/goods/fixture-${s}/`;
const line=(s=sku,quantity=1)=>({url:pdp(s),quantity});
const key='browserMcpOrderGuard', reviewKey='browserMcpOrderReview';
const digest=value=>createHash('sha256').update(value).digest('hex');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

function fixture(){
 const memory={local:{},session:{}};
 const f={memory,now:1_000,account:digest('fixture account A'),permission:true,counts:new Map(),
  details:{address:'Синтетический адрес 10',slot:'Завтра 09:00–11:00',payment:'Карта •• 8801',seller:'Тестовый продавец',delivery_minor:200,packaging_minor:100},
  calls:[],tabCalls:[],tabs:new Map(),submissions:0};
 let doc=0,id=0;
 const navigate=(tab,url)=>Object.assign(tab,{url,status:'complete',documentId:`doc-${++doc}`});
 const storage=name=>({
  setAccessLevel:async()=>{},
  get:async k=>Object.hasOwn(memory[name],k)?{[k]:structuredClone(memory[name][k])}:{},
  set:async values=>{await f.beforeSave?.(name,values);Object.assign(memory[name],structuredClone(values));},
  remove:async k=>{delete memory[name][k];},
 });
 const snapshot=()=>{
  const lines=[...f.counts].map(([sku,quantity])=>({sku,quantity,title:`Fixture item ${sku}`,unit_minor:500,line_minor:500*quantity}));
  const quote=lines.length?{...f.details,total_minor:lines.reduce((sum,item)=>sum+item.line_minor,300)}:null;
  const data={account:f.account,empty:lines.length===0,lines,quote};
  return {...data,fingerprint:digest(JSON.stringify(data))};
 };
 const api={
  storage:{local:storage('local'),session:storage('session')},
  permissions:{contains:async value=>{assert.deepEqual(value,{origins:['https://vkusvill.ru/*']});return f.permission;}},
  tabs:{
   create:async props=>{
    f.tabCalls.push(['create',props]);
    const tab=navigate({id:++id,active:props.active,pinned:false,incognito:false},props.url);
    f.tabs.set(id,tab);await f.onCreate?.(tab);return {...tab};
   },
   get:async id=>{
    const tab=f.tabs.get(id);if(!tab)throw Error('private arbitrary failure');
    await f.onGet?.(tab);return {...tab};
   },
   update:async(id,props)=>{
    f.tabCalls.push(['update',id,props]);const tab=navigate(f.tabs.get(id),props.url);
    await f.onNavigate?.(tab);return {...tab};
   },
   reload:async id=>{f.tabCalls.push(['reload',id]);const tab=f.tabs.get(id);navigate(tab,tab.url);await f.onReload?.(tab);},
   remove:async id=>{f.tabCalls.push(['remove',id]);f.tabs.delete(id);},
  },
  scripting:{executeScript:async request=>{
   const {target,world,args:[command]}=request;
   assert.equal(world,'ISOLATED');
   f.calls.push({target,command});
   const tab=f.tabs.get(target.tabId);
   await f.beforeScript?.(command,tab);
   if(target.documentIds)assert.deepEqual(target.documentIds,[tab.documentId]);else assert.deepEqual(target.frameIds,[0]);
   let result;
   if(command.op==='inspect'){
    assert.equal(tab.url,cart);
    const observed=snapshot();result=f.onInspect?.(observed,tab)??observed;
   }else{
    assert.equal(command.account,f.account);
    assert.ok(command.notAfter>f.now);
    if(command.op==='add'){
     assert.equal(command.url,tab.url);assert.equal(tab.url,pdp(command.sku));assert.equal(command.quantity,1);
     assert.equal(command.previousQuantity,[...f.counts.values()].reduce((sum,n)=>sum+n,0));
     assert.equal(f.counts.has(command.sku),false);f.counts.set(command.sku,1);
    }else{
     assert.equal(tab.url,cart);
     assert.equal(command.fingerprint,snapshot().fingerprint);
     if(command.op==='increment')f.counts.set(command.sku,f.counts.get(command.sku)+1);
     else if(command.op==='submit')f.submissions++;
     else assert.fail('unexpected action');
    }
    result={clicked:true};
   }
   await f.afterScript?.(command,tab);
   return [{frameId:0,documentId:tab.documentId,result}];
  }},
 };
 f.service=()=>new OrderService(api,{clock:()=>f.now});
 f.order=f.service();
 f.limit=(limit_minor=100_000)=>f.order.control('order-limit',{limit_minor});
 f.view=(order=f.order)=>order.control('order-view');
 f.clicks=()=>f.calls.filter(x=>x.command.op!=='inspect');
 f.confirm=(nonce,order=f.order)=>order.control('order-submit',{nonce});
 return f;
}

async function prepared(f,lines=[line()]){
 await f.limit();
 assert.deepEqual(await f.order.prepare(lines),{state:'review_required',store:'vkusvill'});
 return f.view();
}

test('only local opt-in enables exact unit additions and a private quote; one reviewed submit is terminal until reconciliation',async()=>{
 const f=fixture();
 await assert.rejects(f.order.prepare([line()]),/ORDER_DISABLED/);
 assert.deepEqual(f.tabCalls,[]);
 const view=await prepared(f,[line(sku,2),line(other,1)]);
 assert.deepEqual(f.clicks().map(({command:c})=>[c.op,c.sku,c.previousQuantity]),[['add',sku,0],['increment',sku,undefined],['add',other,2]]);
 assert.deepEqual(view.lines.map(({sku,quantity})=>[sku,quantity]),[[sku,2],[other,1]]);
 assert.deepEqual(view.quote,{...f.details,total_minor:1800});
 assert.deepEqual([...f.tabs.values()].map(({url,active})=>[url,active]),[[cart,false]]);
 const durable=JSON.stringify(f.memory.local);
 for(const privateValue of [f.account,view.nonce,view.lines[0].title,f.details.address,f.details.slot,f.details.payment,f.details.seller]){
  assert.ok(!durable.includes(privateValue));
 }
 assert.doesNotMatch(durable,/"(?:lines|quote|sku|address|tabId|payment|nonce)"/);
 assert.deepEqual(f.memory.session[reviewKey].review.snapshot.quote,view.quote);
 await assert.rejects(f.confirm('x'.repeat(36)),/ORDER_INVALID_NONCE/);
 const restarted=f.service();
 const stored=f.memory.session[reviewKey];
 stored.review.snapshot.quote=Object.fromEntries(Object.entries(stored.review.snapshot.quote).reverse());
 assert.deepEqual(await f.view(restarted),view);
 const outcome=await f.confirm(view.nonce,restarted);
 assert.equal(outcome.state,'unknown');assert.equal(f.submissions,1);
 assert.equal(f.tabCalls.filter(([op])=>op==='reload').length,1);
 assert.equal(f.memory.session[reviewKey].review,null);
 await assert.rejects(f.confirm(view.nonce),/ORDER_OUTCOME_UNKNOWN/);
 await assert.rejects(f.order.prepare([line()]),/ORDER_OUTCOME_UNKNOWN/);
 await assert.rejects(f.order.control('order-cancel',{nonce:outcome.nonce}),/ORDER_PENDING/);
 assert.equal((await f.order.control('order-resolve',{nonce:outcome.nonce})).state,'idle');
 assert.equal(f.submissions,1);
});

test('deny invalid lines and caps, and never touch a nonempty or different-account cart',async()=>{
 const f=fixture();
 for(const cap of [-1,1_000_001,1.5,'500'])await assert.rejects(f.limit(cap),/INVALID_ORDER_LIMIT/);
 f.permission=false;
 await assert.rejects(f.limit(),/STORE_PERMISSION_REQUIRED/);
 f.permission=true;
 await f.limit(1_000_000);
 for(const lines of [[],[line(sku,11)],[line(sku,6),line(other,5)],[line(),line(sku,2)],
  Array.from({length:6},(_,n)=>line(String(+sku+n))),[{url:cart,quantity:1}],
  [{url:pdp(sku).replace('vkusvill.ru','vkusvill.ru.invalid'),quantity:1}]]){
  await assert.rejects(f.order.prepare(lines),/INVALID_ORDER_LINES/);
 }
 f.account=digest('different synthetic account');
 await assert.rejects(f.order.prepare([line()]),/ORDER_ACCOUNT_CHANGED/);
 f.account=digest('fixture account A');f.counts.set(other,1);
 await assert.rejects(f.order.prepare([line()]),/ORDER_CART_NOT_EMPTY/);
 assert.deepEqual(f.clicks(),[]);
 assert.deepEqual([...f.counts],[[other,1]]);
});

test('over-cap preparation fails without publishing a quote or clearing additions',async()=>{
 const f=fixture();await f.limit(799);
 await assert.rejects(f.order.prepare([line()]),/ORDER_LIMIT_EXCEEDED/);
 const view=await f.view();
 assert.equal(view.state,'failed');assert.equal(view.quote,undefined);
 assert.equal((await f.confirm(view.nonce)).state,'failed');
 assert.equal((await f.order.control('order-cancel',{nonce:view.nonce})).state,'idle');
 assert.deepEqual(f.clicks().map(x=>x.command.op),['add']);
 assert.equal(f.counts.get(sku),1);
});

test('expiry, mismatched session, replaced tab and material changes on fresh reload prohibit submit',async()=>{
 for(const variant of ['expired','sessionLost','sessionMixed','document','freshPrice','freshAddress','revoked','activeTab']){
  const f=fixture(),view=await prepared(f);
  if(variant==='expired')f.now=view.expires;
  if(variant==='sessionLost')delete f.memory.session[reviewKey];
  if(variant==='sessionMixed')f.memory.session[reviewKey].review.snapshot.quote.total_minor++;
  if(variant==='document')[...f.tabs.values()][0].documentId='foreign-document';
  if(variant==='activeTab')[...f.tabs.values()][0].active=true;
  if(variant==='freshPrice')f.onReload=()=>{f.details.delivery_minor++;};
  if(variant==='freshAddress')f.onReload=()=>{f.details.address='Другой синтетический адрес';};
  if(variant==='revoked')assert.equal((await f.limit(0)).state,'idle');
  const restarted=f.service();
  if(variant==='sessionLost'||variant==='revoked')await assert.rejects(f.confirm(view.nonce,restarted),/ORDER_INVALID_NONCE/);
  else assert.equal((await f.confirm(view.nonce,restarted)).state,'failed',variant);
  assert.equal(f.submissions,0,variant);
  assert.equal(f.clicks().length,1,variant);
 }
});

test('fresh quote may hydrate in the same reloaded document; another document cannot inherit it',async()=>{
 for(const replaced of [false,true]){
  const f=fixture(),view=await prepared(f);
  let reads=0;
  f.onReload=()=>{f.onInspect=snapshot=>++reads===1?{...snapshot,quote:null}:snapshot;};
  // A replacement is introduced after the first fresh result was captured.
  if(replaced)f.onGet=tab=>{if(reads===1)tab.documentId='second-fresh-document';};
  const result=await f.confirm(view.nonce);
  assert.equal(result.state,replaced?'failed':'unknown');
  assert.equal(f.submissions,replaced?0:1);
 }
});

test('missing Chrome storage fails closed on use, not while constructing the idle connection',async()=>{
 const order=new OrderService({});
 await assert.rejects(order.control('order-view'),/ORDER_STORAGE_FAILED/);
 await assert.rejects(order.control('order-limit',{limit_minor:0}),/ORDER_STORAGE_FAILED/);
 await assert.rejects(order.prepare([line()]),/ORDER_STORAGE_FAILED/);
});

test('dispatch timeout never repeats and a lost session cannot erase the durable unknown guard',async()=>{
 const f=fixture(),view=await prepared(f);
 f.afterScript=command=>{if(command.op==='submit')f.now=command.notAfter;};
 const outcome=await f.confirm(view.nonce);
 assert.equal(outcome.state,'unknown');assert.equal(f.submissions,1);
 delete f.memory.session[reviewKey];
 const restarted=f.service();
 const recovered=await f.view(restarted);
 assert.equal(recovered.state,'unknown');assert.notEqual(recovered.nonce,view.nonce);
 await assert.rejects(f.confirm(view.nonce,restarted),/ORDER_INVALID_NONCE/);
 assert.equal((await restarted.control('order-limit',{limit_minor:0})).state,'unknown');
 assert.equal((await restarted.control('order-resolve',{nonce:recovered.nonce})).state,'idle');
 await assert.rejects(restarted.prepare([line()]),/ORDER_DISABLED/);
 assert.equal(f.submissions,1);
});

test('browser restart clears account opt-in while preserving unknown until fresh local reconciliation',async()=>{
 const f=fixture(),view=await prepared(f);
 assert.equal((await f.confirm(view.nonce)).state,'unknown');
 for(const k of Object.keys(f.memory.session))delete f.memory.session[k];
 const restarted=f.service(),current=await f.view(restarted);
 assert.equal(current.state,'unknown');assert.equal(current.limit_minor,0);
 await assert.rejects(restarted.prepare([line()]),/ORDER_OUTCOME_UNKNOWN/);
 assert.deepEqual(await restarted.control('order-resolve',{nonce:current.nonce}),{state:'idle',limit_minor:0});
 await assert.rejects(restarted.prepare([line()]),/ORDER_DISABLED/);
});

test('a restarted worker never resumes durable submitting or preparing claims',async()=>{
 for(const interrupted of ['preparing','submitting']){
  const f=fixture(),oldView=await prepared(f);
  const journal=f.memory.local[key];
  journal.pending={...journal.pending,phase:interrupted,review:null};
  const restarted=f.service();
  assert.equal((await f.view(restarted)).state,'unknown');
  assert.equal(f.memory.session[reviewKey].review,null);
  await assert.rejects(f.confirm(oldView.nonce,restarted),/ORDER_OUTCOME_UNKNOWN/);
  assert.equal(f.submissions,0);
 }
});

test('parallel confirmations and preparations cannot dispatch twice; revoke waits for a guarded in-flight action',async()=>{
 const f=fixture(),view=await prepared(f);
 const entered=deferred(),release=deferred();
 f.beforeScript=async command=>{if(command.op==='submit'){entered.resolve();await release.promise;}};
 const submit=f.confirm(view.nonce);
 await entered.promise;
 assert.equal((await f.view()).state,'submitting');
 await assert.rejects(f.confirm(view.nonce,f.service()),/ORDER_BUSY/);
 await assert.rejects(f.service().prepare([line()]),/ORDER_BUSY/);
 const revoke=f.limit(0);
 release.resolve();
 assert.equal((await submit).state,'unknown');
 assert.equal((await revoke).state,'unknown');
 assert.equal((await f.view()).limit_minor,0);
 assert.equal(f.submissions,1);
});

test('a dedicated tab taken over by the user is no longer safe to automate or close',async()=>{
 const f=fixture();await f.limit();
 f.onCreate=tab=>{tab.active=true;};
 await assert.rejects(f.order.prepare([line()]),/STOPPED/);
 assert.deepEqual(f.clicks(),[]);
 assert.deepEqual([...f.tabs.values()].map(({active})=>active),[true]);
});

test('abort or expired load before a dispatch cannot touch the cart; a failed guard write cannot dispatch submit',async()=>{
 const f=fixture();await f.limit();
 const controller=new AbortController();
 f.onNavigate=()=>controller.abort();
 await assert.rejects(f.order.prepare([line()],{signal:controller.signal}),/STOPPED/);
 assert.deepEqual(f.clicks(),[]);
 f.onNavigate=null;
 f.onGet=()=>{f.now+=8000;};
 await assert.rejects(f.order.prepare([line()]),/ORDER_TIMEOUT/);
 assert.deepEqual(f.clicks(),[]);
 f.onGet=null;
 const view=await prepared(f);
 f.beforeSave=(area,values)=>{
  if(area==='local'&&values[key]?.pending?.phase==='submitting')throw Error('synthetic write failure');
 };
 await assert.rejects(f.confirm(view.nonce),/ORDER_STORAGE_FAILED/);
 assert.deepEqual(f.clicks().map(x=>x.command.op),['add']);
});

test('lost cart mutation acknowledgement cannot be replayed or mistaken for a reviewable quote',async()=>{
 const f=fixture();await f.limit();
 f.afterScript=command=>{if(command.op==='add')throw Error('synthetic lost acknowledgement');};
 await assert.rejects(f.order.prepare([line(sku,2)]),/ORDER_OUTCOME_UNKNOWN/);
 const view=await f.view();
 assert.equal(view.state,'unknown');assert.equal(view.quote,undefined);
 assert.deepEqual(f.clicks().map(x=>x.command.op),['add']);
 assert.equal(f.counts.get(sku),1);
 assert.equal(f.tabs.size,1);
 await assert.rejects(f.order.control('order-resolve',{nonce:view.nonce}),/ORDER_BUSY/);
 f.now=f.clicks()[0].command.notAfter;
 assert.equal((await f.order.control('order-resolve',{nonce:view.nonce})).state,'idle');
});
