import assert from 'node:assert/strict';
import test from 'node:test';
import {assessGrocery} from '../extensions/resicart-browser-mcp/grocery-eligibility.mjs';

const url='https://example.com/item/42',substitute='https://example.com/item/43';
const spec=(name,value)=>({name,value});
const pack=(amount,unit='g')=>({amount,unit});
const check=(item,rule)=>assessGrocery(item,[rule]);
const label=(name,value,characteristics=[])=>check({name,characteristics},{labels:[value]});
const reason=result=>result.checks[0]?.reason;

test('cumulative constraints accept only the intersection and preserve exact substitute URLs',()=>{
 const rules=[{brands:['Бренд А','Бренд Б'],labels:['lactose_free'],fat_min_pct:1.5,allowed_urls:[url,substitute]},
  {brands:['бренд б','Бренд В'],fat_max_pct:4,pack:pack(180)},
  {allowed_urls:[substitute],fat_min_pct:2.5,excluded_brands:['Бренд А'],pack:pack(180)}];
 const item={url:substitute,name:'Творог безлактозный',brand:' БРЕНД Б ',pack:pack(180),
  characteristics:[spec('Массовая доля жира, %','2,5')]};
 const result=assessGrocery(item,rules);
 assert.equal(result.status,'eligible');
 assert.deepEqual(result.checks.map(({field,source})=>[field,source]),[
  ['allowed_urls','url'],['brands','brand'],['excluded_brands','brand'],['pack','pack'],['fat','characteristics'],['labels','name'],
 ]);
 for(const changed of [{url},{url:substitute+'?utm_source=test'},{url:substitute+'/'},{brand:'Бренд В'},
  {pack:pack(180,'ml')},{characteristics:[spec('Жирность','2.49%')]}]){
  assert.equal(assessGrocery({...item,...changed},rules).status,'incompatible',JSON.stringify(changed));
 }
 assert.equal(assessGrocery({...item,characteristics:[spec('Жирность','4%')]},rules).status,'eligible');
});

test('rule conflicts outrank observations, including intersection minus excluded brands',()=>{
 const result=assessGrocery(null,[{brands:['A','B'],allowed_urls:[url],pack:pack(100),fat_min_pct:5},
  {brands:[' b ','C'],excluded_brands:['B'],allowed_urls:[substitute],pack:pack(101),fat_max_pct:4}]);
 assert.equal(result.status,'conflict');
 assert.deepEqual(result.checks.map(({field,status,source,reason})=>[field,status,source,reason]),
  ['allowed_urls','brands','pack','fat'].map(field=>[field,'conflict','rules','conflicting_requirements']));
 assert.equal(assessGrocery({},[{brands:['A']},{brands:['B']}]).status,'conflict');
 assert.equal(assessGrocery({},[{brands:['A','B']},{brands:['B','C']},{brands:['A','C']}]).status,'conflict');
 assert.equal(assessGrocery({},[{pack:pack(100)},{pack:pack(100,'ml')}]).status,'conflict');
});

test('label claims are independent and cannot be proved by ingredient omission or unrelated characteristics',()=>{
 const results=[
  ['Молоко без лактозы','lactose_free','eligible'],['Молоко без молочных продуктов','lactose_free','unverified'],
  ['Хлеб без глютена','gluten_free','eligible'],['Печенье GLUTEN-FREE','gluten_free','eligible'],
  ['Джем без сахара','sugar_free','eligible'],['Джем без сахара','no_added_sugar','unverified'],
  ['Джем без добавленного сахара','no_added_sugar','eligible'],['Джем без добавленного сахара','sugar_free','unverified'],
  ['Джем: сахар не добавлен','no_added_sugar','eligible'],['Джем с сахаром','sugar_free','incompatible'],
  ['Джем с добавлением сахара','no_added_sugar','incompatible'],
 ];
 for(const [name,criterion,status] of results)assert.equal(label(name,criterion).status,status,name);
 assert.equal(check({name:'Йогурт',ingredients:'Молоко, закваска'},{labels:['lactose_free']}).status,'unverified');
 assert.equal(label('Йогурт','lactose_free',[spec('Бренд','Без лактозы')]).status,'unverified');
 assert.equal(label('Йогурт','lactose_free',[spec('Без лактозы','да')]).status,'eligible');
 assert.equal(label('Йогурт','lactose_free',[spec('Содержит лактозу','нет')]).status,'eligible');
 assert.equal(label('Йогурт','lactose_free',[spec('Маркировка','Не содержит лактозы')]).status,'eligible');
 assert.equal(label('Йогурт','lactose_free',[spec('Без лактозы','нет')]).status,'incompatible');
});

