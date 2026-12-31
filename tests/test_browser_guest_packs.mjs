import assert from 'node:assert/strict';
import test from 'node:test';
import {validatePageResult} from '../extensions/resicart-browser-mcp/browser-observations.mjs';
import {pricePerBaseMinor} from '../extensions/resicart-browser-mcp/observations.mjs';

const urls={
 magnit:'https://magnit.ru/product/1000143306-moloko',
 lenta:'https://lenta.com/product/moloko-012345/',
 auchan:'https://auchan.ru/product/moloko-bezlakt-3-2-1l-mol-mir/',
 metro:'https://online.metro-cc.ru/products/moloko-parmalat-500ml',
 vkusvill:'https://vkusvill.ru/goods/moloko-2-36296/',
 ozon:'https://www.ozon.ru/product/fixture-123/'
};
const visible=text=>({text,source:'visible_dom'});
const structured=text=>({text,source:'json_ld'});
function card(store,name,price_text='99,99 ₽',fields={}){
 const url=urls[store];
 const row={url,name,price_text,price_source:'visible_dom',price_candidates:[visible(price_text)],...fields};
 return validatePageResult(store,{page_url:url,items:[row]},url,1).items[0];
}
const owns=(row,key)=>Object.hasOwn(row,key);

test('guest grocery cards use the title denomination, not a price or product ID',()=>{
 assert.equal(card('vkusvill','Вода 500 мл (×6)').pack,undefined);
 for(const [store,name,unit,amount,price] of [
  ['magnit','Молоко пастеризованное 2,5%, 1,4л','ml',1400,7142],
  ['lenta','Хлопья 1.25 кг','g',1250,7999],
  ['auchan','Мёд 400 граммов','g',400,24998],
  ['metro','Кефир 500 МЛ','ml',500,19998],
  ['vkusvill','Молоко 3,2%, 1 л, 1 л','ml',1000,9999]
 ]){
  const row=card(store,name);
  assert.deepEqual(row.pack,{unit,amount},name);
  assert.equal(row.price_per_base_minor,price,name);
  assert.equal(row.price_verified,false);
  assert.equal(row.variant_verified,false);
  assert.equal(row.stock_verified,false);
 }
 const nonGrocery=card('ozon','Молоко 500 мл');
 assert.equal(owns(nonGrocery,'pack'),false);
 assert.equal(owns(nonGrocery,'price_per_base_minor'),false);
});

test('nutrition statements do not establish the weight of a pack',()=>{
 for(const name of ['Йогурт, 20 г белка','Батончик 15 г протеина','Пудинг, белки: 12 г','Йогурт 5 г жира']){
  assert.equal(card('vkusvill',name).pack,undefined,name);
 }
});

test('decimal, abbreviated, full and grouped labels convert to whole grams or millilitres',()=>{
 for(const [name,unit,amount] of [
  ['Сахар 1 000 гр.','g',1000],['Сыр 0,075 килограмма','g',75],
  ['Вода 1.125 литра','ml',1125],['Сок 0,0500л','ml',50],
  ['Специи 5,0 г','g',5],['Сироп 33.000 мл','ml',33],
  ['Вода (250 миллилитров)','ml',250],['Кефир 0.95 L','ml',950],
  ['Сок .5 л','ml',500],
  ['Сок 1 л, 1000 мл','ml',1000]
 ])assert.deepEqual(card('magnit',name).pack,{unit,amount},name);
});

test('explicit multipacks use the whole homogeneous pack as the price denominator',()=>{
 for(const [name,unit,amount,price] of [
  ['Вода 6×0,5 л','ml',3000,4000],['Вода 6 бутылок по 500мл','ml',3000,4000],
  ['Творог 100 г x 4 шт.','g',400,30000],['Йогурт 4х100г','g',400,30000],
  ['Сок 200мл*6','ml',1200,10000],['Чай 6 шт. по 50 г','g',300,40000],
  ['Специи 4×0,5 г','g',2,6000000]
 ]){
  const row=card('magnit',name,'120 ₽');
  assert.deepEqual(row.pack,{unit,amount},name);
  assert.equal(row.price_per_base_minor,price,name);
 }
});

test('variable weights, alternatives, unclear per-piece amounts and inexact packs are omitted',()=>{
 for(const name of [
  'Сыр 400–500 г','Сыр от 400 до 500 г','Сыр 400 г — 500','Сыр примерно (500 г)',
  'Яблоки, 500 г (примерно)','Сыр 500 г, приблизительно','Груши 1 кг (ориентировочно)',
  'Сыр -500 г','Сыр 500 г 600 г','Сыр 500 г, 600 г','Сыр 500 г / 500 г',
  'Сыр 500/600 г','Сыр 500 г, 600','Сыр 400 или 500 г','Сыр 500 г + 100 г',
  'Соус 200 мл, 180 г','Вода 1 л или 1 л','Молоко в ассортименте 500 мл',
  'Фрукты весовые 500 г','Фрукты на развес 1 кг','Сыр 500 г/шт',
  'Йогурт 6 шт., 100 г','Печенье 100 г, 6 шт.','Чай по 100 г',
  'Печенье 2+1×100 г','Печенье 2×3×100 г','Печенье 6 × (100 г)',
  'Печенье 100 г × 2,5','Черника 0 г','Трюфель 0,0001 кг','Специи 0.5 г',
  'Специи 3×0,5 г','Чай 1 25 г','Сыр 10000000000000000 г','Огурцы 500 граммовый','Яйца 10 шт.'
 ]){
  const row=card('magnit',name);
  assert.equal(owns(row,'pack'),false,name);
  assert.equal(owns(row,'price_per_base_minor'),false,name);
 }
});

