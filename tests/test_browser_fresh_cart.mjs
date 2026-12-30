import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {OrderService} from '../extensions/resicart-browser-mcp/order-service.mjs';

const store='ozon_fresh',cart='https://www.ozon.ru/cart/',ordinary='https://www.ozon.ru/product/milk-123/';
const product=ordinary+'?miniapp=supermarket',other='https://www.ozon.ru/product/cheese-456/?miniapp=supermarket';
const item=(url=product,quantity=1,delivery_schema='131')=>({url,quantity,delivery_schema});
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const freshGuard='browserMcpOrderGuardOzonFresh';
const nativeBuyer='12345678901234567890';
const accountDigest=id=>hash(['ozon_fresh','profileLogo.userId',id,'fixture delivery']);

function fixture(){
 const storage={local:{},session:{}},tabs=new Map(),calls=[],rows=[];
 let id=0,doc=0;
 const f={calls,rows,storage,tabs,account:accountDigest(nativeBuyer),mutate:x=>x};
 const view=(url,active=false)=>({url,active,status:'complete',incognito:false,pinned:false,documentId:`fixture-${++doc}`});
 const bucket=level=>({setAccessLevel:async()=>{},get:async key=>({...(key in storage[level]?{[key]:structuredClone(storage[level][key])}:{})}),
  set:async fields=>{Object.assign(storage[level],structuredClone(fields));},remove:async key=>{delete storage[level][key];}});
 const api={storage:{local:bucket('local'),session:bucket('session')},
  permissions:{contains:async grants=>Object.keys(grants).length===1&&Array.isArray(grants.origins)},tabs:{
  create:async({url,active})=>{
   const result={id:++id,...view(url,active)};tabs.set(id,result);f.onCreate?.(url);return {...result};
  },
  get:async id=>({...tabs.get(id)}),remove:async id=>tabs.delete(id),
  update:async(id,props)=>{const tab=tabs.get(id);if(props.url)Object.assign(tab,view(props.url));else Object.assign(tab,props);},
  reload:async id=>{const tab=tabs.get(id);f.onReload?.(tab.url);Object.assign(tab,view(tab.url));}
 },scripting:{executeScript:async({target,args:[command]})=>{
  const tab=tabs.get(target.tabId),{op,sku,delivery_schema}=command;
  assert.equal(command.store,store);
  if(target.documentIds)assert.deepEqual(target.documentIds,[tab.documentId]);
  calls.push({command,documentId:tab.documentId,url:tab.url,tabId:tab.id});
  let result;
  if(!f.account||op==='add'&&f.pdpAccount!==undefined&&f.pdpAccount!==command.account){
   result={clicked:false,error:'ORDER_ACCOUNT_CHANGED'};
  }else if(op==='inspect'){
   assert.equal(tab.url,cart);
   const lines=structuredClone(rows),total=lines.reduce((n,l)=>n+l.line_minor,0);
   result={account:f.account,empty:!lines.length,lines,quote:lines.length?{products_minor:total,total_minor:total}:null};
   result.fingerprint=hash(result);
  }else{
   assert.equal(storage.local[freshGuard].pending.phase,'preparing');
   assert.ok(storage.local[freshGuard].pending.notAfter>0);
   if(op==='add')assert.equal(tab.url,command.url);
   else assert.equal(op,'increment');
   assert.equal(command.account,f.account);
   const title=`Продукт ${sku}`,unit_minor=8100;
   if(command.remaining_minor<unit_minor*(command.requestedQuantity??1))result={clicked:false,error:'ORDER_LIMIT_EXCEEDED'};
   else{
    if(op==='add')rows.push({sku,variant:delivery_schema,title,unit_minor,line_minor:unit_minor,quantity:1});
    else{const row=rows.find(r=>r.sku===sku);assert.equal(row.variant,delivery_schema);row.quantity++;row.line_minor+=unit_minor;}
    await f.afterWrite?.(command);
    result={clicked:true,title,unit_minor,variant:delivery_schema};
   }
  }
  return [{frameId:0,documentId:tab.documentId,result:f.mutate(result,command)}];
 }}};
 f.fresh=new OrderService(api,{store});f.regular=new OrderService(api,{store:'ozon'});f.restart=()=>new OrderService(api,{store});
 f.enable=(limit_minor=30000)=>f.fresh.control('order-limit',{store,limit_minor});
 f.writes=()=>calls.filter(({command})=>command.op!=='inspect');
 return f;
}

