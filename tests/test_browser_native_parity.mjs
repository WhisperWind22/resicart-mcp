import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {samePageURL,searchURL} from '../extensions/resicart-browser-mcp/schema.mjs';
import {MCP,tools} from '../extensions/resicart-browser-mcp/protocol.mjs';
const product='https://www.ozon.ru/product/fixture-123/';
const page=(url,items=[{url:product,name:'Fixture cable'}])=>({page_url:url,items});
const rpc=(name,args)=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
function fixture(){
 const tabs=new Map();let next=1;const calls=[];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async o=>{const t={id:next++,url:o.url,status:'complete',incognito:false};tabs.set(t.id,t);calls.push(['create',o]);return {...t};},
  get:async id=>{if(!tabs.has(id))throw Error(`No tab with id: ${id}.`);return {...tabs.get(id)};},
  update:async(id,o)=>{Object.assign(tabs.get(id),o);calls.push(['update',o]);return {...tabs.get(id)};}
 },scripting:{executeScript:async o=>{calls.push(['script',o]);return [{frameId:0,result:page(tabs.get(o.target.tabId).url)}];}}};
 return {api,tabs,calls};
}
test('Samokat site search preserves query and filters across three chunks, not address or stock claims',async()=>{
 const f=fixture(),store='samokat',query='молоко & сыр',a=new BrowserAdapter(f.api,[store]),m=new MCP(a);
 let echo=query;
 f.api.scripting.executeScript=async({target,args:[args]})=>{
  const url=f.tabs.get(target.tabId).url;
  if(args.kind==='product')return [{frameId:0,result:{...page(url,[{url,name:'Молоко'}]),ingredients:'Молоко',nutrition:{basis:'В 100 граммах',protein_g:'2.9'}}}];
  assert.equal(new URL(url).pathname,'/search');assert.deepEqual([...new URL(url).searchParams],[['value',query]]);
  assert.equal(args.expectedQuery,query);
  const items=Array.from({length:46},(_,i)=>{
   const price_text=i%2?'120 ₽':'90 ₽';
   return {url:`https://samokat.ru/product/milk-${i}`,name:'Молоко '+i,price_text,price_source:'visible_dom',price_candidates:[{source:'visible_dom',text:price_text}]};
  });
  return [{frameId:0,documentId:'fixture',result:{...page(url,items),search_query:echo}}];
 };
 const call=async(name,args)=>(await m.handle(rpc(name,{store,...args}))).result.structuredContent;
 const search=extra=>call('search_grocery_products',{query,limit:10,...extra});
 const first=await search({title_contains:'молоко',max_price:100});
 const second=await search({cursor:first.next_cursor}),third=await search({cursor:second.next_cursor});
 assert.deepEqual([...first.items,...second.items,...third.items].map(x=>x.name),Array.from({length:23},(_,i)=>'Молоко '+2*i));
 assert.equal(third.next_cursor,null);assert.notEqual(first.items[0].stock_verified,true);
 assert.deepEqual((await search({cursor:first.next_cursor})).items,second.items);
 echo='другой запрос';
 assert.equal((await search({cursor:second.next_cursor})).error,'SEARCH_CURSOR_EXPIRED');
 echo=query;
 const current=await search({});
 const details=await call('get_grocery_details',{url:current.items[0].url});
 assert.equal(details.ingredients,'Молоко');assert.equal(details.nutrition.protein_g,'2.9');
 assert.equal(details.photo_count,null);
});
async function issueGallery(a,f,image_urls=['https://ir.ozone.ru/a.jpg','https://ir.ozone.ru/b.jpg']){
 f.api.scripting.executeScript=async o=>[{frameId:0,documentId:'gallery-doc',result:page(f.tabs.get(o.target.tabId).url,[{url:product,name:'Fixture cable',image_urls}])}];
 await a.execute('search_browser_products',{store:'ozon',query:'fixture'});
}
test('same SKU canonical slug and www redirect allowed; different SKU/filter rejected',()=>{
 assert.equal(samePageURL('ozon',product,'https://ozon.ru/product/new-title-123/'),true);
 assert.equal(samePageURL('ozon',product,'https://ozon.ru/product/new-title-124/'),false);
 assert.equal(samePageURL('ozon',product,product+'?seller=5'),false);
 assert.equal(samePageURL('ozon',product,'https://evil.test/product/new-title-123/'),false);
});
test('rating-only product names are not successful products',()=>{
 assert.throws(()=>validatePageResult('ozon',page(product,[{url:product,name:'4,9'}]),product,1),/CATALOG_NOT_READY/);
});
test('bounded rich fields survive validation, arbitrary page fields never do',()=>{
 const r=validatePageResult('ozon',page(product,[{url:product,name:'Cable',brand:'Fixture',price_source:'visible_dom',
  description:'Public description',characteristics:[{name:'Length',value:'1m',cookie:'SECRET'}],
  image_urls:['https://ir.ozone.ru/one.jpg','https://evil.test/private.jpg'],cookie:'SECRET',
  rating:{value:4.9,count:30,scope:'unknown'},price_candidates:[{text:'999 ₽',source:'visible_dom'}]
 }]),product,1);
 assert.equal(r.items[0].brand,'Fixture');assert.equal(r.items[0].price_source,'visible_dom');
 assert.deepEqual(r.items[0].characteristics,[{name:'Length',value:'1m'}]);
 assert.deepEqual(r.items[0].image_urls,['https://ir.ozone.ru/one.jpg']);assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('a missing product reference at clock zero never authorizes navigation',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon'],{clock:()=>0});
 await assert.rejects(a.execute('get_browser_product',{store:'ozon',url:product}),/PRODUCT_REFERENCE_EXPIRED/);
 assert.equal(f.calls.length,0);
});
test('status confirms a closed owned tab instead of reporting stale map membership',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.open('ozon');f.tabs.clear();
 const r=await a.status();assert.equal(r.stores[0].tab_open,false);assert.equal(r.stores[0].state,'TAB_CLOSED');
});
test('comparison reads valid cards even when another reference is expired',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.execute('search_browser_products',{store:'ozon',query:'cable'});
 const stale='https://www.ozon.ru/product/unknown-234/';
 const r=await a.execute('compare_browser_products',{store:'ozon',urls:[stale,product]});
 assert.equal(r.items[0].name,'Fixture cable');assert.equal(r.complete,false);assert.equal(r.requested,2);
 assert.equal(r.all_requested_read,false);assert.deepEqual(r.errors,[{url:stale,store:'ozon',error:'PRODUCT_REFERENCE_EXPIRED',failure_stage:'product_reference'}]);
 assert.equal(f.calls.filter(([kind,x])=>kind==='update'&&x.url===stale).length,0);
});
test('legacy comparison uses only separately observed Fresh references and never mixes same-SKU URLs',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon','ozon_fresh']),fresh=product+'?miniapp=supermarket',freshOnly=fresh.replace('123','456');
 for(const [id,url] of [['ozon',product],['ozon_fresh',fresh],['ozon_fresh',freshOnly]])a.refs.set(id+'|'+url,performance.now()+600000);
 const opened=[];
 f.api.scripting.executeScript=async({args:[{store,expectedURL}]})=>{
  opened.push(expectedURL);const sku=expectedURL.includes('456')?'456':'123';
  return [{frameId:0,result:{...page(expectedURL,[{url:expectedURL,name:'Fixture '+sku,...(store==='ozon_fresh'?{fresh_offer:{sku,delivery_schema:'131',purchase_capacity:2}}:{})}]),fresh_channel_verified:store==='ozon_fresh'}}];
 };
 const r=await a.execute('compare_products',{store:'ozon',urls:['123',fresh,'456','789']});
 assert.deepEqual(opened,[product,fresh,freshOnly]);
 assert.deepEqual(r.items.map(({store,sku})=>[store,sku]),[['ozon','123'],['ozon_fresh','123'],['ozon_fresh','456']]);
 assert.equal(r.errors[0].error,'PRODUCT_REFERENCE_EXPIRED');
});
test('other channels cannot evict Ozon references and fresh observations outlive stale entries',()=>{
 let now=10;const a=new BrowserAdapter(fixture().api,['ozon','ozon_fresh'],{clock:()=>now});
 a.refs.set('ozon|'+product,200);
 for(let i=1000;i<4000;i++)a.refs.set('ozon_fresh|'+product.replace('123',i)+'?miniapp=supermarket',i%2?100:10);
 a.pruneProductReferences('ozon_fresh');
 assert.equal(a.resolveProduct('ozon','123'),product);assert.equal(a.refs.size,1501);
 now=200;a.pruneProductReferences('ozon');
 assert.throws(()=>a.resolveProduct('ozon','123'),/PRODUCT_REFERENCE_EXPIRED/);
});
test('native Ozon and Fresh search prediction preserves exact query and channel',()=>{
 const formats=[
  ['ozon','/search/?brand_was_predicted=true&deny_category_prediction=true&from_global=true&text=milk'],
  ['ozon','/search/?brand=123&brand_was_predicted=true&deny_category_prediction=true&from_global=true&text=milk'],
  ['ozon_fresh','/category/frukty-i-yagody-92012000/?category_was_predicted=true&deny_category_prediction=true&miniapp=supermarket&text=milk'],
  ['ozon_fresh','/category/supermarket-25000/protein-rex-145241765/?brand_was_predicted=true&deny_category_prediction=true&miniapp=supermarket&text=milk']
 ];
 for(const [id,path] of formats){
  const source=searchURL(id,'milk'),actual='https://www.ozon.ru'+path;
  assert.equal(samePageURL(id,source,actual),true,path);
  for(const changed of [actual+'&seller=42',actual+'&text=milk',actual.replace('milk','bread'),actual.replace('deny_category_prediction=true','deny_category_prediction=false')])
   assert.equal(samePageURL(id,source,changed),false,changed);
  if(id==='ozon_fresh')assert.equal(samePageURL(id,source,actual.replace('miniapp=supermarket','miniapp=other')),false);
 }
});
test('new tools are exposed with explicit partial read-only contracts',()=>{
 for(const name of ['get_product','get_fashion_product','compare_products','compare_browser_products','get_browser_reviews','get_reviews','get_store_reviews','view_browser_product_images','view_product_images','get_browser_delivery_context','get_search_filters','browser_capabilities']){
  assert.ok(tools.find(t=>t.name===name),name);assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,true);
 }
});
test('array schemas reject empty, oversized, wrong-type or extra arguments before adapter',async()=>{
 let calls=0;const m=new MCP({execute:async()=>{calls++;return {};}});
 for(const args of [{store:'ozon',urls:[]},{store:'ozon',urls:[5]},{store:'ozon',urls:Array(11).fill(product)},{store:'ozon',urls:[product],foo:true}])assert.equal((await m.handle(rpc('compare_browser_products',args))).error.code,-32602);
 assert.equal(calls,0);
 const out=await m.handle(rpc('compare_browser_products',{store:'ozon',urls:[product]}));assert.equal(out.result.isError,false);assert.equal(calls,1);
});
test('unknown legacy filters still fail rather than being silently dropped',async()=>{
 const m=new MCP({execute:async()=>{throw Error('must not call');}});
 for(const args of [{query:'milk',sort:'popular'},{query:'milk',page:2},{query:'milk',delivery_address:'Fixture house'}])assert.equal((await m.handle(rpc('search_products',args))).error.code,-32602);
});

