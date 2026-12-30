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
  const r=readResult(o.args[0],scripts.length)??(fresh?{...page(t.url,items),search_query:o.args[0].expectedQuery}:{page_url:t.url,items});if(dropProof)delete r.fresh_channel_verified;
  return [{frameId:0,documentId:'doc-'+t.id,result:r}];
 }}};
 return {api,tabs,scripts,updates,waits,a:new BrowserAdapter(api,['ozon','ozon_fresh'],{
  clock:()=>now,sleep:async ms=>{waits.push(ms);now+=ms;}
 }),dropProof:()=>dropProof=true};
}
test('food details require current product references and native Fresh proof, without leaking the full PDP',async()=>{
 for(const store of ['ozon','ozon_fresh']){
  const url=store==='ozon'?product(123).split('?')[0]:product(123);
  const f=fixture(args=>args.groceryDetails?{...page(url,[{...row(123),url,fresh_membership_source:'native_product_offer'}]),
   ingredients:'Молоко',nutrition:{basis:'на 100 г',protein_g:'2.9',fat_g:'n/a'}}:null);
  const m=new MCP(f.a),details=async()=> (await m.handle(rpc('get_grocery_details',{store,url}))).result.structuredContent;
  assert.equal((await details()).error,'PRODUCT_REFERENCE_EXPIRED');
  await f.a.execute('search_browser_products',{store,query:'milk'});
  const result=await details();
  assert.equal(result.ingredients,'Молоко');
  assert.deepEqual(result.nutrition,{basis:'на 100 г',protein_g:'2.9'});
  assert.equal(result.items,undefined);
  if(store==='ozon_fresh'){
   f.dropProof();assert.equal((await details()).error,'FRESH_CHANNEL_UNVERIFIED');
  }
 }
});
test('Fresh preparation binds the observed schema, rejects cross-channel and forged lines before writing',async()=>{
 const f=fixture(),m=new MCP(f.a),calls=[];
 f.a.orders=new Map([['ozon_fresh',{prepare:async lines=>{calls.push(lines);return {state:'review_required'};}}]]);
 const url=product(123),line={url,quantity:2};
 const prepare=extra=>m.handle(rpc('prepare_browser_order',{store:'ozon_fresh',items:[{...line,...extra}]}));
 await f.a.execute('search_browser_products',{store:'ozon',query:'milk'});
 assert.equal((await prepare()).result.structuredContent.error,'PRODUCT_REFERENCE_EXPIRED');
 await f.a.execute('search_browser_products',{store:'ozon_fresh',query:'milk'});
 assert.equal((await prepare({delivery_schema:'132'})).error.code,-32602);
 assert.equal((await prepare({url:url.split('?')[0]})).result.isError,true);
 assert.equal((await prepare({variant_id:'123'})).result.isError,true);
 f.a.groceryOffers.get('ozon_fresh|'+url).purchase_capacity=1;
 assert.equal((await prepare()).result.structuredContent.error,'FRESH_OFFER_UNVERIFIED');
 assert.deepEqual(calls,[]);
 assert.equal((await prepare({quantity:1})).result.structuredContent.state,'review_required');
 assert.deepEqual(calls,[[{url,quantity:1,delivery_schema:'131'}]]);
});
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
test('Fresh accepts one numeric attempt marker only on a verified predicted supermarket category',async()=>{
 const store='ozon_fresh',query='молоко',target=searchURL(store,query);
 const actual='https://www.ozon.ru/category/supermarket-molochnye-produkty-i-yaytsa-9276000/?abt_att=1&category_was_predicted=true&deny_category_prediction=true&miniapp=supermarket&text='+encodeURIComponent(query);
 assert.ok(samePageURL(store,target,actual));
 for(const bad of [target+'&abt_att=1',actual+'&abt_att=1',actual+'&sort=price',actual+'&text=milk',
  actual.replace('abt_att=1','abt_att='),actual.replace('abt_att=1','abt_att=12'),actual.replace('abt_att=1','abt_att=x'),
  actual.replace('category_was_predicted=true&',''),actual.replace('deny_category_prediction=true','deny_category_prediction=false'),
  actual.replace('miniapp=supermarket&',''),actual.replace('supermarket-molochnye-produkty-i-yaytsa-9276000','hleb-94622000'),
  actual.replace('supermarket-molochnye-produkty-i-yaytsa-9276000','supermarket-25000/protein-rex-145241765').replace('category_was_predicted','brand_was_predicted')]){
  assert.equal(catalogURL(store,bad),false,bad);
  assert.equal(samePageURL(store,target,bad),false,bad);
 }
 assert.equal(samePageURL(store,target,actual.replace(encodeURIComponent(query),'milk')),false);
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=options=>create({...options,url:options.url===target?actual:options.url});
 const first=await f.a.execute('search_browser_products',{store,query,limit:1});
 assert.equal(f.scripts[0].args[0].expectedURL,actual);
 assert.equal(first.items[0].fresh_offer.sku,'123');
 const second=await f.a.execute('search_browser_products',{store,query,cursor:first.next_cursor,limit:1});
 assert.equal(second.items[0].sku,'124');
 f.dropProof();
 await assert.rejects(f.a.execute('search_browser_products',{store,query}),/FRESH_CHANNEL_UNVERIFIED/);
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
test('Fresh native pagination keeps the verified parent, applies the original filters and never exposes paginator state',async()=>{
 const f=fixture(),store='ozon_fresh',m=new MCP(f.a);
 const call=async args=>(await m.handle(rpc('search_ozon_fresh_products',{query:'milk',limit:1,...args}))).result.structuredContent;
 let opened=0;
 f.api.tabs.remove=async id=>{assert.notEqual(id,1);f.tabs.delete(id);};
 f.api.scripting.executeScript=async ({target,args:[args]})=>{
  const url=f.tabs.get(target.tabId).url;
  const result=value=>[{frameId:0,documentId:'doc-'+target.tabId,result:value}];
  if(target.documentIds){
   const next_url=url+'&layout_page_index=2&page=2&paginator_token=1234567&search_page_state='+'a'.repeat(136)+'&start_page_id='+'b'.repeat(32);
   return result({page_url:url,next_url});
  }
  if(args.freshFragment)opened++;
  const ids=args.freshFragment?[126,127,128]:[123];
  const items=ids.map(id=>{
   const price_text=id===127?'201 ₽':'100 ₽';
   return {...row(id),price_source:'visible_dom',price_text,price_candidates:[{source:'visible_dom',text:price_text}]};
  });
  return result({...page(url,items),search_query:'milk',search_navigation:{root_present:true,native_next:!args.freshFragment}});
 };
 const first=await call({max_price:150,title_contains:'milk'});
 assert.equal(first.items[0].sku,'123');assert.ok(first.next_cursor);
 assert.equal((await call({cursor:first.next_cursor,max_price:300})).error,'SEARCH_CURSOR_EXPIRED');
 const second=await call({cursor:first.next_cursor});
 assert.equal(second.items[0].sku,'126');assert.equal(second.filter_scope,'observed_search_cards');
 assert.doesNotMatch(JSON.stringify(second),/paginator_token|search_page_state/);
 assert.equal(f.tabs.size,1);assert.deepEqual(await call({cursor:first.next_cursor}),second);
 const third=await call({cursor:second.next_cursor});
 assert.equal(third.items[0].sku,'128');assert.equal(third.next_cursor,null);assert.equal(opened,1);
 assert.equal(f.a.resolveProduct(store,product(128)),product(128));
});
test('a Fresh cursor cannot replace a buffered offer and authorize a different cart schema or quantity',async()=>{
 for(const change of [{delivery_schema:'132'},{purchase_capacity:1}]){
  let replacement=false;
  const store='ozon_fresh',query='milk',f=fixture(args=>{
   if(!replacement)return null;
   const items=[row(123),row(124),row(125)];
   Object.assign(items[1].fresh_offer,change);
   return {...page(args.expectedURL,items),search_query:query};
  });
  const first=await f.a.execute('search_browser_products',{store,query,limit:1});
  const next=()=>f.a.execute('search_browser_products',{store,query,cursor:first.next_cursor});
  const second=await next();
  assert.equal(second.items[0].fresh_offer.delivery_schema,'131');
  replacement=true;
  await assert.rejects(next(),/FRESH_OFFER_UNVERIFIED/);
  assert.throws(()=>f.a.resolveProduct(store,second.items[0].url),/PRODUCT_REFERENCE_EXPIRED/);
  await assert.rejects(next(),/SEARCH_CURSOR_EXPIRED/);
 }
});
test('Fresh catalog capacity is not the same measure as PDP free stock',async()=>{
 const store='ozon_fresh',f=fixture(args=>{
  if(args.kind!=='product')return null;
  const item=row(123);item.fresh_offer.purchase_capacity=3;
  return page(args.expectedURL,[item]);
 });
 const {items}=await f.a.execute('search_browser_products',{store,query:'milk'});
 const pdp=await f.a.execute('get_browser_product',{store,url:items[0].url});
 assert.equal(pdp.items[0].fresh_offer.purchase_capacity,3);
});
test('a Fresh PDP cannot replace the delivery schema of a recent search result',async()=>{
 const store='ozon_fresh',f=fixture(args=>{
  if(args.kind!=='product')return null;
  const item=row(123);item.fresh_offer.delivery_schema='132';
  return page(args.expectedURL,[item]);
 });
 const {items}=await f.a.execute('search_browser_products',{store,query:'milk'});
 await assert.rejects(f.a.execute('get_browser_product',{store,url:items[0].url}),/FRESH_OFFER_UNVERIFIED/);
 assert.throws(()=>f.a.resolveProduct(store,items[0].url),/PRODUCT_REFERENCE_EXPIRED/);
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