test('Fresh exact offers use an empty cart, the local cap, fresh documents and handoff only',async()=>{
 const f=fixture();
 await assert.rejects(f.fresh.prepare([item()]),/ORDER_DISABLED/);
 await f.enable();
 const consent=await f.regular.control('order-view');
 assert.equal(consent.limit_minor,0);
 assert.deepEqual(await f.fresh.prepare([item(product,2),item(other,1,'132')]),{state:'review_required',store});
 const [add,increment,second]=f.writes();
 const preceding=f.calls[f.calls.indexOf(second)-1];
 assert.equal(preceding.command.op,'inspect');
 assert.equal(preceding.url,cart);
 assert.notEqual(preceding.tabId,second.tabId);
 assert.ok(!JSON.stringify([f.calls,f.storage]).includes(nativeBuyer));
 assert.deepEqual([add,increment,second].map(({command:c})=>[c.op,c.sku,c.delivery_schema,c.remaining_minor]),[
  ['add','123','131',30000],['increment','123','131',21900],['add','456','132',13800]
 ]);
 const afterIncrement=f.calls.indexOf(increment)+1;
 assert.ok(f.calls.slice(afterIncrement).some(({command,documentId})=>command.op==='inspect'&&documentId!==increment.documentId));
 const review=await f.fresh.control('order-view');
 assert.deepEqual(review.lines.map(({sku,quantity,variant})=>[sku,quantity,variant]),[['123',2,undefined],['456',1,undefined]]);
 assert.equal(review.quote.total_minor,24300);
 await assert.rejects(f.fresh.control('order-submit',{nonce:review.nonce}),/ORDER_INVALID_ACTION/);
 assert.equal((await f.fresh.control('order-handoff',{nonce:review.nonce})).handed_off,true);
 assert.equal([...f.tabs.values()].find(t=>t.active)?.url,cart);
 assert.equal(f.writes().length,3);
});

test('Fresh rejects non-Fresh URLs, unbound offers, unsupported operations and occupied cart',async()=>{
 const f=fixture();
 for(const wrong of [item(ordinary),item(product+'&miniapp=supermarket'),item(product,1,''),item(product,1,'0'),
  {...item(),variant_id:'123'},item(product,11),item('https://bad.test/product/milk-123/?miniapp=supermarket')])
  await assert.rejects(f.fresh.prepare([wrong]),/INVALID_ORDER_LINES/);
 await assert.rejects(f.fresh.prepare([item(),item()]),/INVALID_ORDER_LINES/);
 await assert.rejects(f.fresh.control('order-limit',{limit_minor:9000,allow_existing:true}),/ORDER_INVALID_ACTION/);
 await assert.rejects(f.fresh.control('cart-preview'),/ORDER_INVALID_ACTION/);
 await assert.rejects(f.fresh.variants(product),/ORDER_INVALID_ACTION/);
 await assert.rejects(f.fresh.proposeEdit('123',2),/INVALID_ORDER_LINES/);
 await assert.rejects(f.fresh.readCart(),/ORDER_INVALID_ACTION/);
 await f.enable();
 f.rows.push({sku:'456',variant:'131',title:'Продукт 456',quantity:1,unit_minor:8100,line_minor:8100});
 await assert.rejects(f.fresh.prepare([item()]),/ORDER_CART_NOT_EMPTY/);
 await assert.rejects(f.enable(),/ORDER_CART_NOT_EMPTY/);
 assert.equal(f.writes().length,0);
});

