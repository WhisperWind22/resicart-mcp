import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';

// A catalog observation must retain the conditions of its recognized price
// block when it crosses the isolated-reader boundary into MCP product fields.
function catalogPrice(value,{hidden=false,struck=false,recognized=true,hashedRoots=0,priceClass='.c35_6_4-a',tileRoot=true,widget=true,mixedSKU=false,oldPrice=null,oldClass=null}={}){
 const saved={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const url='https://www.ozon.ru/search/?text=fixture',product='https://www.ozon.ru/product/fixture-123/';
 const shown={getClientRects:()=>[{width:100,height:100}]};
 const name={...shown,innerText:'Fixture product'};
 const price={...shown,tagName:struck?'DEL':'SPAN',innerText:value,style:{display:hidden?'none':'inline',visibility:'visible'}};
 if(oldPrice!==null)price.childNodes=[{nodeType:3,textContent:value},{nodeType:1,tagName:'SPAN',childNodes:[{nodeType:3,textContent:oldPrice}],style:{textDecorationLine:oldClass?'none':'line-through'},matches:selector=>selector.split(',').includes(oldClass)}];
 const card={...shown,tagName:'DIV',innerText:'Fixture product '+value+' 280 ед осталось',
  matches:selector=>selector==='.tile-root[data-index]'&&tileRoot,
  closest:selector=>selector==='[data-widget="tileGridDesktop"]'&&widget?{...shown}:null,
  querySelector:selector=>selector==='img'?null:selector.includes('itemprop="name"')?name:recognized&&selector.includes('itemprop="price"')?price:null,
  querySelectorAll:selector=>selector.split(',').includes(priceClass)?Array(hashedRoots).fill(price):selector==='a[href]'?mixedSKU?[anchor,{href:'https://www.ozon.ru/product/foreign-456/'}]:[anchor]:recognized&&selector.includes('itemprop="price"')?[price]:[]};
 price.parentElement=card;
 const anchor={...shown,href:product,innerText:'Fixture product',closest:()=>card};
 globalThis.location={href:url};
 globalThis.getComputedStyle=node=>({display:'block',visibility:'visible',...node.style});
 globalThis.document={title:'Fixture catalog',body:{innerText:'Fixture catalog'},querySelectorAll:selector=>selector==='a[href]'?[anchor]:[]};
 try{
  const raw=readPage({store:'ozon',expectedURL:url});
  return validatePageResult('ozon',raw,url,1).items[0];
 }finally{for(const [key,value]of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}

test('catalog price carries its visible source and card conditions through MCP validation',()=>{
 const row=catalogPrice('1 000 ₽ с картой 1 200 ₽ без карты');
 assert.equal(row.price_text,'1 000 ₽ с картой 1 200 ₽ без карты');
 assert.equal(row.price_source,'visible_dom');
 assert.deepEqual(row.price_candidates,[{text:row.price_text,source:'visible_dom'}]);
 assert.deepEqual(row.prices.map(x=>({amount:x.amount,kind:x.kind,condition_text:x.condition_text})),[
  {amount:1000,kind:'store_card',condition_text:'с картой'},
  {amount:1200,kind:'regular',condition_text:'без карты'}
 ]);
 assert.equal(row.price_verified,false);assert.equal(row.stock_verified,false);
});

test('catalog promo and ambiguous multi-price blocks remain conditional observations',()=>{
 const promo=catalogPrice('999 ₽ по промокоду');
 assert.deepEqual(promo.price_candidates,[{text:'999 ₽ по промокоду',source:'visible_dom'}]);
 assert.equal(promo.prices[0].kind,'promo');
 const ambiguous=catalogPrice('999 ₽ 1 199 ₽');
 assert.equal(ambiguous.price_source,'visible_dom');
 assert.equal(ambiguous.prices[0].amount,null);
});

test('missing, hidden and struck catalog prices do not acquire a source or candidates',()=>{
 for(const options of [{recognized:false},{hidden:true},{struck:true}]){
  const row=catalogPrice('999 ₽',options);
  assert.equal(row.price_text,null);assert.equal(row.price_source,null);
  assert.deepEqual(row.price_candidates,[]);assert.deepEqual(row.prices,[]);
 }
});


test('observed Ozon tile price class is read only inside its native grid card',()=>{
 const row=catalogPrice('226\u2009₽',{recognized:false,hashedRoots:1});
 assert.equal(row.price_text,'226 ₽');assert.equal(row.price_source,'visible_dom');
 assert.deepEqual(row.price_candidates,[{text:'226 ₽',source:'visible_dom'}]);
 assert.equal(row.prices[0].amount,226);
});

test('observed Ozon tile price cannot leak from ambiguous or foreign card contexts',()=>{
 for(const options of [{hashedRoots:2},{hashedRoots:1,tileRoot:false},{hashedRoots:1,widget:false},{hashedRoots:1,mixedSKU:true}]){
  const row=catalogPrice('226 ₽',{recognized:false,...options});
  assert.equal(row.price_text,null);assert.equal(row.price_source,null);assert.deepEqual(row.price_candidates,[]);
 }
});

test('observed Ozon tile price excludes a hidden root and struck old amount',()=>{
 assert.equal(catalogPrice('226 ₽',{recognized:false,hashedRoots:1,hidden:true}).price_text,null);
 assert.equal(catalogPrice('226 ₽',{recognized:false,hashedRoots:1,struck:true}).price_text,null);
 const row=catalogPrice('226 ₽',{recognized:false,hashedRoots:1,oldPrice:'938 ₽'});
 assert.equal(row.price_text,'226 ₽');assert.equal(row.prices[0].amount,226);
 assert.ok(!row.price_text.includes('938'));assert.ok(!row.price_text.includes('280'));
});


test('observed Ozon old-price class is excluded even when its strike is drawn without text decoration',()=>{
 const row=catalogPrice('226 ₽',{recognized:false,hashedRoots:1,oldPrice:'938 ₽',oldClass:'.c35_6_4-b'});
 assert.equal(row.price_text,'226 ₽');assert.equal(row.prices[0].amount,226);
 const other=catalogPrice('226 ₽',{recognized:false,hashedRoots:1,oldPrice:'938 ₽',oldClass:'.c35_6_4-b7'});
 assert.ok(other.price_text.includes('938'));assert.equal(other.prices[0].amount,null);
});

test('current Ozon tile version yields its active price with a drawn old price excluded',()=>{
 const row=catalogPrice('213 ₽',{recognized:false,hashedRoots:1,priceClass:'.c35_6_5-a',oldPrice:'1 000 ₽',oldClass:'.c35_6_5-b'});
 assert.equal(row.price_text,'213 ₽');
 assert.equal(row.prices[0].amount,213);
});

test('Ozon c36_0_2 preserves observed payment text and drops duplicate old prices and badges',()=>{
 const opts={recognized:false,hashedRoots:1,priceClass:'.c36_0_2-a'};
 for(const [oldClass,oldPrice] of [['.c36_0_2-b','2 412 ₽ 2 412 ₽'],['.c36_0_2-b7','−44%']]){
  const row=catalogPrice('1 337 ₽ с картой',{...opts,oldPrice,oldClass});
  assert.equal(row.price_text,'1 337 ₽ с картой');
  assert.equal(row.prices[0].kind,'store_card');
  assert.equal(row.prices[0].amount,1337);
 }
});

test('Ozon c36 tiles preserve active price and ignore duplicated old amounts and discount badges',()=>{
 const opts={recognized:false,hashedRoots:1,priceClass:'.c36_0_0-a'};
 for(const [oldClass,oldPrice] of [['.c36_0_0-b','6 000 ₽ 6 000 ₽'],['.c36_0_0-b7','−85%']]){
  const row=catalogPrice('887 ₽',{...opts,oldPrice,oldClass});
  assert.equal(row.price_text,'887 ₽');assert.equal(row.prices[0].amount,887);
 }
 for(const extra of [{mixedSKU:true},{widget:false},{hashedRoots:2},{hidden:true}]){
  assert.equal(catalogPrice('887 ₽',{...opts,...extra}).price_text,null);
 }
});
