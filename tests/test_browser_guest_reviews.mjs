import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const products={ozon:'https://www.ozon.ru/product/fixture-123/',aliexpress:'https://aliexpress.ru/item/1005001234567890.html'};
const photo=name=>`https://ir.ozone.ru/s3/multimedia/${name}.jpg`;
const row=(id,rating=null,image_urls=[])=>({review_id:id,text:`Public review ${id}`,rating,image_urls});
const ids=page=>page.reviews.map(review=>review.review_id);

function fixture(initial,{store='ozon',documentId='doc1',more=[]}={}){
 const product=products[store],page_url=store==='aliexpress'?product.replace('.html','/reviews?sku_id=123456789'):product;
 let now=0,mounted=[...initial];const actions=[],requests=[];
 const tab={id:1,url:page_url,status:'complete',incognito:false,active:true};
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},
  tabs:{get:async()=>({...tab}),update:async(_id,options)=>Object.assign(tab,options)},
  scripting:{executeScript:async o=>{
   const frame=result=>[{frameId:0,...(documentId?{documentId}:{}),result}];
   if(o.func.name==='reviewDocumentURL')return frame(tab.url);
   const args=o.args[0];assert.equal(args.kind,'reviews');
   if(args.advanceReviews){
    actions.push('advance');assert.equal(args.expectedReviewTail,mounted.at(-1).review_id);
    mounted=mounted.concat(more);
    return frame({page_url,review_advance:{attempted:true,outcome:'dispatched'}});
   }
   if(args.revealReviews){
    actions.push('reveal');
    return frame({page_url,review_action:{attempted:true,outcome:'dispatched'}});
   }
   const review_ui={document_ready:'complete',document_visibility:'visible',score_candidate_count:1,review_section_candidate_count:1};
   if(!mounted.length)return frame({page_url,error:'REVIEWS_NOT_OBSERVED',review_ui});
   return frame({page_url,product_url:product,reviews:mounted.slice(0,args.limit),review_ui,
    ...(args.reviewCollection&&store==='ozon'?{review_navigation:{tail_id:mounted.at(-1).review_id,
     mounted_count:mounted.length,scan_limited:false,can_load_more:mounted.length===initial.length}}:{})});
  }}};
 const adapter=new BrowserAdapter(api,[store],{clock:()=>now,sleep:async ms=>{now+=ms;},imageFetcher:async url=>{
  requests.push(url);
  return new Response(Uint8Array.of(255,216,255,224,0,4,0,0,255,217),{headers:{'Content-Type':'image/jpeg'}});
 }});
 adapter.refs.set(`${store}|${product}`,600000);adapter.tabs.set(store,1);
 const call=(name,args)=>new MCP(adapter).handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{store,...args}}});
 return {actions,requests,mutate:()=>{mounted.at(-1).text='Changed review';},
  page:(args={})=>adapter.execute('get_browser_reviews',{store,url:product,...args}),
  rpc:args=>call('get_browser_reviews',{url:product,...args}),image:review_ref=>call('view_browser_review_images',{review_ref})};
}

test('same text without a retailer ID does not merge different votes',async()=>{
 const result=await fixture([row(null,1),row(null,5)]).page({sort:'rating_desc'});
 assert.deepEqual(result.reviews.map(r=>r.rating),[5,1]);
});

test('rating sorts scan beyond the first 30, break ties stably and keep unrated reviews last',async()=>{
 const reviews=[row('unrated'),row('low',1),...Array.from({length:34},(_,i)=>row('mid-'+i,3)),
  row('late-low',1),row('late-high',5),row('invalid-rating',8)];
 const middle=reviews.slice(2,36).map(r=>r.review_id);
 for(const [sort,expected] of [
  ['rating_asc',['low','late-low',...middle,'late-high','unrated','invalid-rating']],
  ['rating_desc',['late-high',...middle,'low','late-low','unrated','invalid-rating']]
 ]){
  const f=fixture(reviews),first=await f.page({sort,limit:2});
  const observed=ids(first);let cursor=first.next_cursor;
  while(cursor&&observed.length<=reviews.length){const next=await f.page({cursor});observed.push(...ids(next));cursor=next.next_cursor;}
  assert.equal(cursor,null);assert.deepEqual(observed,expected);assert.equal(first.complete,false);
  assert.equal(first.scope,'loaded_reviews_variant_unknown');assert.match(first.note,/snapshot of loaded review blocks/);
  assert.deepEqual(f.actions,[]);
 }
});