test('Fresh does not dispatch after an account change and does not retry a proven limit refusal',async()=>{
 const f=fixture();await f.enable(16199);
 const account=f.account;f.account=hash('another profile');
 await assert.rejects(f.fresh.prepare([item()]),/ORDER_ACCOUNT_CHANGED/);
 assert.equal(f.writes().length,0);
 f.account=account;
 await assert.rejects(f.fresh.prepare([item(product,2)]),/ORDER_LIMIT_EXCEEDED/);
 assert.equal(f.writes().length,1);
 assert.equal(f.rows.length,0);
 assert.equal((await f.fresh.control('order-view')).state,'idle');
});

test('Fresh matching name and delivery labels never carry consent to a different native account',async()=>{
 const f=fixture();await f.enable();
 f.account=accountDigest('987654321');
 await assert.rejects(f.fresh.prepare([item()]),/ORDER_ACCOUNT_CHANGED/);
 assert.equal(f.writes().length,0);
});

test('Fresh refuses local consent when the cart has no native profile proof',async()=>{
 const f=fixture();f.account=null;
 await assert.rejects(f.enable(),/ORDER_ACCOUNT_CHANGED/);
 assert.equal((await f.fresh.control('order-view')).limit_minor,0);
 assert.equal(f.writes().length,0);
});

test('Fresh does not add when the PDP proves a different native account than the cart',async()=>{
 const f=fixture();await f.enable();f.pdpAccount=accountDigest('987654321');
 await assert.rejects(f.fresh.prepare([item()]),/ORDER_ACCOUNT_CHANGED/);
 assert.equal(f.rows.length,0);
 assert.equal((await f.fresh.control('order-view')).state,'idle');
});

for(const change of [{sku:'789'},{variant:'142'}])test(`Fresh stops before second add when a same-count row changes ${Object.keys(change)[0]} in the reloaded cart`,async()=>{
 const f=fixture();await f.enable();
 f.onCreate=url=>{if(url===other)f.onReload=()=>Object.assign(f.rows[0],change);};
 await assert.rejects(f.fresh.prepare([item(),item(other,1,'132')]),/ORDER_CART_CHANGED/);
 assert.deepEqual(f.writes().map(({command})=>command.sku),['123']);
 assert.equal((await f.fresh.control('order-view')).state,'failed');
});

test('ordinary Ozon cannot prepare while a Fresh write holds the shared basket',async()=>{
 const f=fixture();await f.enable();
 const reached=Promise.withResolvers(),resume=Promise.withResolvers();
 f.afterWrite=async()=>{reached.resolve();await resume.promise;};
 const pending=f.fresh.prepare([item()]);
 try{
  await reached.promise;
  await assert.rejects(f.regular.prepare([{url:ordinary,quantity:1}]),/ORDER_BUSY/);
 }finally{resume.resolve();await pending;}
 assert.equal(f.writes().length,1);
});

for(const fault of ['lost reply','price','offer','SKU','account','mixed cart'])test(`Fresh records unknown on ${fault} after dispatch; neither channel can retry`,async()=>{
 const f=fixture();await f.enable();
 // Synthetic pre-existing regular consent; no permission or account change.
 f.storage.session.browserMcpOrderConsentOzon={store:'ozon',limit_minor:30000,account:hash('unused')};
 f.afterWrite=async()=>{
  const row=f.rows[0];
  if(fault==='lost reply')throw Error('disconnected');
  if(fault==='price')row.line_minor=row.unit_minor=8200;
  if(fault==='offer')row.variant='132';
  if(fault==='SKU')row.sku='456';
  if(fault==='account')f.account=hash('another profile');
  if(fault==='mixed cart')f.rows.push({...row,sku:'456',variant:'ordinary'});
 };
 await assert.rejects(f.fresh.prepare([item()]),/ORDER_OUTCOME_UNKNOWN/);
 const fresh=f.restart();
 assert.equal((await fresh.control('order-view')).state,'unknown');
 await assert.rejects(fresh.prepare([item()]),/ORDER_OUTCOME_UNKNOWN/);
 await assert.rejects(f.regular.prepare([{url:ordinary,quantity:1}]),/ORDER_OUTCOME_UNKNOWN/);
 assert.equal(f.writes().length,1);
});
