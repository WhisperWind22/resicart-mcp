import assert from 'node:assert/strict';
import test from 'node:test';
import {preferredGroceryPlan} from '../extensions/resicart-browser-mcp/grocery-preferences.mjs';

const choice=(url,goods_minor)=>({url,quantity:1,goods_minor,excess:0});
const line=(id,base,preferred=null)=>({
 cheapest:choice(`https://example.test/${id}/base`,base),
 preferred:preferred===null?null:choice(`https://example.test/${id}/preferred`,preferred)
});
const fixed={minimum_minor:0,fees_minor:0,delivery_minor:0};
const paidThenFree=(from_minor,delivery_minor)=>({minimum_minor:0,fees_minor:5,
 tariffs:[{from_minor:0,delivery_minor},{from_minor,delivery_minor:0}]
});

test('combined replacements reach the inclusive delivery threshold and save on the full order',()=>{
 const lines=[line(1,30,45),line(2,20),line(3,30,40)];
 assert.deepEqual(preferredGroceryPlan(lines,paidThenFree(105,40),110,0),{
  positions:[1,3],delta_minor:-15,
  quote:{goods_minor:105,minimum_minor:0,shortfall_minor:0,fees_minor:5,delivery_minor:0,total_minor:110,issues:[]}
 });
 assert.equal(preferredGroceryPlan(lines,paidThenFree(106,40),110,0),null);
});

test('requires both inclusive limits and charges premium after delivery',()=>{
 const lines=[line(1,80,100)];
 const terms=paidThenFree(100,15);
 assert.equal(preferredGroceryPlan(lines,terms,105,5)?.delta_minor,5);
 assert.equal(preferredGroceryPlan(lines,terms,104,5),null);
 assert.equal(preferredGroceryPlan(lines,terms,105,4),null);
 assert.equal(preferredGroceryPlan(lines,terms,undefined,5),null);
 assert.equal(preferredGroceryPlan(lines,terms,105,undefined),null);
 assert.equal(preferredGroceryPlan(lines,terms,105,-1),null);
 assert.equal(preferredGroceryPlan(lines,paidThenFree(100,20),105,0)?.delta_minor,0);
});

test('maximizes changed lines before minimizing total, then picks the smaller flat-position mask',()=>{
 const lines=[line(1,10,12),line(2,10),line(3,10,12),line(4,10,13),line(5,10,11)];
 const result=preferredGroceryPlan(lines,fixed,53,3);
 assert.deepEqual(result?.positions,[1,5]);
 assert.equal(result?.quote.total_minor,53);
 assert.deepEqual(preferredGroceryPlan(lines,fixed,54,4)?.positions,[1,5]);
});

test('an identical choice is not a change; a distinct SKU at equal cost is',()=>{
 const same=line(1,10);
 same.preferred={...same.cheapest};
 assert.equal(preferredGroceryPlan([same],fixed,10,0),null);
 assert.deepEqual(preferredGroceryPlan([same,line(2,20,20)],fixed,30,0)?.positions,[2]);
});

test('rejects incomplete or unquotable baselines even if a replacement could be quoted',()=>{
 const replacement=line(1,80,100);
 assert.equal(preferredGroceryPlan([replacement,{cheapest:null,preferred:null}],fixed,100,20),null);
 assert.equal(preferredGroceryPlan([replacement],{...fixed,minimum_minor:100},100,20),null);
 assert.equal(preferredGroceryPlan([replacement],{minimum_minor:0,fees_minor:0,tariffs:[{from_minor:100,delivery_minor:0}]},100,20),null);
 assert.equal(preferredGroceryPlan([replacement],{minimum_minor:0,delivery_minor:0},100,20),null);
});

test('rejects overflowing goods or totals and can skip an overflowing replacement',()=>{
 const max=Number.MAX_SAFE_INTEGER;
 const terms={...fixed,delivery_minor:1};
 assert.equal(preferredGroceryPlan([line(1,max, max),line(2,1)],fixed,max,max),null);
 assert.equal(preferredGroceryPlan([line(1,max,max)],terms,max,max),null);
 assert.equal(preferredGroceryPlan([line(1,1,max),line(2,1)],fixed,max,max),null);
 assert.equal(preferredGroceryPlan([line(1,1,max)],terms,max,max),null);
 const result=preferredGroceryPlan([line(1,1,max-1),line(2,1,2)],terms,max,max);
 assert.deepEqual(result?.positions,[2]);
 assert.equal(result?.quote.total_minor,4);
});

test('considers all twelve positions and rejects a larger list',()=>{
 const lines=Array.from({length:12},(_,i)=>line(i,1,2));
 assert.deepEqual(preferredGroceryPlan(lines,fixed,24,12)?.positions,[1,2,3,4,5,6,7,8,9,10,11,12]);
 assert.equal(preferredGroceryPlan([...lines,line(12,1)],fixed,25,12),null);
});
