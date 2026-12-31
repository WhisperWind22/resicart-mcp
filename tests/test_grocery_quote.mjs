import test from 'node:test';
import assert from 'node:assert/strict';
import {lavkaDeliveryScenarios,parseLavkaTerms,quoteGrocery,validGroceryTerms} from '../extensions/resicart-browser-mcp/grocery-quote.mjs';
import {supplementalResult} from '../extensions/resicart-browser-mcp/observations.mjs';

const fixed={minimum_minor:500,fees_minor:20,delivery_minor:80};
const tier=(from_minor,delivery_minor)=>({from_minor,delivery_minor});

test('quote uses goods-only inclusive thresholds and preserves explicit zeros',()=>{
 const terms={minimum_minor:0,fees_minor:0,tariffs:[tier(0,12900),tier(100000,10900),tier(200000,0)]};
 for(const [goods_minor,delivery_minor] of [[0,12900],[99999,12900],[100000,10900],[199999,10900],[200000,0],[200001,0]]){
  assert.deepEqual(quoteGrocery(goods_minor,terms),{goods_minor,minimum_minor:0,shortfall_minor:0,fees_minor:0,delivery_minor,total_minor:goods_minor+delivery_minor,issues:[]});
 }
 assert.equal(quoteGrocery(0,{minimum_minor:0,fees_minor:0,delivery_minor:0}).total_minor,0);
});

test('missing terms and goods preserve known fields but never produce a sortable total',()=>{
 assert.deepEqual(quoteGrocery(500),{goods_minor:500,minimum_minor:null,shortfall_minor:null,fees_minor:null,delivery_minor:null,total_minor:null,
  issues:['unknown_minimum','unknown_fees','unknown_delivery']});
 assert.deepEqual(quoteGrocery(null,fixed),{goods_minor:null,minimum_minor:500,shortfall_minor:null,fees_minor:20,delivery_minor:80,total_minor:null,issues:['unknown_goods']});
 assert.deepEqual(quoteGrocery(null,{minimum_minor:0,fees_minor:0,tariffs:[tier(0,0)]}).issues,['unknown_goods','unknown_delivery']);
 for(const [key,issue] of [['minimum_minor','unknown_minimum'],['fees_minor','unknown_fees'],['delivery_minor','unknown_delivery']]){
  const partial={...fixed};delete partial[key];
  assert.equal(quoteGrocery(500,partial).total_minor,null);
  assert.deepEqual(quoteGrocery(500,partial).issues,[issue]);
 }
 for(const tariffs of [[],[tier(501,0)]]){
  const quote=quoteGrocery(500,{minimum_minor:0,fees_minor:0,tariffs});
  assert.equal(quote.total_minor,null);
  assert.deepEqual(quote.issues,['unknown_delivery']);
 }
});

test('minimum is enforced before adding known fees or delivery',()=>{
 assert.deepEqual(quoteGrocery(499,fixed),{goods_minor:499,minimum_minor:500,shortfall_minor:1,fees_minor:20,delivery_minor:80,total_minor:null,issues:['below_minimum']});
 assert.equal(quoteGrocery(500,fixed).total_minor,600);
 assert.equal(quoteGrocery(501,fixed).total_minor,601);
});

test('unsafe goods and overflowing totals cannot become rankable',()=>{
 const max=Number.MAX_SAFE_INTEGER;
 assert.equal(quoteGrocery(max-100,fixed).total_minor,max);
 const overflow=quoteGrocery(max-99,fixed);
 assert.equal(overflow.total_minor,null);
 assert.deepEqual(overflow.issues,['total_overflow']);
 for(const value of [-1,'500',1.5,Infinity,max+1]){
  const quote=quoteGrocery(value,fixed);
  assert.equal(quote.goods_minor,null);
  assert.equal(quote.total_minor,null);
  assert.deepEqual(quote.issues,['invalid_goods']);
 }
});

test('terms validate partial input, bounds, exclusive delivery forms and a dense ascending grid',()=>{
 for(const terms of [undefined,{},fixed,{fees_minor:1_000_000_000},{tariffs:[]},{tariffs:Array.from({length:8},(_,i)=>tier(i,0))}])assert.equal(validGroceryTerms(terms),true);
 for(const terms of [null,[],{fee_minor:0},{fees_minor:undefined},{fees_minor:null},{fees_minor:1.2},{fees_minor:'0'},
  {minimum_minor:-1},{delivery_minor:1_000_000_001},{delivery_minor:0,tariffs:[]},{tariffs:{}},{tariffs:[null]},
  {tariffs:[{from_minor:0}]},{tariffs:[{...tier(0,0),extra:0}]},{tariffs:[tier(1,0),tier(0,0)]},{tariffs:[tier(0,0),tier(0,1)]},
  {tariffs:[tier(0,1_000_000_001)]},{tariffs:Array(1)},{tariffs:Array.from({length:9},(_,i)=>tier(i,0))}]){
  assert.equal(validGroceryTerms(terms),false);
  assert.equal(quoteGrocery(1000,terms).total_minor,null);
  assert.deepEqual(quoteGrocery(1000,terms).issues,['invalid_terms']);
 }
});

