import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const product='https://www.ozon.ru/product/fixture-123/';
function withReviewDOM(options={},run){
 const original=new Map(['document','location','getComputedStyle'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 let clicks=0,scrolls=0;const visible={getClientRects:()=>[{}]};
 const control={...visible,isConnected:true,innerText:options.label??'5 • 1 233 отзыва',
  getAttribute:k=>k==='href'?(options.href??'product/123/reviews'):k==='target'?'_self':null,
  scrollIntoView:()=>{throw Error('score must not scroll');},click:()=>{clicks++;}};
 const anchor={id:options.anchorID??'comments',getAttribute:()=>options.anchorWidget??'webAnchor'};
 const paginator={previousElementSibling:anchor};
 const section={...visible,isConnected:options.connected??true,closest:()=>options.noPaginator?null:paginator,
  scrollIntoView:()=>{scrolls++;if(options.changeURL)globalThis.location.href='https://www.ozon.ru/product/other-456/';}};
 const body={...visible,innerText:'Public review text'};
 const node={...visible,parentElement:null,getAttribute:k=>k==='data-review-uuid'?'r1':null,closest:()=>({...visible}),querySelector:s=>s.includes('reviewBody')?body:null,querySelectorAll:()=>[]};
 globalThis.location={href:product};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={title:options.challenge?'Подтвердите, что вы человек':'Product',body:{innerText:'Product'},readyState:options.ready??'complete',visibilityState:options.visibility??'visible',
 querySelectorAll:s=>s==='[data-widget="webReviewTabs"]'?Array(options.sections??1).fill(section):s==='[data-widget="webSingleProductScore"] a[href]'?Array(options.links??1).fill(control):s==='[data-widget="webSingleProductScore"]'?[visible]:s==='[data-review-id],[data-review-uuid],.feedback__item,.product-feedback__item'||s==='[data-review-uuid]'?options.loaded?[node]:[]:[]};
 try{return run(()=>readPage({store:'ozon',kind:'reviews',expectedURL:product,diagnostics:true,revealReviews:true}),()=>({clicks,scrolls}));}
 finally{for(const [k,d] of original)if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k];}
}
test('isolated reveal scrolls the observed native section without clicking a relative score link',()=>{
 withReviewDOM({},(read,counts)=>{const r=read();assert.equal(r.review_ui.score_candidate_count,1);assert.deepEqual(r.review_action,{attempted:true,outcome:'dispatched'});assert.equal(r.page_url,product);assert.deepEqual(counts(),{clicks:0,scrolls:1});});
});
test('isolated reveal refuses missing, ambiguous, hidden/unready and foreign-SKU controls without an action',()=>{
 for(const options of [{links:0},{links:2},{visibility:'hidden'},{ready:'interactive'},{href:'product/456/reviews'},{label:'unrelated'}])withReviewDOM(options,(read,counts)=>{const r=read();assert.equal(r.error,'REVIEWS_NOT_OBSERVED');assert.equal(r.review_action.attempted,false);assert.deepEqual(counts(),{clicks:0,scrolls:0});});
 withReviewDOM({challenge:true},(read,counts)=>{assert.equal(read().error,'CHALLENGE_REQUIRED');assert.equal(counts().clicks,0);});
});
test('already loaded reviews and changed documents cannot dispatch another action',()=>{
 withReviewDOM({loaded:true},(read,counts)=>{const r=read();assert.equal(r.reviews.length,1);assert.deepEqual(r.review_action,{attempted:false,outcome:'already_loaded'});assert.equal(counts().clicks,0);});
 withReviewDOM({changeURL:true},(read,counts)=>{const r=read();assert.equal(r.error,'PAGE_CHANGED');assert.deepEqual(r.review_action,{attempted:true,outcome:'unknown'});assert.equal(counts().clicks,0);assert.equal(counts().scrolls,1);});
});
function fixture({active=false,readyAfter=0,sectionReadyAfter=0,sectionAfterActivation=false,lazyDetails=false,detailsRefused=false,detailsMoveTo=null,neverLoads=false,loaded=false,actionError,actionThrow=false,malformed=false,refused=false,onActivate,onAction,onWait,actionAck,initialError,windowHidden=false,windowState='normal',windowId=77,windowAPI=true,onWindowGet,onWindowUpdate,stayHidden=false,nativeRoute=false,nativeCommit=null,unavailableRedirect=null}={}){
 let now=0,reads=0,actions=0,activations=0,allowed=true,tab,focused=!windowHidden,detailsMounted=!lazyDetails;const flags=[],windowCalls=[],revealSteps=[],reviewNavigations=[];const controller=new AbortController();
 const review={review_id:'r1',text:'Fresh public text',image_urls:[]};
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>allowed},tabs:{
  create:async o=>(tab={id:1,url:unavailableRedirect??o.url,status:'complete',incognito:false,active,windowId}),get:async()=>({...tab}),
  update:async(id,o)=>{if(o.active){activations++;tab.active=true;onActivate?.({tab,controller,revoke:()=>allowed=false});}else {
   Object.assign(tab,o);
   if(o.url){reviewNavigations.push(o.url);tab.url=nativeCommit??o.url;}
  }return {...tab};}},
  scripting:{executeScript:async o=>{
   const arg=o.args[0];flags.push(arg.revealReviews===true);
   assert.notEqual(tab.url,unavailableRedirect,'search redirect must never be read as reviews');
   if(arg.revealDetails){
    revealSteps.push('details');
    assert.deepEqual(o.target,{tabId:1,documentIds:['doc1']});
    assert.equal(tab.active&&focused,true);
    assert.equal(arg.expectedURL,tab.url);
    const page_url=tab.url;
    if(detailsMoveTo)tab.url=detailsMoveTo;
    if(!detailsRefused)detailsMounted=true;
    return [{frameId:0,documentId:'doc1',result:{page_url,details_action:{
     attempted:!detailsRefused,outcome:detailsRefused?'not_ready':'dispatched'}}}];
   }
   if(arg.revealReviews){actions++;revealSteps.push('reviews');onAction?.({tab,controller});if(actionThrow)throw Error('PRIVATE');if(malformed)return [{frameId:0,result:{}}];
    if(actionError)return [{frameId:0,result:{error:actionError}}];
    if(!neverLoads&&!refused)loaded=true;
    return [{frameId:0,result:actionAck?actionAck({tab}):{page_url:tab.url,review_action:{attempted:!refused,outcome:refused?'not_ready':'dispatched'},...(refused?{error:'REVIEWS_NOT_OBSERVED'}:{})}}];}
   if(nativeRoute&&tab.url.endsWith('/reviews/')){
    assert.equal(arg.expectedURL,tab.url);
    return [{frameId:0,documentId:'reviews-doc',result:{page_url:tab.url,product_url:product,reviews:[review]}}];
   }
   reads++;const review_ui={document_ready:'complete',document_visibility:tab.active&&focused?'visible':'hidden',score_candidate_count:reads>readyAfter?1:0,review_section_count:detailsMounted?1:0,review_section_candidate_count:detailsMounted&&reads>sectionReadyAfter&&(!sectionAfterActivation||tab.active)?1:0};
   return [{frameId:0,documentId:'doc1',result:initialError?{error:initialError,review_ui}:loaded?{page_url:tab.url,product_url:product,reviews:[review],review_ui}:{error:'REVIEWS_NOT_OBSERVED',review_ui,...(nativeRoute?{native_review_route_observed:true}:{}),...(!detailsMounted?{product_details_pending:true}:{})}}];
  }}};
 if(windowAPI)api.windows={get:async id=>{windowCalls.push(['get',id]);const window={id,incognito:false,state:windowState};onWindowGet?.({window,tab,controller,revoke:()=>allowed=false});return window;},
  update:async(id,options)=>{windowCalls.push(['update',id,options]);focused=!stayHidden;onWindowUpdate?.({tab,controller,revoke:()=>allowed=false});return {id,incognito:false,state:windowState};}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>now,sleep:async ms=>{now+=ms;onWait?.({tab,actions});}});a.refs.set('ozon|'+product,600000);
 return {a,controller,run:()=>a.execute('get_browser_reviews',{store:'ozon',url:product,limit:1},{signal:controller.signal}),counts:()=>({reads,actions,activations,now,flags,windowCalls,revealSteps,reviewNavigations})};
}
test('adapter observes, activates owned tab, waits readiness, dispatches once and polls read-only',async()=>{
 const f=fixture({readyAfter:2});const r=await f.run();assert.equal(r.reviews[0].text,'Fresh public text');const c=f.counts();assert.equal(c.actions,1);assert.equal(c.activations,1);assert.ok(c.reads>=4);assert.equal(c.flags.filter(Boolean).length,1);assert.ok(c.now<=15000);
 const d=(await f.a.status()).stores[0].read_diagnostics;assert.deepEqual(d.review_action,{dispatch_started:true,attempted:true,outcome:'dispatched'});
});
test('already-loaded reviews never activate or inject an action; an active tab is not reactivated',async()=>{
 const loaded=fixture({loaded:true});await loaded.run();assert.equal(loaded.counts().actions,0);assert.equal(loaded.counts().activations,0);
 const active=fixture({active:true});await active.run();assert.equal(active.counts().actions,1);assert.equal(active.counts().activations,0);
});
test('missing UI and post-action missing DOM stay bounded and cannot redispatch',async()=>{
 for(const opts of [{readyAfter:1000},{neverLoads:true},{refused:true}]){const f=fixture(opts);await assert.rejects(f.run(),/REVIEWS_NOT_OBSERVED|BROWSER_TIMEOUT/);const c=f.counts();assert.ok(c.reads<=32);assert.ok(c.now<=15000);assert.equal(c.actions,opts.readyAfter?0:1);}
});
test('uncertain or malformed action acknowledgement fails closed without replay',async()=>{
 for(const opts of [{actionThrow:true},{malformed:true}]){const f=fixture(opts);await assert.rejects(f.run(),/BROWSER_REQUEST_FAILED/);assert.equal(f.counts().actions,1);assert.equal((await f.a.status()).stores[0].read_diagnostics.review_action.outcome,'unknown');}
});
test('activation rechecks pending URL, cancellation and permission before any action',async()=>{
 for(const [onActivate,error] of [[({tab})=>tab.pendingUrl=product,/PAGE_CHANGED/],[({tab})=>tab.url='https://www.ozon.ru/product/other-456/',/PAGE_CHANGED/],[({controller})=>controller.abort(),/STOPPED/],[({revoke})=>revoke(),/STORE_PERMISSION_REQUIRED/]]){const f=fixture({onActivate});await assert.rejects(f.run(),error);assert.equal(f.counts().actions,0);}
});
test('challenge before or during dispatch and cancellation after dispatch are not retried',async()=>{
 const before=fixture({initialError:'CHALLENGE_REQUIRED'});await assert.rejects(before.run(),/CHALLENGE_REQUIRED/);assert.equal(before.counts().actions,0);
 const during=fixture({actionError:'CHALLENGE_REQUIRED'});await assert.rejects(during.run(),/CHALLENGE_REQUIRED/);assert.equal(during.counts().actions,1);
 const after=fixture({onAction:({controller})=>controller.abort()});await assert.rejects(after.run(),/STOPPED/);assert.equal(after.counts().actions,1);
});