test('negated, speculative, and contradictory label copy does not establish eligibility',()=>{
 for(const title of ['Молоко не без лактозы','Молоко не является безлактозным','Молоко без лактозы?',
  'Обычное молоко или безлактозное','Молоко может быть без лактозы','Молоко со вкусом безлактозного йогурта',
  'Аналог молока без лактозы','Молоко «Без лактозы»','Молоко без лактозы / обычное молоко',
  'Молоко без лактозы, может содержать лактозу','Молоко без лактозы, содержит лактозу',
  'Печенье из молока без лактозы','Молоко с начинкой без лактозы','Маркировка без лактозы отсутствует']){
  assert.equal(label(title,'lactose_free').status,'unverified',title);
 }
 const result=label('Йогурт без лактозы','lactose_free',[spec('Безлактозный','нет')]);
 assert.equal(result.status,'unverified');
 assert.equal(reason(result),'conflicting_observations');
 assert.equal(result.checks[0].source,'multiple');
 assert.equal(reason(label('Йогурт','lactose_free',[spec('Маркировка','Нет маркировки «без лактозы»')])),'no_explicit_claim');
 assert.equal(reason(label('Йогурт без лактозы','lactose_free',[spec('Лактоза','есть')])),'conflicting_observations');
 for(const [name,ingredients,criterion] of [
  ['Печенье без сахара 100 г','мука, сахар','sugar_free'],
  ['Джем без добавленного сахара','ягоды, сахар','no_added_sugar'],
  ['Джем без добавленного сахара','ягоды, сироп из добавленного сахара','no_added_sugar'],
  ['Хлеб без глютена','мука, концентрат глютена','gluten_free'],
  ['Йогурт без лактозы','молоко, раствор лактозы','lactose_free'],
 ]){
  const result=check({name,ingredients},{labels:[criterion]});
  assert.equal(result.status,'unverified',name);
  assert.equal(reason(result),'conflicting_observations',name);
 }
 assert.equal(label('Джем без добавленного сахара, содержит естественный сахар','no_added_sugar').status,'eligible');
});

test('branded title, bare title percentages, and pack hints are not observed facts',()=>{
 const item={name:'Шоколад Бренд А 2% 100 г'};
 const result=check(item,{brands:['Бренд А'],excluded_brands:['Бренд Б'],fat_min_pct:2,pack:pack(100)});
 assert.equal(result.status,'unverified');
 assert.deepEqual(result.checks.map(c=>c.status),['unverified','unverified','unverified','unverified']);
 assert.equal(check({characteristics:[spec('Торговая марка',' Бренд А ')]},{brands:['бренд а']}).status,'eligible');
 assert.equal(reason(check({brand:'A',characteristics:[spec('Бренд','B')]},{brands:['A']})),'conflicting_observations');
 assert.equal(check({brand:'не указано'},{excluded_brands:['X']}).status,'unverified');
 assert.equal(check({brand:'X или Y'},{excluded_brands:['X']}).status,'unverified');
 assert.equal(check({brand:'No Name'},{brands:['no name']}).status,'eligible');
 assert.equal(check({brand:'X'},{excluded_brands:['X']}).status,'incompatible');
});