const url='https://lavka.yandex.ru/';
const option=cost_text=>({method_text:'Быстрее',when_text:'7–30 мин',cost_text});
const row=(order_total_text,delivery_cost_text)=>({order_total_text,delivery_cost_text});
const grid=[row('0 ₽','Доставка 239 ₽'),row('от 1\u202f100,50 ₽','Доставка: 119,05 руб.'),row('3\u00a0000 ₽','Бесплатная доставка')];
function observed(extra={},store='lavka'){
 const result=supplementalResult(store,{page_url:url,delivery:{label:'Fixture',terms:{source:'lavka_delivery_conditions_modal',
  title_text:'Условия доставки',options:[option('239 ₽')],tariffs:[],...extra}}},url,'delivery',1);
 return result.delivery.terms;
}

test('Lavka extracts only explicit amounts, exact decimal kopecks and whole tariff grids',()=>{
 const parsed=parseLavkaTerms(observed({minimum_order_text:'Минимальная сумма заказа — от 1 000,2 ₽',tariffs:grid}));
 assert.deepEqual(parsed,{minimum_minor:100020,tariffs:[tier(0,23900),tier(110050,11905),tier(300000,0)]});
 assert.equal(quoteGrocery(110050,parsed).total_minor,null);
 assert.equal(quoteGrocery(110050,{...parsed,fees_minor:0}).total_minor,121955);
 assert.deepEqual(parseLavkaTerms(observed({tariffs:[row('700 ₽','239 ₽')]})),{tariffs:[tier(70000,23900)]});
 assert.deepEqual(parseLavkaTerms(observed({options:[option('Бесплатно')]})),{delivery_minor:0});
 assert.deepEqual(parseLavkaTerms(observed({options:[option('10 000 000 ₽')]})),{delivery_minor:1_000_000_000});
 assert.deepEqual(parseLavkaTerms(observed({tariffs:[row('Минимальный заказ: 700 ₽','Доставка 239 ₽')]})),{minimum_minor:70000,tariffs:[tier(70000,23900)]});
});

test('Lavka neither borrows a tariff across options nor turns a lower bound into a fixed price',()=>{
 const options=[option('от 239 ₽'),{method_text:'Подождать',when_text:'до 130 мин',cost_text:'0 ₽ при заказе от 700 ₽'}];
 assert.deepEqual(parseLavkaTerms(observed({options,tariffs:grid})),{});
 assert.deepEqual(parseLavkaTerms(observed({options,minimum_order_text:'Минимальный заказ: 700 ₽',tariffs:grid})),{});
 assert.deepEqual(parseLavkaTerms(observed({options,tariffs:[row('Минимальный заказ: 900 ₽','Доставка 239 ₽')]})),{});
 assert.deepEqual(parseLavkaTerms(observed({options:[option('от 239 ₽')]})),{});
 assert.deepEqual(parseLavkaTerms(observed({options:[option('от 0 ₽')],tariffs:grid})),{tariffs:[tier(0,23900),tier(110050,11905),tier(300000,0)]});
 assert.deepEqual(parseLavkaTerms(observed({options:[option('239 ₽ при подписке')],tariffs:grid})),{});
 assert.deepEqual(parseLavkaTerms(observed({options:[option('9 ₽')],tariffs:grid})),{});
 assert.deepEqual(parseLavkaTerms(observed({options:[{...option('0 ₽'),fulfillment_mode:'pickup'}]})),{});
 assert.deepEqual(parseLavkaTerms(null),{});
 assert.deepEqual(parseLavkaTerms({...observed(),source:'lavka_delivery_conditions_modal'}),{});
});

test('Lavka rejects the whole grid on malformed, conditional, duplicate or conflicting rows',()=>{
 for(const bad of [row('до 3 000 ₽','Бесплатно'),row('3 000 ₽ при подписке','0 ₽'),row('3 000 ₽','0 ₽ при заказе от 700 ₽'),
  row('3 000 ₽','Без доплаты при выполнении условий'),row('3 000 ₽','Доставка не бесплатно'),row('3 000 ₽','Доставка 0–249 ₽'),
  row('3 000 ₽','Доставка 0 P'),row('3 000 ₽','Дoставка 0 ₽'),row('3 000 ₽','−0 ₽'),row('3 000 ₽','руб. 0'),
  row('3 000 ₽','10 000 000,01 ₽'),row('3 00 ₽','0 ₽'),row('3 000 ₽','0,001 ₽'),row('0 ₽','0 ₽')]){
  assert.deepEqual(parseLavkaTerms(observed({tariffs:[grid[0],bad]})),{},JSON.stringify(bad));
 }
 assert.deepEqual(parseLavkaTerms(observed({tariffs:[grid[1],grid[0]]})),{});
 assert.deepEqual(parseLavkaTerms(observed({minimum_order_text:'Минимальный заказ: 500 ₽',tariffs:[row('Минимальный заказ: 700 ₽','239 ₽')]})),{});
 assert.deepEqual(parseLavkaTerms(observed({minimum_order_text:'700 ₽'})),{delivery_minor:23900});
});

