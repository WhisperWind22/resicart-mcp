import test from 'node:test';
import assert from 'node:assert/strict';
import {supplementalResult} from '../extensions/resicart-browser-mcp/observations.mjs';

const url='https://lavka.yandex.ru/';
const rawTerms=(extra={})=>({source:'lavka_delivery_conditions_modal',title_text:'Условия доставки',
 options:[{method_text:'Быстрее',when_text:'7–30 мин',cost_text:'от 239 ₽'},
  {method_text:'Подождать',when_text:'до 130 мин',cost_text:'0 ₽ при заказе от 700 ₽'}],
 tariffs:[{order_total_text:'0 ₽',delivery_cost_text:'Доставка 239 ₽'},
  {order_total_text:'1 100 ₽',delivery_cost_text:'Доставка 119 ₽'},
  {order_total_text:'3 000 ₽',delivery_cost_text:'Бесплатная доставка'}],...extra});
const raw=(terms,extra={})=>({page_url:url,delivery:{label:'Fixture street 1',selection_state:'unknown',terms,...extra}});
const read=(r=raw(rawTerms()),store='lavka',expected=url)=>supplementalResult(store,r,expected,'delivery',1);

test('Lavka delivery terms retain bounded native option and tariff captions at storefront-order scope',()=>{
 const result=read(),terms=result.delivery.terms,original=rawTerms();
 assert.equal(terms.status,'observed');assert.equal(terms.scope,'storefront_order');assert.equal(terms.source,'visible_dom');assert.equal(terms.title_text,original.title_text);
 assert.deepEqual(terms.options,original.options);assert.deepEqual(terms.tariffs,original.tariffs);
 assert.equal(terms.available,null);assert.equal(terms.complete,false);assert.equal(terms.address_verified,false);assert.equal(terms.stock_verified,false);assert.equal(terms.selection_verified,false);
 assert.equal(result.delivery.fulfillment_mode,'unknown');assert.equal(result.delivery.selection_evidence,null);
 assert.equal(result.delivery.selection_state,'unknown');assert.equal(result.selection_verified,false);assert.equal(result.page_address_verified,false);
 assert.equal(result.mode,'unverified');assert.equal(result.scope,'visible_label_only');
});
test('delivery terms do not convert zero, lower-bound fees or waiting captions into checkout promises',()=>{
 const terms=read(raw(rawTerms({available:true,complete:true,address_verified:true,stock_verified:true,selection_verified:true,
  options:[{method_text:'Fixture option',when_text:'От 1 часа',cost_text:'0 ₽ при заказе от 700 ₽',selected:true,cost_rub:0,available:true}],
  tariffs:[{order_total_text:'От 700 ₽',delivery_cost_text:'Без доплаты при выполнении условий',free_shipping:true}]}),
  {selection_state:'selected',fulfillment_mode:'courier',selection_evidence:{address:'Injected'},selection_verified:true,address_verified:true})).delivery.terms;
 assert.deepEqual(terms.options,[{method_text:'Fixture option',when_text:'От 1 часа',cost_text:'0 ₽ при заказе от 700 ₽',selected:true}]);
 assert.deepEqual(terms.tariffs,[{order_total_text:'От 700 ₽',delivery_cost_text:'Без доплаты при выполнении условий'}]);
 assert.equal(terms.available,null);assert.equal(terms.complete,false);assert.equal(terms.address_verified,false);assert.equal(terms.stock_verified,false);assert.equal(terms.selection_verified,false);
});
test('unobserved delivery terms remain null without erasing the valid header',()=>{
 for(const terms of [undefined,null]){
  const result=read(raw(terms));assert.equal(result.delivery.terms,null);assert.equal(result.delivery.label,'Fixture street 1');
  assert.equal(result.delivery.fulfillment_mode,'unknown');assert.equal(result.delivery.selection_evidence,null);
 }
 assert.equal(read(raw(undefined,{selection_state:'not_selected'})).delivery.selection_state,'not_selected');
});
test('Lavka terms cannot cross store boundaries or borrow a non-native source',()=>{
 for(const store of ['ozon','ozon_fresh','wildberries','lamoda','aliexpress']){
  const expected='https://www.ozon.ru/search/?text=fixture';
  const result=read({...raw(),page_url:expected,fresh_channel_verified:true},store,expected);assert.equal(result.delivery.terms,null,store);
 }
 for(const source of [undefined,'visible_dom','json_ld','foreign_modal'])assert.equal(read(raw(rawTerms({source}))).delivery.terms,null);
});
test('malformed or oversized terms are discarded as one block rather than silently truncated',()=>{
 const option=rawTerms().options[0],tariff=rawTerms().tariffs[0];
 const cases=[{},[],42,rawTerms({title_text:''}),rawTerms({title_text:'  '}),rawTerms({title_text:'x'.repeat(301)}),rawTerms({title_text:'bad\u0000caption'}),rawTerms({title_text:'\ud800'}),
  rawTerms({options:[]}),rawTerms({options:Array(9).fill(option)}),rawTerms({options:Array(1)}),rawTerms({options:'not-an-array'}),rawTerms({options:[null]}),
  rawTerms({options:[{...option,method_text:''}]}),rawTerms({options:[{...option,when_text:undefined}]}),rawTerms({options:[{...option,cost_text:0}]}),
  rawTerms({options:[{...option,cost_text:'x'.repeat(301)}]}),rawTerms({options:[{...option,when_text:'bad\ncaption'}]}),
  rawTerms({tariffs:undefined}),rawTerms({tariffs:Array(9).fill(tariff)}),rawTerms({tariffs:Array(1)}),rawTerms({tariffs:[null]}),
  rawTerms({tariffs:[{...tariff,order_total_text:''}]}),rawTerms({tariffs:[{...tariff,delivery_cost_text:{text:'private'}}]})];
 for(const terms of cases){const result=read(raw(terms));assert.equal(result.delivery.terms,null);assert.equal(result.delivery.label,'Fixture street 1');}
});
test('valid maximum bounds and no observed tariff rows remain partial rather than inventing a tariff',()=>{
 const term=rawTerms(),result=read(raw(rawTerms({title_text:'x'.repeat(300),options:Array(8).fill(term.options[0]),tariffs:Array(8).fill(term.tariffs[0])}))).delivery.terms;
 assert.equal(result.title_text.length,300);assert.equal(result.options.length,8);assert.equal(result.tariffs.length,8);
 const empty=read(raw(rawTerms({tariffs:[]}))).delivery.terms;assert.deepEqual(empty.tariffs,[]);assert.equal(empty.complete,false);
});
test('delivery terms cannot bypass the document and Fresh channel guards',()=>{
 assert.throws(()=>read({...raw(),page_url:'https://lavka.yandex.ru/good/foreign'}),/PAGE_CHANGED/);
 assert.throws(()=>read(raw(),'ozon_fresh'),/FRESH_CHANNEL_UNVERIFIED/);
 assert.throws(()=>read(raw(rawTerms(),{label:null})),/DELIVERY_NOT_OBSERVED/);
});
