import assert from 'node:assert/strict';
import test from 'node:test';
import {chooseGrocery} from '../extensions/resicart-browser-mcp/grocery-choice.mjs';

const need=(amount,unit='ml')=>({amount,unit});
const sku=(id,price_minor,amount,extra={})=>({
 url:`https://shop.example/products/${id}`,brand:null,pack:amount===null?null:need(amount),price_minor,status:'eligible',...extra
});
const choice=({url},quantity,goods_minor,excess)=>({url,quantity,goods_minor,excess});
const none={cheapest:null,preferred:null,premium_minor:null,reason:'no_rankable_candidate'};

test('two litres take three 930 ml packs; list the preferred premium separately',()=>{
 const small=sku('small',7000,930,{brand:'  Молоко ‑  Ферма '});
 const large=sku('large',20000,2000);
 assert.deepEqual(chooseGrocery(need(2000),[small,large],['молоко - ферма']),{
  cheapest:choice(large,1,20000,0),preferred:choice(small,3,21000,790),premium_minor:1000,reason:null
 });
});

test('preferred choice is the cheapest rankable exact brand, never an excluded or unpriced SKU',()=>{
 const preferred=sku('preferred',60,1000,{brand:'Ферма'});
 const plain=sku('plain',50,1000,{brand:'Ферма плюс'});
 const cheaper=[sku('missing-price',null,1000,{brand:'Ферма'}),
  sku('missing-pack',1,null,{brand:'Ферма'}),sku('grams',1,1000,{brand:'Ферма',pack:need(1000,'g')}),
  ...['incompatible','unverified','conflict'].map(status=>sku(status,1,1000,{brand:'Ферма',status}))];
 assert.deepEqual(chooseGrocery(need(1000),[...cheaper,plain,sku('earlier-brand',80,1000,{brand:'Другая'}),preferred],['Другая','Ферма']),{
  cheapest:choice(plain,1,50,0),preferred:choice(preferred,1,60,0),premium_minor:10,reason:null
 });
 assert.deepEqual(chooseGrocery(need(1000),[...cheaper,plain],['Ферма']),{
  cheapest:choice(plain,1,50,0),preferred:null,premium_minor:null,reason:'no_preferred_brand_match'
 });
 assert.deepEqual(chooseGrocery(need(1000),cheaper,['Ферма']),none);
});

test('cost ties use excess then input order in both rankings, with no preferred premium',()=>{
 const excess=sku('excess',200,700,{brand:'Ферма'});
 const earlier=sku('earlier',400,1000,{brand:'Ферма'});
 const later=sku('later',200,500,{brand:'Ферма'});
 assert.deepEqual(chooseGrocery(need(1000),[excess,earlier,later],['Ферма']),{
  cheapest:choice(earlier,1,400,0),preferred:choice(earlier,1,400,0),premium_minor:0,reason:null
 });
});

test('never combine different SKUs on one line even if a mix costs less',()=>{
 const large=sku('large',40,null,{pack:need(60,'g')});
 const small=sku('small',30,null,{pack:need(40,'g')});
 assert.deepEqual(chooseGrocery(need(100,'g'),[small,large]),{
  cheapest:choice(large,2,80,20),preferred:null,premium_minor:null,reason:null
 });
});

test('piece requests count whole packs even without weight or volume; 99 packs is the limit',()=>{
 const unknown=sku('unknown',7,null);
 const known=sku('known',8,1000);
 const max=sku('max',2,100);
 const tooMany=sku('too-many',1,99);
 assert.deepEqual(chooseGrocery(need(99,'pcs'),[unknown,known]),{
  cheapest:choice(unknown,99,693,0),preferred:null,premium_minor:null,reason:null
 });
 assert.deepEqual(chooseGrocery(need(100,'pcs'),[unknown]),none);
 assert.deepEqual(chooseGrocery(need(9900),[tooMany,max]),{
  cheapest:choice(max,99,198,0),preferred:null,premium_minor:null,reason:null
 });
});

test('unsafe input integers, subtotals and covered amounts cannot rank',()=>{
 const limit=Number.MAX_SAFE_INTEGER;
 const bad=[sku('price-input',limit+1,limit),sku('pack-input',1,limit+1),
  sku('subtotal',limit,1),sku('covered',1,Math.floor(limit/2))];
 const safe=sku('safe',limit,limit);
 assert.deepEqual(chooseGrocery(need(limit),[...bad,safe]),{
  cheapest:choice(safe,1,limit,0),preferred:null,premium_minor:null,reason:null
 });
 assert.deepEqual(chooseGrocery(need(limit),bad),none);
 assert.deepEqual(chooseGrocery(need(limit+1),[safe]),none);
 assert.deepEqual(chooseGrocery(need(2),[sku('subtotal-only',limit,1)]),none);
});
