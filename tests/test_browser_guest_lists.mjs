import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

function fixture({price='49,99 ₽',name='Молоко 500 мл',units=2}={}){
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>true}},['vkusvill','magnit'],{clock:()=>0});
 const lists=[];
 for(const [store,url,title,price_text,quantity] of [
  ['vkusvill','https://vkusvill.ru/goods/moloko-2-36296/',name,price,2],
  ['magnit','https://magnit.ru/product/123-milk','Молоко 1 л','100 ₽',1]
 ]){
  const row={url,name:title,price_text,price_source:'visible_dom',price_candidates:[{text:price_text,source:'visible_dom'}],
   storefront:{stock:'count',units,private_label:'never export'}};
  const {items}=validatePageResult(store,{page_url:url,items:[row]},url,1);
  adapter.refs.set(store+'|'+url,600000);adapter.rememberGroceryOffers(store,items);
  lists.push({store,items:[{url,quantity}]});
 }
 const mcp=new MCP(adapter);
 const compare=async args=>(await mcp.handle({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'compare_grocery_lists',arguments:{lists,...args}}})).result.structuredContent;
 return {compare,lists,adapter};
}

test('guest comparison accounts for pack quantities, budget, ties and requested detail without touching shops',async()=>{
 const {compare}=fixture();const brief=await compare({max_goods_minor:9999});
 assert.deepEqual(brief.lowest_goods_stores,['vkusvill']);assert.deepEqual(brief.lists.map(x=>x.within_budget),[true,false]);
 assert.deepEqual(brief.lists.map(x=>x.above_lowest_minor),[0,2]);assert.equal(brief.lists[0].items,undefined);
 const full=await compare({detail:'full'});assert.equal(full.lists[0].items[0].price_per_base_minor,9998);
 assert.equal(full.stock_verified,false);assert.equal(full.product_equivalence_verified,false);assert.equal(full.cart_changed,false);
 assert.doesNotMatch(JSON.stringify(full),/never export/);
 assert.deepEqual((await fixture({price:'50 ₽'}).compare()).lowest_goods_stores,['vkusvill','magnit']);
});
test('Samokat and both Lavka formats support equal-volume comparison without dropping the PDP binding',async()=>{
 for(const prefix of ['','supermarket/']){
  const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>true}},['lavka','samokat'],{clock:()=>0});
  const mcp=new MCP(adapter);
  const lavka=`https://lavka.yandex.ru/${prefix}good/milk`;
  const samokat='https://samokat.ru/product/milk';
  const put=(store,url,name,price_text,captions=[price_text])=>{
   const row={url,name,price_text,price_source:'visible_dom',price_candidates:captions.map(text=>({text,source:'visible_dom'}))};
   const {items}=validatePageResult(store,{page_url:url,items:[row]},url,1);
   adapter.refs.set(store+'|'+url,600000);adapter.rememberGroceryOffers(store,items);
  };
  const lists=[{store:'lavka',items:[{url:lavka,quantity:2}]},{store:'samokat',items:[{url:samokat,quantity:1}]}];
  const call=async(name,args)=>(await mcp.handle({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})).result.structuredContent;
  const compare=()=>call('compare_grocery_lists',{lists,detail:'full'});
  put('lavka',lavka,'Молоко 500 мл','49,50 ₽');
  adapter.bindLavkaSKU(lavka,'a'.repeat(44));
  put('samokat',samokat,'Молоко, 1 л','100 ₽');
  const plan=await call('plan_grocery_list',lists[0]);
  assert.equal(plan.goods_minor,9900);assert.equal(plan.stock_verified,false);
  assert.deepEqual((await compare()).lowest_goods_stores,['lavka']);
  put('lavka',lavka,'Молоко 500 мл','55 ₽');
  assert.deepEqual((await compare()).lowest_goods_stores,['samokat']);
  for(const captions of [['90 ₽'],['100 ₽','по акции']]){
   put('samokat',samokat,'Молоко, 1 л','100 ₽',captions);
   const unknown=await compare();
   assert.deepEqual(unknown.lowest_goods_stores,[]);
   assert.deepEqual(unknown.issues,['unknown_price']);
   assert.equal(unknown.lists[1].goods_minor,null);
  }
  put('samokat',samokat,'Молоко, 930 мл','95 ₽');
  assert.deepEqual((await compare()).issues,['different_pack_totals']);
  assert.throws(()=>adapter.bindLavkaSKU(lavka,'b'.repeat(44)),/PRODUCT_REFERENCE_EXPIRED/);
  assert.equal((await compare()).error,'PRODUCT_REFERENCE_EXPIRED');
 }
});
test('no ranking across insufficient, unknown, or mismatched packs and unknown prices',async()=>{
 for(const [options,issue] of [[{units:1},'insufficient_displayed'],[{name:'Молоко'},'unknown_pack'],[{name:'Молоко 450 мл'},'different_pack_totals'],[{name:'Молоко 500 г'},'different_pack_totals'],[{price:'по акции'},'unknown_price']]){
  const result=await fixture(options).compare();assert.deepEqual(result.lowest_goods_stores,[]);assert.deepEqual(result.issues,[issue]);
 }
});
test('reject repeated stores, different list lengths and revoked product references',async()=>{
 const {compare,lists,adapter}=fixture();
 assert.equal((await compare({lists:[lists[0],lists[0]]})).error,'INVALID_ARGUMENTS');
 assert.equal((await compare({lists:[lists[0],{...lists[1],items:lists[1].items.concat(lists[1].items)}]})).error,'INVALID_ARGUMENTS');
 adapter.invalidateDeliveryReferences('vkusvill');assert.equal((await compare()).error,'PRODUCT_REFERENCE_EXPIRED');
});
