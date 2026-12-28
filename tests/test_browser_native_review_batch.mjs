import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {collectReviews} from '../extensions/resicart-browser-mcp/browser-reviews.mjs';
import {ReviewState} from '../extensions/resicart-browser-mcp/review-state.mjs';
import {supplementalResult} from '../extensions/resicart-browser-mcp/observations.mjs';

const product='https://www.ozon.ru/product/fixture-123/';
const selector='[data-review-id],[data-review-uuid],.feedback__item,.product-feedback__item';
function withDOM(options,run){
 const saved=new Map(['document','location','getComputedStyle','fetch'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 let scrolls=0,clicks=0;const visible={getClientRects:()=>[{}]},root={...visible},paginator={...visible},other={...visible};
 const nodes=Array.from({length:options.count??3},(_,i)=>({...visible,isConnected:options.connected!==false,parentElement:null,
  getAttribute:k=>k==='data-review-uuid'?'r'+i:null,
  closest:s=>s==='[data-widget="webListReviews"]'?root:s==='[data-widget="paginator"]'?options.ambiguous&&i===0?other:paginator:null,
  querySelector:s=>s.includes('reviewBody')?{...visible,innerText:'Public text '+i}:null,querySelectorAll:()=>[],
  scrollIntoView:o=>{assert.deepEqual(o,{block:'end',behavior:'instant'});scrolls++;},click:()=>clicks++}));
 globalThis.location={href:product};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
 globalThis.fetch=()=>{throw Error('network must not be called');};
 globalThis.document={title:'Product',body:{innerText:'Product'},readyState:options.ready??'complete',visibilityState:options.visibility??'visible',querySelectorAll:s=>s===selector?nodes:[]};
 try{return run(args=>readPage({store:'ozon',kind:'reviews',limit:30,expectedURL:product,reviewCollection:true,...args}),()=>({scrolls,clicks}));}
 finally{for(const [key,value]of saved)if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}
}
test('native review collection reports exact mounted tail and advances it by scrolling only',()=>{
 withDOM({},(read,counts)=>{
  const page=read({});assert.equal(page.reviews.length,3);assert.deepEqual(page.review_navigation,{tail_id:'r2',mounted_count:3,scan_limited:false,can_load_more:true});
  const ack=read({advanceReviews:true,expectedReviewTail:'r2'});assert.deepEqual(ack.review_advance,{attempted:true,outcome:'dispatched'});assert.deepEqual(counts(),{scrolls:1,clicks:0});
 });
});
test('review tail action refuses hidden, loading, ambiguous and truncated DOM without input',()=>{
 for(const options of [{visibility:'hidden'},{ready:'loading'},{ambiguous:true},{count:151},{connected:false}])withDOM(options,(read,counts)=>{
  const ack=read({advanceReviews:true,expectedReviewTail:'r2'});assert.equal(ack.review_advance.attempted,false);assert.ok(['REVIEWS_NOT_OBSERVED','PAGE_CHANGED'].includes(ack.error));assert.deepEqual(counts(),{scrolls:0,clicks:0});
 });
 withDOM({},(read,counts)=>{assert.deepEqual(read({advanceReviews:true,expectedReviewTail:'stale'}).review_advance,{attempted:false,outcome:'tail_changed'});assert.deepEqual(counts(),{scrolls:0,clicks:0});});
});
function adapterFixture({size=3,grow=true,onAction,ack='dispatched',documentId='doc1'}={}){
 let now=0,count=size,scrolls=0,reads=0,allowed=true,doc=documentId;const controller=new AbortController();
 const tab={id:1,url:product,status:'complete',incognito:false,active:true};
 const page=()=>({page_url:product,product_url:product,reviews:Array.from({length:count},(_,i)=>({review_id:'r'+i,text:'Public text '+i,image_urls:[]})),
  review_ui:{document_ready:'complete',document_visibility:'visible'},review_navigation:{tail_id:'r'+(count-1),mounted_count:count,scan_limited:false,can_load_more:true}});
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>allowed},tabs:{get:async()=>({...tab}),update:async(_id,o)=>Object.assign(tab,o),create:async()=>({...tab})},scripting:{executeScript:async o=>{
  if(o.func.name==='reviewDocumentURL')return [{frameId:0,documentId:doc,result:tab.url}];
  const args=o.args[0];let result;
  if(args.advanceReviews){scrolls++;assert.equal(args.expectedReviewTail,'r'+(count-1));if(grow)count+=size;onAction?.({controller,tab,revoke:()=>allowed=false,reload:()=>doc='doc2'});result={page_url:tab.url,review_advance:{attempted:true,outcome:ack}};}
  else{reads++;result=page();}
  return [{frameId:0,documentId:doc,result}];
 }}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>now,sleep:async ms=>{now+=ms;}});a.refs.set('ozon|'+product,600000);a.tabs.set('ozon',1);
 return {a,controller,run:(args={})=>a.execute('get_browser_reviews',{store:'ozon',url:product,...args},{signal:controller.signal}),counts:()=>({scrolls,reads,count,now})};
}
test('one review call collects 30 then cursor collects another 30 without duplicates or replay input',async()=>{
 const f=adapterFixture(),first=await f.run();assert.equal(first.returned,30);assert.equal(f.counts().scrolls,9);assert.ok(first.next_cursor);
 const second=await f.run({cursor:first.next_cursor});assert.equal(second.returned,30);assert.equal(new Set([...first.reviews,...second.reviews].map(x=>x.review_id)).size,60);
 const before=f.counts().scrolls;assert.deepEqual(await f.run({cursor:first.next_cursor}),second);assert.equal(f.counts().scrolls,before);
 assert.equal(first.complete,false);assert.equal(second.scope,'loaded_reviews_variant_unknown');
});
test('review loads stop at 12 actions or explicit no-growth without claiming end',async()=>{
 const capped=adapterFixture({size:1});const partial=await capped.run();assert.equal(capped.counts().scrolls,12);assert.equal(partial.returned,13);assert.equal(partial.complete,false);
 const stale=adapterFixture({grow:false});const current=await stale.run();assert.equal(stale.counts().scrolls,1);assert.equal(current.returned,3);assert.equal(current.complete,false);assert.equal(current.next_cursor,null);
});
test('cancellation, revoked permission, document mutation and unknown acknowledgment never repeat advance',async()=>{
 for(const [onAction,error]of [
  [({controller})=>controller.abort(),/STOPPED/],
  [({revoke})=>revoke(),/STORE_PERMISSION_REQUIRED/],
  [({reload})=>reload(),/PAGE_CHANGED/],
  [({tab})=>tab.url='https://www.ozon.ru/product/other-456/',/PAGE_CHANGED/]
 ]){const f=adapterFixture({onAction});await assert.rejects(f.run(),error);assert.equal(f.counts().scrolls,1);}
 const f=adapterFixture({ack:'unknown'});await assert.rejects(f.run(),/BROWSER_REQUEST_FAILED/);assert.equal(f.counts().scrolls,1);
});

