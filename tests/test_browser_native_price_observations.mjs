import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';

const products={
 ozon:'https://www.ozon.ru/product/fixture-123/',
 wildberries:'https://www.wildberries.ru/catalog/123/detail.aspx',
 yandex_market:'https://market.yandex.ru/card/fixture-123/123'
};
function observedProduct(store,candidates,fields={}){
 const url=products[store];
 const row={url,name:'Fixture product',price_text:candidates[0]?.text,price_source:candidates[0]?.source,
  price_candidates:candidates,...fields};
 return validatePageResult(store,{page_url:url,items:[row]},url,1).items[0];
}
const visible=text=>({text,source:'visible_dom'});
const structured=text=>({text,source:'json_ld'});

test('Ozon card conditions and a different JSON-LD amount remain distinct observations',()=>{
 const candidates=[visible('1\u202f000,50 ₽ С картой 1\u00a0200 ₽ без карты'),structured('850 RUB')];
 const result=observedProduct('ozon',candidates);
 assert.equal(result.price_text,candidates[0].text);
 assert.equal(result.price_source,'visible_dom');
 assert.deepEqual(result.price_candidates,candidates);
 assert.deepEqual(result.prices,[
  {amount:1000.5,currency:'RUB',kind:'store_card',condition_text:'С картой',unit:null,source:'visible_dom'},
  {amount:1200,currency:'RUB',kind:'regular',condition_text:'без карты',unit:null,source:'visible_dom'},
  {amount:850,currency:'RUB',kind:'unknown',condition_text:null,unit:null,source:'json_ld'}
 ]);
});

test('WB wallet wording is kept with its amount',()=>{
 assert.deepEqual(observedProduct('wildberries',[visible('709 ₽ с WB\u00a0Кошельком')]).prices,[
  {amount:709,currency:'RUB',kind:'wallet',condition_text:'с WB\u00a0Кошельком',unit:null,source:'visible_dom'}
 ]);
});

test('Market Yandex Pay amount remains conditional',()=>{
 assert.deepEqual(observedProduct('yandex_market',[visible('1 210 ₽ с Яндекс Пэй'),visible('2 144 ₽')]).prices,[
  {amount:1210,currency:'RUB',kind:'wallet',condition_text:'с Яндекс Пэй',unit:null,source:'visible_dom'},
  {amount:2144,currency:'RUB',kind:'unknown',condition_text:null,unit:null,source:'visible_dom'}
 ]);
});

test('explicit units, promo and installment conditions do not imply a full price',()=>{
 assert.deepEqual(observedProduct('ozon',[
  visible('24 ₽ / шт'),visible('999 ₽ по промокоду'),visible('299 ₽ в рассрочку')
 ]).prices,[
  {amount:24,currency:'RUB',kind:'unit',condition_text:'/ шт',unit:'шт',source:'visible_dom'},
  {amount:999,currency:'RUB',kind:'promo',condition_text:'по промокоду',unit:null,source:'visible_dom'},
  {amount:299,currency:'RUB',kind:'installment',condition_text:'в рассрочку',unit:null,source:'visible_dom'}
 ]);
});

test('branded payment labels and compact unit prices retain their conditions',()=>{
 const prices=observedProduct('ozon',[
  visible('1 009,95 ₽ с Ozon Картой 1 100 ₽ без Ozon карты'),
  visible('389 ₽/кг'),visible('62 ₽ за 100 г'),visible('299 ₽/мес в рассрочку'),
  visible('299 ₽/мес')
 ]).prices;
 assert.deepEqual(prices.map(p=>[p.amount,p.kind,p.unit]),[
  [1009.95,'store_card',null],[1100,'regular',null],
  [389,'unit','кг'],[62,'unit','100 г'],[299,'installment',null],[null,'unknown',null]
 ]);
});

test('subscription amounts require an explicit complete payment condition',()=>{
 const hints=['159 ₽ по подписке','159 ₽ с подпиской','от 159 ₽ по подписке','159 ₽ не по подписке','159 ₽ с подпиской только в первый месяц'];
 const prices=observedProduct('ozon',hints.map(visible)).prices;
 assert.deepEqual(prices.map(p=>[p.amount,p.kind]),[
  [159,'subscription'],[159,'subscription'],[null,'unknown'],[null,'unknown'],[null,'unknown']
 ]);
});

test('a numeric zero is observable, while missing or unlabelled candidates yield no structured price',()=>{
 assert.deepEqual(observedProduct('ozon',[visible('0 ₽'),structured('2.50')]).prices,[
  {amount:0,currency:'RUB',kind:'unknown',condition_text:null,unit:null,source:'visible_dom'},
  {amount:2.5,currency:null,kind:'unknown',condition_text:null,unit:null,source:'json_ld'}
 ]);
 assert.deepEqual(observedProduct('ozon',[],{price_text:'99 ₽'}).prices,[]);
});

test('a JSON-LD amount carries only an explicit supported currency code',()=>{
 assert.deepEqual(observedProduct('ozon',[structured('2.50 USD'),structured('50 FOO')]).prices,[
  {amount:2.5,currency:'USD',kind:'unknown',condition_text:null,unit:null,source:'json_ld'},
  {amount:50,currency:null,kind:'unknown',condition_text:null,unit:null,source:'json_ld'}
 ]);
});

test('JSON serialization cannot silently round a large monetary observation to another decimal',()=>{
 const candidate=structured('80000000000000.09 USD'),result=observedProduct('ozon',[candidate]);
 assert.equal(result.prices[0].amount,null);assert.deepEqual(result.price_candidates,[candidate]);
 const ordinary=observedProduct('ozon',[structured('8000.09 USD'),structured('0.00 RUB'),visible('20,99 ₽')]);
 assert.deepEqual(JSON.parse(JSON.stringify(ordinary.prices)).map(p=>p.amount),[8000.09,0,20.99]);
});

test('ambiguous candidates never yield a single amount by substring or source priority',()=>{
 for(const candidate of [
  visible('999 ₽ 1 199 ₽'),visible('999 ₽ с картой 1 199 ₽ с картой'),visible('999–1 199 ₽'),
  visible('от 299 ₽ в месяц'),visible('999 ₽ с картой только при покупке двух товаров'),
  visible('12 34 ₽'),visible('999.009 ₽'),visible('9999999999999999999999 ₽'),
  structured('999 ₽ с картой')
 ]){
  assert.deepEqual(observedProduct('ozon',[candidate]).prices,[
   {amount:null,currency:null,kind:'unknown',condition_text:null,unit:null,source:candidate.source}
  ],candidate.text);
 }
});

test('derived observations ignore unknown sources, oversized candidates and page-supplied price objects',()=>{
 const result=observedProduct('ozon',[
  {source:'untrusted',text:'1 ₽'},visible('2 ₽ '+'x'.repeat(180)),
  {...visible('3 ₽'),kind:'regular',amount:5,currency:'USD'}
 ],{prices:[{amount:1,kind:'regular'}],available:true,price_verified:true,variant_verified:true,stock_verified:true});
 assert.deepEqual(result.price_candidates,[visible('3 ₽')]);
 assert.deepEqual(result.prices,[
  {amount:3,currency:'RUB',kind:'unknown',condition_text:null,unit:null,source:'visible_dom'}
 ]);
 assert.equal(result.available,null);
 assert.equal(result.price_verified,false);
 assert.equal(result.variant_verified,false);
 assert.equal(result.stock_verified,false);
});