test('fat must describe an exact percentage; conflicts and alternate quantities remain uncertain',()=>{
 const rule={fat_min_pct:0,fat_max_pct:0};
 assert.equal(check({characteristics:[spec('Жирность','0 %')]},rule).status,'eligible');
 for(const value of ['до 0,5%','0–2%','около 0%','101%','-1%','0 г','0% или 3%']){
  assert.equal(reason(check({characteristics:[spec('Жирность',value)]},rule)),'ambiguous_observation',value);
 }
 assert.equal(reason(check({characteristics:[spec('Жиры','0 г')]},rule)),'missing_observation');
 assert.equal(reason(check({characteristics:[spec('Жирность','от 0 до 2%'),spec('Массовая доля жира','0%')]},rule)),
  'ambiguous_observation');
 assert.equal(reason(check({characteristics:[spec('Жирность','0%'),spec('Массовая доля жира','2%')]},rule)),
  'conflicting_observations');
});

test('quoted butter brands preserve fat evidence but reward percentages do not',()=>{
 assert.equal(check({name:'Сливочное масло «Экомилк», 82,5%, 180 г'},{fat_min_pct:82}).status,'eligible');
 for(const name of ['Сметана 15% кешбэк, 300 г','Сметана 15% кэшбек, 300 г','Сметана 15% бонусами, 300 г']){
  assert.equal(check({name},{fat_min_pct:15}).status,'unverified');
 }
});
test('only an unambiguous dairy percentage in a title establishes fat',()=>{
 const rule={fat_min_pct:3.2,fat_max_pct:3.2},name='Молоко безлактозное 3,2% 1 л';
 const result=check({name},rule);
 assert.equal(result.status,'eligible');
 assert.equal(result.checks[0].source,'name');
 assert.equal(check({name},{fat_max_pct:3}).status,'incompatible');
 assert.equal(check({name:'Молоко 3,2% Село Зелёное 950 мл'},rule).status,'eligible');
 assert.equal(check({name:'Молоко 2,5% Домик в деревне 930 мл'},rule).status,'incompatible');
 assert.equal(check({name:'Молоко 3,2% с какао 1 л'},rule).status,'unverified');
 assert.equal(reason(check({name,characteristics:[spec('Жирность','2%')]},rule)),'conflicting_observations');
 for(const title of ['Молоко 1 л','Молоко 3,2–4% 1 л','Молоко 3,2% или 4%','Молоко с какао 3,2% 1 л',
  'Сливки 15% 100% натуральные','Шоколад 70% 100 г','Напиток овсяный 3,2% 1 л']){
  assert.equal(check({name:title},rule).status,'unverified',title);
 }
});

test('butter and sour cream can report exact fat in branded titles',()=>{
 for(const [name,fat] of [
  ['Масло сливочное Экомилк 82,5%, 180 г',82.5],
  ['Сливочное масло Самокат, несолёное, 82%, 180 г',82],
  ['Сметана Простоквашино, 15%, 300 г',15],
  ['Сметана 20% Из Лавки 300 г',20],
  ['Сметана 20% ВкусВилл 300 г',20],
 ]){
  const rule={fat_min_pct:fat,fat_max_pct:fat};
  const result=check({name},rule);
  assert.equal(result.status,'eligible',name);
  assert.equal(result.checks[0].source,'name',name);
  assert.equal(check({name},{fat_max_pct:fat-0.5}).status,'incompatible',name);
  assert.equal(check({name,characteristics:[spec('Жирность',`${fat}%`)]},rule).status,'eligible',name);
  assert.equal(reason(check({name,characteristics:[spec('Жирность',`${fat-1}%`)]},rule)),
   'conflicting_observations',name);
  assert.equal(reason(check({name,characteristics:[spec('Жирность',`до ${fat}%`)]},rule)),
   'ambiguous_observation',name);
 }
 const result=check({name:'Сливочное масло Самокат, несолёное, 82%, 180 г'},
  {fat_min_pct:82,excluded_ingredients:['соль']});
 assert.equal(result.status,'unverified');
 assert.deepEqual(result.checks.map(({status,reason})=>[status,reason]),[
  ['eligible','fat_in_range'],['unverified','absence_not_verified'],
 ]);
});