test('observed review href permits only numeric SKU or exact current PDP basename',()=>{
 for(const href of ['product/123/reviews','product/fixture-123/reviews',product+'reviews'])withReviewDOM({href},(read,counts)=>{
  const r=read();assert.equal(r.review_ui.score_raw_href_match_count,1);assert.equal(r.review_ui.score_same_sku_count,1);assert.equal(r.review_ui.score_candidate_count,1);assert.equal(r.review_action.attempted,true);assert.equal(counts().clicks,0);assert.equal(counts().scrolls,1);
 });
 for(const href of ['product/other-123/reviews','product/fixture-456/reviews','product/fixture-123/reviews?sort=all','/product/fixture-123/reviews',product+'reviews?sort=all','https://www.ozon.ru/product/other-123/reviews','https://foreign.invalid/product/fixture-123/reviews'])withReviewDOM({href},(read,counts)=>{
  const r=read();assert.equal(r.review_ui.score_raw_href_match_count,0);assert.equal(r.review_ui.score_same_sku_count,0);assert.equal(r.review_ui.score_candidate_count,0);assert.equal(r.review_action.attempted,false);assert.equal(counts().clicks,0);
 });
});

test('same-product canonical share rewrite after review click is reconciled by fresh DOM without replay',async()=>{
 for(const url of [product+'?sh=fixture_new','https://ozon.ru/product/canonical-123/?sh=fixture_new']){
  const f=fixture({active:true,onAction:({tab})=>tab.url=url});
  const r=await f.run();assert.equal(r.reviews[0].text,'Fresh public text');assert.equal(f.counts().actions,1);
  assert.deepEqual((await f.a.status()).stores[0].read_diagnostics.review_action,{dispatch_started:true,attempted:true,outcome:'observed'});
 }
});
test('a known share rewrite with PAGE_CHANGED acknowledgement only polls until reviews confirm outcome',async()=>{
 const url=product+'?sh=fixture_next';
 const f=fixture({active:true,onAction:({tab})=>tab.pendingUrl=url,onWait:({tab,actions})=>{if(actions&&tab.pendingUrl){tab.url=tab.pendingUrl;delete tab.pendingUrl;}},
  actionAck:()=>({page_url:product,error:'PAGE_CHANGED',review_action:{attempted:true,outcome:'unknown'}})});
 assert.equal((await f.run()).reviews.length,1);assert.equal(f.counts().actions,1);assert.equal((await f.a.status()).stores[0].read_diagnostics.review_action.outcome,'observed');
 const absent=fixture({active:true,neverLoads:true,onAction:({tab})=>tab.url=url,actionAck:()=>({page_url:url,error:'PAGE_CHANGED',review_action:{attempted:true,outcome:'unknown'}})});
 await assert.rejects(absent.run(),/REVIEWS_NOT_OBSERVED|BROWSER_TIMEOUT/);assert.equal(absent.counts().actions,1);assert.equal((await absent.a.status()).stores[0].read_diagnostics.review_action.outcome,'unknown');
});
test('foreign SKU, filter or origin after click remain refused with actual acknowledgement retained',async()=>{
 for(const url of ['https://www.ozon.ru/product/other-456/',product+'?seller=5','https://foreign.invalid/product/fixture-123/']){
  const f=fixture({active:true,onAction:({tab})=>tab.url=url});await assert.rejects(f.run(),/PAGE_CHANGED|WRONG_PAGE/);assert.equal(f.counts().actions,1);
  assert.deepEqual((await f.a.status()).stores[0].read_diagnostics.review_action,{dispatch_started:true,attempted:true,outcome:'dispatched'});
 }
});
test('refused click or unrelated acknowledgement cannot use canonical transition allowance',async()=>{
 const url=product+'?sh=fixture_new';
 for(const actionAck of [()=>({page_url:url,error:'REVIEWS_NOT_OBSERVED',review_action:{attempted:false,outcome:'refused'}}),()=>({page_url:'https://www.ozon.ru/product/third-123/',review_action:{attempted:true,outcome:'dispatched'}})]){
  const f=fixture({active:true,onAction:({tab})=>tab.url=url,actionAck});await assert.rejects(f.run(),/PAGE_CHANGED|BROWSER_REQUEST_FAILED/);assert.equal(f.counts().actions,1);
 }
});

