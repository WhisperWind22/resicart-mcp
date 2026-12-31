import assert from 'node:assert/strict';
import test from 'node:test';
import {matchOffer} from '../extensions/resicart-browser-mcp/offer-match.mjs';

const phone={product_type:'Смартфон',model:'iPhone 15'};
const spec=(name,value)=>({name,value});
const model=value=>spec('Модель',value);
const variant=(size,color=null)=>({id:'123',label:[color,size].filter(Boolean).join(' / '),size,color,source:'visible_dom'});
function item(name,characteristics,extra={}){
 return {name,sku:'123',brand:null,characteristics,variant_verified:false,...extra};
}

test('title can establish the type but not the model or manufacturer article',()=>{
 const target={...phone,model:'123'};
 assert.equal(matchOffer(item('Смартфон Apple iPhone 15, 123',[]),target).match,'unverified');
 assert.equal(matchOffer(item('Смартфон Apple iPhone 15, 123',[spec('Артикул','123')]),target).match,'unverified');
 const article=item('Смартфон Apple iPhone 15',[model('iPhone 15'),spec('Артикул производителя',' MTP03RU/A ')]);
 const result=matchOffer(article,{...phone,model:'mtp03ru/a'});
 assert.equal(result.match,'exact');
 assert.equal(result.evidence.article,'mtp03ru/a');
 assert.equal(result.evidence.product_type,'смартфон');
});

test('structured identity is exact after normalization, never a model-family substring',()=>{
 const observation=item('X‑100',[spec('Тип товара','Смартфоны'),model('  X‑100  ')]);
 assert.equal(matchOffer(observation,{...phone,model:'x-100'}).match,'exact');
 assert.equal(matchOffer(observation,{...phone,model:'x-10'}).match,'incompatible');
 assert.equal(matchOffer(item('iPhone 15',[model('iPhone 15')]),phone).match,'unverified');
 assert.equal(matchOffer(item('Смартфон Apple iPhone 15 Pro',[model('iPhone 15 Pro')]),phone).match,'incompatible');
 const conflict=matchOffer(item('Смартфон Apple iPhone 15 Pro Max',[model('iPhone 15')]),phone);
 assert.equal(conflict.match,'unverified');
 assert.ok(conflict.evidence.conflicts.includes('model'));
});

test('a case is not the matching smartphone, even if it names the phone as its model',()=>{
 for(const candidate of [
  item('Прозрачный чехол для смартфона iPhone 15',[model('iPhone 15')]),
  item('Аксессуар Apple iPhone 15',[model('iPhone 15'),spec('Тип товара','Защитное стекло')])
 ]){
  const result=matchOffer(candidate,phone);
  assert.equal(result.match,'incompatible');
  assert.ok(result.reasons.includes('product_type_mismatch'));
 }
 assert.notEqual(matchOffer(item('Чехол для смартфона iPhone 15',[model('iPhone 15'),spec('Тип','Смартфон')]),phone).match,'exact');
 assert.notEqual(matchOffer(item('iPhone 15 чехол для Apple',[model('iPhone 15'),spec('Тип','Смартфон')]),phone).match,'exact');
 assert.equal(matchOffer(item('Смартфон iPhone 15 с чехлом',[model('iPhone 15')]),phone).match,'exact');
});

test('only typed device storage counts, not RAM, a card slot or advertised memory in a title',()=>{
 const onlyRam=item('Смартфон Apple iPhone 15, 256 ГБ',[model('iPhone 15'),spec('Объем оперативной памяти, ГБ','8'),spec('Максимальный объем карты памяти','256 ГБ')]);
 const unknown=matchOffer(onlyRam,{...phone,storage_gb:256});
 assert.equal(unknown.match,'unverified');
 assert.ok(unknown.evidence.unknown.includes('storage_gb'));
 assert.equal(unknown.evidence.ram_gb,8);
 assert.equal(matchOffer(onlyRam,{...phone,ram_gb:8}).match,'exact');
 assert.equal(matchOffer(onlyRam,{...phone,ram_gb:16}).match,'incompatible');
 const internal={...onlyRam,characteristics:[...onlyRam.characteristics,spec('Объём встроенной памяти, ГБ','256')]};
 assert.equal(matchOffer(internal,{...phone,storage_gb:256}).match,'exact');
 assert.equal(matchOffer(internal,{...phone,storage_gb:8}).match,'incompatible');
 const selectedRam={...onlyRam,selected_variant:variant('ОЗУ: 8 ГБ')};
 assert.equal(matchOffer(selectedRam,{...phone,storage_gb:8}).match,'unverified');
 const ramConflict=matchOffer({...onlyRam,selected_variant:variant('12 ГБ (ОЗУ)')},phone);
 assert.equal(ramConflict.match,'unverified');
 assert.ok(ramConflict.evidence.conflicts.includes('ram_gb'));
 assert.equal(matchOffer({...onlyRam,selected_variant:variant('8/256 ГБ')},phone).match,'unverified');
 const selectedStorage=matchOffer({...onlyRam,selected_variant:variant('Встроенная память: 128 GB')}, {...phone,storage_gb:128});
 assert.equal(selectedStorage.match,'exact');
 assert.equal(selectedStorage.evidence.size,null);
 assert.equal(selectedStorage.evidence.storage_gb,128);
});