test('canonical PDP redirect returns the same SKU, not a PAGE_CHANGED false positive',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.execute('search_browser_products',{store:'ozon',query:'cable'});
 const update=f.api.tabs.update;f.api.tabs.update=async(id,o)=>{await update(id,o);f.tabs.get(id).url='https://ozon.ru/product/canonical-123/';return {...f.tabs.get(id)};};
 f.api.scripting.executeScript=async o=>{const url=f.tabs.get(o.target.tabId).url;return [{frameId:0,result:page(url,[{url,name:'Canonical cable'}])}];};
 const r=await a.execute('get_browser_product',{store:'ozon',url:product});assert.equal(r.items[0].sku,'123');assert.equal(r.items[0].name,'Canonical cable');
});
test('a redirect to another SKU is never read or registered',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.execute('search_browser_products',{store:'ozon',query:'cable'});
 const update=f.api.tabs.update;let reads=0;f.api.tabs.update=async(id,o)=>{await update(id,o);f.tabs.get(id).url='https://www.ozon.ru/product/other-124/';return {...f.tabs.get(id)};};f.api.scripting.executeScript=async()=>{reads++;};
 await assert.rejects(a.execute('get_browser_product',{store:'ozon',url:product}),/PAGE_CHANGED/);assert.equal(reads,0);
});
test('newest canonical reference wins over older alias with no gallery',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon'],{clock:()=>100});
 a.refs.set('ozon|'+product,200);const canonical='https://ozon.ru/product/canonical-123/';a.refs.set('ozon|'+canonical,300);
 assert.equal(a.resolveProduct('ozon','123'),canonical);
});
test('partial comparison finishes with partial status and per-item diagnostics',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);const other='https://www.ozon.ru/product/other-234/';
 a.refs.set('ozon|'+product,Infinity);a.refs.set('ozon|'+other,Infinity); // Invalid infinities must not grant references.
 assert.equal((await a.execute('compare_browser_products',{store:'ozon',urls:[product]})).errors[0].error,'PRODUCT_REFERENCE_EXPIRED');
 a.refs.set('ozon|'+product,performance.now()+600000);a.refs.set('ozon|'+other,performance.now()+600000);
 f.api.scripting.executeScript=async o=>{const url=f.tabs.get(o.target.tabId).url;return [{frameId:0,result:url===product?{error:'PAGE_CHANGED'}:page(url,[{url,name:'Other cable'}])}];};
 const r=await a.execute('compare_browser_products',{store:'ozon',urls:[product,other]});assert.equal(r.errors.length,1);assert.equal(r.items.length,1);assert.equal(r.errors[0].failure_stage,'result_validation');assert.equal((await a.status()).stores[0].state,'PARTIAL_READ');
});
test('comparison stops immediately on cancellation or challenge',async()=>{
 for(const reason of ['cancel','challenge']){
  const f=fixture(),a=new BrowserAdapter(f.api,['ozon']),controller=new AbortController();let reads=0;
  for(const p of [product,'https://www.ozon.ru/product/other-234/'])a.refs.set('ozon|'+p,performance.now()+600000);
  f.api.scripting.executeScript=async o=>{reads++;if(reason==='cancel')controller.abort();return [{frameId:0,result:{error:'CHALLENGE_REQUIRED'}}];};
  await assert.rejects(a.execute('compare_browser_products',{store:'ozon',urls:[product,'https://www.ozon.ru/product/other-234/']},{signal:controller.signal}),reason==='cancel'?/STOPPED/:/CHALLENGE_REQUIRED/);assert.equal(reads,1);
 }
});
test('two concurrent operations cannot interleave the owned tab',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);let release;let entered;
 const ready=new Promise(r=>entered=r);f.api.scripting.executeScript=async o=>{entered();await new Promise(r=>release=r);return [{frameId:0,result:page(f.tabs.get(o.target.tabId).url)}];};
 const first=a.execute('search_browser_products',{store:'ozon',query:'a'});await ready;
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'b'}),/BROWSER_REQUEST_FAILED/);release();await first;
});
test('Ozon SKU gallery serves requested shots from the PDP rather than the search cover',async()=>{
 const f=fixture(),requests=[],photos=Array.from({length:13},(_,i)=>`https://ir.ozone.ru/s3/multimedia/${i+1}.jpg`);
 f.api.scripting.executeScript=async o=>[{frameId:0,result:page(f.tabs.get(o.target.tabId).url,[{
  name:'Cup',url:product,image_urls:o.args[0].kind==='product'?photos:['https://ir.ozone.ru/cover.jpg']
 }])}];
 const a=new BrowserAdapter(f.api,['ozon'],{imageFetcher:async u=>{
  requests.push(u);return new Response(Uint8Array.of(255,216,255,224),{headers:{'Content-Type':'image/jpeg'}});
 }});
 await a.execute('search_browser_products',{store:'ozon',query:'cup'});
 const m=new MCP(a);
 const {result}=await m.handle(rpc('view_product_images',{product:'123',limit:4,offset:4}));
 assert.deepEqual(requests,photos.slice(4,8));assert.equal(result.structuredContent.next_offset,8);
 const last=await m.handle(rpc('view_browser_product_images',{store:'ozon',url:product,offset:12,limit:1}));
 assert.equal(last.result.structuredContent.next_offset,null);assert.deepEqual(requests.slice(4),[photos[12]]);
});
for(const store of ['wildberries','lamoda'])test(`${store} gallery opens the exact issued PDP once and pages its original photos`,async()=>{
 const f=fixture(),requests=[],wb=store==='wildberries';
 const sku=wb?'123':'mp002xm0rsqt',url=wb?'https://www.wildberries.ru/catalog/123/detail.aspx':'https://www.lamoda.ru/p/mp002xm0rsqt/';
 const canonical=wb?url:url+'clothes-example/';
 const urls=Array.from({length:13},(_,i)=>wb?`https://mow-basket-cdn-04.geobasket.ru/vol0/part0/123/images/big/${i+1}.webp`:`https://a.lmcdn.ru/product/M/P/MP002XM0RSQT_${i+1}.jpg`);
 const cover=wb?'https://basket-02.wbbasket.ru/vol0/part0/123/images/c246x328/1.webp':'https://a.lmcdn.ru/img236x341/M/P/MP002XM0RSQT_1.jpg';
 let reads=0,granted=true;
 f.api.permissions.contains=async p=>granted||!p.origins.includes('https://*.geobasket.ru/*');
 f.api.scripting.executeScript=async o=>{
  const pdp=o.args[0].kind==='product',tab=f.tabs.get(o.target.tabId);
  if(pdp&&tab.url!==canonical){tab.url=canonical;return [{frameId:0,result:{error:'PAGE_CHANGED'}}];}
  if(pdp&&wb&&++reads<10)return [{frameId:0,result:{error:'CATALOG_NOT_READY'}}];
  return [{frameId:0,documentId:pdp?'detail':'catalog',result:page(tab.url,[{name:'T-shirt',url:pdp?canonical:url,image_url:pdp?urls[0]:cover,image_urls:pdp?urls:[]}])}];
 };
 const a=new BrowserAdapter(f.api,[store],{sleep:async()=>{},imageFetcher:async(u,opts)=>{
  assert.equal(opts.credentials,'omit');assert.equal(opts.redirect,'error');requests.push(u);
  return new Response(Uint8Array.of(255,216,255,224),{headers:{'Content-Type':'image/jpeg'}});
 }});
 const m=new MCP(a),gallery=offset=>m.handle(rpc('view_browser_product_images',{store,url:sku,limit:4,offset}));
 await m.handle(rpc('search_browser_products',{store,query:'shirt',limit:1}));
 assert.deepEqual(requests,[cover]);assert.ok(!f.calls.some(([k])=>k==='update'));
 for(const offset of [0,4,8,12]){
  const {result}=await gallery(offset);
  assert.equal(result.isError,false,JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent.observed_count,13);
  assert.equal(result.structuredContent.next_offset,offset===12?null:offset+4);
  assert.equal(result.structuredContent.returned,offset===12?1:4);
  assert.deepEqual(requests.slice(1),urls.slice(0,offset+4));
 }
 assert.deepEqual(f.calls.filter(([k,v])=>k==='update'&&v.url).map(([,v])=>v.url),[url]);
 assert.equal((await gallery(13)).result.structuredContent.error,'IMAGE_NOT_AVAILABLE');
 assert.equal((await gallery(30)).error.code,-32602);
 if(wb){
  granted=false;assert.equal((await gallery(0)).result.structuredContent.error,'IMAGE_PERMISSION_REQUIRED');
 }
 assert.equal(requests.length,14);
});
test('gallery transfers multiple observed photos without cookies or redirects',async()=>{
 const f=fixture();let requests=[];const a=new BrowserAdapter(f.api,['ozon'],{imageFetcher:async(url,options)=>{requests.push({url,options});return new Response(new Uint8Array([255,216,255,0]),{headers:{'content-type':'image/jpeg'}});}});
 await issueGallery(a,f);
 const r=await a.execute('view_browser_product_images',{store:'ozon',url:product,limit:2});assert.equal(r.images.length,2);assert.equal(r.metadata.returned,2);
 for(const {options} of requests){assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');}
});
test('revoked CDN permission stops a gallery before another image request',async()=>{
 const f=fixture();let requests=0,allowed=true;f.api.permissions.contains=async p=>p.origins.some(x=>x.includes('ozone.ru'))?allowed:true;
 const a=new BrowserAdapter(f.api,['ozon'],{imageFetcher:async()=>{requests++;allowed=false;return new Response(new Uint8Array([255,216,255,0]),{headers:{'content-type':'image/jpeg'}});}});
 await issueGallery(a,f);
 await assert.rejects(a.execute('view_browser_product_images',{store:'ozon',url:product,limit:2}),/IMAGE_PERMISSION_REQUIRED/);assert.equal(requests,1);
});
test('reviews retain unknown variant scope and strip unexpected nested fields',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);a.refs.set('ozon|'+product,performance.now()+600000);
 f.api.scripting.executeScript=async o=>[{frameId:0,result:{page_url:f.tabs.get(o.target.tabId).url,product_url:product,reviews:[{review_id:'r1',text:'Fine',rating:5,scope:'sku',purchase_verified:true,cookie:'SECRET',image_urls:['https://evil.test/a.jpg']}]}}];
 const r=await a.execute('get_browser_reviews',{store:'ozon',url:product});assert.equal(r.reviews[0].scope,'unknown');assert.equal(r.reviews[0].purchase_verified,false);assert.ok(!JSON.stringify(r).includes('SECRET'));assert.deepEqual(r.reviews[0].image_urls,[]);
});
test('missing reviews and fabricated product association fail instead of empty success',async()=>{
 for(const payload of [{error:'REVIEWS_NOT_OBSERVED'},{product_url:'https://www.ozon.ru/product/other-234/',reviews:[{text:'Other item'}]}]){
  const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);a.refs.set('ozon|'+product,performance.now()+600000);
  f.api.scripting.executeScript=async o=>[{frameId:0,result:{page_url:f.tabs.get(o.target.tabId).url,...payload}}];
  await assert.rejects(a.execute('get_browser_reviews',{store:'ozon',url:product}),/REVIEWS_NOT_OBSERVED|PAGE_CHANGED/);
 }
});
test('delivery label on a product page stays an unverified observation',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.open('ozon');f.tabs.get(1).url=product;
 f.api.scripting.executeScript=async()=>[{frameId:0,result:{page_url:product,delivery:{label:'Fixture house',address_verified:true,token:'SECRET'}}}];
 const r=await a.execute('get_browser_delivery_context',{store:'ozon'});assert.equal(r.selection_verified,false);assert.equal(r.delivery.address_verified,false);assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('filter discovery makes one catalog request and reads bounded visible controls',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);let kinds=[];
 f.api.scripting.executeScript=async o=>{const {kind}=o.args[0];kinds.push(kind);const url=f.tabs.get(o.target.tabId).url;
 return [{frameId:0,result:kind==='filters'?{page_url:url,filters:[{label:'Brand',options:[{label:'Fixture',value:'10',field:'brand',selected:true,secret:'SECRET'}]}]}:page(url)}];};
 const r=await a.execute('get_browser_search_filters',{store:'ozon',query:'cable'});assert.deepEqual(kinds,['catalog','filters']);assert.equal(r.apply_supported,false);assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('new aliases forward only explicitly supported arguments',async()=>{
 const calls=[];const m=new MCP({execute:async(name,args)=>{calls.push({name,args});return {complete:false};}});
 for(const [name,args,method,expected] of [
  ['get_product',{product:'123'},'get_browser_product',{store:'ozon',url:'123'}],
  ['get_fashion_product',{store:'wildberries',product:'123'},'get_browser_product',{store:'wildberries',url:'123'}],
  ['get_reviews',{product:'123',limit:2},'get_browser_reviews',{store:'ozon',url:'123',limit:2}],
  ['compare_products',{products:['123']},'compare_products',{store:'ozon',urls:['123']}],
  ['search_grocery_products',{store:'lavka',query:'milk',detail:'brief'},'search_browser_products',{store:'lavka',query:'milk',limit:5}],
 ]){const r=await m.handle(rpc(name,args));assert.equal(r.result.isError,false);assert.deepEqual(calls.at(-1),{name:method,args:expected});}
 for(const [name,args] of [['get_product',{product:'123',include_variants:true}],['get_reviews',{product:'123',scope:'sku'}],['search_grocery_products',{store:'ozon',query:'milk'}]])assert.equal((await m.handle(rpc(name,args))).error.code,-32602);
});
test('public errors never include the merchant exception or URLs',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']),m=new MCP(a);f.api.scripting.executeScript=async()=>{throw Error('cookie=SECRET https://private.test/?token=SECRET');};
 const r=await m.handle(rpc('search_products',{query:'milk'}));assert.equal(r.result.isError,true);assert.equal(r.result.structuredContent.failure_stage,'dom_read');assert.ok(!JSON.stringify(r).includes('SECRET'));
});
function lavkaFixture(mode='normal',readyAt=0){
 const f=fixture(),controller=new AbortController(),root='https://lavka.yandex.ru/';
 let now=0;
 const a=new BrowserAdapter(f.api,['lavka'],{clock:()=>now,sleep:async ms=>{now+=ms;}});
 const m=new MCP(a),actions=[];
 let format='nearby',inputs=0,scrolls=0;
 f.api.scripting.executeScript=async({args:[args],target,func})=>{
  const t=f.tabs.get(target.tabId),base={page_url:t.url,delivery_context:{label:'Fixture A'},lavka_format:format};
  const reply=r=>[{frameId:0,documentId:'doc',result:r}];
  if(args.kind==='lavka_format'){
   if(mode==='missing')return reply({error:'LAVKA_FORMAT_UNVERIFIED',attempted:false});
   const attempted=!!args.requestedFormat&&args.requestedFormat!==format;
   if(attempted){
    actions.push(args.requestedFormat);
    if(mode!=='stuck')format=args.requestedFormat;
   }
   return reply({...base,attempted});
  }
  if(func.name==='setLavkaQuery'){
   inputs++;t.url=root+'search?text='+encodeURIComponent(args.query);
   if(mode==='abort')controller.abort();
   return reply({...base,query:args.query,changed:true,before_signature:'old'});
  }
  if(now<readyAt)return reply({...base,error:'CATALOG_NOT_READY'});
  if(func.name==='scrollGrocerySearch'){
   assert.equal(args.expectedFormat,format);
   assert.equal(args.expectedQuery,'milk');
   scrolls++;return reply({...base,attempted:true,outcome:'dispatched'});
  }
  const items=(scrolls?[1,2,3]:[1,2]).map(i=>({url:root+(format==='large'?'supermarket/':'')+'good/milk-'+i,name:'Milk '+i}));
  if(mode==='scroll'){
   t.active=true;
   base.search_navigation={root_present:true,tail_sku:new URL(items.at(-1).url).pathname,document_visibility:'visible'};
  }
  if(mode==='address')base.delivery_context.label='Fixture B';
  if(mode==='lost')base.lavka_format=null;
  if(mode==='mixed')items[1].url=root+'good/another';
  return reply({...base,items,search_query:'milk',catalog_signature:items.map(i=>i.url).join('\n')});
 };
 const args={store:'lavka',query:'milk',limit:1};
 return {a,actions,inputs:()=>inputs,manual:value=>{format=value;},
  select:lavka_format=>m.handle(rpc('set_lavka_format',{lavka_format})),
  search:(lavka_format,cursor)=>a.execute('search_browser_products',{...args,lavka_format,cursor},{signal:controller.signal}),
  scrolls:()=>scrolls,chat:(lavka_format,extra={})=>m.handle(rpc('search_grocery_products',{...args,lavka_format,...extra}))};
}
test('Lavka filters survive an empty first batch and a guarded append in each format',async()=>{
 for(const format of ['nearby','large']){
  const f=lavkaFixture('scroll');
  const first=(await f.chat(format,{title_contains:'milk 3'})).result.structuredContent;
  assert.deepEqual(first.items,[]);assert.ok(first.next_cursor);
  const next=await f.search(format,first.next_cursor);
  assert.equal(next.items[0].name,'Milk 3');assert.equal(next.lavka_format,format);
  assert.deepEqual(await f.search(format,first.next_cursor),next);
  assert.equal(f.scrolls(),1);
 }
});
test('Lavka: same query in both formats, switch without query, stale links and cursor revocation',async()=>{
 const f=lavkaFixture(),first=await f.search('current');
 assert.equal(first.lavka_format,'nearby');assert.equal(first.format_verified,true);
 assert.equal(first.items[0].url,'https://lavka.yandex.ru/good/milk-1');
 assert.ok(first.next_cursor);
 await assert.rejects(f.search('large',first.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 const second=(await f.chat('large')).result.structuredContent;
 assert.equal(second.format_verified,true);assert.equal(second.lavka_format,'large');
 assert.equal(second.items[0].url,'https://lavka.yandex.ru/supermarket/good/milk-1');
 await assert.rejects(f.search('nearby',first.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 await assert.rejects(f.a.execute('get_browser_product',{store:'lavka',url:first.items[0].url}),/PRODUCT_REFERENCE_EXPIRED/);
 const next=await f.search('large',second.next_cursor);
 assert.equal(next.lavka_format,'large');assert.equal(next.items[0].name,'Milk 2');
 assert.equal((await f.select('large')).result.structuredContent.changed,false);
 assert.equal((await f.select('nearby')).result.structuredContent.changed,true);
 assert.deepEqual(f.actions,['large','nearby']);assert.equal(f.inputs(),2);
 assert.equal((await f.select('current')).error.code,-32602);
 assert.equal((await f.chat('other')).error.code,-32602);
});
test('Lavka: missing switch, unacknowledged click, mixed routes, lost selection, address drift and cancellation never publish results',async()=>{
 for(const mode of ['missing','stuck','mixed','lost','address','abort']){
  const f=lavkaFixture(mode);
  await assert.rejects(f.search('large'),mode==='abort'?/STOPPED/:mode==='address'?/PAGE_CHANGED/:/LAVKA_FORMAT_UNVERIFIED/,mode);
  assert.equal(f.a.refs.size,0);assert.equal(f.a.images.size,0);
  assert.equal(f.inputs(),['missing','stuck'].includes(mode)?0:1);
  assert.deepEqual(f.actions,mode==='missing'?[]:['large']);
 }
});
test('Lavka waits for delayed cards only when the search actually switches storefronts',async()=>{
 for(const [initial,requested] of [['nearby','large'],['large','nearby']]){
  const f=lavkaFixture('normal',30000);
  f.manual(initial);
  const result=await f.search(requested);
  assert.equal(result.lavka_format,requested);
  assert.equal(result.format_verified,true);
  assert.equal(result.items[0].name,'Milk 1');
  assert.equal(f.inputs(),1);
 }
 for(const requested of ['current','nearby']){
  const f=lavkaFixture('normal',12000);
  await assert.rejects(f.search(requested),/CATALOG_NOT_READY/);
  assert.equal(f.inputs(),1);
 }
 const late=lavkaFixture('normal',36000);
 await assert.rejects(late.search('large'),/BROWSER_TIMEOUT|CATALOG_NOT_READY/);
 assert.equal(late.inputs(),1);
 assert.equal(late.a.refs.size,0);
});
test('a manual Lavka switch expires buffered results without switching back',async()=>{
 const f=lavkaFixture(),first=await f.search('nearby');
 f.manual('large');await assert.rejects(f.search('nearby',first.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 assert.deepEqual(f.actions,[]);
});
test('Lavka search binds query and requires changed catalog links before registering refs',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['lavka'],{sleep:async()=>{}});let reads=0;
 f.api.scripting.executeScript=async o=>{const {expectedURL,query}=o.args[0];
  if(o.func.name==='setLavkaQuery'){f.tabs.get(o.target.tabId).url='https://lavka.yandex.ru/search?text='+encodeURIComponent(query);return [{frameId:0,result:{page_url:expectedURL,query,changed:true,before_signature:'old'}}];}
  reads++;return [{frameId:0,result:{page_url:expectedURL,search_query:'milk',catalog_signature:reads===1?'old':'new',items:[{url:'https://lavka.yandex.ru/good/fixture-milk',name:'Milk'}]}}];};
 const r=await a.execute('search_browser_products',{store:'lavka',query:'milk'});assert.equal(reads,2);assert.equal(r.search_query,'milk');assert.equal(r.format_verified,false);
});
test('Lavka stale catalog and wrong query cannot pass on an explicit retry',async()=>{
 for(const mode of ['stale','wrong_query']){
  const f=fixture(),a=new BrowserAdapter(f.api,['lavka'],{sleep:async()=>{}});let reads=0;
  f.api.scripting.executeScript=async o=>{const {expectedURL,query}=o.args[0];
   if(o.func.name==='setLavkaQuery'){f.tabs.get(o.target.tabId).url='https://lavka.yandex.ru/search?text='+encodeURIComponent(query);return [{frameId:0,result:{page_url:expectedURL,query,changed:reads===0,before_signature:'old'}}];}
   reads++;return [{frameId:0,result:{page_url:expectedURL,search_query:mode==='wrong_query'?'old query':'milk',catalog_signature:'old',items:[{url:'https://lavka.yandex.ru/good/stale',name:'Stale milk'}]}}];};
  for(let attempt=0;attempt<2;attempt++)await assert.rejects(a.execute('search_browser_products',{store:'lavka',query:'milk'}),/SEARCH_QUERY_UNVERIFIED/);
  assert.equal(a.refs.size,0);assert.ok(reads<=48);
 }
});

test('gallery sends four full-size photos once each within the tunnel budget',async()=>{
 const f=fixture(),bytes=new Uint8Array(1024*1024);bytes.set([255,216,255]);
 const urls=Array.from({length:4},(_,i)=>`https://ir.ozone.ru/${i}.jpg`);
 const a=new BrowserAdapter(f.api,['ozon'],{imageFetcher:async url=>{
  bytes[3]=urls.indexOf(url);return new Response(bytes,{headers:{'content-type':'image/jpeg'}});
 }});
 await issueGallery(a,f,urls);
 const r=await new MCP(a).handle(rpc('view_browser_product_images',{store:'ozon',url:product,limit:4}));
 assert.deepEqual(r.result.structuredContent.errors,[]);assert.equal(r.result.structuredContent.returned,4);
 const photos=r.result.content.filter(x=>x.type==='image');
 assert.deepEqual(photos.map(x=>Buffer.from(x.data.slice(0,8),'base64')[3]),[0,1,2,3]);
 assert.ok(photos.every(x=>Buffer.byteLength(x.data,'base64')===bytes.length));
 assert.ok(Buffer.byteLength(JSON.stringify(r))<8*1024*1024);
});

test('release version matches manifest and schemas remain uniquely named',async()=>{
 const {readFile}=await import('node:fs/promises');const {VERSION}=await import('../extensions/resicart-browser-mcp/schema.mjs');
 const manifest=JSON.parse(await readFile(new URL('../extensions/resicart-browser-mcp/manifest.json',import.meta.url),'utf8'));
 assert.equal(manifest.version,VERSION);assert.equal(new Set(tools.map(x=>x.name)).size,tools.length);
});

test('MCP gallery aliases return image content blocks, not base64 embedded in text',async()=>{
 const fake={execute:async()=>({images:[{type:'image',mimeType:'image/jpeg',data:'fixture-base64'}],metadata:{returned:1,complete:false}})};
 const m=new MCP(fake);
 for(const [name,args] of [['view_browser_product_images',{store:'ozon',url:product}],['view_product_images',{product:'123'}],['view_grocery_product_images',{store:'lavka',product:'https://lavka.yandex.ru/good/milk'}]]){
  const r=await m.handle(rpc(name,args));assert.equal(r.result.content[0].type,'image');assert.equal(r.result.structuredContent.returned,1);assert.ok(!r.result.content.at(-1).text.includes('fixture-base64'));
 }
});
test('capabilities never claim complete server parity or live shop verification',async()=>{
 const r=await new MCP({}).handle(rpc('browser_capabilities',{}));
 assert.equal(r.result.structuredContent.ordinary_catalog_requires_address,false);
 assert.match(r.result.structuredContent.implemented.ozon_fresh,/native supermarket/);
 assert.match(r.result.structuredContent.implemented.address_selection,/Ozon.*Lavka/);
 assert.match(r.result.structuredContent.implemented.filter_application,/Ozon/);
 for(const name of ['address_validation','native_search_sort','review_pagination'])assert.ok(r.result.structuredContent.unsupported.includes(name));
});
test('Lavka accepts slash canonicalization of the same bare search route only',()=>{
 assert.equal(samePageURL('lavka','https://lavka.yandex.ru/search','https://lavka.yandex.ru/search/'),true);
 assert.equal(samePageURL('lavka','https://lavka.yandex.ru/search','https://lavka.yandex.ru/search/?query=other'),false);
});
test('observed Lavka route identity resolves only a fresh issued product reference',()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['lavka']);const url='https://lavka.yandex.ru/good/milk';a.refs.set('lavka|'+url,performance.now()+600000);
 assert.equal(a.resolveProduct('lavka','/good/milk'),url);
 assert.throws(()=>a.resolveProduct('lavka','/supermarket/good/milk'),/PRODUCT_REFERENCE_EXPIRED/);
});

test('Lavka starts from the observed root and accepts only its query-bound search navigation',async()=>{
 for(const timing of ['sync','async']){
  const f=fixture();let advance=0,querySet=false,reads=0;
  const destination='https://lavka.yandex.ru/search?text=milk';
  const a=new BrowserAdapter(f.api,['lavka'],{clock:()=>advance,sleep:async ms=>{advance+=ms;if(querySet)f.tabs.get(1).url=destination;}});
  const create=f.api.tabs.create;f.api.tabs.create=async o=>{assert.equal(o.url,'https://lavka.yandex.ru/');return create(o);};
  f.api.scripting.executeScript=async o=>{
   if(o.func.name==='setLavkaQuery'){
    querySet=true;if(timing==='sync')f.tabs.get(1).url=destination;
    return [{frameId:0,result:{page_url:timing==='sync'?destination:o.args[0].expectedURL,query:'milk',changed:true,before_signature:'old'}}];
   }
   reads++;assert.equal(f.tabs.get(1).url,destination);
   return [{frameId:0,result:{page_url:destination,search_query:'milk',catalog_signature:'new',items:[{url:'https://lavka.yandex.ru/good/milk',name:'Milk'}]}}];
  };
  const r=await a.execute('search_browser_products',{store:'lavka',query:'milk'});assert.equal(r.items.length,1);assert.equal(reads,1);assert.ok(advance<15000);
 }
});
test('Lavka query navigation rejects foreign routes, queries, duplicates and parameters without reading products',async()=>{
 for(const destination of ['https://lavka.yandex.ru/search?text=other','https://lavka.yandex.ru/search?text=milk&text=milk','https://lavka.yandex.ru/search?text=milk&filter=1','https://lavka.yandex.ru/cart?text=milk','https://evil.test/search?text=milk']){
  const f=fixture(),a=new BrowserAdapter(f.api,['lavka']);let reads=0;
  f.api.scripting.executeScript=async o=>{
   if(o.func.name==='setLavkaQuery'){f.tabs.get(1).url=destination;return [{frameId:0,result:{page_url:destination,query:'milk',changed:true,before_signature:'old'}}];}
   reads++;throw Error('must not read foreign query');
  };
  await assert.rejects(a.execute('search_browser_products',{store:'lavka',query:'milk'}),/PAGE_CHANGED|WRONG_PAGE|SEARCH_QUERY_UNVERIFIED/);assert.equal(reads,0);assert.equal(a.refs.size,0);
 }
});
test('Lavka query navigation waits for pending documents but never reads pending or stale content',async()=>{
 const f=fixture();let now=0,reads=0;
 const a=new BrowserAdapter(f.api,['lavka'],{clock:()=>now,sleep:async ms=>now+=ms});
 f.api.scripting.executeScript=async o=>{
  if(o.func.name==='setLavkaQuery'){Object.assign(f.tabs.get(1),{pendingUrl:'https://lavka.yandex.ru/search?text=milk',status:'loading'});return [{frameId:0,result:{page_url:o.args[0].expectedURL,query:'milk',changed:true,before_signature:'old'}}];}
  reads++;throw Error('pending DOM must never be read');
 };
 await assert.rejects(a.execute('search_browser_products',{store:'lavka',query:'milk'}),/BROWSER_TIMEOUT/);assert.equal(reads,0);assert.equal(a.refs.size,0);assert.ok(now<=15000);
});
test('Lavka cancellation during query navigation never registers product references',async()=>{
 const f=fixture(),stop=new AbortController();let reads=0;
 const a=new BrowserAdapter(f.api,['lavka'],{sleep:async()=>stop.abort()});
 f.api.scripting.executeScript=async o=>{
  if(o.func.name==='setLavkaQuery')return [{frameId:0,result:{page_url:o.args[0].expectedURL,query:'milk',changed:true,before_signature:'old'}}];
  reads++;throw Error('cancelled query must not be read');
 };
 await assert.rejects(a.execute('search_browser_products',{store:'lavka',query:'milk'},{signal:stop.signal}),/STOPPED/);
 assert.equal(reads,0);assert.equal(a.refs.size,0);assert.equal(a.busy,false);
});
test('delivery projection preserves only an observed negative selection state and never promotes a label',async()=>{
 for(const selection_state of ['not_selected','selected',undefined,{token:'SECRET'}]){
  const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.open('ozon');f.tabs.get(1).url=product;
  f.api.scripting.executeScript=async()=>[{frameId:0,result:{page_url:product,delivery:{label:'Тестовый город · Укажите адрес',selection_state,selection_verified:true,address_verified:true,courier_mode_verified:true,stock_verified:true,token:'SECRET'}}}];
  const r=await a.execute('get_browser_delivery_context',{store:'ozon'});
  assert.equal(r.delivery.selection_state,selection_state==='not_selected'?'not_selected':'unknown');
  for(const key of ['selection_verified','address_verified','courier_mode_verified','stock_verified'])assert.equal(r.delivery[key],false);
  assert.equal(r.selection_verified,false);assert.equal(r.page_address_verified,false);assert.ok(!JSON.stringify(r).includes('SECRET'));
 }
});