test('active but hidden owned window is focused once before observing visibility and clicking',async()=>{
 const f=fixture({active:true,windowHidden:true});assert.equal((await f.run()).reviews.length,1);
 assert.deepEqual(f.counts().windowCalls,[['get',77],['update',77,{focused:true}]]);assert.equal(f.counts().actions,1);assert.equal(f.counts().activations,0);
 assert.equal((await f.a.status()).stores[0].read_diagnostics.review_window_focus,'requested');
});
test('window focus restores minimized state only and preserves fullscreen or maximized state',async()=>{
 for(const state of ['minimized','fullscreen','maximized']){const f=fixture({active:true,windowHidden:true,windowState:state});await f.run();assert.deepEqual(f.counts().windowCalls[1],['update',77,state==='minimized'?{focused:true,state:'normal'}:{focused:true}]);assert.equal(f.counts().actions,1);}
});
test('visible windows and already-loaded reviews do not request window access',async()=>{
 for(const options of [{active:true},{active:true,windowHidden:true,loaded:true}]){const f=fixture(options);await f.run();assert.deepEqual(f.counts().windowCalls,[]);}
});
test('focus rejects wrong or incognito window identity before changing any window',async()=>{
 for(const onWindowGet of [({window})=>window.id=99,({window})=>window.incognito=true,({tab})=>tab.windowId=99]){const f=fixture({active:true,windowHidden:true,onWindowGet});await assert.rejects(f.run(),/WRONG_PAGE|PAGE_CHANGED/);assert.equal(f.counts().windowCalls.length,1);assert.equal(f.counts().actions,0);}
 const invalid=fixture({active:true,windowHidden:true,windowId:-1});await assert.rejects(invalid.run(),/WRONG_PAGE/);assert.deepEqual(invalid.counts().windowCalls,[]);
});
test('focus rechecks pending navigation, cancellation and permissions around its only update',async()=>{
 for(const [onWindowUpdate,error] of [[({tab})=>tab.pendingUrl=product,/PAGE_CHANGED/],[({controller})=>controller.abort(),/STOPPED/],[({revoke})=>revoke(),/STORE_PERMISSION_REQUIRED/]]){const f=fixture({active:true,windowHidden:true,onWindowUpdate});await assert.rejects(f.run(),error);assert.equal(f.counts().actions,0);assert.equal(f.counts().windowCalls.length,2);}
 const before=fixture({active:true,windowHidden:true,onWindowGet:({tab})=>tab.pendingUrl=product});await assert.rejects(before.run(),/PAGE_CHANGED/);assert.equal(before.counts().windowCalls.length,1);
});
test('missing window API or persistently hidden document stays bounded without guessed focus or action',async()=>{
 for(const opts of [{windowAPI:false},{stayHidden:true}]){const f=fixture({active:true,windowHidden:true,...opts});await assert.rejects(f.run(),/REVIEWS_NOT_OBSERVED|BROWSER_TIMEOUT/);assert.equal(f.counts().actions,0);assert.ok(f.counts().now<=15000);assert.equal(f.counts().windowCalls.filter(x=>x[0]==='update').length,opts.windowAPI===false?0:1);assert.equal((await f.a.status()).stores[0].read_diagnostics.review_window_focus,opts.windowAPI===false?'unavailable':'requested');}
});

