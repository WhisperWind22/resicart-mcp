import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const free={minimum_minor:0,fees_minor:0,delivery_minor:0};
function fixture(){
 let now=0,granted=true;
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>granted}},['lavka','samokat'],{clock:()=>now});
 const mcp=new MCP(adapter);
 function add(store,id,name,price,brand){
  const url=(store==='lavka'?'https://lavka.yandex.ru/good/':'https://samokat.ru/product/')+id;
  const price_text=price+' ₽',source='visible_dom';
  const row={url,name,brand,price_text,price_source:source,price_candidates:[{source,text:price_text}]};
  adapter.refs.set(store+'|'+url,600000);
  adapter.rememberGroceryOffers(store,validatePageResult(store,{page_url:url,items:[row]},url,1).items);
  return url;
 }
 const milk={need:{amount:2000,unit:'ml'},rules:{labels:['lactose_free']},urls_by_store:[
  [add('lavka','milk','Молоко безлактозное 1 л',100),add('lavka','regular','Молоко 1 л',20)],
  [add('samokat','milk','Молоко безлактозное 930 мл',110)]]};
 const tea={need:{amount:1,unit:'pcs'},urls_by_store:[[add('lavka','tea','Чай',250)],[add('samokat','tea','Чай',100)]]};
 const groups=[{lines:[milk,tea]}];
 async function compare(a=free,b=free,extra={}){
  const args={stores:[{store:'lavka',terms:a,fixed_fees:true},{store:'samokat',terms:b,fixed_fees:true}],groups,...extra};
  const r=await mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'compare_grocery_orders',arguments:args}});
  return r.error??r.result.structuredContent;
 }
 return {adapter,compare,milk,tea,groups,add,expire:()=>{now=600000;},revoke:()=>{granted=false;}};
}

test('single-store guest estimate uses only signed-out Samokat observations and separates delivery from fees',async()=>{
 const {adapter,compare,milk}=fixture();
 const [url]=milk.urls_by_store[1],page_url='https://samokat.ru/search?value=milk';
 const args={stores:[{store:'samokat',guest_only:true,terms:{delivery_minor:0}}],
  groups:[{lines:[{...milk,urls_by_store:[[url]]}]}]};
 const run=()=>compare(undefined,undefined,args);
 const read=(guest_catalog,page=page_url)=>{
  const row={url,name:'Молоко безлактозное 930 мл',price_text:'110 ₽',price_source:'visible_dom',
   price_candidates:[{source:'visible_dom',text:'110 ₽'}]};
  const d=validatePageResult('samokat',{page_url:page,guest_catalog,items:[row]},page,1);
  adapter.rememberGroceryOffers('samokat',d.items);
 };
 read(true);
 const out=await run(),order=out.orders[0];
 assert.equal(order.quote.goods_minor,33000);
 assert.equal(order.quote.delivery_minor,0);
 assert.equal(order.sources.delivery_minor,'caller');
 assert.deepEqual(order.quote.issues,['unknown_minimum','unknown_fees']);
 assert.equal(order.quote.total_minor,null);
 assert.deepEqual(out.lowest_stores,[]);assert.equal(out.split,null);
 args.stores[0].terms={minimum_minor:0,fees_minor:300,delivery_minor:0};
 assert.equal((await run()).orders[0].quote.total_minor,33300);
 delete args.stores[0].terms;
 assert.equal((await run()).orders[0].quote.delivery_minor,null);
 for(const [mark,page] of [[undefined,page_url],[true,url]]){
  read(mark,page);
  const rejected=(await run()).orders[0];
  assert.equal(rejected.quote.goods_minor,null);
  assert.equal(rejected.lines[0].excluded[0].issue,'guest_catalog_unverified');
 }
 args.stores[0].store='lavka';
 assert.equal((await run()).error,'INVALID_ARGUMENTS');
});

