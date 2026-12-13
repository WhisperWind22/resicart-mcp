import test from 'node:test';
import assert from 'node:assert/strict';
import {productFields} from '../extensions/resicart-browser-mcp/observations.mjs';

const url='https://www.ozon.ru/product/fixture-123/';
const option=(extra={})=>({method_text:'Курьером',fulfillment_mode:'courier',when_text:'Завтра, 24 ноября',cost_text:'Входит в заказ',selected:null,source:'visible_dom',...extra});
const raw=(extra={})=>({product_sku:'123',to_text:'Fixture street 1',ships_from_text:'Со склада продавца',options:[option()],...extra});
const read=(delivery)=>productFields('ozon',{url,delivery}).delivery;
const unknown={status:'not_observed',scope:'unknown',product_sku:null,context_revision:null,to_text:null,ships_from_text:null,address_note_text:null,summary_text:null,stock_note_text:null,options:[],available:null,complete:false,address_verified:false,stock_verified:false,selection_verified:false};

test('delivery options retain observed method, date and cost text for the exact product',()=>{
 const result=read(raw());
 assert.equal(result.status,'observed');assert.equal(result.scope,'current_product_page');assert.equal(result.product_sku,'123');
 assert.equal(result.to_text,'Fixture street 1');assert.equal(result.ships_from_text,'Со склада продавца');
 assert.deepEqual(result.options,[option()]);
 assert.equal(result.available,null);assert.equal(result.complete,false);assert.equal(result.address_verified,false);assert.equal(result.stock_verified,false);assert.equal(result.selection_verified,false);
});
test('delivery options keep separate standard, paid express and pickup observations without choosing one',()=>{
 const result=read(raw({options:[option({when_text:'27–28 ноября'}),option({method_text:'Курьером экспресс',when_text:'Сегодня',cost_text:'+ 199 ₽'}),option({method_text:'В пункт выдачи',fulfillment_mode:'pickup',when_text:'Завтра',cost_text:'Бесплатно'})]}));
 assert.equal(result.options.length,3);assert.equal(result.options[0].when_text,'27–28 ноября');
 assert.equal(result.options[1].cost_text,'+ 199 ₽');assert.equal(result.options[2].fulfillment_mode,'pickup');
 assert.ok(result.options.every(x=>x.selected===null));
 assert.ok(result.options.every(x=>!Object.hasOwn(x,'date')&&!Object.hasOwn(x,'cost_rub')));
});
test('delivery text is not converted into availability, inferred deadlines or a zero fee',()=>{
 for(const when_text of ['От 1 часа','до 14 дней','Сегодня с 18 до 22','30–60 минут']){
  const result=read(raw({options:[option({when_text,cost_text:'Входит в заказ',selected:true,address_verified:true,stock_verified:true,available:true})],available:true,address_verified:true,stock_verified:true,selection_verified:true}));
  assert.equal(result.options[0].when_text,when_text);assert.equal(result.options[0].cost_text,'Входит в заказ');assert.equal(result.options[0].selected,null);
  assert.equal(result.available,null);assert.equal(result.address_verified,false);assert.equal(result.stock_verified,false);assert.equal(result.selection_verified,false);
 }
});
test('missing, malformed, oversized or foreign delivery observations fail closed without retaining text',()=>{
 const cases=[undefined,null,[],{},raw({product_sku:'124'}),raw({product_sku:123}),raw({options:[]}),raw({options:Array(9).fill(option())}),raw({to_text:'x'.repeat(301)}),raw({ships_from_text:{private:'do not expose'}}),raw({options:[option({method_text:''})]}),raw({options:[option({method_text:'   '})]}),raw({to_text:'  '}),raw({options:[option({method_text:'x'.repeat(301)})]}),raw({options:[option({when_text:'Bad\ntext'})]}),raw({options:[option({cost_text:'x'.repeat(301)})]}),raw({options:[option({source:'json_ld'})]}),raw({options:[option({fulfillment_mode:'express'})]}),raw({options:[option(),null]})];
 for(const value of cases)assert.deepEqual(read(value),unknown);
});
test('optional absent texts and unknown mode remain explicit null and unknown',()=>{
 const result=read(raw({to_text:undefined,ships_from_text:null,options:[option({fulfillment_mode:'unknown',when_text:undefined,cost_text:null})]}));
 assert.equal(result.to_text,null);assert.equal(result.ships_from_text,null);assert.equal(result.options[0].when_text,null);assert.equal(result.options[0].cost_text,null);assert.equal(result.options[0].fulfillment_mode,'unknown');
});
test('delivery identity follows each store product identity, including Lavka paths',()=>{
 const cases=[['wildberries','https://www.wildberries.ru/catalog/123/detail.aspx','123'],['lamoda','https://www.lamoda.ru/p/fixture123/','fixture123'],['lavka','https://lavka.yandex.ru/good/fixture-milk','/good/fixture-milk'],['aliexpress','https://aliexpress.ru/item/1005001234567890.html','1005001234567890']];
 for(const [store,url,product_sku] of cases){
  const result=productFields(store,{url,delivery:raw({product_sku})}).delivery;
  assert.equal(result.status,'observed');assert.equal(result.product_sku,product_sku);
 }
});