test('photos-first uses allowlisted photos, preserving the observed order in both groups',async()=>{
 const f=fixture([row('zero'),row('rejected',5,['https://example.org/foreign.jpg']),row('owner-a',1,[photo('a')]),row('owner-b',5,[photo('b')])]);
 const first=await f.page({sort:'photos_first',limit:2});
 assert.deepEqual(ids(first),['owner-a','owner-b']);
 const last=await f.page({cursor:first.next_cursor});
 assert.deepEqual(ids(last),['zero','rejected']);assert.equal(last.next_cursor,null);
 assert.deepEqual(f.actions,[]);
});

test('combined filter and sort bind continuation and replay, with photos still owned by their review',async()=>{
 const f=fixture([row('without-photo',5),row('p1',1,[photo('p1')]),row('p5',5,[photo('p5')]),row('p3',3,[photo('p3')])]);
 const response=await f.rpc({sort:'rating_desc',photos_only:true,limit:1});
 assert.equal(response.result?.isError,false,JSON.stringify(response));
 const first=response.result.structuredContent;
 assert.deepEqual(ids(first),['p5']);assert.equal(first.photos_only,true);
 const cursor=first.next_cursor;
 await assert.rejects(f.page({cursor,sort:'observed'}),/REVIEW_CURSOR_EXPIRED/);
 await assert.rejects(f.page({cursor,photos_only:false}),/REVIEW_CURSOR_EXPIRED/);
 const second=await f.page({cursor});assert.deepEqual(ids(second),['p3']);assert.equal(second.observed_at,first.observed_at);
 const same=await f.page({cursor,sort:'rating_desc',photos_only:true});assert.deepEqual(same,second);
 await assert.rejects(f.page({cursor,sort:'rating_asc'}),/REVIEW_CURSOR_EXPIRED/);
 same.reviews[0].image_urls[0]=photo('p5');
 assert.deepEqual(await f.page({cursor}),second);
 const last=await f.page({cursor:second.next_cursor});assert.deepEqual(ids(last),['p1']);assert.equal(last.next_cursor,null);
 for(const page of [second,first,last]){
  const review=page.reviews[0],reply=await f.image(review.review_ref);
  assert.equal(reply.result.isError,false);assert.equal(reply.result.content[0].type,'image');
  assert.equal(reply.result.structuredContent.review_id,review.review_id);
 }
 assert.deepEqual(f.requests,[photo('p3'),photo('p5'),photo('p1')]);assert.deepEqual(f.actions,[]);
 assert.equal((await f.rpc({photos_only:'true'})).error?.code,-32602);
 assert.equal((await f.rpc({sort:'newest'})).error?.code,-32602);
});

test('empty photo matches are partial observations, not zero-site or zero-review claims',async()=>{
 const f=fixture([row('visible',4,['https://example.org/foreign.jpg'])]);
 const page=await f.page({photos_only:true});
 assert.deepEqual(page.reviews,[]);assert.equal(page.returned,0);assert.equal(page.next_cursor,null);
 assert.equal(page.sort,'observed');assert.equal(page.complete,false);
 assert.match(page.note,/does not mean there are no reviews or review photos on the site/);
 assert.deepEqual(f.actions,[]);
 const unobserved=fixture([]);
 await assert.rejects(unobserved.page({photos_only:true}),/REVIEWS_NOT_OBSERVED/);
 assert.deepEqual(unobserved.actions,[]);
});

test('AliExpress local cursor uses full loaded snapshot even when documentId is unavailable',async()=>{
 const f=fixture([...Array.from({length:35},(_,i)=>row(String(i+1),1)),row('36',5)],{store:'aliexpress',documentId:null});
 const first=await f.page({sort:'rating_desc',limit:1});assert.deepEqual(ids(first),['36']);
 const second=await f.page({cursor:first.next_cursor});assert.deepEqual(ids(second),['1']);
 f.mutate();await assert.rejects(f.page({cursor:second.next_cursor}),/REVIEW_CURSOR_EXPIRED/);
 assert.deepEqual(f.actions,[]);
});

test('explicit defaults keep native paging and reject changes before dispatch',async()=>{
 const f=fixture([row('a'),row('b')],{more:[row('c'),row('d')]});
 const first=await f.page({sort:'observed',photos_only:false,limit:2});
 assert.deepEqual(ids(first),['a','b']);assert.equal(first.has_more,true);
 const cursor=first.next_cursor;assert.ok(cursor);
 await assert.rejects(f.page({cursor,sort:'photos_first'}),/REVIEW_CURSOR_EXPIRED/);
 await assert.rejects(f.page({cursor,photos_only:true}),/REVIEW_CURSOR_EXPIRED/);
 assert.deepEqual(f.actions,[]);
 const next=await f.page({cursor});assert.deepEqual(ids(next),['c','d']);assert.equal(next.next_cursor,null);
 assert.deepEqual(await f.page({cursor,sort:'observed',photos_only:false}),next);
 assert.deepEqual(f.actions,['advance']);
});