test('normalization requires the ordinary visible price for the consumer pack',()=>{
 for(const label of ['123 ₽ С Картой №1','123 ₽ за 100 г','123 ₽/кг','123 ₽ / шт','от 123 ₽',
  '123–129 ₽','123 ₽ по промокоду','123 ₽ по подписке','0 ₽','123','123.999 ₽']){
  const row=card('lenta','Каша 320 г',label);
  assert.deepEqual(row.pack,{unit:'g',amount:320},label);
  assert.equal(owns(row,'price_per_base_minor'),false,label);
 }
 for(const fields of [
  {price_source:'json_ld',price_candidates:[structured('99.99 RUB')]},
  {price_candidates:[visible('100 ₽')]},{price_candidates:[visible('99,99 ₽'),visible('101 ₽')]},
  {price_candidates:[visible('99,99 ₽'),visible('от 88 ₽')]},{price_candidates:[]},
  {price_source:null}
 ])assert.equal(owns(card('magnit','Каша 320 г','99,99 ₽',fields),'price_per_base_minor'),false);
 const row=card('magnit','Каша 320 г','1 009,95 ₽',{price_candidates:[visible('1 009,95 ₽'),structured('18 RUB')]});
 assert.equal(row.price_per_base_minor,315609);
 const forged=card('magnit','Каша','99 ₽',{pack:{unit:'g',amount:500},price_per_base_minor:19800});
 assert.equal(owns(forged,'pack'),false);
 assert.equal(owns(forged,'price_per_base_minor'),false);
});

test('variant IDs bind only explicit sources and normalized pack evidence never comes from an unbound title',()=>{
 const selected_variant={id:'123',label:'200 мл',size:'200 мл',color:null,source:'visible_dom'};
 for(const binding of [{},{price_variant_id:'124',image_variant_id:'124'},{price_variant_id:'123',image_variant_id:'123'}]){
  const grocery=card('magnit','Сироп 100 мл','99 ₽',{selected_variant,...binding,image_urls:['https://example.org/no.jpg']});
  assert.equal(owns(grocery,'pack'),false);
  assert.equal(owns(grocery,'price_per_base_minor'),false);
  assert.equal(grocery.price_variant_id,binding.price_variant_id==='123'?'123':null);
  assert.equal(grocery.image_variant_id,null);
 }
 const image_url='https://ir.ozone.ru/item.jpg';
 const fields={selected_variant,image_urls:[image_url]};
 const unbound=card('ozon','Сироп 100 мл','99 ₽',fields);
 assert.equal(unbound.price_variant_id,null);
 assert.equal(unbound.image_variant_id,null);
 assert.deepEqual(unbound.image_urls,[image_url]);
 const both={...fields,price_variant_id:'123',image_variant_id:'123'};
 assert.equal(card('ozon','Сироп 100 мл','99 ₽',both).price_variant_id,'123');
 assert.equal(card('ozon','Сироп 100 мл','99 ₽',both).image_variant_id,'123');
 assert.equal(card('ozon','Сироп 100 мл','99 ₽',{...both,price_source:'json_ld'}).price_variant_id,null);
});

test('normalized minor units round half up exactly and reject invalid inputs or overflow',()=>{
 assert.equal(pricePerBaseMinor(1,{unit:'g',amount:400}),3);
 assert.equal(pricePerBaseMinor(1,{unit:'ml',amount:401}),2);
 assert.equal(pricePerBaseMinor(1,{unit:'ml',amount:399}),3);
 assert.equal(pricePerBaseMinor(0,{unit:'ml',amount:50}),0);
 assert.equal(pricePerBaseMinor(Number.MAX_SAFE_INTEGER,{unit:'g',amount:1000}),Number.MAX_SAFE_INTEGER);
 for(const [minor,pack] of [
  [1,null],[1,{unit:'kg',amount:10}],[1,{unit:'g',amount:0}],[1,{unit:'g',amount:1.5}],
  [-1,{unit:'g',amount:1}],[0.5,{unit:'g',amount:1}],[Number.MAX_SAFE_INTEGER,{unit:'g',amount:1}]
 ])assert.equal(pricePerBaseMinor(minor,pack),null);
});
