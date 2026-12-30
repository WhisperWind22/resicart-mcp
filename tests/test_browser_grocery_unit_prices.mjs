import assert from 'node:assert/strict';
import test from 'node:test';
import {validatePageResult} from '../extensions/resicart-browser-mcp/browser-observations.mjs';

const storefronts=[
 ['samokat','https://samokat.ru/product/fixture'],
 ['lavka','https://lavka.yandex.ru/good/fixture'],
 ['lavka','https://lavka.yandex.ru/supermarket/good/fixture'],
];
const visible=text=>({text,source:'visible_dom'});
const structured=text=>({text,source:'json_ld'});
function card([store,url],name,price_text='99,99 ₽',fields={}){
 const row={url,name,price_text,price_source:'visible_dom',price_candidates:[visible(price_text)],...fields};
 return validatePageResult(store,{page_url:url,items:[row]},url,1).items[0];
}

for(const storefront of storefronts){
 const [,url]=storefront;
 test(`${url}: ordinary pack price normalizes to kopecks per kg or litre`,()=>{
  for(const [name,unit,amount,rate] of [
   ['Хлопья, 400 г','g',400,24998],
   ['Молоко 3,2%, 0,75 л','ml',750,13332],
   ['Вода 6×500 мл','ml',3000,3333],
  ]){
   const item=card(storefront,name);
   assert.deepEqual(item.pack,{unit,amount},name);
   assert.equal(item.price_per_base_minor,rate,name);
   assert.equal(item.price_verified,false);
   assert.equal(item.stock_verified,false);
  }
 });

 test(`${url}: ambiguous or absent title evidence never becomes a pack price`,()=>{
  for(const name of [
   'Сыр 400–500 г','Сыр весовой 400 г','Сок 500 мл или 1 л',
   'Соус 200 мл, 180 г','Йогурт 6 шт., 100 г','Яйца 10 шт.',
   'Мука 16 oz','Молоко',
  ]){
   const item=card(storefront,name,'99 ₽',{pack:{unit:'g',amount:500},price_per_base_minor:19800});
   assert.equal(Object.hasOwn(item,'pack'),false,name);
   assert.equal(Object.hasOwn(item,'price_per_base_minor'),false,name);
  }
  for(const variant of [
   {selected_variant:{id:'size',label:'900 г',size:'900 г',color:null,source:'visible_dom'},price_variant_id:'size'},
   {price_variant_id:'size'},{image_variant_id:'size'},
  ]){
   const item=card(storefront,'Хлопья 400 г','99 ₽',variant);
   assert.equal(Object.hasOwn(item,'pack'),false);
   assert.equal(Object.hasOwn(item,'price_per_base_minor'),false);
  }
 });

 test(`${url}: pack evidence survives even when no ordinary price can be selected`,()=>{
  for(const [caption,fields] of [
   ['99 ₽ за 100 г',{}],['99 ₽/кг',{}],['99 ₽ по промокоду',{}],['99 ₽ по подписке',{}],
   ['от 99 ₽',{}],['99–109 ₽',{}],['0 ₽',{}],[null,{}],
   ['99 RUB',{price_source:'json_ld',price_candidates:[structured('99 RUB')]}],
   ['99 ₽',{price_candidates:[]}],['99 ₽',{price_candidates:[visible('109 ₽')]}],
   ['99 ₽',{price_candidates:[visible('99 ₽'),visible('109 ₽')]}],
  ]){
   const item=card(storefront,'Хлопья 400 г',caption,fields);
   assert.deepEqual(item.pack,{unit:'g',amount:400},caption);
   assert.equal(Object.hasOwn(item,'price_per_base_minor'),false,caption);
  }
 });
}
