import test from 'node:test';
import assert from 'node:assert/strict';
import {STORES,searchURL,catalogURL,storeURL,productURL,productIdentity,samePageURL,permissions} from '../extensions/resicart-browser-mcp/schema.mjs';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {publicImageURL,imagePermissions} from '../extensions/resicart-browser-mcp/product-image.mjs';
import {MCP,tools} from '../extensions/resicart-browser-mcp/protocol.mjs';
const root='https://www.ozon.ru/category/supermarket-25000/?miniapp=supermarket';
const product=id=>`https://www.ozon.ru/product/milk-${id}/?miniapp=supermarket`;
const row=id=>({url:product(id),name:'Milk '+id,price_text:'100 ₽',image_url:'https://ir.ozone.ru/milk.jpg',fresh_offer:{sku:String(id),delivery_schema:'131',purchase_capacity:20}});
const page=(url,items=[row(123)])=>({page_url:url,fresh_channel_verified:true,items});
const rpc=(name,args)=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
function fixture(readResult=()=>null){
 let id=0,dropProof=false,now=0;const tabs=new Map(),scripts=[],updates=[],waits=[];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async o=>{const t={id:++id,url:o.url,status:'complete',incognito:false};tabs.set(t.id,t);return {...t};},
  get:async id=>{if(!tabs.has(id))throw Error(`No tab with id: ${id}.`);return {...tabs.get(id)};},
  update:async(id,o)=>{updates.push(o);Object.assign(tabs.get(id),o);return {...tabs.get(id)};}
 },scripting:{executeScript:async o=>{scripts.push(o);const t=tabs.get(o.target.tabId),fresh=o.args[0].store==='ozon_fresh';
  let items=o.args[0].kind==='product'?[row(123)]:[row(123),row(124),row(125)];
  if(!fresh)items=items.map(r=>({...r,url:r.url.split('?')[0]}));
  const r=readResult(o.args[0],scripts.length)??(fresh?page(t.url,items):{page_url:t.url,items});if(dropProof)delete r.fresh_channel_verified;
  return [{frameId:0,documentId:'doc-'+t.id,result:r}];
 }}};
 return {api,tabs,scripts,updates,waits,a:new BrowserAdapter(api,['ozon','ozon_fresh'],{
  clock:()=>now,sleep:async ms=>{waits.push(ms);now+=ms;}
 }),dropProof:()=>dropProof=true};
}
test('Fresh is a separate opt-in store with existing Ozon/CDN permission scope',()=>{
 assert.equal(STORES.ozon_fresh.root,root);assert.deepEqual(permissions(['ozon_fresh']),permissions(['ozon']));
 assert.deepEqual(imagePermissions(['ozon_fresh']),imagePermissions(['ozon']));
 assert.equal(publicImageURL('ozon_fresh','https://ir.ozone.ru/milk.jpg'),'https://ir.ozone.ru/milk.jpg');
 for(const url of ['https://evil.test/milk.jpg','https://ir.ozone.ru/milk.jpg?token=x','http://ir.ozone.ru/milk.jpg'])assert.equal(publicImageURL('ozon_fresh',url),null);
});
test('Fresh product context is mandatory, unique and preserved in canonical references',()=>{
 assert.equal(productURL('ozon_fresh',product(123)+'&at=synthetic'),product(123));
 assert.equal(productIdentity('ozon_fresh',product(123)),'123');
 for(const url of [product(123).split('?')[0],product(123)+'&miniapp=supermarket',product(123).replace('supermarket','other'),'https://evil.test/product/milk-123/?miniapp=supermarket'])assert.throws(()=>productURL('ozon_fresh',url),/INVALID_ARGUMENTS/);
 assert.equal(storeURL('ozon_fresh','https://www.ozon.ru/search/?text=milk'),false);
});
test('Fresh searches allow only the observed query-preserving native supermarket redirects',()=>{
 const a=searchURL('ozon_fresh','молоко'),b='https://ozon.ru/category/supermarket-molochnye-produkty-i-yaytsa-9276000/?category_was_predicted=true&deny_category_prediction=true&miniapp=supermarket&text=молоко';
 assert.equal(catalogURL('ozon_fresh',a),true);assert.equal(samePageURL('ozon_fresh',a,b),true);
 assert.equal(samePageURL('ozon_fresh',root,root.replace('www.','')),true);
 for(const url of [b.replace('молоко','сыр'),b.replace('miniapp=supermarket&',''),b+'&miniapp=supermarket',b+'&sorting=price',b.replace('supermarket-molochnye-produkty-i-yaytsa','molochnye-produkty-i-yaytsa'),b.replace('deny_category_prediction=true','deny_category_prediction=false')])assert.equal(samePageURL('ozon_fresh',a,url),false,url);
 assert.equal(catalogURL('ozon_fresh','https://www.ozon.ru/?miniapp=supermarket'),false);
});
test('Fresh PDP share redirects retain context and exact SKU, rejecting seller/filter rewrites',()=>{
 assert.equal(samePageURL('ozon_fresh',product(123),product(123).replace('www.','')+'&sh=synthetic'),true);
 for(const url of [product(124),product(123)+'&seller=2',product(123)+'&sh=synthetic&sh=other',product(123).split('?')[0]])assert.equal(samePageURL('ozon_fresh',product(123),url),false);
});
test('Fresh public rows require channel and per-offer proof with matching SKU and positive capacity',()=>{
 const url=searchURL('ozon_fresh','milk'),r=validatePageResult('ozon_fresh',page(url),url,3);
 assert.equal(r.fresh_channel_verified,true);assert.equal(r.items[0].fresh_membership_source,'native_catalog_offer');
 assert.equal(r.items[0].stock_verified,false);assert.equal(r.address_verified,false);
 const dirty=page(url);dirty.items[0].fresh_offer.cookie='must-not-export';assert.ok(!JSON.stringify(validatePageResult('ozon_fresh',dirty,url,3)).includes('must-not-export'));
 for(const offer of [null,{sku:'999',delivery_schema:'131',purchase_capacity:20},{sku:'123',delivery_schema:'x',purchase_capacity:20},{sku:'123',delivery_schema:'131',purchase_capacity:0},{sku:'123',delivery_schema:'131',purchase_capacity:true}]){
  const bad=page(url);bad.items[0].fresh_offer=offer;assert.throws(()=>validatePageResult('ozon_fresh',bad,url,3),/FRESH_OFFER_UNVERIFIED/);
 }
 const missing=page(url);delete missing.fresh_channel_verified;assert.throws(()=>validatePageResult('ozon_fresh',missing,url,3),/FRESH_CHANNEL_UNVERIFIED/);
});
test('Fresh uses its own tab, references and buffered cursors; no Fresh scroll is dispatched',async()=>{
 const f=fixture(),normal=await f.a.execute('search_browser_products',{store:'ozon',query:'milk',limit:1});
 await assert.rejects(f.a.execute('get_browser_product',{store:'ozon_fresh',url:'123'}),/PRODUCT_REFERENCE_EXPIRED/);
 await assert.rejects(f.a.execute('get_browser_product',{store:'ozon_fresh',url:normal.items[0].url}),/INVALID_ARGUMENTS/);
 const a=await f.a.execute('search_browser_products',{store:'ozon_fresh',query:'milk',limit:1});
 assert.equal(f.tabs.size,2);assert.equal(a.store,'ozon_fresh');assert.equal(a.fresh_channel_verified,true);assert.equal(a.items[0].fresh_offer.sku,'123');
 const b=await f.a.execute('search_browser_products',{store:'ozon_fresh',query:'milk',cursor:a.next_cursor});
 assert.equal(b.items[0].sku,'124');assert.equal(b.fresh_channel_verified,true);assert.deepEqual(b.items[0].fresh_offer,{sku:'124',delivery_schema:'131',purchase_capacity:20});
 assert.deepEqual(await f.a.execute('search_browser_products',{store:'ozon_fresh',query:'milk',cursor:a.next_cursor}),b);
 const c=await f.a.execute('search_browser_products',{store:'ozon_fresh',query:'milk',cursor:b.next_cursor});assert.equal(c.items[0].sku,'125');assert.equal(c.next_cursor,null);assert.equal(c.has_more,null);
 assert.ok(f.scripts.every(o=>o.func.name!=='scrollOzonSearch'));
 const pdp=await f.a.execute('get_browser_product',{store:'ozon_fresh',url:a.items[0].url});assert.equal(pdp.items[0].fresh_membership_source,'native_product_offer');
 f.dropProof();await assert.rejects(f.a.execute('get_browser_product',{store:'ozon_fresh',url:a.items[0].url}),/FRESH_CHANNEL_UNVERIFIED/);
});
test('new Fresh searches settle missing widgets by read only, with the exact user query',async()=>{
 const query='  молоко + 2,5%  ',target=searchURL('ozon_fresh',query);
 const f=fixture((args,count)=>[
  {error:'CATALOG_NOT_READY'},
  {error:'FRESH_CHANNEL_UNVERIFIED',fresh_widgets_pending:true},
  {error:'FRESH_OFFER_UNVERIFIED',fresh_widgets_pending:true}
 ][count-1]);
 const result=await f.a.execute('search_browser_products',{store:'ozon_fresh',query,limit:1});
 assert.equal(result.items[0].fresh_offer.sku,'123');
 assert.equal(f.tabs.size,1);assert.deepEqual(f.updates,[]);
 assert.deepEqual(f.waits,[400,200,200]);
 assert.ok(f.scripts.every(o=>o.func.name==='readPage'&&o.args[0].expectedURL===target&&
  o.args[0].expectedQuery===query&&o.args[0].settleFreshSearch===true));
 const next=await f.a.execute('search_browser_products',{store:'ozon_fresh',query,cursor:result.next_cursor});
 assert.equal(next.items[0].sku,'124');
 assert.equal(new URL(target).searchParams.get('text'),query);
});
test('Fresh settles after one navigation in an already owned tab',async()=>{
 const f=fixture((args,count)=>count===2?{error:'FRESH_CHANNEL_UNVERIFIED',fresh_widgets_pending:true}:null);
 const store='ozon_fresh',query='молоко';
 await f.a.execute('search_browser_products',{store,query:'хлеб'});
 const result=await f.a.execute('search_browser_products',{store,query});
 assert.equal(result.items[0].fresh_offer.sku,'123');
 assert.deepEqual(f.waits,[200]);
 assert.deepEqual(f.updates,[{url:searchURL(store,query),active:false}]);
 assert.equal(f.tabs.size,1);
});
test('persistent missing Fresh widgets keep their proof errors within the bounded window',async()=>{
 for(const error of ['FRESH_CHANNEL_UNVERIFIED','FRESH_OFFER_UNVERIFIED']){
  const f=fixture(()=>({error,fresh_widgets_pending:true}));
  await assert.rejects(f.a.execute('search_browser_products',{store:'ozon_fresh',query:'молоко'}),{message:error});
  assert.equal(f.waits.reduce((sum,ms)=>sum+ms,0),2000);
  assert.ok(f.scripts.length>1&&f.scripts.length<=11);
  assert.deepEqual(f.updates,[]);
 }
 const f=fixture(()=>({error:'FRESH_OFFER_UNVERIFIED',fresh_widgets_pending:true}));
 await assert.rejects(f.a.execute('search_browser_products',{store:'ozon_fresh',query:'молоко'},{operationDeadline:450}),
  {message:'FRESH_OFFER_UNVERIFIED'});
 assert.equal(f.waits.reduce((sum,ms)=>sum+ms,0),450);
});
test('Fresh aborts settling on invalid proof, challenge, or an already open catalog',async()=>{
 for(const error of ['FRESH_CHANNEL_UNVERIFIED','FRESH_OFFER_UNVERIFIED','SEARCH_QUERY_UNVERIFIED','CHALLENGE_REQUIRED']){
  const f=fixture(()=>({error}));
  await assert.rejects(f.a.execute('search_browser_products',{store:'ozon_fresh',query:'молоко'}),{message:error});
  assert.deepEqual(f.waits,[]);assert.equal(f.scripts.length,1);
 }
 const mid=fixture((args,count)=>count===1?{error:'FRESH_CHANNEL_UNVERIFIED',fresh_widgets_pending:true}:{error:'SEARCH_QUERY_UNVERIFIED'});
 await assert.rejects(mid.a.execute('search_browser_products',{store:'ozon_fresh',query:'молоко'}),{message:'SEARCH_QUERY_UNVERIFIED'});
 assert.deepEqual(mid.waits,[200]);
 const f=fixture((args,count)=>count===1?null:{error:'FRESH_CHANNEL_UNVERIFIED',fresh_widgets_pending:true});
 const args={store:'ozon_fresh',query:'молоко'};
 await f.a.execute('search_browser_products',args);
 await assert.rejects(f.a.execute('search_browser_products',args),{message:'FRESH_CHANNEL_UNVERIFIED'});
 await assert.rejects(f.a.execute('read_browser_catalog',{store:'ozon_fresh'}),{message:'FRESH_CHANNEL_UNVERIFIED'});
 assert.deepEqual(f.waits,[]);assert.deepEqual(f.updates,[]);
 assert.equal(f.scripts[1].args[0].expectedQuery,args.query);
});
test('Fresh opt-out and uncommissioned filter operations fail before browser work',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);
 await assert.rejects(a.execute('search_browser_products',{store:'ozon_fresh',query:'milk'}),/STORE_NOT_CONNECTED/);
 for(const method of ['get_browser_search_filters'])await assert.rejects(f.a.execute(method,{store:'ozon_fresh',url:product(123)}),/FRESH_OPERATION_UNSUPPORTED/);
 assert.equal(f.scripts.length,0);assert.equal(f.tabs.size,0);
});
test('dedicated Fresh MCP entry dispatches only Fresh store and rejects server flags',async()=>{
 const calls=[],m=new MCP({execute:async(name,args)=>{calls.push([name,args]);return {};}});
 assert.ok(tools.find(x=>x.name==='search_ozon_fresh_products'));
 assert.equal((await m.handle(rpc('search_ozon_fresh_products',{query:'milk',limit:2}))).result.isError,false);
 assert.deepEqual(calls,[['search_browser_products',{store:'ozon_fresh',query:'milk',limit:2}]]);
 assert.equal((await m.handle(rpc('search_ozon_fresh_products',{query:'milk',page:2}))).error.code,-32602);
});