test('exposes normalized, unrequested observations so unlike variants stay distinct',()=>{
 const target={product_type:'Футболка',model:'K-12'};
 const shirt=item('Женская футболка фирмы A, K-12',[
  model('K-12'),spec('Цвет товара','Черная'),spec('Российский размер','48'),spec('Комплектация',' Футболка,   ремень ')
 ],{brand:' A ',selected_variant:variant('48 (RU)','Black')});
 const result=matchOffer(shirt,target);
 assert.equal(result.match,'exact');
 assert.equal(result.evidence.brand,'a');
 assert.equal(result.evidence.color,'черный');
 assert.equal(result.evidence.size,'48 ru');
 assert.equal(result.evidence.bundle,'футболка, ремень');
 assert.equal(matchOffer(shirt,{...target,size:'RU 48'}).match,'exact');
 assert.equal(matchOffer(shirt,{...target,size:'EU 48'}).match,'incompatible');
 assert.equal(matchOffer(shirt,{...target,bundle:'футболка'}).match,'incompatible');
});

test('a selected variation supplies its own attributes; conflicting or ambiguous values do not win',()=>{
 const target={product_type:'Кроссовки',model:'R6',size:'42 EU',color:'Синий'};
 const shoe=item('Кроссовки R6',[model('R6')],{selected_variant:variant('EU 42','Blue')});
 assert.equal(matchOffer(shoe,target).match,'exact');
 assert.equal(matchOffer(shoe,{...target,color:'черный'}).match,'incompatible');
 const changing={...shoe,characteristics:[model('R6'),spec('Цвет','черный')]};
 const conflict=matchOffer(changing,target);
 assert.equal(conflict.match,'unverified');
 assert.equal(conflict.evidence.color,null);
 assert.ok(conflict.evidence.conflicts.includes('color'));
 const wrongSource={...shoe.selected_variant,source:'json_ld'};
 assert.equal(matchOffer({...shoe,selected_variant:wrongSource},target).match,'unverified');
 const ambiguous={...shoe,selected_variant:variant('EU 42','В ассортименте')};
 assert.equal(matchOffer(ambiguous,{product_type:target.product_type,model:target.model}).match,'unverified');
});

test('normalizes independently observed pack values, not gross weight or unbound title quantities',()=>{
 const target={product_type:'Шампунь',model:'A12',pack:{amount:500,unit:'ml'}};
 const shampoo=item('Шампунь A12 500 мл',[model('A12'),spec('Вес в упаковке','500 г')]);
 assert.equal(matchOffer(shampoo,target).match,'unverified');
 const withVolume={...shampoo,characteristics:[model('A12'),spec('Объём, л','0,5')]};
 assert.equal(matchOffer(withVolume,target).match,'exact');
 assert.deepEqual(matchOffer(withVolume,{product_type:target.product_type,model:target.model}).evidence.pack,{amount:500,unit:'ml'});
 assert.equal(matchOffer({...shampoo,selected_variant:variant('0,25 л')},target).match,'incompatible');
 assert.equal(matchOffer({...shampoo,selected_variant:variant('2 × 250 мл')},target).match,'unverified');
 assert.equal(matchOffer({...withVolume,name:'Шампунь A12 2 × 250 мл'},target).match,'unverified');
 const multi={...withVolume,characteristics:[...withVolume.characteristics,spec('Количество в упаковке','2 шт.')]};
 assert.equal(matchOffer(multi,target).match,'unverified');
 assert.equal(matchOffer(withVolume,{...target,pack:{amount:500,unit:'g'}}).match,'incompatible');
});

test('alternatives must be explicit and fully verified, and an exact match takes precedence',()=>{
 const candidate=item('Смартфон Apple iPhone 15',[model('iPhone 15'),spec('Цвет','чёрный')]);
 const black={...phone,color:'black'},pink={...phone,color:'розовый'};
 assert.equal(matchOffer(candidate,pink).match,'incompatible');
 assert.equal(matchOffer(candidate,pink,[black]).match,'alternative');
 assert.equal(matchOffer(candidate,pink,[{...black,storage_gb:128}]).match,'unverified');
 assert.equal(matchOffer(candidate,black,[phone]).match,'exact');
});