test('rank eligible whole packs with both delivery charges and fees, not just product prices',async()=>{
 const {compare}=fixture();
 const out=await compare({...free,fees_minor:1000,delivery_minor:2000},{...free,fees_minor:500,delivery_minor:6000});
 assert.deepEqual(out.orders.map(o=>o.quote.total_minor),[48000,49500]);
 assert.deepEqual(out.lowest_stores,['lavka']);assert.equal(out.lowest_total_minor,48000);
 assert.equal(out.orders[0].lines[0].excluded[0].status,'unverified');
 assert.equal(out.orders[1].lines[0].cheapest.quantity,3);
 assert.equal(out.orders[1].sources.fees_minor,'caller');
 assert.equal(out.split.total_minor,39500);assert.equal(out.split.savings_minor,8500);
 assert.deepEqual(out.split.orders.map(o=>[o.store,o.positions]),[['lavka',[1]],['samokat',[2]]]);
 assert.equal(out.checkout_verified,false);assert.equal(out.cart_changed,false);
});

test('minimum and tier thresholds apply to each suborder; missing charges and empty lines stay partial',async()=>{
 const {compare,milk,tea}=fixture();
 const tier={minimum_minor:20000,fees_minor:0,tariffs:[{from_minor:0,delivery_minor:20000},{from_minor:45000,delivery_minor:0}]};
 const out=await compare(tier,{...free,minimum_minor:10001});
 assert.equal(out.orders[0].quote.total_minor,45000);assert.equal(out.split,null);
 const blocked=await compare({...free,minimum_minor:45001},{fees_minor:0,minimum_minor:0});
 assert.equal(blocked.orders[0].quote.shortfall_minor,1);assert.equal(blocked.orders[1].quote.delivery_minor,null);
 assert.deepEqual(blocked.lowest_stores,[]);assert.equal(blocked.split,null);
 milk.urls_by_store[1]=[];
 const partial=await compare();
 assert.equal(partial.orders[1].quote.total_minor,null);assert.equal(partial.orders[1].known_goods_minor,10000);
 assert.deepEqual(partial.lowest_stores,[]);assert.equal(partial.split.savings_minor,15000);
 tea.urls_by_store[0]=[];
 assert.equal((await compare()).split,null);
});

test('the budget covers both deliveries and previews preserve positions across groups',async()=>{
 const {compare,milk,tea}=fixture();
 const extra={groups:[{lines:[milk]},{lines:[tea]}],preview:true,max_total_minor:33000};
 const out=await compare({...free,fees_minor:1000},{...free,delivery_minor:2000},extra);
 assert.deepEqual(out.split.budget,{max_total_minor:33000,within_budget:true,remaining_minor:0});
 assert.deepEqual(out.split.orders.map(o=>o.preview.map(p=>[p.position,p.group,p.line,p.goods_minor])),
  [[[1,1,1,20000]],[[2,2,1,10000]]]);
 assert.equal(out.orders[1].preview[0].excess,790);
 assert.equal(out.orders[1].preview[0].excess_value_minor,9344);
 assert.equal(out.orders[1].budget.remaining_minor,-12000);
 assert.equal(out.orders[1].budget.within_budget,false);
 assert.equal(out.cart_changed,false);
 const partial=await compare({},free,{...extra,max_total_minor:0});
 assert.equal(partial.orders[0].budget.within_budget,null);
 assert.equal(partial.orders[0].budget.remaining_minor,null);
 assert.equal(partial.orders[1].budget.within_budget,false);
 milk.urls_by_store[0]=[];
 const missing=(await compare(free,free,extra)).orders[0].preview[0];
 assert.equal(missing.issue,'no_rankable_candidate');
 assert.equal(missing.url,undefined);
});