test('Fresh photos preserve channel scope and reject a changed Fresh proof before fetching',async()=>{
 const f=fixture();let fetches=0;
 const a=new BrowserAdapter(f.api,['ozon_fresh'],{sleep:async()=>{},imageFetcher:async()=>{fetches++;return new Response(new Uint8Array([255,216,255]),{headers:{'content-type':'image/jpeg'}});}});
 const result=await a.execute('search_browser_products',{store:'ozon_fresh',query:'milk',limit:1});
 const images=await a.execute('view_browser_product_images',{store:'ozon_fresh',url:result.items[0].url,limit:1});
 assert.equal(fetches,1);assert.equal(images.images.length,1);assert.equal(images.metadata.fresh_channel_verified,true);assert.equal(images.metadata.fresh_membership_source,'native_catalog_offer');assert.equal(images.metadata.stock_verified,false);
 f.dropProof();await assert.rejects(a.execute('view_browser_product_images',{store:'ozon_fresh',url:result.items[0].url,limit:1}),/FRESH_CHANNEL_UNVERIFIED/);assert.equal(fetches,1);
});

test('observed Fresh bread category redirect retains exact query and miniapp',()=>{
 const target=searchURL('ozon_fresh','хлеб'),url='https://ozon.ru/category/hleb-94622000/?category_was_predicted=true&deny_category_prediction=true&miniapp=supermarket&text=хлеб';
 assert.equal(samePageURL('ozon_fresh',target,url),true);assert.equal(catalogURL('ozon_fresh',url),true);
 for(const bad of [url.replace('94622000','999'),url.replace('хлеб','milk'),url.replace('&miniapp=supermarket','')])assert.equal(samePageURL('ozon_fresh',target,bad),false);
});
