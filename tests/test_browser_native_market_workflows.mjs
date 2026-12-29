import test from 'node:test';
import assert from 'node:assert/strict';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {comparisonPrice,planGroceryList} from '../extensions/resicart-browser-mcp/market-search.mjs';
import {normalizeObservedPrices} from '../extensions/resicart-browser-mcp/price-observations.mjs';
import {productFields} from '../extensions/resicart-browser-mcp/observations.mjs';
import {searchURL,samePageURL} from '../extensions/resicart-browser-mcp/schema.mjs';

const call=(adapter,name,args)=>new MCP(adapter).handle({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});
const price=(amount,kind='unknown')=>({amount,currency:'RUB',kind,source:'visible_dom'});
const item=(sku,amount,value,count)=>({name:'Молоко '+sku,sku,prices:[price(amount)],rating:{value,count}});

test('search compares only a single observed payment basis and keeps cross-store SKU collisions',async()=>{
 const adapter={clock:()=>0,permitted:async()=>{},execute:async(name,{store})=>{
  if(store==='lamoda')throw Error('CHALLENGE_REQUIRED');
  if(store==='samokat')return {items:[item('7',110,4.8,20),{...item('9',70,5,50),name:'Лимонад'}]};
  return {items:[item('7',100,4.7,30),item('7',100,4.7,30),item('8',80,3.5,100),
   {...item('1',90,5,50),prices:[price(90,'wallet'),price(150,'regular')]}]};
 }};
 const search=async sort=>(await call(adapter,'search_marketplaces',{query:'молоко',stores:['samokat','ozon','lamoda'],min_rating:4.7,max_price:110,sort})).result.structuredContent;
 const byPrice=await search('price');
 assert.deepEqual(byPrice.items.map(x=>[x.store,x.comparison_price_rub]),[['ozon',100],['samokat',110]]);
 assert.deepEqual(byPrice.errors,[{store:'lamoda',error:'CHALLENGE_REQUIRED'}]);
 assert.equal((await search('rating')).items[0].store,'samokat');
 assert.equal((await search('popularity')).items[0].store,'ozon');
 assert.equal(comparisonPrice({prices:[price(100),price(110)]}),null);
 assert.equal(comparisonPrice({prices:[price(100,'subscription')]}),null);
 assert.equal(comparisonPrice({prices:[price(100,'subscription')]},'subscription'),100);
});

test('public search retains regional product references and rejects other regions',()=>{
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false}},['petrovich'],{clock:()=>0});
 const first='https://petrovich.ru/product/123/',second='https://moscow.petrovich.ru/product/123/';
 adapter.refs.set('petrovich|'+first,10000);
 adapter.refs.set('petrovich|'+second,20000);
 assert.equal(adapter.resolveProduct('petrovich',first),first);
 assert.equal(adapter.resolveProduct('petrovich',second),second);
 assert.equal(samePageURL('petrovich',first,second),false);
});

test('search keeps exact text on known category and regional redirects',()=>{
 const dns=searchURL('dns','телефон'),region=searchURL('eapteka','маска');
 const category=dns+'&category=abcdef0123456789';
 assert.ok(samePageURL('dns',dns,category));
 for(const url of [category+'&q=other',category+'&sort=price',category+'0',category.replace('q=','q=x')])assert.equal(samePageURL('dns',dns,url),false);
 assert.ok(samePageURL('eapteka',region,region.replace('/search/','/spb/search/')));
 assert.equal(samePageURL('eapteka',region,region.replace('/search/','/account/search/')),false);
});

test('common grocery query keeps both stores on the first page, even with percent or an unsupported path',async()=>{
 const adapter={clock:()=>0,permitted:async()=>{},execute:async(name,{store,query})=>{
  const url=searchURL(store,query);
  if(store==='lenta')assert.equal(decodeURIComponent(new URL(url).pathname),'/search/молоко 3,2%/');
  return {items:[item('1',100,5,5),item('2',120,4,1)]};
 }};
 const search=async query=>(await call(adapter,'search_marketplaces',{query,stores:['magnit','lenta'],limit:2})).result.structuredContent;
 assert.deepEqual((await search('молоко 3,2%')).items.map(x=>x.store),['magnit','lenta']);
 const partial=await search('чай/кофе');
 assert.deepEqual(partial.items.map(x=>x.store),['magnit','magnit']);
 assert.deepEqual(partial.errors,[{store:'lenta',error:'SEARCH_UI_REQUIRED'}]);
});