test('missing documentId keeps mounted reviews but refuses native loading',async()=>{
 const f=adapterFixture({documentId:null}),first=await f.run();assert.equal(first.returned,3);assert.equal(first.next_cursor,null);assert.equal(first.continuation_limited,'REVIEW_LOAD_LIMIT');assert.equal(f.counts().scrolls,0);
});

test('wrong cursor limit leaves native continuation available; uncertain continuation cannot repeat input',async()=>{
 const f=adapterFixture(),first=await f.run();const before=f.counts().scrolls;
 await assert.rejects(f.run({cursor:first.next_cursor,limit:4}),/REVIEW_CURSOR_EXPIRED/);assert.equal(f.counts().scrolls,before);
 assert.equal((await f.run({cursor:first.next_cursor})).returned,30);
 let fail=false;const uncertain=adapterFixture({onAction:({tab})=>{if(fail)tab.pendingUrl='https://www.ozon.ru/product/other-456/';}});
 const initial=await uncertain.run();fail=true;await assert.rejects(uncertain.run({cursor:initial.next_cursor}),/PAGE_CHANGED/);const actions=uncertain.counts().scrolls;
 await assert.rejects(uncertain.run({cursor:initial.next_cursor}),/REVIEW_CURSOR_EXPIRED|REVIEW_CURSOR_PENDING/);assert.equal(uncertain.counts().scrolls,actions);
});

test('virtualized 150-row DOM replacement preserves a 151-review aggregate through buffered continuation',async()=>{
 const review=i=>({review_id:'virtual-'+i,text:'Public virtual review '+i,image_urls:[]});
 const initial=Array.from({length:150},(_,i)=>review(i)),replacement=Array.from({length:150},(_,i)=>review(i+150));
 const payload=reviews=>({page_url:product,product_url:product,reviews,review_ui:{document_ready:'complete',document_visibility:'visible'},review_navigation:{tail_id:reviews.at(-1).review_id,mounted_count:150,scan_limited:false,can_load_more:true}});
 const tab={id:1,url:product,status:'complete',incognito:false,active:true};let scrolls=0;
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{get:async()=>({...tab})},scripting:{executeScript:async o=>{
  const args=o.args[0];if(args.advanceReviews){scrolls++;assert.equal(args.expectedReviewTail,'virtual-149');return [{frameId:0,documentId:'virtual-doc',result:{page_url:product,review_advance:{attempted:true,outcome:'dispatched'}}}];}
  return [{frameId:0,documentId:'virtual-doc',result:payload(replacement)}];
 }}};
 const adapter=new BrowserAdapter(api,['ozon'],{clock:()=>0,sleep:async()=>{}});adapter.tabs.set('ozon',1);
 const batch=await collectReviews(adapter,'ozon',{frame:{frameId:0,documentId:'virtual-doc',result:payload(initial)},tab,limit:30,seen:new Set(initial.slice(0,149).map(x=>x.review_id)),deadline:10000});
 assert.equal(scrolls,1);assert.equal(batch.result.reviews.length,151);assert.deepEqual(batch.result.reviews.map(x=>x.review_id),Array.from({length:151},(_,i)=>'virtual-'+(149+i)));
 assert.throws(()=>supplementalResult('ozon',batch.result,product,'reviews',150),/REVIEWS_NOT_OBSERVED/);
 const aggregate=supplementalResult('ozon',batch.result,product,'reviews',500,500);assert.equal(aggregate.reviews.length,151);
 const state=new ReviewState(),binding={store:'ozon',productURL:product,context:'virtual-context',limit:30};
 let page=state.registerPage({...binding,reviews:initial.slice(0,149),canLoadMore:true});
 for(let offset=page.returned;offset<149;){page=state.next({...binding,cursor:page.next_cursor});offset+=page.returned;}
 const loadCursor=page.next_cursor;assert.deepEqual(state.next({...binding,cursor:loadCursor}),{needs_load_more:true});
 page=state.completeLoad({...binding,cursor:loadCursor,reviews:aggregate.reviews,canLoadMore:false});assert.equal(page.returned,30);
 assert.deepEqual(state.next({...binding,cursor:loadCursor}),page);
 const received=[...page.reviews];while(page.next_cursor){page=state.next({...binding,cursor:page.next_cursor});received.push(...page.reviews);}
 assert.equal(received.length,151);assert.equal(new Set(received.map(x=>x.review_id)).size,151);assert.deepEqual(received.map(x=>x.review_id),aggregate.reviews.map(x=>x.review_id));
});
