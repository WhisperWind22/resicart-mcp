import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const product='https://www.ozon.ru/product/fixture-123/';
const otherProduct='https://www.ozon.ru/product/other-456/';
const photo='https://ir.ozone.ru/s3/multimedia/photo.jpg';
const otherPhoto='https://ir.ozone.ru/s3/multimedia/other.jpg';
const jpeg=Uint8Array.of(255,216,255,224,0,4,0,0,255,217);
function fixture({documentId='doc1',fetcher,products=[product]}={}){
 let doc=documentId,photos=[photo],sku=null,time=1,error=null,scriptError=false,malformed=false;const tabs=new Map(),requests=[],scripts=[],navigations=[];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async o=>{const t={id:1,url:o.url,status:'complete',incognito:false};tabs.set(1,t);navigations.push(o.url);return {...t};},
  get:async id=>{if(!tabs.has(id))throw Error(`No tab with id: ${id}.`);return {...tabs.get(id)};},
  update:async(id,o)=>{Object.assign(tabs.get(id),o);if(o.url){navigations.push(o.url);delete tabs.get(id).pendingUrl;}return {...tabs.get(id)};}
 },scripting:{executeScript:async o=>{scripts.push(o);if(scriptError)throw Error('transport unknown');if(malformed)return [];const page_url=tabs.get(1).url,kind=o.args[0].kind;
  const urls=kind==='product'?[sku??page_url]:products.map(url=>sku??url);
  return [{frameId:0,...(doc?{documentId:doc}:{}),result:error?{error}:{page_url,items:urls.map(url=>({url,name:'Fixture',image_url:photos[0],image_urls:photos}))}}];}}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>time,sleep:async()=>{},imageFetcher:async(url,options)=>{requests.push({url,options});if(fetcher)await fetcher();return new Response(jpeg,{headers:{'Content-Type':'image/jpeg'}});}});
 return {a,api,tabs,requests,scripts,navigations,reload:()=>doc='doc2',setPhotos:value=>photos=value,setProduct:value=>sku=value,setError:value=>error=value,
  throwScript:()=>scriptError=true,malformScript:()=>malformed=true,advance:ms=>time+=ms,
  issue:async({pdp=false}={})=>{await a.execute('search_browser_products',{store:'ozon',query:'fixture',limit:2});if(pdp)await a.execute('get_browser_product',{store:'ozon',url:product});},
  view:()=>a.execute('view_browser_product_images',{store:'ozon',url:product,limit:2})};
}
test('source navigation, pending document, reload and closed tab refresh the fresh product once',async()=>{
 for(const change of [f=>f.reload(),f=>f.tabs.get(1).url='https://www.ozon.ru/search/?text=other',f=>f.tabs.get(1).pendingUrl=product,f=>f.tabs.clear()]){
  const f=fixture();await f.issue();change(f);f.setPhotos([otherPhoto]);const out=await f.view();assert.equal(out.metadata.refreshed,true);assert.deepEqual(f.requests.map(x=>x.url),[otherPhoto]);assert.equal(f.navigations.filter(x=>x===product).length,1);
 }
});
test('same-document PDP gallery changes refresh instead of fetching cached old URLs',async()=>{
 for(const documentId of ['doc1',null]){
  const f=fixture({documentId});await f.issue({pdp:true});f.setPhotos([otherPhoto]);const out=await f.view();assert.equal(out.metadata.refreshed,true);assert.deepEqual(f.requests.map(x=>x.url),[otherPhoto]);
 }
});
test('a refreshed PDP must still identify the requested fresh product and expose a gallery',async()=>{
 for(const change of [f=>f.setProduct(otherProduct),f=>f.setPhotos([])]){
  const f=fixture();await f.issue({pdp:true});change(f);await assert.rejects(f.view(),/IMAGE_NOT_AVAILABLE|PAGE_CHANGED/);assert.equal(f.requests.length,0);
 }
 const f=fixture();await f.issue();f.setError('CATALOG_NOT_READY');await assert.rejects(f.view(),/IMAGE_NOT_AVAILABLE/);assert.equal(f.requests.length,0);
});
test('compare A/B then photos A refreshes only the authorized A reference',async()=>{
 const f=fixture({products:[product,otherProduct]});await f.issue();await f.a.execute('compare_browser_products',{store:'ozon',urls:[product,otherProduct]});
 const n=f.navigations.length;const out=await f.view();assert.equal(out.metadata.refreshed,true);assert.deepEqual(f.navigations.slice(n),[product]);assert.equal(f.requests.length,1);
});
test('a gallery change during fetch discards the response without another refresh in that call',async()=>{
 let f;f=fixture({fetcher:()=>f.setPhotos([otherPhoto])});await f.issue({pdp:true});const n=f.navigations.length;await assert.rejects(f.view(),/IMAGE_NOT_AVAILABLE/);assert.equal(f.requests.length,1);assert.equal(f.navigations.length,n);
 const out=await f.view();assert.equal(out.metadata.refreshed,true);assert.deepEqual(f.requests.map(x=>x.url),[photo,otherPhoto]);
});
test('explicit Ozon gallery promotes a search cover only once and does not claim variants',async()=>{
 const f=fixture();await f.issue();const n=f.navigations.length;
 const out=await f.view();assert.deepEqual(f.navigations.slice(n),[product]);
 assert.equal(out.metadata.variant_verified,false);assert.equal(out.metadata.stock_verified,false);
 assert.equal(f.requests[0].options.credentials,'omit');assert.equal(f.requests[0].options.redirect,'error');
 const second=await f.view();assert.equal(second.metadata.refreshed,false);assert.equal(second.images.length,1);
 assert.deepEqual(f.navigations.slice(n),[product]);
});
test('contextless photos are refreshed from the authorized PDP rather than trusting seeded URLs',async()=>{
 const f=fixture();await f.issue();f.a.images.set('ozon|'+product,{until:600001,urls:[otherPhoto]});const out=await f.view();assert.equal(out.metadata.refreshed,true);assert.deepEqual(f.requests.map(x=>x.url),[photo]);
});
test('expired product references fail before refresh, and refresh retains the original deadline',async()=>{
 const f=fixture();await f.issue();const n=f.scripts.length;f.advance(600000);await assert.rejects(f.view(),/PRODUCT_REFERENCE_EXPIRED/);assert.equal(f.scripts.length,n);assert.equal(f.requests.length,0);
 const g=fixture();await g.issue();g.reload();const original=g.api.scripting.executeScript;g.api.scripting.executeScript=async o=>{const result=await original(o);g.advance(45000);return result;};await assert.rejects(g.view(),/BROWSER_TIMEOUT/);assert.equal(g.requests.length,0);
});
test('challenge, revoked permission, cancellation and uncertain RPC do not trigger refresh',async()=>{
 for(const set of [f=>f.setError('CHALLENGE_REQUIRED'),f=>f.setError('LOGIN_REQUIRED'),f=>f.throwScript(),f=>f.malformScript(),f=>f.api.permissions.contains=async()=>false]){
  const f=fixture();await f.issue();const n=f.navigations.length;set(f);await assert.rejects(f.view(),/CHALLENGE_REQUIRED|LOGIN_REQUIRED|BROWSER_REQUEST_FAILED|STORE_PERMISSION_REQUIRED/);assert.equal(f.navigations.length,n);assert.equal(f.requests.length,0);
 }
 const f=fixture();await f.issue();const n=f.navigations.length,c=new AbortController();c.abort();await assert.rejects(f.a.execute('view_browser_product_images',{store:'ozon',url:product},{signal:c.signal}),/STOPPED/);assert.equal(f.navigations.length,n);
});

test('cancellation during a failed snapshot read propagates STOPPED without refreshing',async()=>{
 const f=fixture();await f.issue();const n=f.navigations.length,c=new AbortController();f.api.scripting.executeScript=async()=>{c.abort();throw Error('transport interrupted');};
 await assert.rejects(f.a.execute('view_browser_product_images',{store:'ozon',url:product},{signal:c.signal}),/STOPPED/);assert.equal(f.navigations.length,n);assert.equal(f.requests.length,0);
});