test('permission refusal on a later store prevents even the first request',async()=>{
 let sent=false;
 const adapter={permitted:async id=>{if(id==='lamoda')throw Error('STORE_PERMISSION_REQUIRED');},execute:async()=>{sent=true;}};
 const response=await call(adapter,'search_marketplaces',{query:'tea',stores:['ozon','lamoda']});
 assert.equal(response.result.structuredContent.error,'STORE_PERMISSION_REQUIRED');assert.equal(sent,false);
});

const groceryStore='magnit';
const groceryURL=id=>`https://magnit.ru/product/${id}-fixture/`;
const groceryArgs=(...items)=>({store:groceryStore,items});
const groceryAdapter=({clock=()=>0,contains=async()=>true}={})=>
 new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains}},[groceryStore,'lenta'],{clock});
function rememberGrocery(adapter,url,price_text,{store=groceryStore,until=600000,prices}={}){
 const key=store+'|'+url;
 adapter.refs.set(key,until);
 adapter.groceryOffers.set(key,{name:'Товар',price_text,prices:prices??
  normalizeObservedPrices(store,price_text?[{source:'visible_dom',text:price_text}]:[])});
}

test('grocery draft keeps exact pack arithmetic and budget comparisons offline',async()=>{
 const adapter=groceryAdapter(),first=groceryURL(1),second=groceryURL(2);
 rememberGrocery(adapter,first,'0,29 ₽');
 rememberGrocery(adapter,second,'1 234,56 ₽');
 const args=groceryArgs({url:first,quantity:3},{url:second,quantity:2});
 assert.deepEqual(await planGroceryList(adapter,{...args,max_goods_minor:246999}),{
  store:groceryStore,items:[
   {url:first,name:'Товар',quantity:3,price_text:'0,29 ₽',unit_minor:29,line_minor:87},
   {url:second,name:'Товар',quantity:2,price_text:'1 234,56 ₽',unit_minor:123456,line_minor:246912},
  ],currency:'RUB',payment:'ordinary',known_goods_minor:246999,goods_minor:246999,within_budget:true,
  delivery_minor:null,stock_verified:false,cart_changed:false,checkout_verified:false,
 });
 assert.equal((await planGroceryList(adapter,{...args,max_goods_minor:0})).within_budget,false);
 assert.equal((await planGroceryList(adapter,args)).within_budget,null);
});

test('grocery draft rejects duplicate, unobserved, noncanonical, cross-store and expired references',async()=>{
 let now=0;
 const adapter=groceryAdapter({clock:()=>now}),url=groceryURL(1),alias=url.slice(0,-1),other=groceryURL(2);
 const line={url,quantity:1},plan=(...items)=>planGroceryList(adapter,groceryArgs(...items));
 rememberGrocery(adapter,alias,'100 ₽',{until:599999});
 rememberGrocery(adapter,url,'100 ₽');
 rememberGrocery(adapter,'https://lenta.com/product/fixture-1/','100 ₽',{store:'lenta'});
 adapter.refs.set(groceryStore+'|'+other,600000); // URL alone does not establish a cached offer.
 await assert.rejects(plan(line,line),{message:'INVALID_ARGUMENTS'});
 for(const rejected of [alias,other,groceryURL(3),'https://lenta.com/product/fixture-1/']){
  await assert.rejects(plan({url:rejected,quantity:1}),{message:'PRODUCT_REFERENCE_EXPIRED'});
 }
 now=600000;
 await assert.rejects(plan(line),{message:'PRODUCT_REFERENCE_EXPIRED'});
});

