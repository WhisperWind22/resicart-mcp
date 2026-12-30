import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';

const product='https://www.ozon.ru/product/fixture-shirt-123/';
const search='https://www.ozon.ru/search/?text=shirt';
const priceSelector='[itemprop="price"],[class*="price"],[data-testid="product-price"]';
function element(text='',{tag='SPAN',style={},children=[],attrs={}}={}){
 const node={nodeType:1,tagName:tag,style,parentElement:null,childNodes:children.length?children:[{nodeType:3,textContent:text}],
  get innerText(){return this.childNodes.map(child=>child.innerText??child.textContent??'').join(' ');},
  getClientRects:()=>style.display==='none'?[]:[{width:100,height:20}],getAttribute:key=>attrs[key]??null};
 for(const child of node.childNodes)child.parentElement=node;
 return node;
}
function withDocument(url,selectors,fn){
 const saved=new Map(['location','document','getComputedStyle'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 globalThis.location={href:url};
 globalThis.getComputedStyle=node=>({visibility:'visible',display:'block',textDecorationLine:'none',...node.style});
 globalThis.document={title:'Fixture product',readyState:'complete',visibilityState:'visible',body:{innerText:'Fixture product'},querySelector:()=>null,querySelectorAll:selector=>selectors.get(selector)??[]};
 try{return fn();}finally{for(const [key,value]of saved)if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}
}
function readProduct({objects=[],prices=[],descriptions=[],paginators=[],revealDetails=false}={}){
 const selectors=new Map([['h1',[element('Fixture shirt')]],['[data-widget="webPrice"]',prices],
  ['[data-widget="webDescription"] #section-description',descriptions],
  ['[data-widget="blockVertical"] > [data-widget="paginator"]',paginators],
  ['script[type="application/ld+json"]',objects.map(o=>({textContent:JSON.stringify(o)}))]]);
 return withDocument(product,selectors,()=>readPage({store:'ozon',kind:'product',expectedURL:product,revealDetails}));
}
function readCatalogue({prices=[],labels=['Fixture shirt'],cardText='Fixture shirt'}={}){
 const links=labels.map(label=>Object.assign(element(label),{href:product,title:''}));
 const card=Object.assign(element(cardText),{
  querySelector:selector=>selector===priceSelector?prices[0]??null:null,
  querySelectorAll:selector=>selector===priceSelector?prices:selector==='a[href]'?links:[]
 });
 for(const node of [...links,...prices])node.parentElement=card;
 for(const link of links)link.closest=()=>card;
 return withDocument(search,new Map([['a[href]',links]]),()=>readPage({store:'ozon',expectedURL:search}));
}

test('Ozon uses the rendered description body and ignores package contents and empty placeholders',()=>{
 const placeholder=element('Описание',{tag:'H2'}),heading=element('Описание',{tag:'H2'});
 const empty=Object.assign(element('',{children:[placeholder]}),{querySelector:()=>placeholder});
 const packageContents=Object.assign(element('Комплектация Клеммы — 3 шт.'),{querySelector:()=>null});
 const description=Object.assign(element('',{children:[heading,element('Клемма соединяет два проводника.')]}),{querySelector:()=>heading});
 assert.equal(readProduct({descriptions:[packageContents,empty]}).items[0].description,null);
 assert.equal(readProduct({descriptions:[packageContents,empty,description]}).items[0].description,'Клемма соединяет два проводника.');
});

test('only the observed unique empty native PDP paginator can be revealed',()=>{
 const calls=[];
 const paginator=Object.assign(element(),{isConnected:true,querySelector:s=>s===':scope > [data-widget-disallow="[5]"]'?{}:null,scrollIntoView:options=>calls.push(options)});
 assert.equal(readProduct({paginators:[paginator]}).product_details_pending,true);
 assert.deepEqual(calls,[]);
 assert.deepEqual(readProduct({paginators:[paginator],revealDetails:true}).details_action,{attempted:true,outcome:'dispatched'});
 assert.deepEqual(calls,[{block:'start',behavior:'instant'}]);
 assert.deepEqual(readProduct({paginators:[paginator,paginator],revealDetails:true}).details_action,{attempted:false,outcome:'not_ready'});
 assert.equal(calls.length,1);
});
test('Ozon image-only description ignores the expand button and reads only exact-SKU structured text',()=>{
 const heading=element('Описание',{tag:'H2'}),expand=element('Показать полностью',{tag:'BUTTON'});
 const section=Object.assign(element('Описание\nПоказать полностью'),{querySelector:s=>s==='h2'?heading:null,querySelectorAll:s=>s==='button'?[expand]:[]});
 const bound={'@type':'Product',url:product,sku:'123',name:'Fixture shirt',description:'Описание товара от продавца'};
 const observations=[{...bound,url:'https://www.ozon.ru/product/other-456/',sku:'456',description:'Описание другого товара'},bound];
 assert.equal(readProduct({descriptions:[section],objects:observations}).items[0].description,bound.description);
 assert.equal(readProduct({descriptions:[section],objects:observations.slice(0,1)}).items[0].description,null);
});
test('catalogue skips a struck-through or hidden first price and retains the visible condition',()=>{
 for(const old of [element('1 999 ₽',{tag:'DEL'}),element('1 999 ₽',{style:{textDecorationLine:'line-through'}}),element('1 999 ₽',{style:{display:'none'}})]){
  const r=readCatalogue({prices:[old,element('999 ₽ с картой')]});
  assert.equal(r.items[0].price_text,'999 ₽ с картой');
 }
});
test('PDP excludes old descendant prices without discarding current payment conditions',()=>{
 const price=element('',{children:[element('1 999 ₽',{tag:'S'}),element('999 ₽ с картой'),element('1 199 ₽ без карты')]});
 const r=readProduct({prices:[price]});
 assert.equal(r.items[0].price_text,'999 ₽ с картой 1 199 ₽ без карты');
 assert.deepEqual(r.items[0].price_candidates,[{text:'999 ₽ с картой 1 199 ₽ без карты',source:'visible_dom'}]);
 const validated=validatePageResult('ozon',r,product,1);
 assert.deepEqual(validated.items[0].prices?.map(x=>[x.amount,x.kind]),[[999,'store_card'],[1199,'regular']]);
 assert.equal(validated.items[0].price_verified,false);assert.equal(validated.items[0].variant_verified,false);
 assert.equal(validated.items[0].stock_verified,false);assert.equal(validated.address_verified,false);
});
test('native Ozon PDP price excludes the drawn historical amount and keeps both bank conditions',()=>{
 const historical=Object.assign(element('5 000 ₽'),{matches:selector=>selector.split(',').includes('.pdp_j6b > span.pdp_jb4.pdp_b5j.pdp_j3b')});
 const price=element('',{children:[element('891 ₽ С банками'),element('',{children:[element('990 ₽'),historical]}),element('С другими банками')]});
 assert.equal(readProduct({prices:[price]}).items[0].price_text,'891 ₽ С банками 990 ₽ С другими банками');
});
test('an old-only price is unknown instead of becoming the current price',()=>{
 assert.equal(readProduct({prices:[element('1 999 ₽',{tag:'DEL'})]}).items[0].price_text,null);
 assert.equal(readCatalogue({prices:[element('1 999 ₽',{tag:'DEL'})]}).items[0].price_text,null);
});
test('inline fragments retain decimal price text and ignore comment nodes',()=>{
 const inline=text=>element(text,{style:{display:'inline'}});
 const price=element('',{children:[inline('1'),{nodeType:8,textContent:'untrusted comment'},inline('999'),inline(',50 ₽ с картой')]});
 assert.equal(readProduct({prices:[price]}).items[0].price_text,'1999,50 ₽ с картой');
});
test('oversized price text is unknown rather than cutting off its payment condition',()=>{
 const price=element('999 ₽ '+' '.repeat(4)+'условие '.repeat(30)+'с картой');
 assert.equal(readProduct({prices:[price]}).items[0].price_text,null);
});
test('unscoped card text with two active amounts does not pick one by text order',()=>{
 const r=readCatalogue({cardText:'Fixture shirt 999 ₽ с картой 1 199 ₽ без карты'});
 assert.equal(r.items[0].price_text,null);
});
test('an unscoped single amount cannot lose a payment condition',()=>{
 for(const price of ['999 ₽ по промокоду','от 999 ₽ в месяц','999 ₽ с WB Кошельком']){
  assert.equal(readCatalogue({cardText:'Fixture shirt '+price}).items[0].price_text,null);
 }
});
test('a later same-product rating link cannot replace the observed catalogue title',()=>{
 const r=readCatalogue({labels:['Вау-цены','Fixture shirt','4,9']});
 assert.equal(r.items?.[0]?.name,'Fixture shirt');
});
test('marketing links alone cannot become a catalogue product name',()=>{
 assert.equal(readCatalogue({labels:['Вау-цены','Чёрная пятница']}).error,'CATALOG_NOT_READY');
});
test('contradictory JSON-LD product SKU cannot contribute a price to the current URL',()=>{
 const r=readProduct({objects:[{'@type':'Product',url:product,sku:'456',name:'Other variant',offers:{price:5,priceCurrency:'RUB'}}]});
 assert.equal(r.items[0].name,'Fixture shirt');assert.equal(r.items[0].price_text,null);
 assert.deepEqual(r.items[0].price_candidates,[]);
});
test('an empty structured URL cannot implicitly bind an unrelated product to the current page',()=>{
 for(const url of ['', '   ']){
  const r=readProduct({objects:[{'@type':'Product',url,name:'Unbound recommendation',offers:{price:5,priceCurrency:'RUB'}}]});
  assert.equal(r.items[0].price_text,null);
 }
});
test('an offer explicitly naming another product cannot inherit the parent product identity',()=>{
 for(const offer of [
  {url:'https://www.ozon.ru/product/other-456/'},
  {url:product+'?variant=456'},
  {itemOffered:{'@type':'Product',sku:'456'}},
  {itemOffered:{'@type':'Product',url:'https://www.ozon.ru/product/other-456/'}}
 ]){
  const r=readProduct({objects:[{'@type':'Product',url:product,sku:'123',name:'Fixture shirt',offers:{price:5,priceCurrency:'RUB',...offer}}]});
  assert.equal(r.items[0].price_text,null);assert.deepEqual(r.items[0].price_candidates,[]);
 }
});
test('matching JSON-LD identity still supplies an explicitly unverified fallback price',()=>{
 const r=readProduct({objects:[{'@type':'Product',url:'https://ozon.ru/product/canonical-shirt-123/',sku:'123',name:'Fixture shirt',offers:{url:product,price:199,priceCurrency:'RUB'}}]});
 assert.equal(r.items[0].price_text,'199 RUB');assert.equal(r.items[0].price_source,'json_ld');
 assert.equal(r.items[0].price_verified,false);assert.equal(r.address_verified,false);
});
