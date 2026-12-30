import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';

// Synthetic public widget shapes observed in Chrome; no captured tracking data.
const root='https://www.ozon.ru/category/supermarket-25000/?miniapp=supermarket&text=milk';
const product='https://www.ozon.ru/product/milk-123/?miniapp=supermarket';
const context={contextTitle:'Ozon fresh',link:'/category/supermarket-25000/?miniapp=supermarket&text={value}'};
const offer=()=>({sku:123,action:{link:'/product/milk-123/?miniapp=supermarket'},multiButton:{expressButton:{type:'addToCart',addToCart:{skuId:'123',
 actionButton:{common:{testInfo:{automatizationId:'freshAddToCart'},action:{id:'addToCart',params:{id:'123',selectedDeliverySchema:'131'}}}},
 quantityButton:{maxItems:10},theme:{styleWrapper:{style:'DEFAULT_FRESH'}}}}}});
const pdp=()=>({sku:'123',deliverySchema:'131',freeRest:10,minAddToCartQuantity:1,firstButton:{backgroundColor:'bgFreshPrimary',action:{id:'addToCart',params:{sku:'123',selectedDeliverySchema:'131'}}}});
function fixture({kind='catalog',url=root,bar={context,text:'milk'},grids=[{items:[offer()]}],offers=[pdp()],raw=null,challenge=false,readyState='complete'}={},run){
 const saved=new Map(['document','location','getComputedStyle','fetch'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));let actions=0;
 const visible={getClientRects:()=>[{}]},img={...visible,src:'https://ir.ozone.ru/milk.jpg',alt:'Milk'},name={...visible,innerText:'Milk'},price={...visible,innerText:'105 ₽'};
 const a={...visible,href:product,innerText:'Milk'},card={...visible,querySelector:selector=>selector==='img'?img:selector.includes('name')?name:selector.includes('price')?price:null,querySelectorAll:()=>[a]};a.closest=()=>card;
 const state=value=>({getAttribute:()=>JSON.stringify(value)});
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});globalThis.fetch=()=>{throw Error('no fetch');};
 globalThis.document={title:challenge?'Доступ ограничен':'Milk',body:{innerText:'Milk'},readyState,visibilityState:'visible',querySelector:()=>null,querySelectorAll:selector=>{
  if(selector==='[id^="state-searchBarDesktop-"][data-state]')return !bar?[]:(Array.isArray(bar)?bar:[bar]).map(value=>
   typeof value==='string'?{getAttribute:()=>value}:state(value));
  if(selector==='[id^="state-tileGridDesktop-"][data-state]')return raw?[{getAttribute:()=>raw}]:grids.map(state);
  if(selector==='[id^="state-webAddToCart-"][data-state]')return offers.map(state);
  if(selector==='a[href]')return [a];
  if(selector==='h1'||selector==='[data-widget="webProductHeading"] h1')return [name];
  if(selector==='[data-widget="webPrice"]')return [price];
  if(selector==='[data-widget="webGallery"] img')return [img];
  return [];
 }};
 try{return run(args=>readPage({store:'ozon_fresh',kind,limit:3,expectedURL:url,...args}),()=>actions);}finally{
  for(const [key,value]of saved)if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];
 }
}
test('Ozon food labels use a single visible composition and explicit basis, independent of column order',()=>{
 for(const store of ['ozon','ozon_fresh']){
  const url=store==='ozon'?product.split('?')[0]:product;
  fixture({kind:'product',url},read=>{
   const node=(innerText,...children)=>({innerText,children,getClientRects:()=>[{}]});
   const h={...node('Состав'),nextElementSibling:{...node('Молоко'),tagName:'P'}};
   const title=node('Пищевая ценность продукта на 100 мл:');
   const rows=node('',node('',node('45'),node('ккал')),node('',node('1,5'),node('жиры')));
   const query=document.querySelectorAll;
   document.querySelectorAll=s=>s==='[data-widget="webDescription"] h3'?[h]:
    s==='[data-widget="webNutritionInfo"]'?[node('',title,rows)]:query(s);
   const food=()=>read({store,groceryDetails:true});
   assert.equal(read({store}).ingredients,undefined);
   assert.equal(food().ingredients,'Молоко');
   assert.deepEqual(food().nutrition,{basis:'на 100 мл',energy_kcal:'45',fat_g:'1,5'});
   rows.children.push(rows.children[0]);assert.equal(food().nutrition,undefined);
   rows.children.pop();title.innerText='Пищевая ценность';assert.equal(food().nutrition,undefined);
   h.nextElementSibling.tagName='H3';assert.equal(food().ingredients,null);
  });
 }
});
test('a bare grid is not a Fresh search: only a bound continuation with valid offers can lack a search bar',()=>{
 const url=root+'&page=2&paginator_token=1234567';
 for(const grids of [[{items:[offer()]}],[{items:[]}]]){
  fixture({url,bar:null,grids},read=>{
   const query=document.querySelectorAll;
   document.querySelectorAll=s=>s==='[data-widget="tileGridDesktop"]'?[{}]:query(s);
   assert.equal(read({expectedQuery:'milk'}).error,'FRESH_CHANNEL_UNVERIFIED');
   const r=read({expectedQuery:'milk',freshFragment:true});
   if(grids[0].items.length)assert.equal(r.items[0].fresh_offer.sku,'123');
   else assert.equal(r.error,'FRESH_OFFER_UNVERIFIED');
   assert.equal(read({expectedQuery:'bread',freshFragment:true}).error,'SEARCH_QUERY_UNVERIFIED');
  });
 }
});
test('Fresh catalog needs native context and a matching Fresh offer, preserving miniapp',()=>{
 fixture({},read=>{const r=read();assert.equal(r.fresh_channel_verified,true);assert.equal(r.items.length,1);assert.equal(r.items[0].url,product);
  assert.deepEqual(r.items[0].fresh_offer,{sku:'123',delivery_schema:'131',purchase_capacity:10});assert.equal(r.items[0].fresh_membership_source,'native_catalog_offer');});
});
test('predicted Fresh categories and brands still require public Fresh offer proof',()=>{
 for(const path of ['frukty-i-yagody-92012000/?category_was_predicted=true','supermarket-25000/protein-rex-145241765/?brand_was_predicted=true']){
  const url='https://www.ozon.ru/category/'+path+'&deny_category_prediction=true&miniapp=supermarket&text=milk';
  fixture({url},read=>assert.equal(read().items[0].url,product));
  fixture({url,bar:{context:{contextTitle:'Ozon',link:context.link},text:'milk'}},read=>assert.equal(read().error,'FRESH_CHANNEL_UNVERIFIED'));
 }
});
test('marketplace routes, missing/duplicate miniapp, missing context and stale query are refused',()=>{
 for(const url of ['https://www.ozon.ru/search/?text=milk','https://www.ozon.ru/category/supermarket-25000/?text=milk',root+'&miniapp=supermarket'])fixture({url},read=>assert.equal(read().error,'FRESH_CHANNEL_UNVERIFIED'));
 for(const bar of [null,{context:{contextTitle:'Ozon',link:context.link},text:'milk'},{context:{...context,link:'/search/?text={value}'},text:'milk'}])fixture({bar},read=>assert.equal(read().error,'FRESH_CHANNEL_UNVERIFIED'));
 fixture({bar:{context,text:'bread'}},read=>assert.equal(read().error,'SEARCH_QUERY_UNVERIFIED'));
 fixture({challenge:true},read=>assert.equal(read().error,'CHALLENGE_REQUIRED'));
});
test('Fresh retries absent widgets during interactive document readiness',()=>{
 for(const args of [{bar:null},{grids:[]},{kind:'product',url:product,offers:[]}]){
  fixture({...args,readyState:'interactive'},read=>assert.equal(read().error,'CATALOG_NOT_READY'));
 }
 fixture({readyState:'interactive',raw:'not JSON'},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
 fixture({readyState:'interactive',grids:[{items:[]}]},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
 fixture({grids:[]},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
});
test('only missing native widget states in a new completed Fresh search can settle',()=>{
 const search={expectedQuery:'milk',settleFreshSearch:true};
 for(const [args,error] of [[{bar:null},'FRESH_CHANNEL_UNVERIFIED'],[{grids:[]},'FRESH_OFFER_UNVERIFIED'],
  [{bar:null,grids:[]},'FRESH_CHANNEL_UNVERIFIED']]){
  fixture(args,read=>{
   assert.deepEqual(read(search),{error,fresh_widgets_pending:true});
   assert.deepEqual(read({expectedQuery:'milk'}),{error});
  });
  fixture({...args,readyState:'interactive'},read=>assert.deepEqual(read(search),{error:'CATALOG_NOT_READY'}));
 }
 fixture({kind:'product',url:product,bar:null},read=>assert.deepEqual(read(search),{error:'FRESH_CHANNEL_UNVERIFIED'}));
 fixture({kind:'product',url:product,offers:[]},read=>assert.deepEqual(read(search),{error:'FRESH_OFFER_UNVERIFIED'}));
});
test('Fresh search does not settle invalid context, query, offers, or challenges',()=>{
 const search={expectedQuery:'milk',settleFreshSearch:true},invalid=offer();
 invalid.multiButton.expressButton.addToCart.skuId='999';
 for(const [args,error] of [
  [{url:'https://www.ozon.ru/search/?text=milk',bar:null},'FRESH_CHANNEL_UNVERIFIED'],
  [{bar:{context:{...context,contextTitle:'Ozon'},text:'milk'},grids:[]},'FRESH_CHANNEL_UNVERIFIED'],
  [{bar:[{context,text:'milk'},{context,text:'milk'}],grids:[]},'FRESH_CHANNEL_UNVERIFIED'],
  [{bar:'not JSON',grids:[]},'FRESH_OFFER_UNVERIFIED'],
  [{bar:{context,text:'bread'},grids:[]},'SEARCH_QUERY_UNVERIFIED'],
  [{url:root.replace('&text=milk',''),bar:null},'SEARCH_QUERY_UNVERIFIED'],
  [{url:root+'&text=milk',bar:null},'SEARCH_QUERY_UNVERIFIED'],
  [{url:root.replace('milk','bread'),bar:null},'SEARCH_QUERY_UNVERIFIED'],
  [{grids:[{items:[]}]},'FRESH_OFFER_UNVERIFIED'],
  [{grids:[{items:[invalid]}]},'FRESH_OFFER_UNVERIFIED'],
  [{raw:'not JSON'},'FRESH_OFFER_UNVERIFIED'],
  [{bar:null,grids:[{items:[invalid]}]},'FRESH_CHANNEL_UNVERIFIED'],
  [{bar:null,challenge:true},'CHALLENGE_REQUIRED']
 ])fixture(args,read=>assert.deepEqual(read(search),{error}));
});
test('Fresh search separately verifies the requested text in the route and native bar',()=>{
 const query='  молоко + 2,5%  ',url=new URL(root);
 url.searchParams.set('text',query);
 fixture({url:url.href,bar:{context,text:query}},read=>{
  const result=read({expectedQuery:query,settleFreshSearch:true});
  assert.equal(result.search_query,query);
  assert.equal(result.items[0].fresh_offer.sku,'123');
  assert.deepEqual(read({expectedQuery:query.trim(),settleFreshSearch:true}),{error:'SEARCH_QUERY_UNVERIFIED'});
 });
});
test('branding or food names cannot substitute for Fresh offer identity',()=>{
 const mutations=[r=>delete r.multiButton,r=>r.multiButton.expressButton.addToCart.skuId='999',r=>r.multiButton.expressButton.addToCart.actionButton.common.action.params.id='999',
  r=>r.multiButton.expressButton.addToCart.theme.styleWrapper.style='DEFAULT',r=>r.multiButton.expressButton.addToCart.quantityButton.maxItems=0,
  r=>r.multiButton.expressButton.addToCart.quantityButton.maxItems=true,r=>r.action.link='/product/milk-123/'];
 for(const mutate of mutations){const row=offer();mutate(row);fixture({grids:[{items:[row]}]},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));}
 fixture({raw:'not JSON'},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
 fixture({raw:'x'.repeat(524289)},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
});
test('Fresh PDP proves its own SKU/schema/style/capacity without executing cart actions',()=>{
 fixture({kind:'product',url:product},(read,count)=>{const r=read();assert.equal(r.items[0].fresh_membership_source,'native_product_offer');assert.equal(r.items[0].fresh_offer.sku,'123');assert.equal(count(),0);});
 for(const mutate of [r=>r.sku='999',r=>r.firstButton.action.params.sku='999',r=>r.firstButton.action.params.selectedDeliverySchema='999',r=>r.freeRest=0,r=>r.firstButton.backgroundColor='bgPrimary']){
  const row=pdp();mutate(row);fixture({kind:'product',url:product,offers:[row]},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
 }
 fixture({kind:'product',url:product,offers:[]},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
 fixture({kind:'reviews',url:product},read=>assert.equal(read().error,'REVIEWS_NOT_OBSERVED'));
});

test('nested native PDP offer crosses reader and adapter validation with exact SKU proof',()=>{
 const flat=pdp(),{firstButton,...fields}=flat;const nested={firstButton:{...fields,isInCart:false,toCart:firstButton}};
 fixture({kind:'product',url:product,offers:[nested]},read=>{const r=read();
  assert.equal(validatePageResult('ozon_fresh',r,product,1).items[0].fresh_offer.sku,'123');});
 for(const mutate of [x=>x.firstButton.sku='999',x=>x.firstButton.toCart.action.params.sku='999',x=>x.firstButton.freeRest=0]){
  const row=structuredClone(nested);mutate(row);fixture({kind:'product',url:product,offers:[row]},read=>assert.equal(read().error,'FRESH_OFFER_UNVERIFIED'));
 }
});

test('observed bread category still requires Fresh widget and per-SKU proof',()=>{
 const url='https://ozon.ru/category/hleb-94622000/?miniapp=supermarket&text=milk';
 fixture({url},read=>assert.equal(read().items[0].fresh_offer.sku,'123'));
 fixture({url,bar:null},read=>assert.equal(read().error,'FRESH_CHANNEL_UNVERIFIED'));
});