test('Fresh delivery uses the Fresh product SKU without borrowing normal Ozon stock proof',()=>{
 const row={url:url+'?miniapp=supermarket',fresh_offer:{sku:'123',delivery_schema:'456',purchase_capacity:2},delivery:raw({options:[option({method_text:'Курьером Ozon Fresh'})]})};
 const result=productFields('ozon_fresh',row).delivery;
 assert.equal(result.product_sku,'123');assert.equal(result.status,'observed');assert.equal(result.stock_verified,false);assert.equal(result.available,null);
});

test('address prompt stays separate from warehouse origin and preserves its limitation',()=>{
 const result=read(raw({ships_from_text:null,address_note_text:'Укажите полный адрес'}));
 assert.equal(result.address_note_text,'Укажите полный адрес');assert.equal(result.ships_from_text,null);assert.equal(result.address_verified,false);assert.equal(result.context_revision,null);
 assert.deepEqual(read(raw({address_note_text:'x'.repeat(301)})),unknown);
});
test('a native summary-only PDP caption is observable without invented delivery options',()=>{
 const result=read(raw({options:[],summary_text:'Завтра, склад WB',source:'visible_dom'}));
 assert.equal(result.status,'observed');assert.equal(result.scope,'current_product_page');assert.equal(result.summary_text,'Завтра, склад WB');assert.deepEqual(result.options,[]);assert.equal(result.complete,false);assert.equal(result.available,null);
 for(const value of [raw({options:[],summary_text:null,source:'visible_dom'}),raw({options:[],summary_text:'  ',source:'visible_dom'}),raw({options:[],summary_text:'x'.repeat(301),source:'visible_dom'}),raw({options:[],summary_text:'Завтра',source:'json_ld'}),raw({options:[],summary_text:'Завтра'})])assert.deepEqual(read(value),unknown);
});
test('uncommissioned native availability flags remain unknown rather than becoming availability proof',()=>{
 for(const available of [true,false,'unsupported']){
  const result=read(raw({available,options:[option({available})]}));
  assert.equal(result.available,null);assert.equal(result.stock_verified,false);assert.equal(result.address_verified,false);assert.equal(result.options[0].available,undefined);
 }
});
test('a native PDP stock caption stays text and never promotes delivery availability or verified stock',()=>{
 const stock_note_text='В наличии — осталось 7 штук!',result=read(raw({stock_note_text,available:true,stock_verified:true}));
 assert.equal(result.stock_note_text,stock_note_text);assert.equal(result.status,'observed');assert.equal(result.available,null);assert.equal(result.stock_verified,false);assert.equal(result.address_verified,false);
 assert.equal(read(raw()).stock_note_text,null);assert.equal(read(undefined).stock_note_text,null);
});
test('malformed or foreign stock captions cannot leak through the delivery observation',()=>{
 for(const stock_note_text of ['', '  ', 'x'.repeat(301), 'bad\u0000caption',42,{text:'В наличии',available:true}])assert.deepEqual(read(raw({stock_note_text})),unknown);
 assert.deepEqual(read(raw({product_sku:'124',stock_note_text:'Foreign fixture stock'})),unknown);
 assert.deepEqual(read(raw({source:'json_ld',stock_note_text:'Injected stock source'})),unknown);
 assert.deepEqual(read(raw({options:[],source:'visible_dom',stock_note_text:'Stock without delivery options'})),unknown);
});
