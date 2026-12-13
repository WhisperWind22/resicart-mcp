import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';

const rootSelector='[data-widget="webStickyColumn"] .pdp_a5b';
function fixture({roots=1,foreign=false,hiddenRoot=false,heading='Доставка и возврат',methods=['Курьером Ozon','Пункты выдачи и постаматы'],unknownRow=false,duplicateAddress=false,hiddenOption=-1,extraMethod=false,largeText=false,changed=false,rawResult=false,badCost=false,secondAddressLine='Со склада Fixture',fresh=false,wrongFreshSKU=false,bodySuffix='',rowSuffix='',addressSuffix='',stock=false,stockExtra='',duplicateStock=false,stockIcon=true,stockTitle='В наличии'}={}){
 const saved=Object.fromEntries(['document','location','getComputedStyle'].map(key=>[key,globalThis[key]]));
 const url='https://www.ozon.ru/product/fixture-123/'+(fresh?'?miniapp=supermarket':'');
 const element=(innerText,hidden=false)=>({innerText,getClientRects:()=>hidden?[]:[{width:100,height:20}],getAttribute:()=>null});
 const addressBody={...element('Fixture city '+secondAddressLine+addressSuffix),querySelectorAll:selector=>selector===':scope > span.tsCompact400Small'?[element('Fixture city')]:selector===':scope > span.tsBody300XSmall'?[element(secondAddressLine)]:[]};
 const address={...element('Fixture city '+secondAddressLine+addressSuffix),querySelectorAll:selector=>selector==='.pdp_t7'?[addressBody]:[]};
 const separator={...element(''),querySelectorAll:()=>[],querySelector:selector=>selector==='.pdp_a8q'?element(''):null};
 const stockText=stockTitle+' — осталось 7 штук!';
 const stockBody={...element(stockText+stockExtra),querySelectorAll:selector=>selector===':scope > span.tsCompact400Small'?[element(stockTitle),element(' — осталось 7 штук!')]:[]};
 const stockRow={...element(stockText+stockExtra),matches:selector=>selector==='.pdp_aq8.pdp_aq9',querySelectorAll:selector=>selector===':scope > .pdp_qa8'&&stockIcon?[element('')]:selector===':scope > span.q6b3_10_2-a'?[stockBody]:[],querySelector:()=>null};
 const stockRows=stock?Array(duplicateStock?2:1).fill(stockRow):[];
 const rows=methods.map((name,index)=>{
  const text=largeText?'x'.repeat(301):name;
  const body={...element(text+' Завтра, 24 ноября'+bodySuffix),querySelectorAll:selector=>selector===':scope > span.tsCompact400Small'?Array(extraMethod?2:1).fill(element(text)):selector===':scope > span.tsBody300XSmall'?[element('Завтра, 24 ноября')]:[]};
  const badge=element(index===0?'+149 ₽':'Входит в заказ');badge.getAttribute=()=>badCost?'Different conditional fee':badge.innerText;
  return {...element(body.innerText+' '+badge.innerText+rowSuffix,index===hiddenOption),querySelectorAll:selector=>selector===':scope > span.q6b3_10_2-a'?[body]:selector==='.pdp_qa9 [title]'?[badge]:[],querySelector:()=>null};
 });
 if(unknownRow)rows.push({...element('Unrecognized express condition'),querySelectorAll:()=>[],querySelector:()=>null});
 const root={...element('Delivery block',hiddenRoot),querySelectorAll:selector=>{
  if(selector==='h2')return [element(heading)];
  if(selector==='.pdp_aq8'){if(changed)globalThis.location.href='https://www.ozon.ru/product/foreign-456/';return [address,...(duplicateAddress?[address]:[]),separator,...stockRows,...(stock?[separator]:[]),...rows];}
  return [];
 }};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
 globalThis.document={title:'Fixture product',body:{innerText:'Fixture product'},querySelector:()=>null,querySelectorAll:selector=>{
  if(fresh&&selector==='[id^="state-searchBarDesktop-"][data-state]')return [{getAttribute:()=>JSON.stringify({context:{contextTitle:'Ozon fresh',link:'/category/supermarket-25000/?miniapp=supermarket&text={value}'}})}];
  if(fresh&&selector==='[id^="state-webAddToCart-"][data-state]')return [{getAttribute:()=>JSON.stringify({sku:wrongFreshSKU?'999':'123',deliverySchema:'131',freeRest:10,minAddToCartQuantity:1,firstButton:{backgroundColor:'bgFreshPrimary',action:{id:'addToCart',params:{sku:'123',selectedDeliverySchema:'131'}}}})}];
  return selector==='h1'?[element('Fixture product')]:selector===rootSelector&&!foreign?Array(roots).fill(root):[];
 }};
 try{const result=readPage({store:fresh?'ozon_fresh':'ozon',kind:'product',expectedURL:url});return rawResult?result:result.items?.[0]?.delivery;}
 finally{for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}

test('native Ozon delivery widget retains separate methods, deadlines and cost wording',()=>{
 const delivery=fixture();assert.equal(delivery.product_sku,'123');assert.equal(delivery.to_text,'Fixture city');assert.equal(delivery.ships_from_text,'Со склада Fixture');
 assert.deepEqual(delivery.options,[
  {method_text:'Курьером Ozon',fulfillment_mode:'courier',when_text:'Завтра, 24 ноября',cost_text:'+149 ₽',selected:null,source:'visible_dom'},
  {method_text:'Пункты выдачи и постаматы',fulfillment_mode:'pickup',when_text:'Завтра, 24 ноября',cost_text:'Входит в заказ',selected:null,source:'visible_dom'}
 ]);
});
test('delivery does not accept duplicate, foreign, hidden or renamed native roots',()=>{
 for(const options of [{roots:0},{roots:2},{foreign:true},{hiddenRoot:true},{heading:'Recommendation shipping'}])assert.equal(fixture(options),undefined);
});
test('delivery rejects ambiguous address, method and unknown meaningful rows',()=>{
 for(const options of [{duplicateAddress:true},{extraMethod:true},{unknownRow:true},{largeText:true},{badCost:true}])assert.equal(fixture(options),undefined);
});
test('delivery hides nonrendered options and refuses oversized option lists instead of truncating',()=>{
 assert.equal(fixture({hiddenOption:0}).options.length,1);
 assert.equal(fixture({methods:Array(9).fill('Курьером Ozon')}),undefined);
});
test('unfamiliar native method is preserved with unknown mode instead of guessed courier',()=>{
 const delivery=fixture({methods:['Экспресс через час']});assert.equal(delivery.options[0].fulfillment_mode,'unknown');assert.equal(delivery.options[0].method_text,'Экспресс через час');
});

function aliFixture({roots=1,lists=1,count=2,hiddenOption=-1,extraDateElement=false,duplicateMethod=false,refund='Refund after 75 days',extraRowCondition=false,extraSummaryCondition=false}={}){
 const saved=Object.fromEntries(['document','location','getComputedStyle'].map(key=>[key,globalThis[key]]));
 const url='https://aliexpress.ru/item/1005001234567890.html';
 const element=(innerText,hidden=false)=>({innerText,nodeType:1,getClientRects:()=>hidden?[]:[{width:100,height:20}],getAttribute:()=>null});
 const rows=Array.from({length:count},(_,index)=>{
  const method=element(index===0?'в пункт выдачи':'почтой');
  const directText=index===0?'1–6 декабря ':'7–11 декабря ';
  const date={...element(directText+method.innerText),childNodes:[{nodeType:3,textContent:directText},method,...(extraDateElement?[element('Unexpected payment condition')]:[])],querySelectorAll:selector=>selector==='[class^="RedProductDelivery_DeliveryMethodItem__groupName__"]'?Array(duplicateMethod?2:1).fill(method):[]};
  method.parentElement=date;
  const cost=element('Бесплатно');
  const summary={...element(date.innerText+' '+cost.innerText+(extraSummaryCondition?' Бесплатно только от 5000 ₽':'')),querySelectorAll:selector=>selector===':scope > span'?[date,cost]:selector==='[class*=" RedProductDelivery_DeliveryMethodItem__price__"]'?[cost]:[]};
  return {...element(summary.innerText+(extraRowCondition?' Бесплатно только от 5000 ₽':''),index===hiddenOption),matches:selector=>selector==='[class^="RedProductDelivery_DeliveryMethodItem__item__"]',querySelectorAll:selector=>selector===':scope > p[class^="RedProductDelivery_DeliveryMethodItem__datePrice__"]'?[summary]:[]};
 });
 const list={...element('Shipping methods'),querySelectorAll:selector=>selector===':scope > li'?rows:[]};
 const root={...element('Shipping methods '+refund),querySelectorAll:selector=>selector==='ul[class^="RedProductDelivery_RedProductDelivery__deliveryMethodsList__"]'?Array(lists).fill(list):[]};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
 globalThis.document={title:'Fixture cable',body:{innerText:'Fixture cable'},querySelector:()=>null,querySelectorAll:selector=>selector==='h1'?[element('Fixture cable')]:selector==='[data-testid="RedProductDelivery"]'?Array(roots).fill(root):[]};
 try{return readPage({store:'aliexpress',kind:'product',expectedURL:url}).items?.[0]?.delivery;}
 finally{for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}
test('Ali PDP delivery separates date ranges, native methods and fees while excluding refund prose',()=>{
 const delivery=aliFixture();assert.equal(delivery.product_sku,'1005001234567890');assert.equal(delivery.to_text,null);assert.equal(delivery.ships_from_text,null);
 assert.deepEqual(delivery.options,[
  {method_text:'в пункт выдачи',fulfillment_mode:'pickup',when_text:'1–6 декабря',cost_text:'Бесплатно',selected:null,source:'visible_dom'},
  {method_text:'почтой',fulfillment_mode:'postal',when_text:'7–11 декабря',cost_text:'Бесплатно',selected:null,source:'visible_dom'}
 ]);assert.ok(!JSON.stringify(delivery).includes('75'));
});
test('Ali native delivery refuses ambiguous blocks and unrecognized date-area conditions',()=>{
 for(const options of [{roots:0},{roots:2},{lists:2},{count:9},{extraDateElement:true},{duplicateMethod:true}])assert.equal(aliFixture(options),undefined);
 assert.equal(aliFixture({hiddenOption:0}).options.length,1);
});

test('a document URL change while reading the native delivery widget rejects the whole PDP',()=>{
 assert.equal(fixture({changed:true,rawResult:true}).error,'PAGE_CHANGED');
});

test('native delivery address prompts are not reported as a warehouse',()=>{
 const delivery=fixture({secondAddressLine:'Укажите полный адрес'});
 assert.equal(delivery.ships_from_text,null);assert.equal(delivery.address_note_text,'Укажите полный адрес');
 assert.equal(fixture().address_note_text,null);
});

test('Fresh native courier delivery requires its own channel and offer proof and retains the address prompt',()=>{
 const delivery=fixture({fresh:true,methods:['Курьером Ozon fresh'],secondAddressLine:'Укажите полный адрес'});
 assert.equal(delivery.product_sku,'123');assert.equal(delivery.options[0].method_text,'Курьером Ozon fresh');assert.equal(delivery.options[0].fulfillment_mode,'courier');
 assert.equal(delivery.ships_from_text,null);assert.equal(delivery.address_note_text,'Укажите полный адрес');
 assert.equal(fixture({fresh:true,wrongFreshSKU:true,rawResult:true}).error,'FRESH_OFFER_UNVERIFIED');
});

function wbFixture({wrongSKU=false,summaries=1,blocks=1,infos=1,hidden=false,oversized=false,unknownSibling=false}={}){
 const saved=Object.fromEntries(['document','location','getComputedStyle'].map(key=>[key,globalThis[key]]));
 const url='https://www.wildberries.ru/catalog/123/detail.aspx';
 const element=(innerText,hidden=false)=>({innerText,getClientRects:()=>hidden?[]:[{width:100,height:20}],getAttribute:()=>null});
 const caption=oversized?'x'.repeat(301):'Завтра, склад WB';
 const info=element(caption);
 const block={...element(caption+(unknownSibling?' Unrecognized delivery condition':''),hidden),querySelectorAll:selector=>selector==='[class^="deliveryInfoWrap--"]'?Array(infos).fill(info):[]};
 const summary={...element(caption),querySelectorAll:selector=>selector==='[class^="productPageDelivery--"]'?Array(blocks).fill(block):[]};
 const selector='.product-page[data-testid="123"] :is([class^="productSummary--"],[class*=" productSummary--"])';
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
 globalThis.document={title:'Fixture shirt',body:{innerText:'Fixture shirt'},querySelector:()=>null,querySelectorAll:s=>s==='h1'?[element('Fixture shirt')]:s===selector&&!wrongSKU?Array(summaries).fill(summary):[]};
 try{return readPage({store:'wildberries',kind:'product',expectedURL:url}).items?.[0]?.delivery;}
 finally{for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}
test('WB native delivery preserves its SKU-bound caption without inventing delivery methods or fees',()=>{
 const delivery=wbFixture();assert.deepEqual(delivery,{product_sku:'123',source:'visible_dom',summary_text:'Завтра, склад WB',to_text:null,ships_from_text:null,options:[]});
});
test('WB native delivery rejects another SKU, ambiguous wrappers, hidden captions and missing conditions',()=>{
 for(const options of [{wrongSKU:true},{summaries:2},{blocks:2},{infos:2},{hidden:true},{oversized:true},{unknownSibling:true}])assert.equal(wbFixture(options),undefined);
});

function lamodaFixture({roots=1,cities=1,duplicateMethod=false,hiddenOption=-1,unknownRow=false,longCaption=false,caption='послезавтра, от 429 ₽',extraCondition=false,outsideCondition=false}={}){
 const saved=Object.fromEntries(['document','location','getComputedStyle'].map(key=>[key,globalThis[key]]));
 const url='https://www.lamoda.ru/p/mp002xm0fixture/';
 const element=(innerText,hidden=false)=>({innerText,tagName:'SPAN',getClientRects:()=>hidden?[]:[{width:100,height:20}],getAttribute:()=>null});
 const city=element('г. Fixture'),cityParent={...element('Доставим в г. Fixture'),tagName:'DIV'};city.parentElement=cityParent;
 const rowTypes=['courier','pickup'];
 const rows=rowTypes.map((type,index)=>{
  const method=element(type==='courier'?'Курьером':'В пункт выдачи');
  const terms=element(longCaption?'x'.repeat(301):index===0?caption:'послезавтра, от 329 ₽');
  const parent={...element(method.innerText+' — '+terms.innerText),children:[method,terms]};method.parentElement=parent;method.nextElementSibling=terms;
  if(extraCondition)parent.children.push(element('Unrecognized condition'));
  return {...element(parent.innerText+(outsideCondition?' Unrecognized outside condition':''),index===hiddenOption),matches:selector=>selector==='.ui-product-page__delivery-info-'+type,querySelectorAll:selector=>selector==='.ui-product-page__delivery-action-'+type?Array(duplicateMethod?2:1).fill(method):[]};
 });
 const tryon={...element('Можно примерить перед покупкой'),matches:selector=>selector==='.ui-product-page__delivery-info-tryon-or-verify',querySelectorAll:()=>[]};
 if(unknownRow)rows.push({...element('Unrecognized shipping insurance'),matches:()=>false});
 const root={...element('Delivery info'),querySelectorAll:selector=>selector==='.ui-product-page__delivery-action-city'?Array(cities).fill(city):selector===':scope > div'?[cityParent,...rows,tryon]:[]};cityParent.parentElement=root;
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
 globalThis.document={title:'Fixture shirts',body:{innerText:'Fixture shirts'},querySelector:()=>null,querySelectorAll:selector=>selector==='h1'?[element('Fixture shirts')]:selector==='.ui-product-page__delivery-info'?Array(roots).fill(root):[]};
 try{return readPage({store:'lamoda',kind:'product',expectedURL:url}).items?.[0]?.delivery;}
 finally{for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}
test('Lamoda native delivery reads courier and pickup lower-bound costs and excludes fitting prose',()=>{
 const delivery=lamodaFixture();assert.equal(delivery.product_sku,'mp002xm0fixture');assert.equal(delivery.to_text,'г. Fixture');
 assert.deepEqual(delivery.options,[
  {method_text:'Курьером',fulfillment_mode:'courier',when_text:'послезавтра',cost_text:'от 429 ₽',selected:null,source:'visible_dom'},
  {method_text:'В пункт выдачи',fulfillment_mode:'pickup',when_text:'послезавтра',cost_text:'от 329 ₽',selected:null,source:'visible_dom'}
 ]);assert.ok(!JSON.stringify(delivery).includes('примерить'));
});
test('Lamoda delivery keeps fee conditions and does not discard an unsplittable caption',()=>{
 assert.equal(lamodaFixture({caption:'послезавтра, от 429 ₽ при выкупе'}).options[0].cost_text,'от 429 ₽ при выкупе');
 const option=lamodaFixture({caption:'стоимость и дата после уточнения адреса'}).options[0];assert.equal(option.when_text,'стоимость и дата после уточнения адреса');assert.equal(option.cost_text,null);
});
test('Lamoda delivery rejects ambiguous roots, city and method controls and unknown meaningful rows',()=>{
 for(const options of [{roots:2},{cities:2},{duplicateMethod:true},{unknownRow:true},{longCaption:true},{extraCondition:true},{outsideCondition:true}])assert.equal(lamodaFixture(options),undefined);
 assert.equal(lamodaFixture({hiddenOption:0}).options.length,1);
});

test('Ozon delivery never drops additional visible conditions in a method body, option row or address caption',()=>{
 for(const options of [{bodySuffix:' Только при заказе от 5000 ₽'},{rowSuffix:' Только при заказе от 5000 ₽'},{addressSuffix:' Только при заказе от 5000 ₽'}])assert.equal(fixture(options),undefined);
});
test('Ali delivery never reports an unconditional free fee while a condition is outside the parsed price span',()=>{
 for(const options of [{extraRowCondition:true},{extraSummaryCondition:true}])assert.equal(aliFixture(options),undefined);
});

test('native Ozon stock caption is preserved separately without becoming a delivery method or stock proof',()=>{
 const delivery=fixture({stock:true});assert.equal(delivery.stock_note_text,'В наличии — осталось 7 штук!');
 assert.equal(delivery.options.length,2);assert.equal(delivery.options[0].method_text,'Курьером Ozon');
 assert.equal(delivery.available,undefined);assert.equal(delivery.stock_verified,undefined);
});
test('stock-caption recognition never skips unknown fee conditions or ambiguous native stock rows',()=>{
 for(const options of [{stock:true,stockExtra:' Только при заказе от 5000 ₽'},{stock:true,duplicateStock:true},{stock:true,stockIcon:false},{stock:true,stockTitle:'При заказе от 5000 ₽'}])assert.equal(fixture(options),undefined);
});