test('grocery draft reports only the known subtotal for missing or nonordinary prices',async()=>{
 const adapter=groceryAdapter(),url=groceryURL(1);
 rememberGrocery(adapter,url,'2,90 ₽');
 const unresolved=[
  [null],['от 100 ₽'],['100–150 ₽'],['100 ₽/кг'],['100 ₽ за шт'],['100 ₽ по промокоду'],['100 ₽ с картой'],['100 ₽ старая цена'],
  ['100 ₽',[{...price(100),source:'json_ld'}]],
  ['100 ₽',[{...price(100),currency:'USD'}]],
  ['100 ₽',[{...price(100,'regular'),condition_text:'по карте'}]],
  ['100 ₽',[price(100),price(150)]],
  ['100 ₽',[price(100),price(100)]],
  ['100 ₽',[price(100),price(null)]],
 ];
 for(const [index,[caption,prices]] of unresolved.entries()){
  const unknown=groceryURL(index+2);
  rememberGrocery(adapter,unknown,caption,{prices});
  const result=await planGroceryList(adapter,{...groceryArgs({url,quantity:3},{url:unknown,quantity:1}),max_goods_minor:100000});
  assert.deepEqual(result.items[1],{url:unknown,name:'Товар',quantity:1,price_text:caption,unit_minor:null,line_minor:null},caption);
  assert.equal(result.known_goods_minor,870,caption);
  assert.equal(result.goods_minor,null,caption);
  assert.equal(result.within_budget,null,caption);
 }
});

test('grocery draft requires explicit Lenta Card №1 pricing and never fills gaps with ordinary prices',async()=>{
 const adapter=groceryAdapter(),card='https://lenta.com/product/fixture-1/',regular='https://lenta.com/product/fixture-2/';
 const cardPrice={...price(42.99,'store_card'),condition_text:'С Картой №1'};
 rememberGrocery(adapter,card,'42,99 ₽ С Картой №1',{store:'lenta',prices:[cardPrice]});
 rememberGrocery(adapter,regular,'60 ₽',{store:'lenta'});
 const cardLine={url:card,quantity:2},regularLine={url:regular,quantity:1};
 const args={store:'lenta',items:[cardLine],max_goods_minor:8598};
 const ordinary=await planGroceryList(adapter,args);
 assert.equal(ordinary.goods_minor,null);
 const onCard=await planGroceryList(adapter,{...args,payment:'store_card'});
 assert.equal(onCard.payment,'store_card');
 assert.equal(onCard.goods_minor,8598);
 assert.equal(onCard.within_budget,true);
 const mixed=await planGroceryList(adapter,{...args,payment:'store_card',items:[cardLine,regularLine]});
 assert.equal(mixed.items[1].unit_minor,null);
 assert.equal(mixed.known_goods_minor,8598);
 assert.equal(mixed.goods_minor,null);
 assert.equal(mixed.within_budget,null);
 rememberGrocery(adapter,card,'42,99 ₽ С Картой №1',{store:'lenta',prices:[cardPrice,price(60)]});
 assert.equal((await planGroceryList(adapter,{...args,payment:'store_card'})).goods_minor,null);
 await assert.rejects(planGroceryList(adapter,{...groceryArgs({url:groceryURL(1),quantity:1}),payment:'store_card'}),
  {message:'INVALID_ARGUMENTS'});
});

test('grocery draft honors store permission and cancellation while permission is pending',async()=>{
 const args=groceryArgs({url:groceryURL(1),quantity:1});
 const denied=groceryAdapter({contains:async()=>false});
 await assert.rejects(planGroceryList(denied,args),{message:'STORE_PERMISSION_REQUIRED'});
 await assert.rejects(planGroceryList(denied,{...args,store:'metro'}),{message:'STORE_NOT_CONNECTED'});
 const controller=new AbortController();
 const cancelled=groceryAdapter({contains:async()=>{controller.abort();return true;}});
 await assert.rejects(planGroceryList(cancelled,args,controller.signal),{message:'STOPPED'});
 const stopped=groceryAdapter({contains:async()=>{stopped.closed=true;return true;}});
 await assert.rejects(planGroceryList(stopped,args),{message:'STOPPED'});
});

