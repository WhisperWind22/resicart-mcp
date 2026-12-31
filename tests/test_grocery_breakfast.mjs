import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

test('only matching independent Lavka price slots can turn a full reduction caption into a pack estimate',async()=>{
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>true}},['lavka']);
 const mcp=new MCP(adapter),url='https://lavka.yandex.ru/good/oats',page_url='https://lavka.yandex.ru/search?text=oats';
 const price_text='99 ₽ вместо обычной цены 119 ₽',source='visible_dom';
 const slots={current_text:'99 ₽',old_text:'119 ₽'};
 const row={url,name:'Хлопья овсяные 500 г',price_source:source,price_text,price_candidates:[{source,text:price_text}]};
 for(const [evidence,expected] of [[slots,19800],[undefined,null],[{...slots,current_text:'98 ₽'},null],[{...slots,old_text:'120 ₽'},null]]){
  const data=validatePageResult('lavka',{page_url,items:[{...row,lavka_catalog_discount:evidence}]},page_url,1);
  const binding={store:'lavka',query:'хлопья',contextKey:'test',limit:1};
  const search_ref=adapter.searches.create(binding);
  adapter.searches.append({...binding,search_ref,items:data.items,metadata:data});
  const item=adapter.searches.page({...binding,search_ref}).items[0];
  assert.equal(item.price_text,price_text);
  assert.equal(item.price_per_base_minor??null,expected);
  adapter.refs.set('lavka|'+url,adapter.clock()+600000);
  adapter.rememberGroceryOffers('lavka',[item]);
  const out=await mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'plan_grocery_list',
   arguments:{store:'lavka',items:[{url,quantity:2}]}}});
  assert.equal(out.result.structuredContent.goods_minor,expected);
 }
});

// Observed public card shapes. These prices are fixture data, not live quotes.
test('breakfast: compare pack counts and goods, never infer delivery from a FAQ or an address prompt',async()=>{
 const stores=['lavka','samokat','vkusvill'];
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>true}},stores,{clock:()=>0});
 const refs=[[],[],[]];
 for(const [store,base,hint,products] of [
  ['lavka','https://lavka.yandex.ru/good/',undefined,[['Молоко 3,2% Из Лавки 900 мл','54 ₽ вместо обычной цены 109 ₽'],['Яйцо С1 Из Лавки 10 шт.','69 ₽ вместо обычной цены 139 ₽'],['Хлопья овсяные 500 г',null]]],
  ['samokat','https://samokat.ru/product/',{status:'flexible_minimum_waiver',minimum_minor:0},[
   ['Молоко Простоквашино, 2,5%, пастеризованное, 930 мл','109 ₽'],['Куриное яйцо Ешь хорошее, С1, белое, 10 шт.','125 ₽'],['Овсяные хлопья Ясно солнышко, №2, 500 г','125 ₽']]],
  ['vkusvill','https://vkusvill.ru/goods/',{status:'delivery_selection_required',address:'PRIVATE'},[
   ['Молоко 3,2%, 1 л','96 ₽'],['Яйцо куриное С1, 10 шт','135 ₽'],['Хлопья овсяные, 400 г','65 ₽']]]
 ]){
  for(const [i,[name,price_text]] of products.entries()){
   const url=base+'product-'+(101+i),source='visible_dom';
   const row={url,name,price_text,price_source:source,price_candidates:price_text?[{source,text:price_text}]:[]};
   const page=validatePageResult(store,{page_url:url,items:[row],delivery_hint:hint},url,1);
   adapter.refs.set(store+'|'+url,600000);adapter.rememberGroceryOffers(store,page.items,page.delivery_hint);
   refs[i].push([url]);
  }
 }
 const lines=[{need:{unit:'ml',amount:2000},rules:{fat_min_pct:2.5,fat_max_pct:3.2}},
  {need:{unit:'pieces',amount:10}},{need:{unit:'g',amount:500}}].map((line,i)=>({...line,urls_by_store:refs[i]}));
 const result=await new MCP(adapter).handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'compare_grocery_orders',
  arguments:{stores:stores.map(store=>({store})),groups:[{lines}],detail:'full'}}});
 const out=result.result.structuredContent;
 assert.deepEqual(out.orders.map(o=>o.quote.goods_minor),[null,57700,45700]);
 assert.deepEqual(out.orders.slice(1).map(o=>o.lines.map(l=>l.cheapest.quantity)),[[3,1,1],[2,1,2]]);
 assert.equal(out.orders[0].lines[0].candidates[0].status,'eligible');
 assert.equal(out.orders[1].quote.minimum_minor,null);
 assert.equal(out.orders[1].delivery_hint.applied,false);
 assert.equal(out.orders[2].delivery_hint.status,'delivery_selection_required');
 assert.doesNotMatch(JSON.stringify(out),/PRIVATE/);
 assert.deepEqual(out.lowest_stores,[]);assert.equal(out.split,null);
 assert.ok(Number.isFinite(Date.parse(out.orders[2].delivery_hint.observed_at)));
 const next='https://vkusvill.ru/goods/other-500/';
 adapter.rememberGroceryOffers('vkusvill',[{name:'Сыр',url:next,price_candidates:[],prices:[]}]);
 const current=await new MCP(adapter).handle({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'select_grocery_list',
  arguments:{store:'vkusvill',groups:[{lines:[{need:lines[0].need,urls:refs[0][2]}]}]}}});
 assert.equal(current.result.structuredContent.goods_minor,19200);
 assert.equal(current.result.structuredContent.delivery_hint,undefined);
});

test('storefront notices keep only scoped monetary captions, never unrelated text or another store’s claims',()=>{
 const url='https://vkusvill.ru/goods/milk-123/';
 const hint=delivery_hint=>validatePageResult('vkusvill',{page_url:url,items:[{url,name:'Молоко'}],delivery_hint},url,1).delivery_hint;
 assert.deepEqual(hint({status:'demand_notice',minimum_text:'1 000 ₽',delivery_text:'от 49 ₽',data:'secret'}),
  {status:'demand_notice',source:'visible_demand_notice',minimum_text:'1 000 ₽',delivery_text:'от 49 ₽'});
 assert.equal(hint({status:'demand_notice',minimum_text:'Купон 200 ₽ от 1000 ₽'}),undefined);
 assert.equal(hint({status:'flexible_minimum_waiver'}),undefined);
});
