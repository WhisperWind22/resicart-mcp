import test from 'node:test';
import assert from 'node:assert/strict';
import {samePageURL} from '../extensions/resicart-browser-mcp/schema.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const base='https://aliexpress.ru/item/1005001234567890.html',native=base+'?sku_id=1200001234567890';
function fixture({rows=[{url:base,navigation_url:native}],hydrateReviews=false}={}){
 let time=1,label='Fixture region',tab,source=rows;const navigations=[],scripts=[];
 const image='https://ae01.alicdn.com/kf/fixture.jpg';
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async options=>{navigations.push(options.url);tab={id:1,status:'complete',incognito:false,...options};return {...tab};},
  get:async()=>({...tab}),update:async(id,options)=>{if(options.url)navigations.push(options.url);Object.assign(tab,options);if(hydrateReviews&&options.url?.endsWith('/reviews'))tab.status='loading';return {...tab};}
 },scripting:{executeScript:async options=>{
  const kind=options.args[0].kind;scripts.push(kind);
  const common={page_url:tab.url,delivery_context:{label}};
  const result=kind==='reviews'?{...common,product_url:base,reviews:[{review_id:'fixture',text:'Fixture public review'}]}:
   kind==='delivery'?{...common,delivery:{label,selection_state:'unknown'}}:
   { ...common,items:(kind==='product'?[{url:base}]:source).map(row=>({...row,name:'Fixture cable',image_url:image,image_urls:[image]}))};
  return [{frameId:0,documentId:'fixture',result}];
 }}};
 const a=new BrowserAdapter(api,['aliexpress'],{clock:()=>time,sleep:async ms=>{
  time+=ms;
  if(hydrateReviews&&tab.status==='loading'&&tab.url.endsWith('/reviews')){
   tab.url+='?sku_id=1200001234567890';tab.status='complete';
  }
 }});
 return {a,navigations,scripts,setRows:rows=>source=rows,setLabel:value=>label=value,advance:ms=>time+=ms,
  search:()=>a.execute('search_browser_products',{store:'aliexpress',query:'fixture'}),product:()=>a.execute('get_browser_product',{store:'aliexpress',url:base}),
  reviews:()=>a.execute('get_browser_reviews',{store:'aliexpress',url:base})};
}
test('Ali uses the catalog-bound native SKU target internally while keeping public references canonical',async()=>{
 const f=fixture(),search=await f.search();assert.equal(search.items[0].url,base);assert.ok(!JSON.stringify(search).includes('sku_id'));
 const card=await f.product();assert.equal(card.items[0].url,base);assert.equal(f.navigations.at(-1),native);
 const count=f.navigations.length;await f.product();const reviews=await f.reviews();assert.equal(reviews.product_url,base);assert.equal(f.navigations.length,count+1);assert.equal(f.navigations.at(-1),base.replace('.html','/reviews'));
 await assert.rejects(f.a.execute('get_browser_product',{store:'aliexpress',url:native}),/INVALID_ARGUMENTS/);
});
test('Ali refuses native target mappings with foreign product, route, origin or unobserved query fields',async()=>{
 for(const navigation_url of ['https://evil.test/item/1005001234567890.html?sku_id=1',base.replace('7890','7891')+'?sku_id=1',base+'?sku_id=0',base+'?sku_id=1&sku_id=2',base+'?sku_id=1&variant=2',base+'?sku_id='+ '1'.repeat(21),base+'?sku_id=abc',base+'?sku_id=1#reviews',base+'?sku%5fid=1',base.replace('/item/','/item/0_')+'?sku_id=1',null,42]){
  const f=fixture({rows:[{url:base,navigation_url}]});await f.search();await f.product();assert.equal(f.navigations.at(-1),base,String(navigation_url));
 }
});
test('ambiguous repeated catalog SKU rows keep the base product but cannot pick one native variant',async()=>{
 for(const second of [{url:base,navigation_url:base+'?sku_id=2'},{url:base}]){
  const f=fixture({rows:[{url:base,navigation_url:native},second]}),search=await f.search();assert.equal(search.items.length,1);await f.product();assert.equal(f.navigations.at(-1),base);
 }
});
test('a later catalog without a variant clears the old navigation mapping',async()=>{
 const f=fixture();await f.search();f.setRows([{url:base}]);await f.search();await f.product();assert.equal(f.navigations.at(-1),base);
});
test('native target lifetime is bound to the product reference, delivery context and adapter lifecycle',async()=>{
 const f=fixture();await f.search();f.advance(600000);await assert.rejects(f.product(),/PRODUCT_REFERENCE_EXPIRED/);assert.equal(f.a.navigationTargets.size,0);
 const g=fixture();await g.search();g.setLabel('Different fixture region');await g.a.execute('get_browser_delivery_context',{store:'aliexpress'});assert.equal(g.a.navigationTargets.size,0);await assert.rejects(g.product(),/PRODUCT_REFERENCE_EXPIRED/);
 const h=fixture();await h.search();h.a.close();assert.equal(h.a.navigationTargets.size,0);
});
test('rereading a PDP cannot extend the original catalog variant target beyond ten minutes',async()=>{
 const f=fixture();await f.search();f.advance(599000);await f.product();f.advance(1000);await f.product();
 assert.equal(f.navigations.at(-1),base);assert.equal(f.a.navigationTargets.size,0);
});
test('reference eviction also drops private native targets',async()=>{
 const f=fixture();await f.search();
 for(let batch=0;batch<17;batch++){
  f.setRows(Array.from({length:30},(_,offset)=>{const url='https://aliexpress.ru/item/'+String(1005002000000000+batch*30+offset)+'.html';return {url,navigation_url:url+'?sku_id=1'};}));
  await f.search();
 }
 assert.equal(f.a.refs.size,500);assert.equal(f.a.navigationTargets.size,500);
 await assert.rejects(f.product(),/PRODUCT_REFERENCE_EXPIRED/);assert.equal(f.a.navigationTargets.has('aliexpress|'+base),false);
});

test('Ali review navigation accepts only the same product and observed default query fields',()=>{
 const target=base.replace('.html','/reviews');
 for(const suffix of ['', '?sku_id=1200001234567890', '?filters=&sku_id=1200001234567890'])
  assert.equal(samePageURL('aliexpress',target,target+suffix),true);
 for(const url of [base,target.replace('7890','7891'),target+'?sku_id=1&sku_id=2',target+'?filters=1',
  target+'?page=2',target+'#reviews',target.replace('aliexpress.ru','evil.test')])
  assert.equal(samePageURL('aliexpress',target,url),false,url);
});

test('Ali does not register mounted reviews against the pre-hydration URL',async()=>{
 const f=fixture({hydrateReviews:true});
 await f.search();
 const result=await f.reviews();
 assert.equal(result.reviews.length,1);
 assert.equal(f.scripts.filter(step=>step==='reviews').length,2);
 assert.equal(f.a.reviewSnapshots.get('aliexpress').documentURL,base.replace('.html','/reviews')+'?sku_id=1200001234567890');
});
