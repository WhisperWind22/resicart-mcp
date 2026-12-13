import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const product='https://www.ozon.ru/product/fixture-123/';
const photo='https://ir.ozone.ru/s3/multimedia/fixture.jpg';
function fixture(){
 let label='Fixture street 1',seq=0,scriptError=null;const tabs=new Map(),requests=[];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async o=>{const tab={id:++seq,url:o.url,status:'complete',incognito:false};tabs.set(tab.id,tab);return {...tab};},
  get:async id=>{if(!tabs.has(id))throw Error(`No tab with id: ${id}.`);return {...tabs.get(id)};},
  update:async(id,o)=>{Object.assign(tabs.get(id),o);return {...tabs.get(id)};}
 },scripting:{executeScript:async o=>{
  if(scriptError)throw Error(scriptError);
  const page_url=tabs.get(o.target.tabId).url,kind=o.args[0]?.kind;
  if(o.func.name==='reviewDocumentURL')return [{frameId:0,documentId:'doc1',result:page_url}];
  const delivery_context={label};
  const cleanLabel=label?.replace(/\s+/g,' ').trim();
  const result=kind==='delivery'?(label?{page_url,delivery_context,delivery:{label:cleanLabel,selection_state:'unknown'}}:{page_url,delivery_context,error:'DELIVERY_NOT_OBSERVED'}):
   kind==='reviews'?{page_url,delivery_context,product_url:product,reviews:Array.from({length:4},(_,i)=>({review_id:'r'+i,text:'Fixture review '+i,image_urls:[photo]}))}:
   {page_url,delivery_context,items:Array.from({length:4},(_,i)=>({url:i?`https://www.ozon.ru/product/fixture-${124+i}/`:product,name:'Fixture '+i,image_url:photo,image_urls:[photo]}))};
  return [{frameId:0,documentId:'doc1',result}];
 }}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>1,imageFetcher:async url=>{requests.push(url);return new Response(Uint8Array.of(255,216,255,224,0,4,0,0,255,217),{headers:{'Content-Type':'image/jpeg'}});}});
 return {a,api,tabs,requests,setLabel:value=>label=value,setScriptError:value=>scriptError=value,
  search:()=>a.execute('search_browser_products',{store:'ozon',query:'fixture',limit:2}),
  delivery:()=>a.execute('get_browser_delivery_context',{store:'ozon'})};
}
test('an observed header change invalidates product/image/search/review state without claiming address proof',async()=>{
 const f=fixture();await f.search();const first=await f.delivery();
 const reviews=await f.a.execute('get_browser_reviews',{store:'ozon',url:product,limit:2});
 f.setLabel('Fixture street 2');const next=await f.delivery();
 assert.equal(typeof first.context_revision,'string');assert.notEqual(next.context_revision,first.context_revision);
 assert.equal(next.address_verified,false);assert.equal(next.selection_verified,false);assert.equal(next.delivery.selection_state,'unknown');
 assert.equal(f.a.refs.size,0);assert.equal(f.a.images.size,0);assert.equal(f.a.searchSnapshots.size,0);assert.equal(f.a.reviewSnapshots.size,0);
 await assert.rejects(f.a.execute('get_browser_product',{store:'ozon',url:product}),/PRODUCT_REFERENCE_EXPIRED/);
 await assert.rejects(f.a.execute('view_browser_review_images',{store:'ozon',review_ref:reviews.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
 assert.equal(f.requests.length,0);
});
test('a lost visible label revokes references but repeated unknown observations keep one revision',async()=>{
 const f=fixture();await f.search();const first=await f.delivery();f.setLabel(null);
 await assert.rejects(f.delivery(),/DELIVERY_NOT_OBSERVED/);assert.equal(f.a.refs.size,0);
 f.setLabel('Fixture street 1');const returned=await f.delivery();assert.notEqual(first.context_revision,returned.context_revision);
});
test('same header with whitespace-only differences retains references and revision',async()=>{
 const f=fixture();await f.search();const first=await f.delivery();f.setLabel('  Fixture  street 1\n');const again=await f.delivery();
 assert.equal(again.context_revision,first.context_revision);assert.equal(f.a.resolveProduct('ozon',product),product);
});
test('manual header changes expire buffered search cursors before returning old offers',async()=>{
 const f=fixture(),first=await f.search();f.setLabel('Fixture street 2');
 await assert.rejects(f.a.execute('search_browser_products',{store:'ozon',query:'fixture',limit:2,cursor:first.next_cursor}),/SEARCH_CURSOR_EXPIRED/);
 assert.equal(f.a.refs.size,0);assert.equal(f.a.images.size,0);
});
test('manual header changes refuse cached photos before public CDN requests',async()=>{
 const f=fixture();await f.search();f.setLabel('Fixture street 2');
 await assert.rejects(f.a.execute('view_browser_product_images',{store:'ozon',url:product}),/PRODUCT_REFERENCE_EXPIRED/);
 assert.equal(f.requests.length,0);
});
test('same-document review cursors recheck the observed delivery context',async()=>{
 const f=fixture();await f.search();const first=await f.a.execute('get_browser_reviews',{store:'ozon',url:product,limit:2});f.setLabel('Fixture street 2');
 await assert.rejects(f.a.execute('get_browser_reviews',{store:'ozon',url:product,limit:2,cursor:first.next_cursor}),/REVIEW_CURSOR_EXPIRED/);
 assert.equal(f.a.refs.size,0);assert.equal(f.a.reviewSnapshots.size,0);
});
test('transport failures are not missing-header evidence and do not replace the revision',async()=>{
 const f=fixture();await f.search();const first=await f.delivery();f.setScriptError('unknown transport');
 await assert.rejects(f.delivery(),/BROWSER_REQUEST_FAILED/);assert.equal(f.a.resolveProduct('ozon',product),product);
 f.setScriptError(null);assert.equal((await f.delivery()).context_revision,first.context_revision);
});

test('wrong-document header evidence never overwrites the current context',async()=>{
 const f=fixture();await f.search();const first=await f.delivery(),script=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{const values=await script(options);values[0].result.page_url='https://www.ozon.ru/search/?text=foreign';values[0].result.delivery_context.label='Foreign fixture';return values;};
 await assert.rejects(f.delivery(),/PAGE_CHANGED/);assert.equal(f.a.resolveProduct('ozon',product),product);
 f.api.scripting.executeScript=script;assert.equal((await f.delivery()).context_revision,first.context_revision);
});
test('a delivery change while fetching photos discards the response and all old references',async()=>{
 const f=fixture();await f.search();f.a.imageFetcher=async url=>{f.requests.push(url);f.setLabel('Fixture street 2');return new Response(Uint8Array.of(255,216,255,224,0,4,0,0,255,217),{headers:{'Content-Type':'image/jpeg'}});};
 await assert.rejects(f.a.execute('view_browser_product_images',{store:'ozon',url:product}),/PRODUCT_REFERENCE_EXPIRED/);
 assert.equal(f.requests.length,1);assert.equal(f.a.refs.size,0);assert.equal(f.a.images.size,0);
});
test('Ozon, Fresh and Lavka keep separate revisions and invalidate only the changed store',()=>{
 const a=new BrowserAdapter({extension:{inIncognitoContext:false}},['ozon','ozon_fresh','lavka']);
 const urls={ozon:'https://www.ozon.ru/search/?text=fixture',ozon_fresh:'https://www.ozon.ru/category/supermarket-25000/?miniapp=supermarket',lavka:'https://lavka.yandex.ru/'};
 const observe=(store,label)=>a.observeDeliveryResult(store,{page_url:urls[store],delivery_context:{label}},urls[store]);
 for(const store of a.stores){observe(store,'Fixture 1');a.refs.set(store+'|fixture',600001);a.images.set(store+'|fixture',{});}
 a.lavkaQuery='fixture';observe('ozon','Fixture 2');
 assert.equal(a.refs.has('ozon|fixture'),false);assert.equal(a.images.has('ozon|fixture'),false);
 assert.equal(a.refs.has('ozon_fresh|fixture'),true);assert.equal(a.refs.has('lavka|fixture'),true);assert.equal(a.lavkaQuery,'fixture');
 observe('lavka',null);assert.equal(a.lavkaQuery,null);assert.equal(a.refs.has('lavka|fixture'),false);assert.equal(a.refs.has('ozon_fresh|fixture'),true);
});
test('reader observes the scoped header alongside catalogue cards without claiming selected delivery',()=>{
 const saved=new Map(['location','document','getComputedStyle'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 const url='https://www.ozon.ru/search/?text=fixture',visible={getClientRects:()=>[{}]},header={...visible,innerText:'Fixture street 1'};
 const card={innerText:'Fixture product 100 ₽',querySelector:s=>s.includes('itemprop="name"')?{innerText:'Fixture product'}:s.includes('itemprop="price"')?{innerText:'100 ₽'}:null,querySelectorAll:()=>[]};
 const anchor={...visible,href:product,innerText:'Fixture product',closest:()=>card};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={title:'Fixture',body:{innerText:'Catalogue'},querySelectorAll:s=>s==='a[href]'?[anchor]:s==='header[data-widget="header"] [data-widget="addressBookBarWeb"]'?[header]:[]};
 try{
  const r=readPage({store:'ozon',expectedURL:url});assert.equal(r.items[0].url,product);assert.deepEqual(r.delivery_context,{label:'Fixture street 1',document_ready:'unknown'});assert.equal(r.address_verified,false);
  header.getClientRects=()=>[];const missing=readPage({store:'ozon',kind:'delivery',expectedURL:url});assert.equal(missing.error,'DELIVERY_NOT_OBSERVED');assert.deepEqual(missing.delivery_context,{label:null,document_ready:'unknown'});assert.equal(missing.page_url,url);
 }finally{for(const [key,descriptor] of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
});

test('malformed internal delivery evidence is not interpreted as label loss',async()=>{
 const f=fixture();await f.search();const first=await f.delivery(),script=f.api.scripting.executeScript;
 for(const observation of [{},{label:undefined},{label:42},null]){
  f.api.scripting.executeScript=async options=>{const values=await script(options);values[0].result.delivery_context=observation;return values;};
  await assert.rejects(f.delivery(),/BROWSER_REQUEST_FAILED/);assert.equal(f.a.resolveProduct('ozon',product),product);
 }
 f.api.scripting.executeScript=script;assert.equal((await f.delivery()).context_revision,first.context_revision);
});

test('a delivery change during comparison discards earlier prices instead of returning a mixed-context partial batch',async()=>{
 const f=fixture();await f.search();const second='https://www.ozon.ru/product/fixture-125/',script=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{
  const values=await script(options),result=values[0].result;
  if(options.args[0]?.kind==='product'){
   result.items=result.items.filter(row=>row.url===result.page_url);
   if(result.page_url===second)result.delivery_context.label='Fixture street 2';
  }
  return values;
 };
 await assert.rejects(f.a.execute('compare_browser_products',{store:'ozon',urls:[product,second]}),/PRODUCT_REFERENCE_EXPIRED/);
 assert.equal(f.a.refs.size,0);assert.equal(f.a.images.size,0);
});
test('comparison keeps ordinary partial errors when the delivery revision did not change',async()=>{
 const f=fixture();await f.search();const second='https://www.ozon.ru/product/fixture-125/',script=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{
  const values=await script(options),result=values[0].result;
  if(options.args[0]?.kind==='product'){
   if(result.page_url===second)values[0].result={error:'FRESH_OFFER_UNVERIFIED'};
   else result.items=result.items.filter(row=>row.url===result.page_url);
  }
  return values;
 };
 const out=await f.a.execute('compare_browser_products',{store:'ozon',urls:[product,second]});
 assert.equal(out.items.length,1);assert.equal(out.items[0].url,product);assert.equal(out.errors[0].error,'FRESH_OFFER_UNVERIFIED');
});