test('an active document that stays hidden uses its observed same-SKU reviews route once',async()=>{
 const f=fixture({active:true,windowHidden:true,stayHidden:true,nativeRoute:true});
 const result=await f.run();
 assert.equal(result.product_url,product);
 assert.equal(result.reviews[0].text,'Fresh public text');
 assert.deepEqual(f.counts().reviewNavigations,[product+'reviews/']);
 assert.equal(f.counts().actions,0);
});
test('explicit Ozon review SKU can use the fixed public path without a search reference',async()=>{
 const f=fixture({nativeRoute:true});f.a.refs.clear();
 const page=await f.a.execute('get_browser_reviews',{store:'ozon',url:'123',limit:1});
 assert.equal(page.reviews[0].text,'Fresh public text');
 const status=(await f.a.status()).stores[0];
 assert.equal(status.read_diagnostics.review_page_reason,'explicit_sku');
 assert.equal(status.read_diagnostics.after.url_class,'reviews');
 const noRef=fixture();noRef.a.refs.clear();
 await assert.rejects(noRef.a.execute('get_browser_reviews',{store:'ozon',url:product,limit:1}),/PRODUCT_REFERENCE_EXPIRED/);
});
test('the exact undeliverable-SKU search redirect opens its original standalone reviews',async()=>{
 const url='https://www.ozon.ru/search/?deny_category_prediction=true&from_global=true&text=fixture&product_id=';
 const f=fixture({nativeRoute:true,unavailableRedirect:url+'123'});
 assert.equal((await f.run()).reviews[0].text,'Fresh public text');
 assert.deepEqual(f.counts().reviewNavigations,[product+'reviews/']);
 for(const unavailableRedirect of [url+'456',url+'123&product_id=123',url+'123&sort=high']){
  const wrong=fixture({unavailableRedirect,nativeRoute:true});
  await assert.rejects(wrong.run(),/PAGE_CHANGED/);
  assert.deepEqual(wrong.counts().reviewNavigations,[]);
 }
});
test('standalone review fallback rejects redirects to another product or review filter',async()=>{
 for(const nativeCommit of [product.replace('123','456')+'reviews/',product+'reviews/?sort=high']){
  const f=fixture({active:true,windowHidden:true,stayHidden:true,nativeRoute:true,nativeCommit});
  await assert.rejects(f.run(),/PAGE_CHANGED/);
  assert.deepEqual(f.counts().reviewNavigations,[product+'reviews/']);
 }
});
test('unobserved nested review routes remain refused after any reveal acknowledgment',async()=>{
 for(const suffix of ['123','fixture-123']){
  const pending=new URL('product/'+suffix+'/reviews',product).href;
  const f=fixture({active:true,onAction:({tab})=>tab.pendingUrl=pending});
  await assert.rejects(f.run(),/PAGE_CHANGED/);assert.equal(f.counts().actions,1);
 }
});