const faster={method_text:'Быстрее',when_text:'25–55 мин',cost_text:'99 ₽'};
const slower={method_text:'Подождать',when_text:'до 120 мин',cost_text:'0 ₽'};
const deliveryGrid=[row('0 ₽','149 ₽'),row('900 ₽','99 ₽'),row('2 500 ₽','Бесплатно')];
const scenarioObservation=(options=[{...faster,selected:true},slower],tariffs=deliveryGrid)=>({
 ...observed({tariffs}),options
});

test('Lavka selected option models inclusive thresholds separately from the visible prices and main quote',()=>{
 const raw=scenarioObservation();
 for(const [goods,delivery] of [[0,14900],[89999,14900],[90000,9900],[249999,9900],[250000,0],[250001,0]]){
  assert.deepEqual(lavkaDeliveryScenarios(raw,goods),[
   {...faster,displayed_minor:9900,selected:true,scenario_delivery_minor:delivery},
   {...slower,displayed_minor:0,selected:false}
  ]);
 }
 assert.deepEqual(parseLavkaTerms(raw),{});
 assert.equal(quoteGrocery(90000,parseLavkaTerms(raw)).total_minor,null);
});

test('Lavka scenarios require exactly one explicit selected flag',()=>{
 for(const options of [[faster,slower],[{...faster,selected:'true'},{...slower,selected:false}],
  [{...faster,selected:true},{...slower,selected:true}]]){
  assert.deepEqual(lavkaDeliveryScenarios(scenarioObservation(options),90000),[
   {...faster,displayed_minor:9900,selected:null},{...slower,displayed_minor:0,selected:null}
  ]);
 }
 assert.deepEqual(lavkaDeliveryScenarios(scenarioObservation([faster,{...slower,selected:true}]),0),[
  {...faster,displayed_minor:9900,selected:false},{...slower,displayed_minor:0,selected:true,scenario_delivery_minor:14900}
 ]);
});

test('Lavka leaves selected delivery unpriced without valid goods and a matching usable grid',()=>{
 const raw=scenarioObservation();
 for(const goods of [undefined,null,-1,0.5,'90000',Infinity,Number.MAX_SAFE_INTEGER+1]){
  assert.equal(lavkaDeliveryScenarios(raw,goods)[0].scenario_delivery_minor,null);
 }
 for(const tariffs of [[],undefined,[row('0 ₽','149 ₽')],[row('900 ₽','99 ₽')],[row('0 ₽','99 ₽'),row('0 ₽','0 ₽')],
  [row('0 ₽','99 ₽'),row('900 ₽','0 ₽ при подписке')],[row('0 ₽','99 ₽'),row('900 ₽','10 000 000,01 ₽')]]){
  assert.equal(lavkaDeliveryScenarios({...raw,tariffs},0)[0].scenario_delivery_minor,null);
 }
 assert.equal(lavkaDeliveryScenarios({...raw,minimum_order_text:'Минимальный заказ: 500 ₽',
  tariffs:[row('Минимальный заказ: 900 ₽','99 ₽')]},90000)[0].scenario_delivery_minor,null);
 for(const cost_text of ['от 99 ₽','0–99 ₽','99 ₽ при подписке']){
  const result=lavkaDeliveryScenarios(scenarioObservation([{...faster,selected:true,cost_text},slower]),90000)[0];
  assert.deepEqual(result,{...faster,cost_text,displayed_minor:null,selected:true,scenario_delivery_minor:null});
 }
 for(const fulfillment_mode of ['pickup','postal']){
  assert.equal(lavkaDeliveryScenarios(scenarioObservation([{...faster,selected:true,fulfillment_mode},slower]),90000)[0].scenario_delivery_minor,null);
 }
});

test('Lavka scenarios ignore invalid observation envelopes and malformed options',()=>{
 const raw=scenarioObservation();
 for(const observation of [null,{...raw,status:'unknown'},{...raw,scope:'checkout'},{...raw,source:'json_ld'},
  {...raw,options:[faster]},{...raw,options:[faster,null]},{...raw,options:[faster,{...slower,when_text:''}]}]){
  assert.deepEqual(lavkaDeliveryScenarios(observation,90000),[]);
 }
});
