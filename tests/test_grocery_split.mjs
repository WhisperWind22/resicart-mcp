import assert from 'node:assert/strict';
import test from 'node:test';
import {bestGrocerySplit} from '../extensions/resicart-browser-mcp/grocery-split.mjs';

const store=(store,costs,terms={})=>({store,costs,terms});
function quote(goods_minor,{minimum_minor=0,fees_minor=0,paid=0,free=Infinity}={}){
 const shortfall_minor=Math.max(0,minimum_minor-goods_minor);
 const delivery_minor=goods_minor>=free?0:paid;
 const total_minor=shortfall_minor||delivery_minor===null?null:goods_minor+fees_minor+delivery_minor;
 const issues=shortfall_minor?['below_minimum']:delivery_minor===null?['delivery_unknown']:[];
 return {total_minor,goods_minor,minimum_minor,fees_minor,delivery_minor,shortfall_minor,issues};
}

test('reallocates a line above its cheapest cost to reach a delivery threshold, with both fees',()=>{
 const a=store('A',[40,45,80],{fees_minor:3,paid:40,free:85});
 const b=store('B',[90,20,25],{fees_minor:7,paid:5,free:45});
 assert.deepEqual(bestGrocerySplit([a,b],142,quote),{
  total_minor:125,savings_minor:17,orders:[
   {store:'A',positions:[1,2],quote:quote(85,a.terms)},
   {store:'B',positions:[3],quote:quote(25,b.terms)}
  ]
 });
});

test('minimums are per order; a forced line assignment cannot be rescued by upsell',()=>{
 const a=store('A',[20,30,null],{minimum_minor:50});
 const b=store('B',[50,10,20],{minimum_minor:20});
 const result=bestGrocerySplit([a,b],80,quote);
 assert.deepEqual(result?.orders.map(({store,positions})=>[store,positions]),[['A',[1,2]],['B',[3]]]);
 assert.equal(result?.total_minor,70);
 assert.equal(bestGrocerySplit([{...a,terms:{minimum_minor:51}},b],80,quote),null);
});

test('unknown delivery is not free, and a missing or tied complete baseline yields no split',()=>{
 const a=store('A',[10,60]);
 const b=store('B',[60,10],{paid:null});
 assert.equal(bestGrocerySplit([a,b],70,quote),null);
 assert.equal(bestGrocerySplit([store('A',[10,10]),store('B',[null,10])],20,quote),null);
 assert.equal(bestGrocerySplit([a,store('B',[null,10])],null,()=>assert.fail('quoted without a baseline')),null);
});

test('requires complete coverage by exactly two distinct, nonempty orders',()=>{
 assert.equal(bestGrocerySplit([store('A',[1,null]),store('A',[null,1])],100,quote),null);
 assert.equal(bestGrocerySplit([store('A',[1]),store('B',[2])],100,quote),null);
 assert.equal(bestGrocerySplit([store('A',[1,1]),store('B',[null,null])],100,quote),null);
 assert.equal(bestGrocerySplit([
  store('A',[1,null,null]),store('B',[null,1,null]),store('C',[null,null,1]),
  store('D',[30,30,40],{minimum_minor:100})
 ],100,quote),null);
});

test('equal totals keep the first input pair and then the lowest first-store mask',()=>{
 const a=store('Z',[5,10,50]);
 const b=store('Y',[30,10,5]);
 const c=store('X',[30,10,5]);
 assert.deepEqual(bestGrocerySplit([a,b,c],45,quote),{
  total_minor:20,savings_minor:25,orders:[
   {store:'Z',positions:[1],quote:quote(5)},
   {store:'Y',positions:[2,3],quote:quote(15)}
  ]
 });
});

test('unsafe prices and subtotals are not quoted; unsafe order totals and baselines cannot rank',()=>{
 const max=Number.MAX_SAFE_INTEGER;
 const mustBeSafe=(goods,terms)=>{
  assert.ok(Number.isSafeInteger(goods));
  return quote(goods,terms);
 };
 assert.equal(bestGrocerySplit([store('A',[max+1,null]),store('B',[null,1])],max,mustBeSafe),null);
 assert.equal(bestGrocerySplit([store('A',[max,1,null]),store('B',[null,null,1])],max,mustBeSafe),null);
 assert.equal(bestGrocerySplit([store('A',[1,null],{fees_minor:max}),store('B',[null,1])],max,quote),null);
 assert.equal(bestGrocerySplit([store('A',[max,null]),store('B',[null,1])],max,quote),null);
 assert.equal(bestGrocerySplit([store('A',[1,null]),store('B',[null,1])],max+1,quote),null);
 assert.equal(bestGrocerySplit([store('A',[max-2,null]),store('B',[null,1])],max,quote)?.savings_minor,1);
});

test('finds the cheapest full partition with five stores and twelve positions',()=>{
 const alternating=(even)=>Array.from({length:12},(_,i)=>i%2===even?10:90);
 const uniform=Array(12).fill(30);
 const stores=[store('A',uniform),store('B',uniform),store('C',alternating(0),{fees_minor:3}),
  store('D',uniform),store('E',alternating(1),{fees_minor:7})];
 assert.deepEqual(bestGrocerySplit(stores,360,quote),{
  total_minor:130,savings_minor:230,orders:[
   {store:'C',positions:[1,3,5,7,9,11],quote:quote(60,stores[2].terms)},
   {store:'E',positions:[2,4,6,8,10,12],quote:quote(60,stores[4].terms)}
  ]
 });
});
