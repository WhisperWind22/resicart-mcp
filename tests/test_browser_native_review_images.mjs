import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP,tools} from '../extensions/resicart-browser-mcp/protocol.mjs';
const product='https://www.ozon.ru/product/fixture-123/';
const photo='https://ir.ozone.ru/s3/multimedia/review.jpg';
function fixture({permission=true,documentId='doc1',fetcher}={}){
 let time=1,doc=documentId;const tabs=new Map(),calls=[],requests=[];
 const reviews=Array.from({length:5},(_,i)=>({review_id:'r'+i,text:'Public review '+i,image_urls:[photo]}));
 const api={extension:{inIncognitoContext:false},permissions:{contains:async p=>p.origins.includes('https://*.ozone.ru/*')?permission:true},
 tabs:{create:async o=>{const t={id:1,url:o.url,status:'complete',incognito:false};tabs.set(1,t);calls.push('create');return {...t};},get:async id=>{if(!tabs.has(id))throw Error('No tab with id: '+id+'.');return {...tabs.get(id)};},update:async(id,o)=>{calls.push('navigate');Object.assign(tabs.get(id),o);return {...tabs.get(id)};}},
 scripting:{executeScript:async o=>{calls.push(o.func.name);const page_url=tabs.get(1).url;return [{frameId:0,...(doc?{documentId:doc}:{}),result:o.func.name==='reviewDocumentURL'?page_url:o.args[0].kind==='reviews'?{page_url,product_url:product,reviews}:{page_url,items:[{name:'Fixture',url:product}]}}];}}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>time,imageFetcher:async(url,options)=>{requests.push({url,options});return fetcher?fetcher():new Response(Uint8Array.of(255,216,255,224,0,4,0,0,255,217),{headers:{'Content-Type':'image/jpeg'}});}});
 return {a,tabs,calls,requests,reviews,reload:()=>doc='doc2',advance:ms=>time+=ms,prepare:async()=>{await a.execute('search_browser_products',{store:'ozon',query:'fixture'});return a.execute('get_browser_reviews',{store:'ozon',url:product,limit:2});}};
}
test('loaded review cursors preserve metadata, fixed limit and replay without navigation',async()=>{
 const f=fixture(),first=await f.prepare();assert.equal(first.returned,2);assert.ok(first.next_cursor);assert.ok(first.reviews[0].review_ref);
 const n=f.calls.filter(x=>x==='navigate').length;
 const args={store:'ozon',url:product,limit:2,cursor:first.next_cursor};
 const second=await f.a.execute('get_browser_reviews',args),again=await f.a.execute('get_browser_reviews',args);
 assert.deepEqual(again,second);assert.equal(second.observed_at,first.observed_at);assert.equal(second.reviews[0].review_id,'r2');assert.equal(f.calls.filter(x=>x==='navigate').length,n);
 await assert.rejects(f.a.execute('get_browser_reviews',{...args,limit:1}),/REVIEW_CURSOR_EXPIRED/);
});
test('review images use opaque references from the brief MCP response and public fetch, not caller URLs',async()=>{
 const f=fixture(),mcp=new MCP(f.a);
 const call=(name,args)=>mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{store:'ozon',...args}}});
 await f.a.execute('search_browser_products',{store:'ozon',query:'fixture'});
 const first=await call('get_browser_reviews',{url:product,limit:2});
 const review=first.result.structuredContent.reviews[0];
 assert.equal(review.photo_count,1);assert.ok(review.review_ref);assert.ok(!JSON.stringify(first).includes(photo));
 const r=await call('view_browser_review_images',{review_ref:review.review_ref});
 assert.equal(r.result.isError,false);assert.equal(r.result.content[0].type,'image');assert.equal(r.result.structuredContent.review_id,'r0');assert.equal(r.result.structuredContent.variant_verified,false);assert.equal(f.requests[0].url,photo);assert.equal(f.requests[0].options.credentials,'omit');assert.equal(f.requests[0].options.redirect,'error');
 assert.ok(!r.result.content[1].text.includes(r.result.content[0].data));
 await assert.rejects(f.a.execute('view_browser_review_images',{store:'ozon',review_ref:photo}),/REVIEW_REFERENCE_EXPIRED/);
 assert.ok(tools.find(t=>t.name==='get_browser_reviews').inputSchema.properties.cursor);
});
test('same URL reload, changed URL, closed tab, search and repeated fresh read expire review state',async()=>{
 for(const change of [f=>f.reload(),f=>f.tabs.get(1).url='https://www.ozon.ru/product/other-456/',f=>f.tabs.clear(),async f=>f.a.execute('search_browser_products',{store:'ozon',query:'other'}),async f=>f.a.execute('get_browser_reviews',{store:'ozon',url:product,limit:2})]){
  const f=fixture(),first=await f.prepare();await change(f);
  await assert.rejects(f.a.execute('view_browser_review_images',{store:'ozon',review_ref:first.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);assert.equal(f.requests.length,0);
  await assert.rejects(f.a.execute('get_browser_reviews',{store:'ozon',url:product,limit:2,cursor:first.next_cursor}),/REVIEW_CURSOR_EXPIRED/);
 }
});
test('review photo expiry, permission and shutdown fail before fetch',async()=>{
 for(const options of [{permission:false},{}]){const f=fixture(options),first=await f.prepare();if(options.permission!==false)f.advance(600000);await assert.rejects(f.a.execute('view_browser_review_images',{store:'ozon',review_ref:first.reviews[0].review_ref}),options.permission===false?/IMAGE_PERMISSION_REQUIRED/:/REVIEW_REFERENCE_EXPIRED/);assert.equal(f.requests.length,0);}
 const f=fixture(),first=await f.prepare();f.a.close();await assert.rejects(f.a.execute('view_browser_review_images',{store:'ozon',review_ref:first.reviews[0].review_ref}),/STOPPED/);assert.equal(f.a.reviewSnapshots.size,0);
});
test('without documentId, changed loaded review fingerprint invalidates references',async()=>{
 const f=fixture({documentId:null}),first=await f.prepare();f.reviews[0].text='Changed';await assert.rejects(f.a.execute('view_browser_review_images',{store:'ozon',review_ref:first.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);assert.equal(f.requests.length,0);
});
test('review photos retain the shared four-image and encoded-response budgets',async()=>{
 const bytes=new Uint8Array(300000);bytes.set([255,216,255]);
 const f=fixture({fetcher:()=>new Response(bytes,{headers:{'Content-Type':'image/jpeg'}})});
 f.reviews[0].image_urls=Array.from({length:5},(_,i)=>'https://ir.ozone.ru/s3/multimedia/review'+i+'.jpg');
 const first=await f.prepare(),out=await f.a.execute('view_browser_review_images',{store:'ozon',review_ref:first.reviews[0].review_ref});
 assert.equal(f.requests.length,4);assert.equal(out.images.length,4);assert.deepEqual(out.metadata.errors,[]);
 assert.ok(out.images.every(photo=>photo.data.length===400000));
});
test('a document reload during photo fetch discards the image response',async()=>{
 let f;f=fixture({fetcher:()=>{f.reload();return new Response(Uint8Array.of(255,216,255,224,0,4,0,0,255,217),{headers:{'Content-Type':'image/jpeg'}});}});
 const first=await f.prepare();await assert.rejects(f.a.execute('view_browser_review_images',{store:'ozon',review_ref:first.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);assert.equal(f.requests.length,1);
});
