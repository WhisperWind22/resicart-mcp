import test from 'node:test';
import assert from 'node:assert/strict';
import {groceryPreview} from '../extensions/resicart-browser-mcp/grocery-preview.mjs';
import {selectGroceryList} from '../extensions/resicart-browser-mcp/market-search.mjs';
import {chooseGrocery} from '../extensions/resicart-browser-mcp/grocery-choice.mjs';

const store='vkusvill';
const url=id=>`https://vkusvill.ru/goods/${id}.html`;
const milk={amount:2000,unit:'ml'},eggs={amount:11,unit:'pieces'};
const bread={amount:2,unit:'pcs'},apples={amount:500,unit:'g'};
const [large,small,ten,six,loaf,fruit]=['milk-101','milk-102','eggs-103','eggs-104','bread-105','apples-106'].map(url);

async function selection(){
 const groceryOffers=new Map();
 function offer(url,name,price,brand,pack){
  groceryOffers.set(`${store}|${url}`,{name,brand,pack,price_text:price===null?null:`${price} ₽`,prices:price===null?[]:[
   {amount:price,currency:'RUB',kind:'regular',source:'visible_dom'}
  ]});
 }
 offer(large,'Молоко 1 л',105,'Гамма',{amount:1000,unit:'ml'});
 offer(small,'Молоко 930 мл',89,'Альфа',{amount:930,unit:'ml'});
 offer(ten,'Яйца куриные С1 10 шт.',110,'Гамма');
 offer(six,'Яйца куриные С1 6 шт.',60,'Гамма');
 offer(loaf,'Хлеб ржаной 400 г',42,'Гамма',{amount:400,unit:'g'});
 offer(fruit,'Яблоки 500 г',null,'Гамма',{amount:500,unit:'g'});
 return selectGroceryList({permitted:async()=>{},resolveProduct:(_,url)=>url,groceryOffers,deliveryHints:new Map()},{store,groups:[
  {lines:[{need:milk,urls:[small,large],preferred_brands:['Альфа']},{need:eggs,urls:[ten,six],preferred_brands:['Альфа']}]},
  {lines:[{need:bread,urls:[loaf]},{need:apples,urls:[fruit]}]}
 ]});
}

const milkBase={position:1,group:1,line:1,name:'Молоко 1 л',url:large,quantity:2,goods_minor:21000,
 need:milk,excess:0,excess_value_minor:0,price_text:'105 ₽'};
const milkUpgrade={position:1,group:1,line:1,name:'Молоко 930 мл',url:small,quantity:3,goods_minor:26700,
 need:milk,excess:790,excess_value_minor:7560,price_text:'89 ₽'};
const eggLine={position:2,group:1,line:2,name:'Яйца куриные С1 6 шт.',url:six,quantity:2,goods_minor:12000,
 need:eggs,excess:1,excess_value_minor:1000,price_text:'60 ₽'};
const breadLine={position:3,group:2,line:1,name:'Хлеб ржаной 400 г',url:loaf,quantity:2,goods_minor:8400,
 need:bread,excess:0,excess_value_minor:0,price_text:'42 ₽'};
const fruitIssue={position:4,group:2,line:2,need:apples,issue:'no_rankable_candidate'};

test('previews a partial order with measured packs, counted eggs and whole packages',async()=>{
 const {lines}=await selection();
 assert.deepEqual(groceryPreview(lines,[1,2,3,4]),[milkBase,eggLine,breadLine,fruitIssue]);
});

test('previews a suborder in supplied order and applies only explicit, available upgrades',async()=>{
 const {lines}=await selection();
 const before=structuredClone(lines);
 assert.deepEqual(groceryPreview(lines,[3,1],[1,2]),[breadLine,milkUpgrade]);
 assert.deepEqual(groceryPreview(lines,[1,2],[2]),[
  milkBase,{position:2,group:1,line:2,need:eggs,issue:'no_preferred_brand_match'}
 ]);
 assert.deepEqual(groceryPreview(lines,[]),[]);
 assert.deepEqual(lines,before);
});

test('rounds exact excess ratios at the half-kopeck boundary without overflowing',()=>{
 const need={amount:5,unit:'g'};
 const lines=[Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER-1].map((price_minor,i)=>{
  const candidates=[{url:url(`test-${i+1}`),name:'Пробная фасовка 10 г',price_text:'Цена витрины',
   status:'eligible',pack:{amount:10,unit:'g'},price_minor}];
  return {group:1,line:i+1,need,candidates,...chooseGrocery(need,candidates)};
 });
 assert.deepEqual(groceryPreview(lines,[1,2]).map(line=>line.excess_value_minor),[4503599627370496,4503599627370495]);
});