test('native section reveal refuses missing, ambiguous, disconnected and unrelated comments anchors',()=>{
 for(const options of [{sections:0},{sections:2},{sections:9},{connected:false},{noPaginator:true},{anchorID:'questions'},{anchorWidget:'other'}])withReviewDOM(options,(read,counts)=>{
  const r=read();assert.equal(r.error,'REVIEWS_NOT_OBSERVED');assert.deepEqual(r.review_action,{attempted:false,outcome:'not_ready'});assert.deepEqual(counts(),{clicks:0,scrolls:0});
 });
});

test('adapter waits for the observed section before marking any reveal dispatch',async()=>{
 const delayed=fixture({active:true,sectionReadyAfter:3});assert.equal((await delayed.run()).returned,1);assert.equal(delayed.counts().actions,1);assert.ok(delayed.counts().reads>=4);
 const absent=fixture({active:true,sectionReadyAfter:100});await assert.rejects(absent.run(),/REVIEWS_NOT_OBSERVED|BROWSER_TIMEOUT/);assert.equal(absent.counts().actions,0);
});

test('inactive card is activated before waiting for its lazy review section',async()=>{
 const f=fixture({sectionAfterActivation:true});assert.equal((await f.run()).returned,1);assert.equal(f.counts().activations,1);assert.equal(f.counts().actions,1);
});

test('reviews reveal one native details placeholder before the separate comments section',async()=>{
 const f=fixture({lazyDetails:true});
 const result=await f.run();
 assert.equal(result.reviews[0].text,'Fresh public text');
 assert.equal(f.counts().activations,1);
 assert.deepEqual(f.counts().revealSteps,['details','reviews']);
});
test('a refused details reveal cannot repeat or dispatch a missing comments section',async()=>{
 const f=fixture({active:true,lazyDetails:true,detailsRefused:true});
 await assert.rejects(f.run(),/REVIEWS_NOT_OBSERVED/);
 assert.deepEqual(f.counts().revealSteps,['details']);
});
test('a URL change during the bounded native details reveal fails before comments scroll',async()=>{
 const f=fixture({active:true,lazyDetails:true,detailsMoveTo:'https://www.ozon.ru/product/other-456/'});
 await assert.rejects(f.run(),/PAGE_CHANGED/);
 assert.deepEqual(f.counts().revealSteps,['details']);
});