test('a different size at the same URL invalidates photos even if the filenames do not change',async()=>{
 const url='https://www.ozon.ru/product/fixture-123/',photo='https://ir.ozone.ru/a.jpg';
 let size='M';
 const row=()=>({name:'Fixture',url,image_urls:[photo],selected_variant:{id:'123',size,color:null,label:size,source:'visible_dom'},image_variant_id:'123',price_text:'120 ₽',price_source:'json_ld',price_variant_id:'123'});
 assert.equal(productFields('ozon',row()).price_variant_id,null);
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{get:async()=>({id:1,incognito:false,status:'complete',url})},
  scripting:{executeScript:async()=>[{frameId:0,documentId:'same',result:{page_url:url,items:[row()]}}]}};
 const adapter=new BrowserAdapter(api,['ozon'],{sleep:async()=>{}});
 adapter.tabs.set('ozon',1);adapter.refs.set('ozon|'+url,performance.now()+600000);
 await adapter.execute('get_browser_product',{store:'ozon',url});
 size='L';
 await assert.rejects(adapter.productImageSnapshot('ozon',url,adapter.images.get('ozon|'+url)),/IMAGE_NOT_AVAILABLE/);
 assert.equal(adapter.images.size,0);
});

function filters(){
 let url,label='Original',clicks=0,changed=true;
 const options=[{group:'Brand',label:'First',type:'checkbox',selected:false,field:'brand',value:'1'},
  {group:'Color',label:'Blue',type:'checkbox',selected:false,field:'color',value:'2'}];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async o=>{url=o.url;return {id:1,url,status:'complete',incognito:false};},get:async()=>({id:1,url,status:'complete',incognito:false})},
  scripting:{executeScript:async({func,args:[arg]})=>{
   const sku=String(123+(changed?clicks:0)),common={page_url:url,delivery_context:{label,document_ready:'complete'}};
   let result;
   if(func.name==='ozonControls'){
    if(arg.action){clicks++;const row=options[arg.action.index];row.selected=!row.selected;result={attempted:true};}
    else result={rows:structuredClone(options),catalog:[sku]};
   }else if(arg.kind==='filters')result={...common,filters:[{label:'Brand',options:[options[0]]}]};
   else if(arg.kind==='delivery')result={...common,delivery:{label}};
   else result={...common,items:[{url:`https://www.ozon.ru/product/fixture-${sku}/`,name:'Fixture'}]};
   return [{frameId:0,documentId:'document',result}];
  }}};
 const adapter=new BrowserAdapter(api,['ozon'],{sleep:async()=>{}});
 return {discover:()=>adapter.execute('get_browser_search_filters',{store:'ozon',query:'cable'}),
  apply:(data,n=0)=>adapter.execute('apply_ozon_filter',{store:'ozon',search_ref:data.search_ref,option_ref:data.filters[n].options[0].option_ref}),
  move:()=>{label='Other';},freeze:()=>{changed=false;},clicks:()=>clicks};
}

test('Ozon refreshes option refs after each toggle and retains another group on reset',async()=>{
 const f=filters(),initial=await f.discover(),first=await f.apply(initial);
 assert.equal(first.items[0].sku,'124');assert.notEqual(first.search_ref,initial.search_ref);
 await assert.rejects(f.apply(initial),/SEARCH_REFERENCE_EXPIRED/);
 const second=await f.apply(first,1),reset=await f.apply(second);
 assert.deepEqual(second.filters.map(g=>g.options[0].selected),[true,true]);
 assert.deepEqual(reset.filters.map(g=>g.options[0].selected),[false,true]);assert.equal(f.clicks(),3);
});

test('manual address changes expire an option before dispatch; uncertain catalog does not toggle twice',async()=>{
 const f=filters(),initial=await f.discover();f.move();
 await assert.rejects(f.apply(initial),/SEARCH_REFERENCE_EXPIRED/);assert.equal(f.clicks(),0);
 const g=filters(),data=await g.discover();g.freeze();
 await assert.rejects(g.apply(data),/FILTER_CHANGE_UNCONFIRMED/);
 await assert.rejects(g.apply(data),/SEARCH_REFERENCE_EXPIRED/);assert.equal(g.clicks(),1);
});