test('an approximate weight cannot produce a budget verdict or exact excess',async()=>{
 const {compare,add}=fixture();
 const url=add('samokat','apples','Яблоки, 500 г (примерно)',100);
 const {orders:[order]}=await compare(free,free,{max_total_minor:20000,preview:true,
  stores:[{store:'samokat',terms:free}],groups:[{lines:[{need:{amount:900,unit:'g'},urls_by_store:[[url]]}]}]});
 assert.equal(order.lines[0].excluded[0].issue,'unknown_or_incompatible_pack');
 assert.equal(order.budget.within_budget,null);
 assert.equal(order.preview[0].excess_value_minor,undefined);
});
test('explicit preferred-brand upgrade re-quotes delivery but never changes the baseline or split',async()=>{
 const {compare,add,milk}=fixture();
 milk.preferred_brands=['Альфа'];
 const alternative=add('lavka','alpha','Молоко безлактозное Альфа 1 л',125,'Альфа');
 const regular=add('lavka','regular-alpha','Молоко Альфа 1 л',30,'Альфа');
 milk.urls_by_store[0].push(regular,alternative);
 const terms={minimum_minor:0,fees_minor:0,tariffs:[{from_minor:0,delivery_minor:7000},{from_minor:50000,delivery_minor:0}]};
 const extra={max_total_minor:50000,max_premium_minor:0,preview:true};
 const baseline=await compare(terms);
 const out=await compare(terms,free,extra);
 const order=out.orders[0],plan=order.preference;
 assert.equal(baseline.orders[0].preference,undefined);
 assert.equal(baseline.orders[0].preview,undefined);
 assert.equal(order.quote.total_minor,52000);
 assert.equal(order.budget.within_budget,false);
 assert.equal(plan.quote.total_minor,50000);
 assert.equal(plan.delta_minor,-2000);
 assert.equal(plan.applied,false);
 assert.deepEqual(plan.positions,[1]);
 assert.equal(plan.preview[0].url,alternative);
 assert.equal(plan.preview[0].price_text,'125 ₽');
 assert.equal(order.preview[0].url,milk.urls_by_store[0][0]);
 assert.equal(out.split.total_minor,baseline.split.total_minor);
 assert.deepEqual(out.lowest_stores,baseline.lowest_stores);
 assert.equal((await compare(terms,free,{...extra,max_total_minor:49999})).orders[0].preference.issue,'no_feasible_upgrade');
 assert.equal((await compare({},free,extra)).orders[0].preference.issue,'incomplete_quote');
 const variable=await compare(terms,free,{...extra,stores:[{store:'lavka',terms},{store:'samokat',terms:free}]});
 assert.equal(variable.orders[0].preference.issue,'fixed_fees_not_confirmed');
 assert.equal((await compare(free,free,{max_premium_minor:0})).error,'INVALID_ARGUMENTS');
 for(const bad of [{max_total_minor:-1},{max_total_minor:1.1},{preview:'yes'}])
  assert.equal((await compare(free,free,bad)).code,-32602);
});
test('a waived or variable full-order fee is not transferable to a smaller order',async()=>{
 const {compare}=fixture();
 for(const entry of [{},{fixed_fees:false}]){
  const out=await compare(free,free,{stores:[{store:'lavka',terms:free,...entry},{store:'samokat',terms:free,fixed_fees:true}]});
  assert.equal(out.lowest_total_minor,43000);
  assert.equal(out.orders[0].split_issue,'fixed_fees_not_confirmed');
  assert.equal(out.split,null);
 }
});

test('equal totals retain all stores; an unconfirmed brand disqualifies every order and split',async()=>{
 const {compare}=fixture();
 const out=await compare(free,{...free,fees_minor:2000});
 assert.deepEqual(out.lowest_stores,['lavka','samokat']);
 const blocked=await compare(free,free,{rules:{brands:['Только этот бренд']},detail:'full'});
 assert.equal(blocked.lowest_total_minor,null);assert.equal(blocked.split,null);
 assert.equal(blocked.orders[0].lines[0].candidates[0].status,'unverified');
});

test('reject spoofed evidence, ambiguous schedules, misalignment, expired references and revoked access',async()=>{
 const {compare,expire,revoke,milk}=fixture();
 assert.equal((await compare({...free,fees_minor:-1})).code,-32602);
 assert.equal((await compare({...free,source:'observed'})).code,-32602);
 assert.equal((await compare({...free,tariffs:[{from_minor:0,delivery_minor:20}]})).error,'INVALID_ARGUMENTS');
 assert.equal((await compare(free,free,{groups:[{lines:[{...milk,urls_by_store:[[],[],[]]}]}]})).error,'INVALID_ARGUMENTS');
 assert.equal((await compare(free,free,{stores:[{store:'lavka'},{store:'lavka'}]})).error,'INVALID_ARGUMENTS');
 expire();assert.equal((await compare()).error,'PRODUCT_REFERENCE_EXPIRED');
 revoke();assert.equal((await compare()).error,'STORE_PERMISSION_REQUIRED');
});