test('non-fat, mixed-product and ambiguous percentages in cream or butter titles are not fat evidence',()=>{
 for(const name of [
  'Масло сливочное Экомилк скидка 82%, 180 г',
  'Сметана 15% скидка 300 г',
  'Сметана Простоквашино 300 г',
  'Сметана Простоквашино 15% массы, 300 г',
  'Сметана Простоквашино белок 15%, 300 г',
  'Сметана Простоквашино 15% белка, 300 г',
  'Сливочное масло Самокат 2% соли, 180 г',
  'Спред сливочный Экомилк 82%, 180 г',
  'Масло сливочное спред Экомилк 82%, 180 г',
  'Сметана молокосодержащий продукт 15%, 300 г',
  'Сметана соус Простоквашино 15%, 300 г',
  'Сметана ароматизированная Простоквашино 15%, 300 г',
  'Масло сливочное Самокат с чесноком 82%, 180 г',
  'Масло сливочное без молочного жира 82%, 180 г',
  'Сметана Простоквашино 15–20%, 300 г',
  'Сметана Простоквашино 15%-20%, 300 г',
  'Сметана Простоквашино до 20%, 300 г',
  'Сметана меньше 20%, 300 г',
  'Сметана Простоквашино 15% или 20%, 300 г',
  'Сметана Простоквашино 15%, 100% натуральная, 300 г',
  'Сметана Простоквашино 15% Самокат 300 г',
 ]){
  assert.equal(reason(check({name},{fat_min_pct:0})),'missing_observation',name);
  assert.equal(check({name,characteristics:[spec('Жирность','15%')]},{fat_max_pct:15}).status,'eligible',name);
 }
});

test('ingredient exclusion reports bounded evidence, not composition or allergy safety',()=>{
 const exclude={excluded_ingredients:[' САХАР  ']};
 const ingredients='мука; сахар; уникальный ингредиент без отношения к проверке';
 const listed=check({ingredients},exclude);
 assert.deepEqual(listed,{status:'incompatible',checks:[{field:'excluded_ingredients',status:'incompatible',
  source:'ingredients',reason:'ingredient_listed',value:'сахар'}]});
 for(const input of [null,'мука','мука, сахароза','мука; может содержать следы сахара и сахар',
  'мука, сахар отсутствует','мука, без сахара','мука, сахар не добавлен']){
  assert.equal(check({ingredients:input},exclude).status,'unverified',input);
 }
 assert.equal(check({ingredients:'Flour, may contain traces of sugar'},{excluded_ingredients:['sugar']}).status,'unverified');
 const characteristics=[spec('Не содержит','соль, сахар')];
 assert.equal(reason(check({ingredients:'мука',characteristics},exclude)),'absence_declared');
 assert.equal(reason(check({ingredients,characteristics},exclude)),'conflicting_observations');
 assert.equal(check({ingredients:'мука; может содержать следы сахар',characteristics},exclude).status,'unverified');
 assert.equal(check({name:'Мука без сахара'},{excluded_ingredients:['сахар']}).status,'unverified');
 const peanut=check({ingredients:'мука из арахиса',characteristics:[spec('Не содержит','арахис')]},
  {excluded_ingredients:['арахис']});
 assert.equal(peanut.status,'unverified');
 assert.equal(reason(peanut),'conflicting_observations');
 assert.equal(check({ingredients:'арахисовое масло'},{excluded_ingredients:['арахис']}).status,'incompatible');
});

test('no requirements need no evidence; one observed violation outranks missing facts',()=>{
 assert.deepEqual(assessGrocery(null,[{},{}]),{status:'eligible',checks:[]});
 assert.equal(check(null,{allowed_urls:[url],labels:['gluten_free']}).status,'unverified');
 const result=check({url:substitute},{allowed_urls:[url],labels:['gluten_free']});
 assert.equal(result.status,'incompatible');
 assert.deepEqual(result.checks.map(c=>c.status),['incompatible','unverified']);
});
